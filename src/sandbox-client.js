// Phase 14.3 bis — côté Studio du conteneur « Browser Sandbox » : client authentifié du superviseur (src/sandbox-supervisor.js).
//
// Garanties :
//  - aucun lancement avant que l'identité du superviseur ait été vérifiée (forme, processus, espace de noms PID distinct du Studio) PUIS inscrite durablement (registre) PUIS acceptée par lui ;
//  - le bail envoyé au superviseur porte la porte de sécurité réelle du Studio : porte fermée, arrêt local ou identité non vérifiée = bail « fermé », et le superviseur termine tout son périmètre ;
//  - halt() est SYNCHRONE côté Studio (plus aucun lancement, plus aucun bail ouvert) puis ordonne l'arrêt du périmètre avec reprises ; si l'ordre se perd, le bail expire et le superviseur se ferme seul ;
//  - un navigateur n'est joignable qu'APRÈS l'inscription durable de son identité (ready) ;
//  - le secret de contrôle n'est jamais renvoyé par status() ni journalisé.
import { randomBytes } from 'node:crypto';
import { controlRequest } from './control-channel.js';
import { ownPerimeter } from './process-identity.js';

const text = (v, n = 160) => String(v ?? '').slice(0, n);
const ID = /^[0-9a-f]{24}$/;

export function createSandboxClient({
  host, port, secret, registry = null, leaseEveryMs = 1_000, leaseTtlMs = 4_000, requireIsolation = true, request = controlRequest, now = Date.now,
  name = 'browser-sandbox', requestTimeoutMs = 2_500, launchTimeoutMs = 30_000, haltRetries = 12, haltRetryMs = 500, perimeter = ownPerimeter(), session: sharedSession = null
} = {}) {
  if (!host || !Number.isInteger(port)) throw new TypeError('Adresse du superviseur requise.');
  const session = sharedSession ?? randomBytes(12).toString('hex'); // la MÊME session que le client du proxy de sortie (un seul démarrage du Studio) : une nouvelle session ferme tout le périmètre du superviseur
  const call = (path, body, timeoutMs = requestTimeoutMs) => request({ host, port, secret, path, body, timeoutMs });
  let gateFn = null, timer = null, running = false, busy = false, closed = false, seq = 0;
  let instanceId = null, supervisorPid = null;
  let localHalted = false, remoteHalted = false, leasedOpen = false; // leasedOpen : le DERNIER bail accepté par le superviseur portait une porte ouverte (sans cela, un lancement serait refusé par lui)
  let snapshot = null, reachable = false, lastError = null, lastOkAt = null, failures = 0, registrationError = null, resumeError = null, haltPending = null;

  const studioGate = () => { try { const g = gateFn ? gateFn() : null; return g?.open === true ? { open: true, reasons: [] } : { open: false, reasons: Array.isArray(g?.reasons) && g.reasons.length ? g.reasons.map((r) => text(r, 60)).slice(0, 12) : ['studio_gate_unbound'] }; } catch { return { open: false, reasons: ['studio_gate_error'] }; } };
  const leaseGate = () => {
    const g = studioGate(), reasons = [...g.reasons];
    if (localHalted) reasons.push('studio_halted');
    if (!instanceId) reasons.push('sandbox_unverified');
    return reasons.length ? { open: false, reasons: [...new Set(reasons)].slice(0, 12) } : { open: true, reasons: [] };
  };
  const usable = () => !localHalted && Boolean(instanceId) && reachable && !remoteHalted && leasedOpen && leaseGate().open;

  function verifyIdentity(h) {
    if (!h || h.ok !== true || h.service !== 'browser-sandbox') return 'réponse inattendue';
    if (!ID.test(String(h.instanceId))) return 'identifiant d’instance invalide';
    if (!Number.isInteger(h.pid) || h.pid < 1) return 'numéro de processus invalide';
    if (!h.perimeter || typeof h.perimeter !== 'object') return 'périmètre d’isolation absent';
    if (requireIsolation) {
      if (h.perimeter.supported !== true || !h.perimeter.pidns || !h.perimeter.cgroup) return 'périmètre d’isolation non prouvé (espace de noms PID ou cgroup illisible)';
      if (perimeter.supported && perimeter.pidns && h.perimeter.pidns === perimeter.pidns) return 'le superviseur partage l’espace de noms PID du Studio (isolation absente)';
      if (h.containment?.init !== true) return 'le superviseur ne prouve pas qu’il est l’init de son espace de noms PID (périmètre non démontré)';
    }
    return null;
  }

  async function establish() {
    const hello = await call('/v1/hello', {});
    const bad = verifyIdentity(hello);
    if (bad) { registrationError = bad; try { registry?.noteFailure?.(name, `superviseur du navigateur non vérifié : ${bad}`); } catch { /* sans effet */ } return; }
    let enrolled = { ok: false, reason: 'registre absent' };
    try { if (registry?.enrollRemote) enrolled = await registry.enrollRemote({ id: name, kind: 'sandbox', identity: { instanceId: hello.instanceId, pid: hello.pid, startedAt: hello.startedAt, perimeter: hello.perimeter, service: 'browser-sandbox' } }); } catch (error) { enrolled = { ok: false, reason: text(error?.message) }; }
    if (!enrolled.ok) { registrationError = `inscription durable impossible : ${text(enrolled.reason)}`; try { registry?.noteFailure?.(name, registrationError); } catch { /* sans effet */ } return; }
    registry?.clearFailure?.(name);
    const done = await call('/v1/registered', { instanceId: hello.instanceId, session });
    if (done?.ok !== true) { registrationError = 'le superviseur a refusé l’inscription'; return; }
    instanceId = hello.instanceId; supervisorPid = hello.pid; registrationError = null; remoteHalted = hello.halted === true;
  }

  async function tick() {
    if (busy || closed) return; busy = true;
    try {
      if (!instanceId) await establish();
      if (!instanceId) { reachable = true; return; }
      const sent = leaseGate();
      const reply = await call('/v1/lease', { session, seq: ++seq, ttlMs: leaseTtlMs, gate: sent, instanceId });
      leasedOpen = sent.open && reply?.halted !== true;
      reachable = true; lastError = null; lastOkAt = now(); failures = 0; snapshot = reply;
      remoteHalted = reply?.halted === true;
    } catch (error) {
      reachable = false; leasedOpen = false; failures += 1; lastError = text(error?.code ?? error?.message, 60);
      if (['wrong_instance', 'not_registered'].includes(error?.code)) instanceId = null; // le superviseur a redémarré : il faut ré-inscrire (aucun navigateur ne survit à son redémarrage)
    } finally { busy = false; }
  }
  function loop() {
    if (running || closed) return; running = true;
    const run = () => { if (closed) return; void tick().finally(() => { if (!closed) { timer = setTimeout(run, leaseEveryMs); timer.unref?.(); } }); };
    run();
  }

  return {
    bindGate(fn) { if (gateFn) throw new Error('La porte de sécurité est déjà branchée.'); if (typeof fn !== 'function') throw new TypeError('Porte invalide.'); gateFn = fn; },
    open() { if (!localHalted) loop(); },
    // Attend que le superviseur soit vérifié, inscrit et que le bail soit établi (nécessaire avant tout lancement).
    async whenReady(ms = 10_000) {
      loop();
      const end = Date.now() + ms;
      while (!usable()) { if (closed || Date.now() > end) throw Object.assign(new Error('Superviseur du navigateur indisponible'), { status: 503 }); await new Promise((r) => { const t = setTimeout(r, 25); t.unref?.(); }); }
    },
    // Lancement : refusé hors de toute condition de sûreté. Le navigateur n'est PAS joignable (aucun point d'accès) tant que ready() n'a pas confirmé son inscription durable.
    async launch({ launchId, kind = 'chromium', env = {} } = {}) {
      if (!usable()) throw Object.assign(new Error('Lancement refusé : superviseur non vérifié, porte fermée ou arrêt en cours.'), { status: 503 });
      const r = await call('/v1/launch', { launchId, kind, env }, launchTimeoutMs);
      if (r?.ok !== true || !Number.isInteger(r.pid) || typeof r.start !== 'string') throw Object.assign(new Error('Réponse de lancement invalide.'), { status: 502 });
      return { launchId: r.launchId, pid: r.pid, start: r.start, instanceId };
    },
    async ready({ launchId } = {}) {
      if (!usable()) throw Object.assign(new Error('Inscription refusée : superviseur non vérifié, porte fermée ou arrêt en cours.'), { status: 503 });
      const r = await call('/v1/browser-ready', { launchId });
      if (r?.ok !== true) throw Object.assign(new Error('Le superviseur a refusé l’inscription du navigateur.'), { status: 502 });
      return { endpoint: typeof r.endpoint === 'string' ? r.endpoint : null };
    },
    closeBrowser: (launchId) => call('/v1/close-browser', { launchId }, 10_000).then(() => true, () => false),
    // Arrêt d'urgence : synchrone côté Studio, ordre distant avec reprises bornées.
    halt(reason = 'arrêt') {
      localHalted = true; leasedOpen = false;
      let attempt = 0;
      const send = async () => {
        for (; attempt < haltRetries && !closed; attempt += 1) {
          try { const r = await call('/v1/kill', { reason: text(reason, 120) }, 6_000); remoteHalted = true; return { ok: true, terminated: r?.report?.terminated?.length ?? 0, residual: r?.report?.residual?.length ?? 0, attempts: attempt + 1 }; }
          catch (error) { if (error?.code === 'not_registered') return { ok: true, notRegistered: true, attempts: attempt + 1 }; await new Promise((r) => { const t = setTimeout(r, haltRetryMs); t.unref?.(); }); }
        }
        return { ok: false, attempts: attempt, reason: 'le superviseur n’a pas confirmé l’arrêt ; il terminera son périmètre à l’expiration du bail' };
      };
      haltPending = send();
      return { remote: true, confirmed: haltPending };
    },
    // Reprise APRÈS confirmation du propriétaire. N'ouvre rien : le bail suivant porte la porte réelle.
    resume() {
      resumeError = null;
      const go = async () => {
        try {
          if (!instanceId) await establish();
          if (!instanceId) throw Object.assign(new Error('superviseur non vérifié'), { code: 'sandbox_unverified' });
          await call('/v1/resume', { confirm: true, session }, 8_000);
          remoteHalted = false; localHalted = false; leasedOpen = false; seq += 1;
          loop();
        } catch (error) { resumeError = text(error?.code ?? error?.message, 80); }
      };
      return go();
    },
    status() {
      const view = snapshot ?? null;
      return {
        remote: true, registered: Boolean(instanceId), halted: localHalted || remoteHalted, usable: usable(), gate: leaseGate(),
        browsers: view?.browsers ?? 0, maxBrowsers: view?.maxBrowsers ?? null, containment: view?.containment ?? null, lastKill: view?.lastKill ?? null,
        link: { reachable, lastError, lastOkAt: lastOkAt ? new Date(lastOkAt).toISOString() : null, failures, registrationError, resumeError, instanceId: instanceId ? `${instanceId.slice(0, 6)}…` : null, supervisorPid }
      };
    },
    instanceId: () => instanceId,
    haltSettled: () => haltPending ?? Promise.resolve(null),
    session: () => session,
    close() { closed = true; clearTimeout(timer); timer = null; }
  };
}
