// Phase 14.3 bis — verrous DIRECTS, couche par couche, de l'attestation de sécurité : superviseur (lancement, inscription durable, preuve), proxy (lecture de preuve par défi, autorisations liées au
// navigateur, révocation), client du Studio, registre (inscription du navigateur distant), moteur (refus sans inscription) et règles de pare-feu des deux nouveaux flux.
// Chaque test est indépendant des autres couches : les tests de mutation (voir docs/RAPPORT-PHASE-14-3-BIS.md) exigent qu'aucune protection ne puisse disparaître sans qu'un test échoue.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { readFileSync, mkdtempSync, rmSync, writeFileSync, readdirSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { controlRequest } from '../src/control-channel.js';
import { createEgressService } from '../src/egress-service.js';
import { createSandboxSupervisor } from '../src/sandbox-supervisor.js';
import { createSandboxClient } from '../src/sandbox-client.js';
import { createSupervisedLauncher } from '../src/supervised-launcher.js';
import { createProcessRegistry } from '../src/process-registry.js';
import { createBrowserManager } from '../src/browser-engine.js';
import { renderRules } from '../deploy/egress/render-rules.mjs';

const S_SB = 'Zk3-vN8qLw5_TpR2xYb7mHc4dJgAe9UsF6oQi1Vn', S_AT = 'Qm7_Xr2-Lp9vTn4Bc8Wd5Hj3Fg6Ae1UsZo0Ni7Yk', S_EG = 'k7Qp-2xV9mLr_TnB4wZc8yHd5JfAe3GsU1oN6iXb';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, label, ms = 5000) => { const end = Date.now() + ms; while (!(await cond())) { if (Date.now() > end) throw new Error(`délai dépassé : ${label}`); await sleep(15); } };
const cleanup = [];
test.afterEach(async () => { while (cleanup.length) { try { await cleanup.pop()(); } catch { /* déjà fermé */ } } });
const tmpDir = () => { const d = mkdtempSync(join(tmpdir(), 'archipel-att-')); cleanup.push(() => rmSync(d, { recursive: true, force: true })); return d; };
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const HEX = (c) => c.repeat(24);

// ---- superviseur ------------------------------------------------------------------------------------------------------------------------------------------------------
function fakeOs() {
  const procs = new Map(); let clock = 5000, next = 8000;
  return { procs, spawn: () => { const pid = ++next; procs.set(pid, { ppid: 1, name: 'chromium', start: String(++clock) }); return pid; }, table: async () => ({ ok: true, table: new Map([...procs].map(([pid, p]) => [pid, { ...p }])) }), signal: (pid) => procs.delete(pid), alive: (pid) => procs.has(pid), pids: () => [...procs.keys()] };
}
async function supervisor({ os = fakeOs(), registerMs = 15_000, proof = { init: true, scope: 'pid_1', reason: null } } = {}) {
  const attestPort = await freePort();
  const sup = createSandboxSupervisor({
    secret: S_SB, controlBind: { host: '127.0.0.1', port: 0 }, attestation: { secret: S_AT, bind: { host: '127.0.0.1', port: attestPort } }, registerMs, prove: () => proof, table: os.table, signal: os.signal, alive: os.alive, listPids: os.pids, graceMs: 50, forceMs: 50,
    launchers: { chromium: async ({ launchId }) => { const pid = os.spawn(); return { pid, once() {}, stop: async () => { os.procs.delete(pid); }, endpoint: `ws://10.0.0.1:1/${launchId}` }; } }
  });
  const address = await sup.start(); cleanup.push(() => sup.stop());
  const call = (path, body = {}) => controlRequest({ host: '127.0.0.1', port: address.port, secret: S_SB, path, body });
  const attest = (challenge = 'a'.repeat(48)) => controlRequest({ host: '127.0.0.1', port: attestPort, secret: S_AT, path: '/v1/attest', body: { challenge } });
  let seq = 0; const session = 'studio-session-A';
  const lease = (gate = { open: true }) => call('/v1/lease', { session, seq: ++seq, ttlMs: 5000, gate, instanceId: sup.instance.id });
  await call('/v1/registered', { instanceId: sup.instance.id, session });
  return { sup, os, call, attest, lease, session, attestPort };
}

test('AT-1 — superviseur : le point d\'accès du navigateur n\'est livré qu\'APRÈS l\'inscription durable (browser-ready), jamais au lancement', async () => {
  const t = await supervisor(); await t.lease();
  const launched = await t.call('/v1/launch', { launchId: HEX('a'), kind: 'chromium' });
  assert.equal(launched.endpoint, undefined, 'aucun point d\'accès au lancement');
  assert.ok(!JSON.stringify(launched).includes('ws://'));
  const ready = await t.call('/v1/browser-ready', { launchId: HEX('a') });
  assert.match(ready.endpoint, /^ws:\/\/10\.0\.0\.1:1\//);
  await assert.rejects(t.call('/v1/browser-ready', { launchId: HEX('b') }), (e) => e.code === 'unknown_browser');
});

test('AT-2 — superviseur : un navigateur non inscrit n\'est PAS attesté ; inscrit, il l\'est ; la preuve exige le défi, la porte ouverte et le bail', async () => {
  const t = await supervisor(); await t.lease();
  await t.call('/v1/launch', { launchId: HEX('a'), kind: 'chromium' });
  let r = await t.attest(); assert.deepEqual(r.sessions, [], 'lancé mais pas inscrit'); assert.equal(r.valid, true);
  await t.call('/v1/browser-ready', { launchId: HEX('a') });
  r = await t.attest(); assert.deepEqual(r.sessions, [HEX('a')]); assert.equal(r.challenge, 'a'.repeat(48)); assert.equal(r.session, t.session); assert.equal(r.instanceId, t.sup.instance.id);
  await assert.rejects(t.attest('court'), (e) => e.code === 'bad_challenge');
  await assert.rejects(controlRequest({ host: '127.0.0.1', port: t.attestPort, secret: S_SB, path: '/v1/attest', body: { challenge: 'a'.repeat(48) } }), (e) => e.status === 401, 'le secret de contrôle ne lit pas la preuve');
  await assert.rejects(controlRequest({ host: '127.0.0.1', port: t.attestPort, secret: S_AT, path: '/v1/launch', body: {} }), (e) => e.status === 404, 'la lecture de preuve ne sert qu\'à lire la preuve');
});

test('AT-3 — superviseur : preuve invalide (valid:false) sans preuve de périmètre, après un arrêt, ou si le processus a changé d\'identité', async () => {
  const noProof = await supervisor({ proof: { init: false, reason: 'test' } }); await noProof.lease();
  assert.equal((await noProof.attest()).valid, false, 'périmètre non prouvé');
  const t = await supervisor(); await t.lease();
  const l = await t.call('/v1/launch', { launchId: HEX('a'), kind: 'chromium' }); await t.call('/v1/browser-ready', { launchId: HEX('a') });
  t.os.procs.get(l.pid).start = 'AUTRE';          // même numéro, autre heure de départ : ce n'est plus le navigateur inscrit
  assert.deepEqual((await t.attest()).sessions, []);
  t.os.procs.get(l.pid).start = String(l.start);
  assert.deepEqual((await t.attest()).sessions, [HEX('a')], 'identité rétablie : de nouveau attesté');
  t.os.procs.get(l.pid).name = 'autre-programme';  // même numéro, même heure, autre programme : pas le navigateur inscrit non plus
  assert.deepEqual((await t.attest()).sessions, []);
  t.os.procs.get(l.pid).name = 'chromium';
  assert.equal((await t.attest()).why.length, 0, 'preuve valide : aucune condition manquante');
  await t.call('/v1/kill', { reason: 'essai' });
  await assert.rejects(t.call('/v1/browser-ready', { launchId: HEX('a') }), (e) => e.code === 'gate_closed', 'après un arrêt : aucun point d’accès livré');
  assert.ok((await t.attest()).why.includes('arrete'), 'la raison de l’invalidité est donnée');
  assert.equal((await t.attest()).valid, false, 'après un arrêt, plus de preuve valide');
});

test('AT-4 — superviseur : inscription refusée si l\'identité a changé ; navigateur jamais inscrit dans le délai : périmètre terminé', async () => {
  const t = await supervisor({ registerMs: 250 }); await t.lease();
  const l = await t.call('/v1/launch', { launchId: HEX('a'), kind: 'chromium' });
  t.os.procs.get(l.pid).name = 'autre';
  await assert.rejects(t.call('/v1/browser-ready', { launchId: HEX('a') }), (e) => e.code === 'identity_changed');
  await until(() => t.os.procs.size === 0, 'non inscrit dans le délai : terminé', 3000);
});

// ---- service du proxy : lecture de preuve --------------------------------------------------------------------------------------------------------------------------
async function service({ reply = null, extra = {}, init = {} } = {}) {
  const state = { calls: 0, down: false, session: 'studio-session-A', sessions: [], instanceId: HEX('a'), valid: true, ttlMs: 5000, challenges: [], override: reply, ...init };
  const supervisorFn = async (challenge) => {
    state.calls += 1; state.challenges.push(challenge);
    if (state.delayMs) await sleep(state.delayMs);   // réponse lente (le proxy ne l'attend que 650 ms)
    if (state.down) throw Object.assign(new Error('injoignable'), { code: 'ECONNREFUSED' });
    const base = { challenge, instanceId: state.instanceId, session: state.session, valid: state.valid, ttlMs: state.ttlMs, sessions: state.sessions };
    return state.override ? { ...base, ...state.override(base) } : base;
  };
  const stateFile = join(tmpDir(), 'halt.json');
  const svc = createEgressService({
    allowlist: ['example.com'], dnsServers: ['127.0.0.1:9'], secret: S_EG, stateFile, proxyBind: { host: '127.0.0.1', port: 0 }, controlBind: { host: '127.0.0.1', port: 0 },
    resolver: { lookup: async () => [{ address: '93.184.216.34', family: 4 }], cancel() {}, status: () => ({ servers: 1, inflight: 0 }) }, dial: async () => net.connect(1, '127.0.0.1'), supervisor: supervisorFn, ...extra
  });
  const a = await svc.start(); cleanup.push(() => svc.stop());
  const call = (path, body = {}) => controlRequest({ host: '127.0.0.1', port: a.port, secret: S_EG, path, body });
  await call('/v1/registered', { instanceId: svc.instance.id, session: state.session });
  let seq = 0;
  const lease = (open = true, ttlMs = 8000) => call('/v1/lease', { session: state.session, seq: ++seq, ttlMs, gate: open ? { open: true } : { open: false, reasons: ['t'] }, instanceId: svc.instance.id });
  return { svc, state, call, lease };
}
const grantBody = (id) => ({ agent: 'a', missionId: 'm', runId: 'r', sessionId: id });

test('AT-5 — proxy : sans preuve du superviseur la porte reste fermée (supervisor_unverified) ; avec une preuve valide elle s\'ouvre ; aucune autorisation sans navigateur attesté', async () => {
  const t = await service(); await t.lease();
  assert.ok(t.svc.gate().reasons.includes('supervisor_unverified') || t.svc.gate().open === false);
  await assert.rejects(t.call('/v1/grant', grantBody(HEX('b'))), (e) => e.code === 'browser_unverified');
  t.state.sessions = [HEX('b')];
  await until(() => t.svc.gate().open, 'preuve acceptée');
  const g = await t.call('/v1/grant', grantBody(HEX('b'))); assert.ok(g.grant.username);
  await assert.rejects(t.call('/v1/grant', grantBody(HEX('c'))), (e) => e.code === 'browser_unverified', 'un autre navigateur n\'est pas attesté');
  assert.ok(new Set(t.state.challenges).size === t.state.challenges.length && t.state.challenges.every((c) => /^[0-9a-f]{48}$/.test(c)), 'un défi neuf et aléatoire à chaque lecture');
});

test('AT-6 — proxy : preuve fausse = arrêt persistant IMMÉDIAT (mauvais défi, mauvaise session du Studio, autre instance du superviseur, preuve invalide, trop de navigateurs, identifiants mal formés)', async () => {
  const cases = [
    ['défi non repris', () => ({ challenge: 'f'.repeat(48) })], ['session du Studio différente', () => ({ session: 'autre-studio-1' })], ['preuve invalide', () => ({ valid: false })],
    ['plus de deux navigateurs', () => ({ sessions: [HEX('a'), HEX('b'), HEX('c')] })], ['identifiant mal formé', () => ({ sessions: ['pas-un-identifiant'] })], ['durée absente', () => ({ ttlMs: 'x' })]
  ];
  for (const [label, mutate] of cases) {
    const t = await service({ reply: null }); await t.lease(); t.state.sessions = [HEX('b')];
    await until(() => t.svc.gate().open, `preuve valide (${label})`);
    t.state.override = mutate;
    await until(() => t.svc.state().halted, `arrêt persistant : ${label}`, 3000);
    assert.match(t.svc.state().reason, /superviseur/, label);
    assert.equal(t.svc.proxy.status().grants.active, 0, label);
    await t.svc.stop();
  }
  const t = await service(); await t.lease(); t.state.sessions = [HEX('b')];
  await until(() => t.svc.gate().open, 'preuve valide'); t.state.instanceId = HEX('c');
  await until(() => t.svc.state().halted, 'autre instance du superviseur', 3000);
});

test('AT-7 — proxy : superviseur injoignable = la preuve N\'EST PAS renouvelée et expire seule (≤ 1,5 s) → arrêt persistant ; une panne plus courte que la preuve ne coupe pas', async () => {
  const t = await service(); await t.lease(); t.state.sessions = [HEX('b')];
  await until(() => t.svc.gate().open, 'preuve valide');
  t.state.down = true;
  const t0 = Date.now();
  await until(() => t.svc.state().halted, 'arrêt à l\'expiration de la preuve', 4000);
  assert.ok(Date.now() - t0 < 3000, `fermeture en ${Date.now() - t0} ms`);
  assert.match(t.svc.state().reason, /expir/);
  const ok = await service(); await ok.lease(); ok.state.sessions = [HEX('b')];
  await until(() => ok.svc.gate().open, 'preuve valide');
  ok.state.down = true; await sleep(300); ok.state.down = false; await sleep(600);
  assert.equal(ok.svc.state().halted, false, 'une coupure brève ne ferme pas');
});

test('AT-8 — proxy : un navigateur qui sort de la liste attestée perd SES autorisations (révoquées, tunnels coupés) ; les autres restent', async () => {
  const t = await service(); await t.lease(); t.state.sessions = [HEX('a'), HEX('b')];
  await until(() => t.svc.gate().open, 'preuve valide');
  await t.call('/v1/grant', grantBody(HEX('a'))); await t.call('/v1/grant', { ...grantBody(HEX('b')), runId: 'r2' });
  assert.equal(t.svc.proxy.status().grants.active, 2);
  t.state.sessions = [HEX('b')];
  await until(() => t.svc.proxy.status().grants.active === 1, 'autorisation du navigateur disparu révoquée');
  await assert.rejects(t.call('/v1/grant', grantBody(HEX('a'))), (e) => e.code === 'browser_unverified');
  assert.equal(t.svc.state().halted, false);
});

test('AT-9 — proxy : la porte du Studio fermée, un arrêt ou la reprise effacent la preuve ; la reprise ne rouvre rien sans nouvelle preuve', async () => {
  const t = await service(); await t.lease(); t.state.sessions = [HEX('b')];
  await until(() => t.svc.gate().open, 'preuve valide');
  const { haltId } = await t.call('/v1/halt', { reason: 'essai' });
  assert.ok(t.svc.gate().reasons.includes('supervisor_unverified'));
  const before = t.state.calls; await sleep(600); assert.equal(t.state.calls, before, 'aucune lecture de preuve pendant l\'arrêt');
  await t.call('/v1/resume', { confirm: true, haltId, session: t.state.session });
  assert.equal(t.svc.gate().open, false, 'après la reprise : fermé tant que le Studio n\'a pas renvoyé un bail ET que la preuve n\'est pas relue');
  assert.ok(t.svc.gate().reasons.includes('supervisor_unverified'));
});

// ---- client du Studio ---------------------------------------------------------------------------------------------------------------------------------------------
const helloOf = (over = {}) => ({ ok: true, service: 'browser-sandbox', instanceId: HEX('a'), pid: 9, startedAt: 'x', perimeter: { supported: true, pidns: 'pid:[222]', cgroup: '0::/sb' }, containment: { init: true }, halted: false, ...over });
function stubSandbox(over = {}) {
  const calls = [];
  const request = async ({ path, body }) => {
    calls.push({ path, body });
    if (path === '/v1/hello') return over.hello ?? helloOf();
    if (path === '/v1/registered') return over.registered ?? { ok: true };
    if (path === '/v1/lease') return over.lease ? over.lease(body) : { ok: true, halted: false, browsers: 0, maxBrowsers: 2, containment: { init: true } };
    if (path === '/v1/launch') return { ok: true, pid: 77, start: '123', launchId: body.launchId };
    if (path === '/v1/kill') return over.kill ? over.kill() : { ok: true, report: { terminated: [1], residual: [] } };
    if (path === '/v1/resume') return { ok: true };
    return { ok: true };
  };
  const client = createSandboxClient({ host: '127.0.0.1', port: 1, secret: S_SB, request, requireIsolation: over.isolation ?? true, perimeter: { supported: true, pidns: 'pid:[111]', cgroup: '0::/studio' }, leaseEveryMs: 20, leaseTtlMs: 1000, haltRetryMs: 10, haltRetries: 2, registry: over.registry ?? { enrollRemote: async () => ({ ok: true }), noteFailure() {}, clearFailure() {} } });
  if (over.bind !== false) client.bindGate(over.gate ?? (() => ({ open: true, reasons: [] })));
  cleanup.push(() => client.close());
  return { client, calls, leases: () => calls.filter((c) => c.path === '/v1/lease') };
}

test('AT-10 — client du superviseur : identité refusée (même espace PID, isolation non prouvée, ni init ni périmètre, mauvais service, inscription refusée, registre en échec)', async () => {
  const cases = [
    ['espace PID partagé', { hello: helloOf({ perimeter: { supported: true, pidns: 'pid:[111]', cgroup: 'x' } }) }, /espace de noms PID/],
    ['isolation non prouvée', { hello: helloOf({ perimeter: { supported: false } }) }, /isolation/], ['pas init', { hello: helloOf({ containment: { init: false } }) }, /init/],
    ['mauvais service', { hello: helloOf({ service: 'egress-proxy' }) }, /inattendue/], ['inscription refusée', { registered: { ok: false } }, /refusé/],
    ['registre en échec', { registry: { enrollRemote: async () => ({ ok: false, reason: 'disque plein' }), noteFailure() {}, clearFailure() {} } }, /durable/]
  ];
  for (const [label, over, expected] of cases) {
    const t = stubSandbox(over); t.client.open();
    await until(() => t.client.status().link.registrationError, label);
    assert.match(t.client.status().link.registrationError, expected, label);
    assert.equal(t.leases().length, 0, label); assert.equal(t.client.status().usable, false);
    await assert.rejects(t.client.launch({ launchId: HEX('a') }), /refusé/, label);
    t.client.close();
  }
});

test('AT-11 — client du superviseur : bail jamais ouvert sans porte branchée, porte fermée ou arrêt local ; aucun lancement tant que le dernier bail accepté n\'était pas ouvert ; reprise sans rouvrir seule', async () => {
  const unbound = stubSandbox({ bind: false }); unbound.client.open(); await until(() => unbound.leases().length >= 1, 'bail');
  assert.equal(unbound.leases()[0].body.gate.open, false);
  const weird = stubSandbox({ gate: () => ({ reasons: [] }) }); weird.client.open(); await until(() => weird.leases().length >= 1, 'bail'); assert.equal(weird.leases()[0].body.gate.open, false);
  const gate = { open: true };
  const t = stubSandbox({ gate: () => (gate.open ? { open: true, reasons: [] } : { open: false, reasons: ['x'] }), kill: () => { throw Object.assign(new Error('perdu'), { code: 'network' }); } });
  await t.client.whenReady(); assert.equal((await t.client.launch({ launchId: HEX('a') })).pid, 77);
  gate.open = false; await until(() => t.leases().at(-1).body.gate.open === false, 'bail fermé');
  await assert.rejects(t.client.launch({ launchId: HEX('b') }), /refusé/);
  gate.open = true; await t.client.whenReady();
  const h = t.client.halt('essai'); const n = t.leases().length;
  await until(() => t.leases().length >= n + 2, 'baux après arrêt');
  assert.ok(t.leases().slice(n).every((c) => c.body.gate.open === false && c.body.gate.reasons.includes('studio_halted')), 'après l\'arrêt local : aucun bail ouvert, même si l\'ordre distant est perdu');
  assert.equal((await h.confirmed).ok, false);
  await assert.rejects(t.client.launch({ launchId: HEX('c') }), /refusé/);
  await t.client.resume(); await t.client.whenReady(); assert.equal((await t.client.launch({ launchId: HEX('d') })).pid, 77);
});

test('AT-12 — client du superviseur : un superviseur redémarré (not_registered / wrong_instance) est ré-inscrit ; la session du Studio est partagée avec le client du proxy', async () => {
  let first = true;
  const t = stubSandbox({ lease: () => { if (first) { first = false; throw Object.assign(new Error('x'), { code: 'wrong_instance' }); } return { ok: true, halted: false }; } });
  t.client.open(); await until(() => t.calls.filter((c) => c.path === '/v1/hello').length >= 2, 'ré-inscription');
  const shared = createSandboxClient({ host: '127.0.0.1', port: 1, secret: S_SB, session: 'session-partagee-1' }); cleanup.push(() => shared.close());
  assert.equal(shared.session(), 'session-partagee-1');
});

// ---- registre : inscription du navigateur distant ----------------------------------------------------------------------------------------------------------------
test('AT-13 — registre : inscription durable d\'un navigateur distant — exige une intention, écrit PUIS relit l\'identité complète, retire l\'intention, ne vise JAMAIS un processus local à la récupération', async () => {
  const dir = tmpDir(); const reg = createProcessRegistry({ dir, refreshMs: 0, identity: { pid: 9000, start: 'studio-a' } }); // ce Studio « plantera » : son identité n'existera plus
  const bad = await reg.enrollBrowser({ launchId: HEX('a'), instanceId: HEX('b'), pid: 5, start: '1' });
  assert.equal(bad.ok, false); assert.match(bad.reason, /intention/);
  const intent = reg.intend({ kind: 'chromium' }); assert.equal(reg.status().intents, 1);
  for (const incomplete of [{ pid: 0, start: '1' }, { pid: 5, start: '' }, { pid: 5 }]) assert.equal((await reg.enrollBrowser({ launchId: intent.launchId, instanceId: HEX('b'), ...incomplete })).ok, false);
  assert.equal((await reg.enrollBrowser({ launchId: intent.launchId, instanceId: 'pas-hex', pid: 5, start: '1' })).ok, false);
  // une écriture du navigateur qui ne se relit pas à l'identique est refusée ET l'intention est conservée (le navigateur sera refermé par le moteur)
  const dir2 = tmpDir(); const reg2 = createProcessRegistry({ dir: dir2, refreshMs: 0, rename: (from, to) => { if (/browser-[0-9a-f]{24}[.]json$/.test(to)) { writeFileSync(to, '{"v":1,"id":"autre"}'); rmSync(from, { force: true }); } else renameSync(from, to); } });
  const i3 = reg2.intend({ kind: 'chromium' }); assert.equal(i3.ok, true);
  const refused = await reg2.enrollBrowser({ launchId: i3.launchId, instanceId: HEX('b'), pid: 5, start: '1' });
  assert.equal(refused.ok, false); assert.match(refused.reason, /relecture/); assert.equal(reg2.status().intents, 1, 'intention conservée : rien n’est dit « inscrit »');
  const ok = await reg.enrollBrowser({ launchId: intent.launchId, instanceId: HEX('b'), pid: 5, start: '1', mode: 'isolated' });
  assert.equal(ok.ok, true); assert.equal(reg.status().intents, 0, 'intention retirée après écriture ET relecture');
  const file = join(dir, readdirSync(dir).find((f) => f.startsWith(`browser-${intent.launchId}`)));
  const entry = JSON.parse(readFileSync(file, 'utf8')); assert.equal(entry.root.pid, null, 'jamais un numéro local'); assert.equal(entry.remote.pid, 5); assert.equal(entry.remote.launchId, intent.launchId);
  // un Studio suivant LIBÈRE l'entrée, sans jamais signaler un processus local de même numéro
  const signals = []; const next = createProcessRegistry({ dir, refreshMs: 0, identity: { pid: 4242, start: 'autre-studio' }, signal: (pid) => signals.push(pid) });
  const report = await next.recover();
  assert.deepEqual(signals, []); assert.ok(report.remoteReleased.some((r) => r.id === `browser-${intent.launchId}`));
  // la relecture est exigée : une écriture qui ne se relit pas à l'identique est refusée
  const broken = createProcessRegistry({ dir: tmpDir(), refreshMs: 0, rename: (from, to) => { writeFileSync(to, '{"v":1,"id":"autre"}'); rmSync(from, { force: true }); } });
  const i2 = broken.intend({ kind: 'chromium' });
  assert.equal(i2.ok, false, 'l\'intention elle-même ne se relit pas');
});

// ---- moteur : jamais de navigateur sans inscription durable -----------------------------------------------------------------------------------------------------------
function engineWith({ observer, launcher }) { const e = createBrowserManager({ profiles: ['lucas'], launcher, processObserver: observer }); cleanup.push(() => e.close()); return e; }
const fakeServer = (over = {}) => ({ remote: { launchId: HEX('a'), instanceId: HEX('b'), pid: 9, start: '1' }, browser: null, connected: 0, killed: 0, async connect() { this.connected += 1; if (over.connectFails) throw new Error('connexion impossible'); this.browser = { once() {}, newContext: async () => { throw new Error('arrêt du test'); } }; }, async kill() { this.killed += 1; return over.dead !== false; } });
async function launchOnce(engine, id) { const s = engine.request({ profile: 'lucas' }); await until(async () => !['queued', 'starting'].includes((await engine.command({ id: s.id, action: 'status' }).catch(() => ({ state: 'gone' }))).state), 'lancement terminé', 4000); return engine.command({ id: s.id, action: 'status' }).catch(() => ({ state: 'gone' })); }

test('AT-14 — moteur : navigateur distant refusé et fermé si l\'inscription durable échoue, s\'il n\'y a pas d\'intention ou d\'observateur, ou si la connexion échoue ; la porte reste fermée tant que sa mort n\'est pas confirmée', async () => {
  const log = () => ({ failed: [], recovered: [], closed: [], abandoned: [] });
  const make = (l, opened, intend = true) => ({
    intend: () => (intend ? { ok: true, arg: '--archipel-launch=' + HEX('a'), env: {}, launchId: HEX('a'), abandon: () => l.abandoned.push(1) } : { ok: false, reason: 'non' }),
    openedRemote: opened, closedRemote: (id) => l.closed.push(id), failed: (f) => l.failed.push(f.id), recovered: (id) => l.recovered.push(id)
  });
  // 1. registre refuse
  let l = log(), srv = fakeServer();
  let e = engineWith({ observer: make(l, async () => ({ ok: false })), launcher: async () => srv });
  assert.notEqual((await launchOnce(e, 'x')).state, 'active');
  assert.equal(srv.connected, 0, 'jamais de connexion avant l\'inscription durable'); assert.equal(srv.killed, 1);
  assert.equal(l.failed.length, 1); assert.equal(l.recovered.length, 1, 'mort confirmée : la porte se rouvre'); assert.equal(l.abandoned.length, 1);
  // 2. mort non confirmée : la porte RESTE fermée
  l = log(); srv = fakeServer({ dead: false });
  e = engineWith({ observer: make(l, async () => ({ ok: false })), launcher: async () => srv });
  await launchOnce(e, 'x'); assert.equal(l.failed.length, 1); assert.equal(l.recovered.length, 0, 'mort non confirmée : porte fermée'); assert.equal(l.abandoned.length, 0);
  // 2 bis. observateur sans intention durable (pas de méthode intend) : refusé, jamais de connexion
  l = log(); srv = fakeServer();
  e = engineWith({ observer: { openedRemote: async () => ({ ok: true }), closedRemote: (id) => l.closed.push(id), failed: (f) => l.failed.push(f.id), recovered: (id) => l.recovered.push(id) }, launcher: async () => srv });
  await launchOnce(e, 'x'); assert.equal(srv.connected, 0, 'sans intention durable : aucune connexion'); assert.equal(srv.killed, 1);
  // 3. pas d'observateur distant
  l = log(); srv = fakeServer();
  e = engineWith({ observer: { intend: make(l, null).intend, failed: (f) => l.failed.push(f.id), recovered: (id) => l.recovered.push(id) }, launcher: async () => srv });
  await launchOnce(e, 'x'); assert.equal(srv.connected, 0); assert.equal(srv.killed, 1);
  // 4. connexion impossible après l'inscription
  l = log(); srv = fakeServer({ connectFails: true });
  e = engineWith({ observer: make(l, async () => ({ ok: true })), launcher: async () => srv });
  assert.notEqual((await launchOnce(e, 'x')).state, 'active'); assert.equal(srv.connected, 1); assert.equal(srv.killed, 1);
});

test('AT-15 — aucun chemin du Browser Center ne lance Chromium hors du lanceur configuré (vérifications privées comprises) ; le Studio branche le lanceur du superviseur dès que le superviseur est configuré', () => {
  const engine = readFileSync(new URL('../src/browser-engine.js', import.meta.url), 'utf8');
  const direct = [...engine.matchAll(/launchSandbox\(/g)].length;
  assert.equal(direct, 1, 'launchSandbox( n\'apparaît que dans sa propre définition');
  assert.equal(engine.split('chromium.launch(').length - 1, 1);
  assert.ok(engine.includes('server = await launchObserved(\'isolated\')'), 'la vérification privée passe par launchObserved');
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.match(server, /launcher: supervisedLauncher/); assert.match(server, /createSupervisedLauncher\(\{ sandbox: sandboxClient \}\)/);
  assert.match(server, /sandbox: sandboxClient/); assert.match(server, /session: studioSession/);
});

// ---- règles de pare-feu des deux nouveaux flux ----------------------------------------------------------------------------------------------------------------------
test('AT-16 — pare-feu : lecture de preuve (proxy → superviseur, un port) et serveur du navigateur (Studio → deux ports) sont comptés et étroits ; absents sans configuration ; ports en conflit refusés', () => {
  const proxy = { role: 'proxy', browserIp: '172.29.3.3', studioIp: '172.29.1.10', proxyPort: 3128, controlPort: 8443, dns: ['192.0.2.53'], attestPort: 9444 };
  const browser = { role: 'browser', proxyIp: '172.29.3.2', studioIp: '172.29.2.10', proxyPort: 3128, supervisorPort: 9443, attestPort: 9444, wsPorts: [9450, 9451] };
  const p = renderRules(proxy), b = renderRules(browser);
  const outIdx = p.split('\n'); const attestAt = outIdx.findIndex((l) => l.includes('out:proxy->attest')), privateAt = outIdx.findIndex((l) => l.includes('out:private'));
  assert.ok(attestAt > 0 && attestAt < privateAt, 'posé AVANT le refus des plages privées');
  assert.match(p, /ip daddr 172\.29\.3\.3 tcp dport 9444 ct state new counter accept comment "out:proxy->attest"/);
  assert.match(b, /ip saddr 172\.29\.3\.2 tcp dport 9444 ct state new counter accept comment "in:proxy->attest"/);
  assert.match(b, /ip saddr 172\.29\.2\.10 tcp dport \{ 9450, 9451 \} ct state new counter accept comment "in:studio->browser-ws"/);
  assert.doesNotMatch(renderRules({ ...proxy, attestPort: undefined }), /attest/); assert.doesNotMatch(renderRules({ ...browser, attestPort: undefined, wsPorts: undefined }), /attest|browser-ws/);
  assert.throws(() => renderRules({ ...proxy, attestPort: 8443 }), /diff/); assert.throws(() => renderRules({ ...browser, wsPorts: [9443] }), /diff/);
  assert.throws(() => renderRules({ ...browser, wsPorts: [] }), /1 à 4/); assert.throws(() => renderRules({ ...browser, wsPorts: [1, 2, 3, 4, 5] }), /1 à 4/);
  assert.equal(b.includes('out:browser->proxy'), true); assert.equal((b.match(/chain output/g) ?? []).length, 1);
  assert.ok(!/ct state new counter accept comment "out:(?!browser->proxy)/.test(b), 'la sortie du navigateur reste le proxy SEUL');
});

// ---- lanceur Chromium du superviseur ---------------------------------------------------------------------------------------------------------------------------------
import { createChromiumLauncher, hardeningArgs } from '../src/sandbox-chromium-launcher.js';
test('AT-17 — lanceur Chromium : durcissement identique au moteur (bac à sable, proxy sans issue, aucune résolution de noms sauf boucle locale et proxy de sortie), balise, chemin aléatoire, deux ports au plus, environnement filtré', async () => {
  const seen = []; let exits = [];
  const launchServer = async (options) => { seen.push(options); const child = { pid: 4000 + seen.length, once: (e, f) => { if (e === 'exit') exits.push(f); } }; return { process: () => child, wsEndpoint: () => `ws://${options.host}:${options.port}${options.wsPath}`, close: async () => {} }; };
  const secretEnv = { PATH: '/bin', HOME: '/tmp', ARCHIPEL_EGRESS_SECRET: 'jamais', ANTHROPIC_API_KEY: 'jamais', GITHUB_TOKEN: 'jamais' };
  const launch = createChromiumLauncher({ wsHost: '10.0.0.3', wsPorts: [9450, 9451], proxyHost: '172.29.3.2', env: secretEnv, launchServer });
  const a = await launch({ launchId: HEX('a') }), b = await launch({ launchId: HEX('b') });
  const o = seen[0];
  assert.equal(o.chromiumSandbox, true, 'bac à sable Chromium actif par défaut'); assert.equal(o.host, '10.0.0.3'); assert.deepEqual([seen[0].port, seen[1].port], [9450, 9451]);
  assert.deepEqual(o.proxy, { server: 'http://127.0.0.1:1', bypass: '<-loopback>' }, 'proxy par défaut sans issue');
  assert.ok(o.args.includes(`--archipel-launch=${HEX('a')}`)); assert.ok(o.args.includes('--disable-quic') && o.args.includes('--disable-background-networking') && o.args.includes('--force-webrtc-ip-handling-policy=disable_non_proxied_udp'));
  assert.ok(o.args.includes('--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE 172.29.3.2'));
  assert.deepEqual(hardeningArgs().filter((x) => x.startsWith('--host-resolver')), ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']);
  assert.match(o.wsPath, /^\/[0-9a-f]{36}$/); assert.notEqual(seen[0].wsPath, seen[1].wsPath); assert.match(a.endpoint, /^ws:\/\/10\.0\.0\.3:9450\/[0-9a-f]{36}$/); assert.equal(b.pid, 4002);
  assert.deepEqual(Object.keys(o.env).sort(), ['ARCHIPEL_LAUNCH', 'HOME', 'PATH'], 'aucun secret ni clé dans l\'environnement du navigateur');
  await assert.rejects(launch({ launchId: HEX('c') }), (e) => e.code === 'too_many_browsers', 'deux ports = deux navigateurs au plus');
  exits[0](); const c = await launch({ launchId: HEX('d') }); assert.equal(seen.at(-1).port, 9450, 'un port se libère quand le navigateur sort');
  await assert.rejects(launch({ launchId: 'court' }), TypeError);
  assert.throws(() => createChromiumLauncher({ wsHost: '10.0.0.3', wsPorts: [] }), TypeError); assert.throws(() => createChromiumLauncher({ wsHost: '10.0.0.3', wsPorts: [9450], proxyHost: 'exemple.com' }), TypeError);
  void c;
});

test('AT-18 — superviseur : une « reprise » alors que rien n\'est arrêté NE remet PAS le bail à zéro (sinon la preuve de vie lue par le proxy s\'éteindrait sans raison) ; après un arrêt réel elle exige la confirmation et remet bien le bail à zéro', async () => {
  const t = await supervisor(); await t.lease();
  assert.equal((await t.attest()).valid, true);
  const noop = await t.call('/v1/resume', { confirm: true, session: t.session });
  assert.equal(noop.resumed, false); assert.equal((await t.attest()).valid, true, 'le bail est intact');
  await assert.rejects(t.call('/v1/resume', {}), (e) => e.code === 'confirmation_required');
  await t.call('/v1/kill', { reason: 'essai' });
  assert.equal((await t.attest()).valid, false);
  const real = await t.call('/v1/resume', { confirm: true, session: t.session });
  assert.notEqual(real.resumed, false); assert.equal((await t.attest()).valid, false, 'après une vraie reprise, un NOUVEAU bail du Studio est exigé');
  await t.lease(); assert.equal((await t.attest()).valid, true);
});

test('AT-19 — proxy : une preuve qui arrive DÉJÀ périmée (réponse très lente, durée de bail du superviseur quasi nulle) n\'ouvre rien ET ne provoque pas d\'arrêt persistant : elle n\'est simplement pas prise en compte', async () => {
  const t = await service({ init: { sessions: [HEX('b')], ttlMs: 100, delayMs: 150 } }); await t.lease();
  await sleep(1500);
  assert.ok(t.state.calls >= 2, 'le proxy a bien lu la preuve (' + t.state.calls + ')');
  assert.equal(t.svc.gate().open, false, 'une preuve périmée n\'ouvre rien');
  assert.ok(t.svc.gate().reasons.includes('supervisor_unverified'));
  assert.equal(t.svc.state().halted, false, 'et ne provoque pas d\'arrêt persistant (aucune preuve valide n\'avait été reçue)');
  await assert.rejects(t.call('/v1/grant', grantBody(HEX('b'))), (e) => e.code === 'browser_unverified');
});

test('AT-20 — une intention de lancement SUPERVISÉE (navigateur créé dans un autre conteneur) ne ferme pas la porte de sortie, contrairement à une intention locale ; les deux restent durables et comptées', async () => {
  const { egressGate } = await import('../src/egress-policy.js');
  const reg = createProcessRegistry({ dir: tmpDir(), refreshMs: 0 });
  const gateOf = () => egressGate({ halted: false, recovering: false, tracking: reg.status(), recovery: { residual: [], unidentified: [], errors: [], corrupt: [], tableOk: true, complete: true } });
  assert.equal(gateOf().open, true);
  const local = reg.intend({ kind: 'chromium' }); assert.equal(local.ok, true);
  assert.equal(reg.status().browserIntents, 1); assert.ok(gateOf().reasons.includes('browser_registration_pending'), 'intention locale : porte fermée');
  reg.abandonIntent(local.launchId); assert.equal(gateOf().open, true);
  const remote = reg.intend({ kind: 'chromium', supervised: true }); assert.equal(remote.ok, true);
  assert.equal(reg.status().intents, 1); assert.equal(reg.status().browserIntents, 0); assert.equal(reg.status().supervisedIntents, 1);
  assert.equal(gateOf().open, true, 'intention supervisée : la porte reste ouverte (les autres sessions ne sont pas coupées)');
});
