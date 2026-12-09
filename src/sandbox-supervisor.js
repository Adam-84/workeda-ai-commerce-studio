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
  secret, controlBind, launchers = {}, maxBrowsers = 2, leaseMaxMs = 15_000, now = Date.now,
  prove = () => isNamespaceInit(), table = processTable, listPids = listNamespacePids, signal = (pid, level) => signalPid(pid, level), alive = null,
  graceMs = 1_500, forceMs = 3_000, log = () => {}
} = {}) {
  if (!controlBind?.host) throw new TypeError('Adresse du canal de contrôle requise.');
  const instance = { id: randomBytes(12).toString('hex'), pid: process.pid, startedAt: new Date(now()).toISOString(), perimeter: ownPerimeter() };
  const lease = createLease({ maxTtlMs: leaseMaxMs, now });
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
      children.clear(); lastKill = report;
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
      const launcher = launchers[String(kind)];
      if (typeof launcher !== 'function') throw refuse(404, 'unknown_kind');
      if (children.size >= maxBrowsers) throw refuse(429, 'too_many_browsers', 'Deux navigateurs au plus.');
      const child = await launcher({ launchId, env: env && typeof env === 'object' ? env : {} });
      if (!child || !Number.isInteger(child.pid)) throw refuse(500, 'launch_failed');
      const t = await table();
      const rec = t.ok ? t.table.get(child.pid) : null;
      children.set(child.pid, { pid: child.pid, start: rec?.start ?? null, name: rec?.name ?? null, launchId, kind: String(kind) });
      child.once?.('exit', () => children.delete(child.pid));
      return { ok: true, pid: child.pid, start: rec?.start ?? null, launchId };
    },
    '/v1/kill': async ({ reason }) => { if (!verified) throw refuse(409, 'not_registered'); const r = await killPerimeter(text(reason) || 'arrêt demandé par le Studio'); return { ok: true, report: r }; },
    // Reprise : confirmation explicite requise (relayée par le Studio après la confirmation du propriétaire).
    '/v1/resume': async ({ confirm, session }) => {
      if (!verified) throw refuse(409, 'not_registered');
      if (confirm !== true) throw refuse(403, 'confirmation_required');
      if (killing) await killing;
      halted = false; haltReason = null; lease.reset(); registeredBy = typeof session === 'string' && SAFE.test(session) ? session : registeredBy;
      return { ok: true, ...view() };
    },
    '/v1/status': async () => ({ ok: true, ...view() })
  };
  const view = () => ({ instanceId: instance.id, verified, halted, haltReason, containment: prove(), lease: lease.snapshot(), browsers: children.size, maxBrowsers, lastKill: lastKill ? { at: lastKill.at, reason: lastKill.reason, scope: lastKill.scope, terminated: lastKill.terminated.length, residual: lastKill.residual.length, refused: lastKill.refused.length } : null });
  function watch() {
    if (watchdog) return;
    watchdog = setInterval(() => { if (verified && !halted && lease.session() !== null && !lease.valid()) void killPerimeter('bail du Studio expiré'); }, 250); watchdog.unref?.();
  }
  const control = createControlServer({ secret, routes, now });
  return {
    instance, control, killPerimeter, view,
    start: () => control.listen({ host: controlBind.host, port: controlBind.port }),
    async stop() { clearInterval(watchdog); watchdog = null; await killPerimeter('arrêt du superviseur').catch(() => {}); await control.close(); },
    children: () => [...children.values()]
  };
}
