// Phase 14.3 (C1, C2, P3) — superviseur du conteneur « Browser Sandbox ».
//
// Il tient le périmètre du navigateur : il lance les navigateurs (jamais plus de deux), les inscrit auprès du Studio (identité vérifiée avant toute utilisation), détient un BAIL borné
// renouvelé par le Studio, et à la perte du bail (ou sur ordre, ou quand une nouvelle session du Studio apparaît) il TERMINE TOUT LE PÉRIMÈTRE.
//
// Règle permanente : ne jamais arrêter un processus dont la propriété ne peut pas être démontrée. Ici la preuve est l'espace de noms PID : si /proc est bien celui du conteneur
// (voir isNamespaceInit), tout processus listé en fait partie ; sinon le superviseur ne vise QUE ses propres enfants, à identité (numéro + heure de départ) relue juste avant le signal.
// Ce module ne lit aucune variable d'environnement ; les lanceurs (Chromium en 14.5/14.6, sonde de laboratoire) sont fournis par l'appelant.
import { readdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createControlServer, createLease, refuse } from './control-channel.js';
import { isNamespaceInit, ownPerimeter } from './process-identity.js';
import { processTable, signalPid } from './process-control.js';

const SAFE = /^[A-Za-z0-9_.:-]{1,64}$/;
const HEX = /^[0-9a-f]{16,32}$/;
const sleep = (ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); });
const text = (v, n = 120) => String(v ?? '').slice(0, n);

const listNamespacePids = () => { try { return readdirSync('/proc').filter((n) => /^\d+$/.test(n)).map(Number); } catch { return null; } };

export function createSandboxSupervisor({
  secret, controlBind, attestation = null, launchers = {}, maxBrowsers = 2, leaseMaxMs = 15_000, registerMs = 15_000, now = Date.now,
  prove = () => isNamespaceInit(), table = processTable, listPids = listNamespacePids, signal = (pid, level) => signalPid(pid, level), alive = null,
  graceMs = 1_500, forceMs = 3_000, log = () => {}
} = {}) {
  if (!controlBind?.host) throw new TypeError('Adresse du canal de contrôle requise.');
  const instance = { id: randomBytes(12).toString('hex'), pid: process.pid, startedAt: new Date(now()).toISOString(), perimeter: ownPerimeter() };
  const lease = createLease({ maxTtlMs: leaseMaxMs, now });
  const pending = new Set();
  const launchIds = new Set();
  const children = new Map();     // pid → { pid, start, name, launchId, kind }
  let verified = false, registeredBy = null, halted = false, haltReason = null, killing = null, watchdog = null, lastKill = null;
  const isAlive = alive ?? ((pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } });
  const emit = (evt, extra = {}) => { try { log({ t: new Date(now()).toISOString(), evt, ...extra }); } catch { /* sans effet */ } };

  // Arrêt de TOUT le périmètre, avec preuve. Retourne un rapport (jamais « tout va bien » sans l'avoir vérifié).
  async function killPerimeter(reason) {
    if (killing) return killing;
    halted = true; haltReason = text(reason);
    killing = (async () => {
      const proof = prove();
      const report = { reason: haltReason, at: new Date(now()).toISOString(), scope: proof.init ? proof.scope : 'tracked_children', proof: proof.init ? 'namespace' : proof.reason, terminated: [], refused: [], residual: [], errors: [] };
      await Promise.allSettled(pending);
      const snap = await table();
      if (!snap.ok) { report.errors.push(`table des processus indisponible : ${text(snap.error)}`); }
      let targets = [];
      if (proof.init) {
        const pids = listPids();
        if (pids === null) report.errors.push('liste des processus du conteneur illisible');
        else targets = pids.filter((p) => p !== process.pid && p !== 1 && p !== process.ppid).map((pid) => ({ pid, start: snap.ok ? snap.table.get(pid)?.start ?? null : null }));
      } else {
        for (const child of children.values()) {
          const cur = snap.ok ? snap.table.get(child.pid) : null;
          if (!cur) continue;                                                           // déjà parti
          if (cur.start !== child.start || cur.name !== child.name) { report.refused.push({ pid: child.pid, why: 'identity_changed' }); continue; } // numéro réutilisé : jamais touché
          targets.push({ pid: child.pid, start: child.start });
        }
        if (children.size === 0 && !proof.init) report.refused.push({ pid: null, why: `périmètre non prouvé (${proof.reason}) : seuls les enfants identifiés sont visés` });
      }
      const send = (pid, level) => { try { signal(pid, level); } catch (e) { if (e?.code !== 'ESRCH') report.errors.push(`signal ${level} ${pid} : ${text(e?.message, 80)}`); } };
      for (const t of [...targets].reverse()) send(t.pid, 'TERM');
      const waitDown = async (ms) => { const end = Date.now() + ms; while (targets.some((t) => isAlive(t.pid)) && Date.now() < end) await sleep(50); };
      await waitDown(graceMs);
      const again = await table();
      for (const t of targets.filter((x) => isAlive(x.pid))) {
        const cur = again.ok ? again.table.get(t.pid) : null;
        if (!again.ok) { report.errors.push('table des processus indisponible avant l’arrêt forcé'); break; }
        if (cur && (t.start === null || cur.start === t.start)) send(t.pid, 'KILL'); else if (cur) report.refused.push({ pid: t.pid, why: 'identity_changed' });
      }
      await waitDown(forceMs);
      for (const t of targets) (isAlive(t.pid) ? report.residual : report.terminated).push(t.pid);
      for (const pid of report.terminated) { clearTimeout(children.get(pid)?.deadline); children.delete(pid); }
      lastKill = report;
      emit('perimeter_killed', { reason: haltReason, scope: report.scope, terminated: report.terminated.length, residual: report.residual.length });
      return report;
    })().finally(() => { killing = null; });
    return killing;
  }

  const gateOk = () => verified && !halted && lease.valid() && lease.gate().open;
  const routes = {
    '/v1/hello': async () => ({ ok: true, service: 'browser-sandbox', instanceId: instance.id, pid: instance.pid, startedAt: instance.startedAt, perimeter: instance.perimeter, containment: prove(), halted }),
    '/v1/registered': async ({ instanceId, session }) => {
      if (instanceId !== instance.id) throw refuse(409, 'wrong_instance');
      if (typeof session !== 'string' || !SAFE.test(session)) throw refuse(400, 'bad_session');
      if (verified && registeredBy !== null && registeredBy !== session) await killPerimeter('nouvelle session du Studio');
      verified = true; registeredBy = session; watch();
      return { ok: true };
    },
    '/v1/lease': async ({ session, seq, ttlMs, gate, instanceId }) => {
      if (!verified) throw refuse(409, 'not_registered');
      if (instanceId !== instance.id) throw refuse(409, 'wrong_instance');
      if (halted) return { ok: true, halted: true, haltReason };
      const r = lease.renew({ session, seq, ttlMs, gate });
      if (!r.ok) throw refuse(409, r.reason);
      if (r.newSession) { await killPerimeter('nouvelle session du Studio'); return { ok: true, halted: true, haltReason }; }
      if (gate?.open !== true) await killPerimeter('porte de sécurité du Studio fermée'); // pas d'ambiguïté : une porte fermée ferme le périmètre
      return { ok: true, halted, ...view() };
    },
    // Lancement : l'intention a été écrite DURABLEMENT par le Studio avant cet appel (launchId unique). Refus si rien n'est vérifié, bail absent, porte fermée ou plafond atteint.
    '/v1/launch': async ({ launchId, kind, env }) => {
      if (!gateOk()) throw refuse(409, 'gate_closed', 'Lancement refusé : bail absent, porte fermée ou service non vérifié.');
      if (!HEX.test(String(launchId))) throw refuse(400, 'bad_launch_id');
      if (attestation && !prove().init) throw refuse(409, 'perimeter_unverified');
      const launcher = Object.hasOwn(launchers, String(kind)) ? launchers[String(kind)] : null;
      if (typeof launcher !== 'function') throw refuse(404, 'unknown_kind');
      if (children.size + pending.size >= maxBrowsers) throw refuse(429, 'too_many_browsers', 'Deux navigateurs au plus.');
      if (launchIds.has(launchId)) throw refuse(409, 'duplicate_launch');
      launchIds.add(launchId);
      const task = Promise.resolve().then(async () => {
        if (!gateOk()) throw refuse(409, 'gate_closed');
        const child = await launcher({ launchId, env: env && typeof env === 'object' ? env : {} });
        if (!child || !Number.isInteger(child.pid)) throw refuse(500, 'launch_failed');
        const t = await table();
        const rec = t.ok ? t.table.get(child.pid) : null;
        // Le navigateur n'est « inscrit » qu'une fois l'inscription DURABLE confirmée par le Studio (/v1/browser-ready) : jusque-là il n'est ni attesté au proxy, ni joignable (point d'accès retenu).
        const entry = { pid: child.pid, start: rec?.start ?? null, name: rec?.name ?? null, launchId, kind: String(kind), stop: child.stop, endpoint: child.endpoint ?? null, registered: false };
        children.set(child.pid, entry);
        child.once?.('exit', () => {
          if (children.get(child.pid) === entry) { clearTimeout(entry.deadline); children.delete(child.pid); }
        });
        if (!entry.start || !entry.name) throw refuse(500, 'identity_unverified');
        if (!gateOk()) throw refuse(409, 'gate_closed');
        entry.deadline = setTimeout(() => { if (!entry.registered && children.get(child.pid) === entry) void killPerimeter('navigateur non inscrit par le Studio dans le délai'); }, registerMs); entry.deadline.unref?.();
        return { ok: true, pid: child.pid, start: entry.start, launchId };
      });
      pending.add(task);
      try {
        return await task;
      } catch (error) {
        pending.delete(task);
        await killPerimeter('lancement interrompu ou non vérifié');
        throw error;
      } finally {
        pending.delete(task);
        launchIds.delete(launchId);
      }
    },
    // Le Studio a écrit DURABLEMENT l'identité de ce navigateur et l'a relue : seulement alors le navigateur devient joignable (point d'accès) et attesté auprès du proxy.
    '/v1/browser-ready': async ({ launchId }) => {
      if (!gateOk()) throw refuse(409, 'gate_closed');
      const child = [...children.values()].find((entry) => entry.launchId === launchId);
      if (!child) throw refuse(404, 'unknown_browser');
      const snap = await table();
      const cur = snap.ok ? snap.table.get(child.pid) : null;
      if (!cur || cur.start !== child.start || cur.name !== child.name) throw refuse(409, 'identity_changed');
      if (!gateOk()) throw refuse(409, 'gate_closed');
      child.registered = true; clearTimeout(child.deadline);
      return { ok: true, launchId, ...(child.endpoint ? { endpoint: child.endpoint } : {}) };
    },
    '/v1/close-browser': async ({ launchId }) => {
      if (!verified) throw refuse(409, 'not_registered');
      const child = [...children.values()].find((entry) => entry.launchId === launchId);
      if (child) await child.stop?.();
      return { ok: true };
    },
    '/v1/kill': async ({ reason }) => { if (!verified) throw refuse(409, 'not_registered'); const r = await killPerimeter(text(reason) || 'arrêt demandé par le Studio'); return { ok: true, report: r }; },
    // Reprise : confirmation explicite requise (relayée par le Studio après la confirmation du propriétaire).
    '/v1/resume': async ({ confirm, session }) => {
      if (!verified) throw refuse(409, 'not_registered');
      if (confirm !== true) throw refuse(403, 'confirmation_required');
      if (killing) await killing;
      // Rien à reprendre : on ne touche PAS au bail (le remettre à zéro couperait la preuve de vie que le proxy lit, sans que rien n'ait été arrêté).
      if (!halted) return { ok: true, resumed: false, ...view() };
      if (lastKill?.residual.length || lastKill?.errors.length || children.size) throw refuse(409, 'perimeter_uncertain');
      halted = false; haltReason = null; lease.reset(); registeredBy = typeof session === 'string' && SAFE.test(session) ? session : registeredBy;
      return { ok: true, ...view() };
    },
    '/v1/status': async () => ({ ok: true, ...view() })
  };
  const view = () => ({ instanceId: instance.id, verified, halted, haltReason, containment: prove(), lease: lease.snapshot(), browsers: children.size, launchIds: [...children.values()].map((child) => child.launchId), maxBrowsers, lastKill: lastKill ? { at: lastKill.at, reason: lastKill.reason, scope: lastKill.scope, terminated: lastKill.terminated.length, residual: lastKill.residual.length, refused: lastKill.refused.length } : null });
  function watch() {
    if (watchdog) return;
    watchdog = setInterval(() => { if (verified && !halted && lease.session() !== null && !lease.valid()) void killPerimeter('bail du Studio expiré'); }, 250); watchdog.unref?.();
  }
  const control = createControlServer({ secret, routes, now });
  const reader = attestation && createControlServer({
    secret: attestation.secret,
    routes: { '/v1/attest': async ({ challenge }) => {
      if (!/^[0-9a-f]{48}$/.test(challenge ?? '')) throw refuse(400, 'bad_challenge');
      const snapshot = await table();
      const sessions = [...children.values()].filter((child) =>
        child.kind === 'chromium' && child.registered === true && snapshot.table?.get(child.pid)?.start === child.start && snapshot.table?.get(child.pid)?.name === child.name
      ).map((child) => child.launchId);
      // `why` : les conditions qui manquent (diagnostic ; jamais un secret) — le proxy l'inscrit dans la raison de son arrêt.
      const why = [snapshot.ok ? null : 'table', verified ? null : 'non_inscrit', halted ? 'arrete' : null, lease.valid() ? null : 'bail', lease.gate().open ? null : 'porte', prove().init === true ? null : 'perimetre'].filter(Boolean);
      return {
        challenge, instanceId: instance.id, session: lease.session(), why,
        valid: snapshot.ok && gateOk() && prove().init === true,
        ttlMs: Math.floor(lease.expiresInMs()), sessions
      };
    } }
  });
  return {
    instance, control, killPerimeter, view,
    async start() {
      if (reader) await reader.listen(attestation.bind);
      try { return await control.listen(controlBind); } catch (error) { await reader?.close(); throw error; }
    },
    async stop() { clearInterval(watchdog); watchdog = null; await killPerimeter('arrêt du superviseur').catch(() => {}); await Promise.all([control.close(), reader?.close()]); },
    children: () => [...children.values()]
  };
}
