// Phase 14.3 — côté Studio du proxy de sortie indépendant. Même interface que le proxy en processus de 14.2 (bindGate, open, halt, resume, revokeRun, status…), pour que l'orchestrateur
// ne change pas : tout passe par le canal de contrôle authentifié.
//
// Garanties :
//  - la sortie n'est JAMAIS ouverte par ce client seul : il n'envoie un bail « porte ouverte » que si la porte de sécurité du Studio est ouverte ET que l'identité du service a été
//    vérifiée puis inscrite durablement (registre) ;
//  - halt() est SYNCHRONE côté Studio (plus aucun bail ne part « ouvert ») et envoie l'ordre d'arrêt avec reprises ; même si l'ordre se perd, le bail expire et le proxy se ferme seul ;
//  - resume() n'est appelé qu'après la confirmation du propriétaire (orchestrateur) et exige l'identifiant de l'arrêt courant ;
//  - le secret de contrôle n'est jamais renvoyé par status() ni journalisé.
import { randomBytes } from 'node:crypto';
import { controlRequest } from './control-channel.js';
import { ownPerimeter } from './process-identity.js';

const text = (v, n = 160) => String(v ?? '').slice(0, n);
const ID = /^[0-9a-f]{24}$/;

export function createEgressClient({
  host, port, secret, registry = null, leaseEveryMs = 2_000, leaseTtlMs = 6_000, requireIsolation = true, request = controlRequest, now = Date.now,
  name = 'egress-proxy', requestTimeoutMs = 2_500, haltRetries = 12, haltRetryMs = 500, perimeter = ownPerimeter(), session: sharedSession = null
} = {}) {
  if (!host || !Number.isInteger(port)) throw new TypeError('Adresse du service de contrôle requise.');
  // Phase 14.3 bis : la session du Studio est PARTAGÉE avec le client du superviseur du navigateur (même démarrage) : le proxy exige que la preuve du superviseur porte la même session que son propre bail.
  const session = sharedSession ?? randomBytes(12).toString('hex'); // propre à CE démarrage du Studio : un Studio relancé a une autre session (le proxy s'arrête alors de façon persistante)
  const call = (path, body, timeoutMs = requestTimeoutMs) => request({ host, port, secret, path, body, timeoutMs });
  let gateFn = null, timer = null, running = false, busy = false, closed = false, seq = 0;
  let instanceId = null;               // identité vérifiée ET inscrite
  let localHalted = false, remoteHalted = false, haltId = null;
  let snapshot = null, reachable = false, lastError = null, lastOkAt = null, failures = 0, registrationError = null, resumeError = null, haltPending = null;

  const studioGate = () => { try { const g = gateFn ? gateFn() : null; return g?.open === true ? { open: true, reasons: [] } : { open: false, reasons: Array.isArray(g?.reasons) && g.reasons.length ? g.reasons : ['gate_not_configured'] }; } catch { return { open: false, reasons: ['gate_error'] }; } };
  const localGate = () => {
    const g = studioGate(), reasons = [...g.reasons];
    if (localHalted) reasons.push('studio_halted');
    if (!instanceId) reasons.push('proxy_unverified');
    if (!reachable) reasons.push('proxy_unreachable');
    return reasons.length ? { open: false, reasons: [...new Set(reasons)].slice(0, 12) } : { open: true, reasons: [] };
  };

  // L'identité annoncée par le service est vérifiée AVANT toute inscription : forme, processus, et — si exigé — espace de noms PID distinct du nôtre (service réellement isolé).
  function verifyIdentity(h) {
    if (!h || h.ok !== true || h.service !== 'egress-proxy') return 'réponse inattendue';
    if (!ID.test(String(h.instanceId))) return 'identifiant d’instance invalide';
    if (!Number.isInteger(h.pid) || h.pid < 1) return 'numéro de processus invalide';
    if (!h.perimeter || typeof h.perimeter !== 'object') return 'périmètre d’isolation absent';
    if (requireIsolation) {
      if (h.perimeter.supported !== true || !h.perimeter.pidns || !h.perimeter.cgroup) return 'périmètre d’isolation non prouvé (espace de noms PID ou cgroup illisible)';
      if (perimeter.supported && perimeter.pidns && h.perimeter.pidns === perimeter.pidns) return 'le service partage l’espace de noms PID du Studio (isolation absente)';
    }
    return null;
  }

  async function establish() {
    const hello = await call('/v1/hello', {});
    const bad = verifyIdentity(hello);
    if (bad) { registrationError = bad; try { registry?.noteFailure?.(name, `proxy de sortie non vérifié : ${bad}`); } catch { /* sans effet */ } return; }
    let enrolled = { ok: false, reason: 'registre absent' };
    try { if (registry?.enrollRemote) enrolled = await registry.enrollRemote({ id: name, kind: 'proxy', identity: { instanceId: hello.instanceId, pid: hello.pid, startedAt: hello.startedAt, perimeter: hello.perimeter, service: hello.service } }); } catch (error) { enrolled = { ok: false, reason: text(error?.message) }; }
    if (!enrolled.ok) { registrationError = `inscription durable impossible : ${text(enrolled.reason)}`; try { registry?.noteFailure?.(name, registrationError); } catch { /* sans effet */ } return; }
    registry?.clearFailure?.(name);
    const done = await call('/v1/registered', { instanceId: hello.instanceId, session });
    if (done?.ok !== true) { registrationError = 'le service a refusé l’inscription'; return; }
    instanceId = hello.instanceId; registrationError = null; remoteHalted = hello.halted === true; haltId = hello.haltId ?? haltId;
  }

  async function tick() {
    if (busy || closed) return; busy = true;
    try {
      if (!instanceId) await establish();
      if (!instanceId) { reachable = true; return; }
      const gate = localGate_forLease();
      const reply = await call('/v1/lease', { session, seq: ++seq, ttlMs: leaseTtlMs, gate, instanceId });
      reachable = true; lastError = null; lastOkAt = now(); failures = 0;
      snapshot = reply;
      remoteHalted = reply?.halted === true || reply?.service?.halted === true; haltId = reply?.haltId ?? reply?.service?.haltId ?? null;
    } catch (error) {
      reachable = false; failures += 1; lastError = text(error?.code ?? error?.message, 60);
      if (['wrong_instance', 'not_registered'].includes(error?.code)) { instanceId = null; } // le service a redémarré : il faut ré-inscrire (aucune autorisation n'est restaurée)
    } finally { busy = false; }
  }
  // Le bail porte la porte du Studio ; la vérification d'identité et l'arrêt local sont ajoutés. L'état « injoignable » n'a pas de sens ici (on est en train d'appeler).
  function localGate_forLease() {
    const g = studioGate(), reasons = [...g.reasons];
    if (localHalted) reasons.push('studio_halted');
    if (!instanceId) reasons.push('proxy_unverified');
    return reasons.length ? { open: false, reasons: [...new Set(reasons)].slice(0, 12) } : { open: true, reasons: [] };
  }

  function loop() {
    if (running || closed) return; running = true;
    const run = () => { if (closed) return; void tick().finally(() => { if (!closed) { timer = setTimeout(run, leaseEveryMs); timer.unref?.(); } }); };
    run();
  }

  return {
    // La porte ne se branche qu'UNE fois, par l'orchestrateur, sur l'état de sécurité réel.
    bindGate(fn) { if (gateFn) throw new Error('La porte de sécurité est déjà branchée.'); if (typeof fn !== 'function') throw new TypeError('Porte invalide.'); gateFn = fn; },
    // Démarre l'établissement de l'identité et le bail. N'ouvre rien tout seul : le proxy ne s'ouvre que si la porte est ouverte et que le service n'est pas en arrêt persistant.
    open() { if (!localHalted) loop(); },
    // Arrêt d'urgence : synchrone côté Studio (aucun bail « ouvert » ne part plus), ordre distant avec reprises bornées. Retourne un rapport dont `confirmed` se résout à la confirmation.
    halt(reason = 'arrêt') {
      localHalted = true;
      let attempt = 0;
      const send = async () => {
        for (; attempt < haltRetries && !closed; attempt += 1) {
          try { const r = await call('/v1/halt', { reason: text(reason, 120) }, 1_500); remoteHalted = true; haltId = r?.haltId ?? haltId; return { ok: true, tunnels: r.tunnels ?? 0, pending: r.pending ?? 0, grants: r.grants ?? 0, haltId, attempts: attempt + 1 }; }
          catch (error) { if (error?.code === 'not_registered') return { ok: true, notRegistered: true, attempts: attempt + 1 }; await new Promise((r) => { const t = setTimeout(r, haltRetryMs); t.unref?.(); }); }
        }
        return { ok: false, attempts: attempt, reason: 'le service n’a pas confirmé l’arrêt ; il se fermera à l’expiration du bail' };
      };
      haltPending = send();
      return { remote: true, tunnels: null, pending: null, grants: null, confirmed: haltPending };
    },
    // Reprise APRÈS confirmation du propriétaire (orchestrateur). Exige l'identifiant d'arrêt courant ; n'ouvre rien : le proxy ne s'ouvre qu'avec un bail « porte ouverte ».
    resume() {
      resumeError = null;
      const go = async () => {
        try {
          if (!instanceId) await establish();
          if (!instanceId) throw Object.assign(new Error('service non vérifié'), { code: 'proxy_unverified' });
          if (remoteHalted || !haltId) { const s = await call('/v1/status', {}); remoteHalted = s?.service?.halted === true; haltId = s?.service?.haltId ?? haltId; }
          if (remoteHalted) { const r = await call('/v1/resume', { confirm: true, haltId, session }); if (r?.ok !== true) throw Object.assign(new Error('reprise refusée'), { code: 'resume_refused' }); remoteHalted = false; haltId = null; }
          localHalted = false; seq += 1;
          loop();
        } catch (error) { resumeError = text(error?.code ?? error?.message, 80); }
      };
      return go();
    },
    async grant(input) { const r = await call('/v1/grant', input); return r.grant; },
    revokeRun(runId) { return call('/v1/revoke', { runId }).then((r) => r.revoked, () => 0); },
    revoke(id) { return call('/v1/revoke', { id }).then((r) => r.revoked, () => 0); },
    revokeSession(sessionId) { return call('/v1/revoke', { sessionId }).then((r) => r.revoked, () => 0); },
    // Vue pour le propriétaire : aucun jeton, aucun secret. Même forme que le proxy local (enabled, state, halted, gate, connections, totals…), plus l'état du lien.
    status() {
      const p = snapshot?.proxy ?? null, svc = snapshot?.service ?? null;
      return {
        remote: true, enabled: Boolean(p?.enabled) && reachable, registered: Boolean(instanceId), state: p?.state ?? 'closed', halted: localHalted || remoteHalted, haltId,
        haltReason: svc?.haltReason ?? null, haltedAt: svc?.haltedAt ?? null, epoch: p?.epoch ?? null, ipv6: p?.ipv6 ?? false,
        gate: snapshot?.gate ?? localGate(), studioGate: localGate(), grants: p?.grants ?? { active: 0 }, connections: p?.connections ?? { active: 0, pending: 0 },
        totals: p?.totals ?? { allowed: 0, denied: 0, bytesUp: 0, bytesDown: 0 }, deniedByReason: p?.deniedByReason ?? {}, closedByReason: p?.closedByReason ?? {}, limits: p?.limits ?? null, journal: [],
        link: { reachable, lastError, lastOkAt: lastOkAt ? new Date(lastOkAt).toISOString() : null, failures, registrationError, resumeError, instanceId: instanceId ? `${instanceId.slice(0, 6)}…` : null, lease: svc?.lease ?? null, resources: svc?.resources ?? null, stateUnreadable: svc?.stateUnreadable ?? false }
      };
    },
    // Résolu quand le dernier ordre d'arrêt a été confirmé (ou abandonné) : l'orchestrateur le consulte pour son rapport.
    haltSettled: () => haltPending ?? Promise.resolve(null),
    session: () => session,
    close() { closed = true; clearTimeout(timer); timer = null; }
  };
}
