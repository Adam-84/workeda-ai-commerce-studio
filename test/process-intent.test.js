// Phase 14.3 — C1 : propriété démontrée d'un processus lancé. Intention durable AVANT le lancement, balise unique, preuves du noyau (espace de noms PID, cgroup, utilisateur, fenêtre
// de temps), plantage simulé à CHAQUE étape du lancement, services distants jamais confondus avec un processus local. Faux système d'exploitation : aucun vrai processus ici
// (les vrais processus Linux sont éprouvés dans le laboratoire Docker : tools/network-lab.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProcessRegistry } from '../src/process-registry.js';
import { LAUNCH_ARG, LAUNCH_ENV, isNamespaceInit, proveLaunch, startMsOf } from '../src/process-identity.js';
import { EventEmitter } from 'node:events';
import { runClaude } from '../src/claude-reply.js';

const FAST = { graceMs: 30, forceMs: 30, pollMs: 5 };
const cleanups = [];
test.after(() => { for (const fn of cleanups.reverse()) try { fn(); } catch { /* sans conséquence */ } });
const scratch = () => { const d = mkdtempSync(join(tmpdir(), 'p143-')); cleanups.push(() => rmSync(d, { recursive: true, force: true })); return d; };
const entriesOnDisk = (dir) => readdirSync(dir).filter((f) => f.endsWith('.json'));

const PERIMETER = { supported: true, pidns: 'pid:[4026531836]', cgroup: '0::/docker/abc', uid: '1000' };
function fakeOs() {
  const procs = new Map(), proofs = new Map(), env = new Map(), signals = [];
  let clock = 1_000_000;
  const add = (pid, { ppid = 1, name = 'chromium', start = clock += 10, cmdline = [name], pidns = PERIMETER.pidns, cgroup = PERIMETER.cgroup, uid = PERIMETER.uid, launchEnv = null } = {}) => {
    procs.set(pid, { ppid, name, start: String(start) }); proofs.set(pid, { supported: true, pidns, cgroup, uid, cmdline }); if (launchEnv) env.set(pid, launchEnv); return pid;
  };
  return {
    procs, signals, add, now: () => clock,
    table: async () => ({ ok: true, table: new Map(procs) }),
    signal: (pid) => { signals.push(pid); procs.delete(pid); }, alive: (pid) => procs.has(pid),
    kernel: (supported = true) => ({ supported, proofs: (pid) => proofs.get(pid) ?? { supported, pidns: null, cgroup: null, uid: null, cmdline: null }, envHas: (pid, id) => env.get(pid) === id, startMs: (t) => Number(t), own: () => ({ ...PERIMETER, supported }) })
  };
}
const registry = (os, dir, { studio, supported = true, extra = {} } = {}) => {
  if (!os.procs.has(studio.pid)) os.add(studio.pid, { name: 'node', start: studio.start, cmdline: ['node'] });
  return createProcessRegistry({ dir, table: os.table, alive: os.alive, signal: os.signal, identity: studio, boot: 'boot-1', refreshMs: 0, stop: FAST, kernel: os.kernel(supported), now: () => new Date(os.now()), ...extra });
};
const crashed = (os, dir, opts = {}) => createProcessRegistry({ dir, table: os.table, alive: os.alive, signal: os.signal, identity: { pid: 9000, start: 'studio-a' }, boot: 'boot-1', refreshMs: 0, stop: FAST, kernel: os.kernel(opts.supported ?? true), now: () => new Date(os.now()) });
const survivor = { pid: 9100, start: 'studio-b' };

// ---- l'intention : écrite AVANT, relue, avec balise unique ------------------------------------------------------------------------------------------------------
test('C1-1 — intend() écrit durablement une intention (balise unique, périmètre du Studio) AVANT tout processus ; elle ne contient aucun secret', async () => {
  const os = fakeOs(), dir = scratch(); const reg = crashed(os, dir); await reg.ready;
  const a = reg.intend({ kind: 'chromium', mode: 'isolated' }), b = reg.intend({ kind: 'chromium', mode: 'pooled' });
  assert.equal(a.ok, true); assert.notEqual(a.launchId, b.launchId); assert.match(a.launchId, /^[0-9a-f]{24}$/);
  assert.equal(a.arg, `${LAUNCH_ARG}${a.launchId}`); assert.deepEqual(a.env, { [LAUNCH_ENV]: a.launchId });
  const files = entriesOnDisk(dir); assert.equal(files.length, 2);
  const entry = JSON.parse(readFileSync(join(dir, files.find((f) => f.includes(a.launchId))), 'utf8'));
  assert.equal(entry.state, 'intent'); assert.equal(entry.root.pid, null); assert.equal(entry.intent.launchId, a.launchId);
  assert.deepEqual(entry.intent.perimeter, { pidns: PERIMETER.pidns, cgroup: PERIMETER.cgroup, supported: true }); assert.equal(entry.intent.uid, PERIMETER.uid);
  assert.match(entry.checksum, /^[a-f0-9]{64}$/);
  assert.equal(reg.status().intents, 2);
});
test('C1-2 — si l\'intention ne peut pas être écrite, intend() REFUSE (le lancement ne doit pas avoir lieu) et signale l\'échec', async () => {
  const os = fakeOs(), dir = scratch(); const reg = crashed(os, dir); await reg.ready;
  rmSync(dir, { recursive: true, force: true }); writeFileSync(dir, 'je suis un fichier, pas un dossier');
  const r = reg.intend({ kind: 'chromium' });
  assert.equal(r.ok, false); assert.match(r.reason, /intention de lancement non écrite|relecture/);
  assert.ok(reg.status().writeErrors >= 1, 'l’échec d’écriture est compté et visible');
});
test('C1-3 — l\'intention est soldée quand le numéro de processus est écrit (jamais avant), ou retirée si le lancement échoue avant tout processus', async () => {
  const os = fakeOs(), dir = scratch(); const reg = registry(os, dir, { studio: survivor }); await reg.ready;
  const i = reg.intend({ kind: 'chromium' }); os.add(7001, { name: 'chromium', cmdline: ['chromium', i.arg], launchEnv: i.launchId });
  assert.equal(entriesOnDisk(dir).length, 1);
  await reg.attach({ id: 'chromium-7001', pid: 7001, mode: 'isolated', launchId: i.launchId });
  const after = entriesOnDisk(dir); assert.equal(after.length, 1, 'l\'entrée « intention » a laissé place à l\'entrée du processus');
  assert.equal(JSON.parse(readFileSync(join(dir, after[0]), 'utf8')).root.pid, 7001);
  assert.equal(reg.status().intents, 0);
  const j = reg.intend({ kind: 'chromium' }); assert.equal(entriesOnDisk(dir).length, 2);
  reg.abandonIntent(j.launchId); assert.equal(entriesOnDisk(dir).length, 1);
});

// ---- plantage à chaque étape du lancement -------------------------------------------------------------------------------------------------------------------------
test('C1-4 — plantage AVANT la création du processus : rien n\'est lancé, rien n\'est terminé, l\'intention est libérée', async () => {
  const os = fakeOs(), dir = scratch(); const a = crashed(os, dir); await a.ready; a.intend({ kind: 'chromium' });
  const b = registry(os, dir, { studio: survivor }); const report = await b.recover();
  assert.deepEqual(os.signals, []); assert.equal(entriesOnDisk(dir).length, 0); assert.deepEqual(report.unidentified, []); assert.equal(report.complete, true);
});
test('C1-5 — plantage APRÈS la création du processus mais AVANT l\'inscription de son numéro : il est retrouvé par sa balise ET prouvé (utilisateur, espace de noms PID, cgroup, fenêtre) puis terminé', async () => {
  const os = fakeOs(), dir = scratch(); const a = crashed(os, dir); await a.ready; const i = a.intend({ kind: 'chromium' });
  os.add(7001, { name: 'chromium', cmdline: ['chromium', '--headless', i.arg], start: os.now() + 500 });
  os.add(7002, { ppid: 7001, name: 'chromium-renderer', start: os.now() + 600 });              // enfant du processus prouvé : lui appartient aussi
  os.add(7100, { name: 'chromium', cmdline: ['chromium', '--headless'], start: os.now() + 500 }); // voisin sans balise : jamais touché
  const b = registry(os, dir, { studio: survivor }); const report = await b.recover();
  assert.deepEqual(os.signals.sort(), [7001, 7002]); assert.ok(os.procs.has(7100), 'le voisin sans balise est intact'); assert.ok(report.terminated >= 2);
  assert.equal(entriesOnDisk(dir).length, 0);
});
test('C1-6 — une balise SEULE ne prouve rien : chaque critère manquant (fenêtre, utilisateur, espace de noms PID, cgroup) laisse le processus intact et « non identifié »', async () => {
  const cases = [
    ['fenêtre de temps', { start: 1 }],
    ['utilisateur', { uid: '0' }],
    ['espace de noms PID', { pidns: 'pid:[4026539999]' }],
    ['cgroup', { cgroup: '0::/autre' }]
  ];
  for (const [label, deviation] of cases) {
    const os = fakeOs(), dir = scratch(); const a = crashed(os, dir); await a.ready; const i = a.intend({ kind: 'chromium' });
    os.add(7001, { name: 'chromium', cmdline: ['chromium', i.arg], start: os.now() + 500, ...deviation });
    const b = registry(os, dir, { studio: survivor }); const report = await b.recover();
    assert.deepEqual(os.signals, [], `${label} : aucun signal`); assert.ok(os.procs.has(7001));
    assert.equal(report.unidentified.length, 1, `${label} : signalé « non identifié »`); assert.match(report.unidentified[0].reason, /propriété non prouvée/);
    assert.equal(entriesOnDisk(dir).length, 1, `${label} : l'entrée est conservée tant que le doute subsiste`);
  }
});
test('C1-7 — une balise copiée par un autre processus avec un autre identifiant de lancement n\'est jamais prise pour la bonne', async () => {
  const os = fakeOs(), dir = scratch(); const a = crashed(os, dir); await a.ready; a.intend({ kind: 'chromium' });
  os.add(7001, { name: 'chromium', cmdline: ['chromium', `${LAUNCH_ARG}${'a'.repeat(24)}`], start: os.now() + 500 });
  const report = await registry(os, dir, { studio: survivor }).recover();
  assert.deepEqual(os.signals, []); assert.deepEqual(report.unidentified, []);
});
test('C1-8 — plantage APRÈS l\'inscription du numéro : récupération normale (numéro + heure de départ + nom), sans reste d\'intention', async () => {
  const os = fakeOs(), dir = scratch(); const a = crashed(os, dir); await a.ready; const i = a.intend({ kind: 'chromium' });
  os.add(7001, { name: 'chromium', cmdline: ['chromium', i.arg], launchEnv: i.launchId });
  await a.attach({ id: 'chromium-7001', pid: 7001, mode: 'isolated', launchId: i.launchId });
  const report = await registry(os, dir, { studio: survivor }).recover();
  assert.deepEqual(os.signals, [7001]); assert.equal(entriesOnDisk(dir).length, 0); assert.ok(report.terminated >= 1);
});
test('C1-9 — hors Linux aucune preuve n\'existe : le lancement interrompu est signalé « non identifié » UNE fois, jamais terminé, puis libéré (pas de répétition à chaque démarrage)', async () => {
  const os = fakeOs(), dir = scratch(); const a = crashed(os, dir, { supported: false }); await a.ready; const i = a.intend({ kind: 'chromium' });
  os.add(7001, { name: 'chromium', cmdline: ['chromium', i.arg], start: os.now() + 500 });
  const report = await registry(os, dir, { studio: survivor, supported: false }).recover();
  assert.deepEqual(os.signals, []); assert.ok(os.procs.has(7001)); assert.equal(report.unidentified.length, 1); assert.match(report.unidentified[0].reason, /Linux requis/);
  assert.equal(entriesOnDisk(dir).length, 0);
});
test('C1-10 — la règle permanente : un processus dont la propriété n\'est pas démontrée n\'est jamais terminé, même si la table des processus est indisponible', async () => {
  const os = fakeOs(), dir = scratch(); const a = crashed(os, dir); await a.ready; const i = a.intend({ kind: 'chromium' });
  os.add(7001, { name: 'chromium', cmdline: ['chromium', i.arg], start: os.now() + 500 });
  const broken = { ...os, table: async () => ({ ok: false, error: 'table indisponible' }) };
  const report = await registry(broken, dir, { studio: survivor }).recover();
  assert.deepEqual(os.signals, [], 'aucun signal sans preuve');
  assert.ok(os.procs.has(7001), 'le processus reste vivant');
  assert.ok(report.unidentified.length >= 1, 'le doute est signalé au propriétaire');
  assert.equal(entriesOnDisk(dir).length, 1, 'l’entrée est conservée tant que le doute subsiste');
});

// ---- services distants ------------------------------------------------------------------------------------------------------------------------------------------
test('C1-11 — un service d\'un AUTRE conteneur est inscrit sans numéro local : la récupération le libère sans jamais viser un processus de cette machine, même si son numéro est celui d\'un voisin local', async () => {
  const os = fakeOs(), dir = scratch(); const a = crashed(os, dir); await a.ready;
  os.add(4242, { name: 'important-local-process', cmdline: ['important'], start: os.now() });
  const bad = await a.enrollRemote({ id: 'egress-proxy', kind: 'proxy', identity: { instanceId: 'zz', pid: 4242 } }); assert.equal(bad.ok, false);
  const ok = await a.enrollRemote({ id: 'egress-proxy', kind: 'proxy', identity: { instanceId: 'a'.repeat(24), pid: 4242, startedAt: 'x', perimeter: { pidns: 'pid:[1]', cgroup: '0::/docker/proxy' }, service: 'egress-proxy' } });
  assert.equal(ok.ok, true);
  const entry = JSON.parse(readFileSync(join(dir, entriesOnDisk(dir)[0]), 'utf8')); assert.equal(entry.root.pid, null); assert.equal(entry.remote.pid, 4242);
  const report = await registry(os, dir, { studio: survivor }).recover();
  assert.deepEqual(os.signals, [], 'le processus local 4242 n\'est pas touché'); assert.ok(os.procs.has(4242));
  assert.equal(report.remoteReleased.length, 1); assert.equal(entriesOnDisk(dir).length, 0);
});

// ---- preuves unitaires -------------------------------------------------------------------------------------------------------------------------------------------
test('C1-12 — proveLaunch : tous les critères sont indépendants ; startMsOf et isNamespaceInit refusent ce qu\'ils ne peuvent pas prouver', () => {
  const intent = { launchId: 'b'.repeat(24), intentAt: 10_000, uid: '1000', perimeter: { pidns: 'ns1', cgroup: 'cg1' } };
  const good = { supported: true, pidns: 'ns1', cgroup: 'cg1', uid: '1000', cmdline: ['x', `${LAUNCH_ARG}${intent.launchId}`] };
  const run = (over = {}, cand = { pid: 5, startMs: 10_500 }, envHas = () => false) => proveLaunch(intent, cand, { proofs: () => ({ ...good, ...over }), envHas });
  assert.equal(run().owned, true);
  assert.deepEqual(run({ cmdline: ['x'] }).failed, ['beacon']);
  assert.equal(run({ cmdline: ['x'] }, undefined, () => true).owned, true, 'balise par l\'environnement');
  assert.deepEqual(run({}, { pid: 5, startMs: 10 ** 9 }).failed, ['window']);
  assert.deepEqual(run({}, { pid: 5, startMs: null }).failed, ['window']);
  assert.deepEqual(run({ uid: null }).failed, ['uid']); assert.deepEqual(run({ pidns: null }).failed, ['pid_namespace']); assert.deepEqual(run({ cgroup: null }).failed, ['cgroup']);
  assert.deepEqual(run({ supported: false }).failed, ['unsupported_platform']);
  assert.deepEqual(proveLaunch({ launchId: 'court' }, { pid: 1 }).failed, ['intent_invalid']);
  assert.equal(startMsOf('abc'), null); assert.equal(startMsOf('100', { read: () => '10.00 5.00' , now: () => 100_000, hz: 100 }), 100_000 - 10_000 + 1_000);
  assert.equal(isNamespaceInit({ platform: 'win32' }).init, false);
  assert.equal(isNamespaceInit({ platform: 'linux', pid: 77, ppid: 50 }).reason, 'not_pid_1_nor_child_of_1');
  const link = (map) => (p) => { if (!(p in map)) throw new Error('absent'); return map[p]; };
  assert.equal(isNamespaceInit({ platform: 'linux', pid: 1, ppid: 0, link: link({ '/proc/self/ns/pid': 'pid:[1]', '/proc/1/ns/pid': 'pid:[1]' }), read: () => '1 (init) S' }).scope, 'pid_1');
  assert.equal(isNamespaceInit({ platform: 'linux', pid: 7, ppid: 1, link: link({ '/proc/self/ns/pid': 'pid:[1]', '/proc/1/ns/pid': 'pid:[1]' }), read: () => '1 (tini) S' }).scope, 'child_of_pid_1');
  assert.equal(isNamespaceInit({ platform: 'linux', pid: 7, ppid: 1, link: link({ '/proc/self/ns/pid': 'pid:[1]', '/proc/1/ns/pid': 'pid:[2]' }), read: () => '1 (init) S' }).reason, 'namespace_unverifiable', '/proc de l\'hôte : refus');
  assert.equal(isNamespaceInit({ platform: 'linux', pid: 1, ppid: 0, link: link({}), read: () => '1' }).init, false);
});

// ---- crochets de lancement : agent (claude-reply) et Chromium (browser-engine) --------------------------------------------------------------------------
test('C1-13 — claude-reply : l\'intention est demandée AVANT le lancement et la balise passe par l\'environnement ; refus = aucun lancement ; échec de lancement = intention abandonnée', async () => {
  const calls = { spawn: 0, abandon: 0, env: null, onProcess: null };
  const child = () => { const c = new EventEmitter(); c.pid = 4321; c.stdout = new EventEmitter(); c.stdout.setEncoding = () => {}; c.stderr = new EventEmitter(); c.stdin = { write() {}, end() {} }; c.kill = () => {}; return c; };
  const spawn = (_cmd, _args, options) => { calls.spawn += 1; calls.env = options.env; return child(); };
  await assert.rejects(runClaude({ model: 'm', system: 's', prompt: 'p', spawn, beforeSpawn: () => ({ ok: false, reason: 'disque plein' }) }), /lancement refusé : disque plein/);
  assert.equal(calls.spawn, 0, 'aucun processus sans intention');
  await assert.rejects(runClaude({ model: 'm', system: 's', prompt: 'p', spawn, beforeSpawn: () => { throw new Error('exception'); } }), /exception|lancement/);
  assert.equal(calls.spawn, 0);
  await assert.rejects(runClaude({ model: 'm', system: 's', prompt: 'p', spawn: () => { throw new Error('ENOENT'); }, beforeSpawn: () => ({ ok: true, launchId: 'c'.repeat(24), env: { [LAUNCH_ENV]: 'c'.repeat(24) }, abandon: () => { calls.abandon += 1; } }) }));
  assert.equal(calls.abandon, 1, 'intention abandonnée si rien n\'a été créé');
  const p = runClaude({ model: 'm', system: 's', prompt: 'p', spawn, timeoutMs: 50, beforeSpawn: () => ({ ok: true, launchId: 'd'.repeat(24), env: { [LAUNCH_ENV]: 'd'.repeat(24) } }), onProcess: (pid, info) => { calls.onProcess = [pid, info.launchId]; } });
  await assert.rejects(p);
  assert.equal(calls.env[LAUNCH_ENV], 'd'.repeat(24)); assert.deepEqual(calls.onProcess, [4321, 'd'.repeat(24)]);
});

// ---- nom de programme qui change après le lancement (découvert par le laboratoire Docker, C1 réel) --------------------------------------------------------
// Node renomme le fil principal « node » → « MainThread » peu après le démarrage : le nom relevé juste après le lancement ne correspond plus au nom lu à la récupération. Le numéro et l'heure de
// départ désignent le MÊME processus ; le nom seul ne doit pas faire abandonner un processus réellement lancé par Archipel — mais seulement si une SECONDE preuve indépendante existe (la balise).
async function renamedCase({ withLaunchId, beaconInCmdline, sameStart = true }) {
  const os = fakeOs(), dir = scratch(); const reg = crashed(os, dir); await reg.ready;
  const intent = reg.intend({ kind: 'chromium', mode: 'isolated' });
  const pid = os.add(5001, { name: 'node', cmdline: ['node', '-e', 'x', '--', intent.arg] });
  await reg.attach({ id: 'chromium-5001', pid, mode: 'isolated', ...(withLaunchId ? { launchId: intent.launchId } : {}) });
  if (!withLaunchId) reg.abandonIntent(intent.launchId);   // sans balise enregistrée sur l'entrée : l'intention ne doit pas servir de seconde preuve ici
  const p = os.procs.get(pid); p.name = 'mainthread';
  if (!sameStart) p.start = String(Number(p.start) + 7);
  if (!beaconInCmdline) { os.add(pid, { name: 'mainthread', start: Number(p.start), cmdline: ['node', '-e', 'x'] }); }
  const report = await registry(os, dir, { studio: survivor }).recover();
  return { os, report, pid };
}
test('C1-15 — nom changé (node → MainThread), MÊME heure de départ, balise présente dans la ligne de commande : processus reconnu comme le nôtre et terminé (plus de processus orphelin après plantage)', async () => {
  const { os, report, pid } = await renamedCase({ withLaunchId: true, beaconInCmdline: true });
  assert.deepEqual(os.signals, [pid]); assert.equal(report.terminated, 1); assert.equal(report.interrupted[0].outcome, 'terminated');
});
test('C1-16 — nom changé SANS seconde preuve (aucune balise enregistrée, ou balise absente de la ligne de commande) : REFUS de terminer, comme avant', async () => {
  for (const opts of [{ withLaunchId: false, beaconInCmdline: true }, { withLaunchId: true, beaconInCmdline: false }]) {
    const { os, report } = await renamedCase(opts);
    assert.deepEqual(os.signals, [], JSON.stringify(opts)); assert.equal(report.terminated, 0); assert.equal(report.interrupted[0].outcome, 'pid_reused');
  }
});
test('C1-17 — heure de départ DIFFÉRENTE : même avec la balise et un nom changé, c\'est un autre processus (numéro réattribué) : jamais terminé', async () => {
  const { os, report } = await renamedCase({ withLaunchId: true, beaconInCmdline: true, sameStart: false });
  assert.deepEqual(os.signals, []); assert.equal(report.terminated, 0); assert.equal(report.interrupted[0].outcome, 'pid_reused');
});
