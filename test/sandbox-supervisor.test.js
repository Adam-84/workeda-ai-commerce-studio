// Phase 14.3 — superviseur du conteneur « Browser Sandbox » (C1, C2, P3) : lancements refusés sans inscription ni bail, deux navigateurs au plus, arrêt de TOUT le périmètre à la perte du
// bail / à la porte fermée / à une nouvelle session, et jamais de signal sans preuve (espace de noms PID prouvé, ou enfants identifiés par numéro + heure de départ + nom).
// Faux système d’exploitation ; les vrais processus Linux sont éprouvés dans le laboratoire Docker (tools/network-lab.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSandboxSupervisor } from '../src/sandbox-supervisor.js';
import { controlRequest } from '../src/control-channel.js';

const SECRET = 'Zk3-vN8qLw5_TpR2xYb7mHc4dJgAe9UsF6oQi1Vn';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, label, ms = 5000) => { const end = Date.now() + ms; while (!(await cond())) { if (Date.now() > end) throw new Error(`délai dépassé : ${label}`); await sleep(15); } };
const cleanup = [];
test.afterEach(async () => { while (cleanup.length) { try { await cleanup.pop()(); } catch { /* déjà fermé */ } } });

function fakeOs() {
  const procs = new Map(), signals = []; let clock = 5000;
  const add = (pid, { name = 'chromium', start = ++clock, ignoreTerm = false } = {}) => { procs.set(pid, { ppid: 1, name, start: String(start), ignoreTerm }); return pid; };
  return {
    procs, signals, add,
    table: async () => ({ ok: true, table: new Map([...procs].map(([pid, p]) => [pid, { ppid: p.ppid, name: p.name, start: p.start }])) }),
    signal: (pid, level) => { signals.push([pid, level]); const p = procs.get(pid); if (p && (level === 'KILL' || !p.ignoreTerm)) procs.delete(pid); },
    alive: (pid) => procs.has(pid), pids: () => [...procs.keys()]
  };
}
async function setup({ os = fakeOs(), proof = { init: true, scope: 'pid_1', reason: null }, listAll = null, beforeLaunch = async () => {} } = {}) {
  const launched = [];
  const sup = createSandboxSupervisor({
    secret: SECRET, controlBind: { host: '127.0.0.1', port: 0 }, leaseMaxMs: 15_000, graceMs: 80, forceMs: 80,
    prove: () => proof, table: os.table, signal: os.signal, alive: os.alive, listPids: () => (listAll ? listAll() : os.pids()),
    launchers: { probe: async ({ launchId }) => { await beforeLaunch(); const pid = os.add(8000 + launched.length); launched.push({ pid, launchId }); return { pid, once() {} }; } }
  });
  const address = await sup.start(); cleanup.push(() => sup.stop());
  const call = (path, body = {}) => controlRequest({ host: '127.0.0.1', port: address.port, secret: SECRET, path, body });
  let seq = 0; const session = 'studio-session-1';
  const lease = (gate = { open: true }, ttlMs = 1500, s = session) => call('/v1/lease', { session: s, seq: ++seq, ttlMs, gate, instanceId: sup.instance.id });
  const register = (s = session) => call('/v1/registered', { instanceId: sup.instance.id, session: s });
  return { sup, os, call, lease, register, launched, session };
}
const launch = (t, id = 'a'.repeat(24)) => t.call('/v1/launch', { launchId: id, kind: 'probe' });

test('B-1 — aucun lancement sans inscription vérifiée, sans bail ou avec la porte fermée ; identifiant de lancement et type connus exigés ; deux navigateurs au plus', async () => {
  const t = await setup();
  const hello = await t.call('/v1/hello'); assert.equal(hello.service, 'browser-sandbox'); assert.equal(hello.instanceId, t.sup.instance.id);
  await assert.rejects(launch(t), (e) => e.code === 'gate_closed', 'avant l\'inscription');
  await assert.rejects(t.lease(), (e) => e.code === 'not_registered');
  await assert.rejects(t.call('/v1/registered', { instanceId: 'autre', session: t.session }), (e) => e.code === 'wrong_instance');
  await t.register();
  await assert.rejects(launch(t), (e) => e.code === 'gate_closed', 'inscrit mais sans bail');
  await t.lease({ open: false, reasons: ['x'] }); // porte fermée : ferme le périmètre et refuse
  await assert.rejects(launch(t), (e) => e.code === 'gate_closed');
  await t.call('/v1/resume', { confirm: true, session: t.session });
  await t.lease({ open: true });
  await assert.rejects(t.call('/v1/launch', { launchId: 'court', kind: 'probe' }), (e) => e.code === 'bad_launch_id');
  await assert.rejects(t.call('/v1/launch', { launchId: 'b'.repeat(24), kind: 'inconnu' }), (e) => e.code === 'unknown_kind');
  const a = await launch(t, 'a'.repeat(24)), b = await launch(t, 'b'.repeat(24));
  assert.equal(a.launchId, 'a'.repeat(24)); assert.ok(b.pid > a.pid - 1);
  await assert.rejects(launch(t, 'c'.repeat(24)), (e) => e.code === 'too_many_browsers');
  assert.equal(t.sup.children().length, 2);
});
test('le plafond compte les lancements en attente et l’arrêt attend leur terminaison', async (t) => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let launching = 0;
  const fixture = await setup({ beforeLaunch: async () => {
    if (++launching === 2) started.resolve();
    await release.promise;
  } });
  t.after(() => release.resolve());
  await fixture.register();
  await fixture.lease({ open: true }, 15000);
  const a = assert.rejects(launch(fixture, 'a'.repeat(24)), { code: 'gate_closed' });
  const b = assert.rejects(launch(fixture, 'b'.repeat(24)), { code: 'gate_closed' });
  try {
    await started.promise;
    await assert.rejects(launch(fixture, 'c'.repeat(24)), { code: 'too_many_browsers' });
    const stopping = fixture.call('/v1/kill');
    await until(() => fixture.sup.view().halted, 'arrêt en cours');
    release.resolve();
    const { report } = await stopping;
    assert.equal(report.terminated.length, 2);
    assert.deepEqual(report.residual, []);
  } finally {
    release.resolve();
    await Promise.all([a, b]);
  }
});

test('B-2 — perte du bail : TOUT le périmètre est terminé (espace de noms PID prouvé), y compris un processus inconnu du superviseur, sauf le superviseur lui-même ; arrêt persistant tant que la reprise n\'est pas confirmée', async () => {
  const os = fakeOs(); os.add(1, { name: 'init' }); os.add(50, { name: 'supervisor' });
  const t = await setup({ os, listAll: () => os.pids().filter((p) => p !== 50) });
  await t.register(); await t.lease({ open: true }, 1000); await t.call('/v1/resume', { confirm: true, session: t.session }).catch(() => {}); await t.lease({ open: true }, 1000);
  const a = await launch(t); os.add(8800, { name: 'chromium-renderer' }); // un processus que le superviseur n’a pas lancé lui-même
  assert.ok(os.alive(a.pid) && os.alive(8800));
  await until(() => !os.alive(a.pid) && !os.alive(8800), 'périmètre terminé à l\'expiration du bail', 4000);
  assert.ok(os.alive(1), 'jamais le processus 1'); assert.ok(os.alive(50), 'jamais le superviseur');
  assert.equal(t.sup.view().halted, true); assert.match(t.sup.view().haltReason, /bail/);
  await assert.rejects(launch(t, 'd'.repeat(24)), (e) => e.code === 'gate_closed', 'plus aucun lancement après la perte du bail');
  await assert.rejects(t.call('/v1/resume', {}), (e) => e.code === 'confirmation_required');
  assert.equal(t.sup.view().lastKill.scope, 'pid_1');
});
test('B-3 — SANS preuve d\'espace de noms PID : seuls les enfants identifiés (numéro + heure de départ + nom) sont visés ; un numéro réutilisé et un voisin ne sont jamais touchés', async () => {
  const os = fakeOs();
  const t = await setup({ os, proof: { init: false, reason: 'namespace_unverifiable', scope: null } });
  await t.register(); await t.lease({ open: true }, 1000); await t.call('/v1/resume', { confirm: true, session: t.session }).catch(() => {}); await t.lease({ open: true }, 1000);
  const a = await launch(t, 'a'.repeat(24)), b = await launch(t, 'b'.repeat(24));
  os.add(9999, { name: 'voisin' });                                  // voisin : jamais touché
  os.procs.delete(b.pid); os.add(b.pid, { name: 'autre-programme' }); // numéro réutilisé par un autre programme : jamais touché
  const report = (await t.call('/v1/kill', { reason: 'essai' })).report;
  assert.ok(os.signals.some(([p]) => p === a.pid), 'l enfant identifié a reçu un signal');
  assert.ok(!os.signals.some(([p]) => p === 9999 || p === b.pid), 'aucun signal vers le voisin ni vers le numéro réutilisé');
  assert.ok(!os.alive(a.pid), 'l\'enfant identifié est terminé');
  assert.ok(os.alive(9999), 'voisin intact'); assert.ok(os.alive(b.pid), 'numéro réutilisé intact');
  assert.ok(report.refused.some((r) => r.pid === b.pid && r.why === 'identity_changed'));
  assert.equal(report.proof, 'namespace_unverifiable'); assert.equal(report.scope, 'tracked_children');
});
test('B-4 — refus sans preuve et sans aucun enfant identifié : aucun signal, refus signalé', async () => {
  const os = fakeOs(); os.add(777, { name: 'quelquun' });
  const t = await setup({ os, proof: { init: false, reason: 'not_pid_1_nor_child_of_1', scope: null } });
  await t.register();
  const report = (await t.call('/v1/kill', { reason: 'essai' })).report;
  assert.deepEqual(os.signals, []); assert.ok(os.alive(777)); assert.ok(report.refused.length >= 1); assert.match(report.refused[0].why, /non prouvé/);
});
test('B-5 — un processus qui ignore l\'arrêt poli est forcé APRÈS relecture de son identité ; s\'il survit, il est déclaré résiduel (jamais « tout va bien »)', async () => {
  const os = fakeOs(); os.add(1, { name: 'init' });
  const t = await setup({ os, listAll: () => os.pids().filter((p) => p !== 1) });
  await t.register(); await t.lease({ open: true }, 1000); await t.call('/v1/resume', { confirm: true, session: t.session }).catch(() => {}); await t.lease({ open: true }, 1000);
  os.add(8801, { name: 'obstiné', ignoreTerm: true });
  const report = (await t.call('/v1/kill', { reason: 'essai' })).report;
  assert.deepEqual(os.signals.filter(([p]) => p === 8801).map(([, l]) => l), ['TERM', 'KILL']);
  assert.deepEqual(report.terminated, [8801]); assert.deepEqual(report.residual, []);
  // un processus qui survit même au signal fort est déclaré résiduel
  const os2 = fakeOs(); os2.add(2, { name: 'rebelle' });
  const t2 = await setup({ os: { ...os2, signal: (p, l) => { os2.signals.push([p, l]); } }, listAll: () => os2.pids() });
  await t2.register();
  const r2 = (await t2.call('/v1/kill', { reason: 'essai' })).report; assert.deepEqual(r2.residual, [2]); assert.deepEqual(r2.terminated, []);
});
test('B-6 — nouvelle session du Studio : le périmètre est terminé et le superviseur reste arrêté (le Studio relancé ne rouvre rien seul)', async () => {
  const os = fakeOs(); os.add(1, { name: 'init' });
  const t = await setup({ os, listAll: () => os.pids().filter((p) => p !== 1) });
  await t.register(); await t.lease({ open: true }, 1500); await t.call('/v1/resume', { confirm: true, session: t.session }).catch(() => {}); await t.lease({ open: true }, 1500);
  const a = await launch(t); assert.ok(os.alive(a.pid));
  await t.register('studio-session-2'); // un Studio relancé s’inscrit avec une autre session
  assert.ok(!os.alive(a.pid), 'le navigateur de l\'ancienne session est terminé'); assert.equal(t.sup.view().halted, true);
  const lease2 = await t.call('/v1/lease', { session: 'studio-session-2', seq: 1, ttlMs: 1500, gate: { open: true }, instanceId: t.sup.instance.id });
  assert.equal(lease2.halted, true, 'toujours arrêté malgré un bail « porte ouverte »');
  await assert.rejects(launch(t, 'e'.repeat(24)), (e) => e.code === 'gate_closed');
  await t.call('/v1/resume', { confirm: true, session: 'studio-session-2' });
  await t.call('/v1/lease', { session: 'studio-session-2', seq: 2, ttlMs: 1500, gate: { open: true }, instanceId: t.sup.instance.id });
  await launch(t, 'e'.repeat(24));
});
