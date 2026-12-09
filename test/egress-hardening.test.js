// Phase 14.3 — verrous DIRECTS sur chaque couche de protection du service du proxy de sortie, du client Studio, du superviseur du navigateur et du registre.
// Né des tests de mutation : plusieurs protections sont VOLONTAIREMENT redondantes (défense en profondeur). Une couche redondante dont la suppression ne fait échouer aucun test est une couche
// que personne ne surveille : ici chaque couche a son propre test, indépendant des autres. Aucun accès Internet, aucun conteneur.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { controlRequest, createLease } from '../src/control-channel.js';
import { createEgressService } from '../src/egress-service.js';
import { createEgressClient } from '../src/egress-client.js';
import { createSandboxSupervisor } from '../src/sandbox-supervisor.js';
import { createProcessRegistry } from '../src/process-registry.js';

const SECRET = 'k7Qp-2xV9mLr_TnB4wZc8yHd5JfAe3GsU1oN6iXb';
const SECRET_SB = 'Zk3-vN8qLw5_TpR2xYb7mHc4dJgAe9UsF6oQi1Vn';
const PUB = '93.184.216.34';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, label, ms = 5000) => { const end = Date.now() + ms; while (!(await cond())) { if (Date.now() > end) throw new Error(`délai dépassé : ${label}`); await sleep(15); } };
const cleanup = [];
test.afterEach(async () => { while (cleanup.length) { try { await cleanup.pop()(); } catch { /* déjà fermé */ } } });
const tmpDir = () => { const d = mkdtempSync(join(tmpdir(), 'archipel-hard-')); cleanup.push(() => rmSync(d, { recursive: true, force: true })); return d; };

// ---- service du proxy ---------------------------------------------------------------------------------------------------------------------------------------
async function makeService({ stateFile = join(tmpDir(), 'halt.json') } = {}) {
  const service = createEgressService({
    allowlist: ['example.com'], dnsServers: ['127.0.0.1:9'], secret: SECRET, stateFile, proxyBind: { host: '127.0.0.1', port: 0 }, controlBind: { host: '127.0.0.1', port: 0 },
    resolver: { lookup: async () => [{ address: PUB, family: 4 }], cancel() {}, status: () => ({ servers: 1, inflight: 0 }) }, dial: async () => net.connect(1, '127.0.0.1')
  });
  const address = await service.start(); cleanup.push(() => service.stop());
  const call = (path, body = {}) => controlRequest({ host: '127.0.0.1', port: address.port, secret: SECRET, path, body });
  let seq = 0;
  const id = service.instance.id;
  return {
    service, call, stateFile,
    register: (session = 'studio-session-A') => call('/v1/registered', { instanceId: id, session }),
    lease: (gate = { open: true }, session = 'studio-session-A') => call('/v1/lease', { session, seq: ++seq, ttlMs: 5000, gate, instanceId: id })
  };
}

test('H-1 — porte du bail : SEUL « open: true » ouvre (ni objet vide, ni valeur « vraie » quelconque, ni absence de porte)', () => {
  for (const gate of [undefined, null, {}, { open: 'true' }, { open: 1 }, { open: 'yes' }]) {
    const lease = createLease({ maxTtlMs: 5000 });
    assert.equal(lease.renew({ session: 'session-abcdef', seq: 1, ttlMs: 2000, gate }).ok, true);
    assert.equal(lease.gate().open, false, `porte « ${JSON.stringify(gate)} » refusée`);
  }
  const lease = createLease({ maxTtlMs: 5000 }); lease.renew({ session: 'session-abcdef', seq: 1, ttlMs: 2000, gate: { open: true } });
  assert.equal(lease.gate().open, true);
});

test('H-2 — avant l\'inscription : la porte porte « proxy_unverified », aucun jeton ne peut être émis, le proxy refuse de démarrer sans registrar vérifié, mauvaise identité refusée', async () => {
  const t = await makeService();
  assert.ok(t.service.gate().reasons.includes('proxy_unverified'));
  await assert.rejects(t.call('/v1/grant', { agent: 'a', missionId: 'm', runId: 'r', sessionId: 's' }), (e) => e.code === 'not_registered');
  await assert.rejects(t.call('/v1/lease', { session: 'studio-session-A', seq: 1, ttlMs: 1000, gate: { open: true }, instanceId: t.service.instance.id }), (e) => e.code === 'not_registered');
  await assert.rejects(t.service.proxy.start({ host: '127.0.0.1', port: 0 }), /inscri|vérifié|registre/i, 'le proxy lui-même refuse d\'écouter sans inscription vérifiée');
  await assert.rejects(t.call('/v1/registered', { instanceId: 'f'.repeat(24), session: 'studio-session-A' }), (e) => e.code === 'wrong_instance');
  assert.equal(t.service.snapshot().service.verified, false);
  assert.equal(t.service.proxy.address(), null, 'aucune écoute');
});

test('H-3 — arrêt persistant : la porte porte « proxy_halted », un bail « porte ouverte » reçu PENDANT l\'arrêt n\'ouvre rien (état du proxy reste « closed »)', async () => {
  const t = await makeService(); await t.register(); await t.lease({ open: true });
  assert.equal(t.service.proxy.status().state, 'open');
  const halted = await t.call('/v1/halt', { reason: 'essai' });
  assert.ok(halted.haltId);
  assert.ok(t.service.gate().reasons.includes('proxy_halted'));
  assert.equal(t.service.proxy.status().state, 'closed');
  const again = await t.lease({ open: true });
  assert.equal(again.halted, true);
  assert.equal(t.service.proxy.status().state, 'closed', 'un bail ouvert pendant l\'arrêt ne rouvre pas le proxy');
  assert.ok(!t.service.gate().open);
});

test('H-4 — porte du Studio fermée : le bail est accepté mais le proxy ne s\'ouvre PAS ; il ne s\'ouvre que sur un bail « porte ouverte »', async () => {
  const t = await makeService(); await t.register();
  const closed = await t.lease({ open: false, reasons: ['test'] });
  assert.equal(closed.halted, false);
  assert.equal(t.service.proxy.status().state, 'closed', 'porte du Studio fermée : proxy fermé');
  assert.equal(t.service.gate().open, false);
  await t.lease({ open: true });
  assert.equal(t.service.proxy.status().state, 'open');
  assert.equal(t.service.gate().open, true);
});

test('H-5 — nouvelle session du Studio : arrêt persistant, détecté À L\'INSCRIPTION (sans bail) ET, séparément, AU BAIL (sans nouvelle inscription)', async () => {
  const a = await makeService(); await a.register('studio-session-A'); await a.lease({ open: true }, 'studio-session-A');
  await a.register('studio-session-B'); // un Studio relancé s'inscrit de nouveau : aucun bail n'a encore été envoyé
  assert.equal(a.service.state().halted, true, 'détecté à l\'inscription');
  assert.equal(a.service.proxy.status().state, 'closed');
  const b = await makeService(); await b.register('studio-session-A'); await b.lease({ open: true }, 'studio-session-A');
  const reply = await b.lease({ open: true }, 'studio-session-B'); // bail d'une autre session, sans nouvelle inscription
  assert.equal(reply.halted, true); assert.equal(b.service.state().halted, true, 'détecté au bail');
  assert.equal(b.service.proxy.status().state, 'closed');
});

test('H-6 — la reprise confirmée est ÉCRITE sur disque : un service redémarré ensuite n\'est plus à l\'arrêt, mais reste fermé tant qu\'aucun bail ouvert n\'arrive', async () => {
  const stateFile = join(tmpDir(), 'halt.json');
  const a = await makeService({ stateFile }); await a.register(); await a.lease({ open: true });
  const { haltId } = await a.call('/v1/halt', { reason: 'essai' });
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).halted, true, 'arrêt écrit');
  await a.call('/v1/resume', { confirm: true, haltId, session: 'studio-session-A' });
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).halted, false, 'reprise écrite');
  await a.service.stop();
  const b = await makeService({ stateFile });
  assert.equal(b.service.state().halted, false);
  assert.equal(b.service.proxy.status().state, 'closed', 'fermé tant que le Studio n\'a pas inscrit puis envoyé un bail ouvert');
  assert.equal(b.service.gate().open, false);
});

// ---- client Studio -------------------------------------------------------------------------------------------------------------------------------------------
const GOOD_ID = 'a'.repeat(24);
const helloFor = (over = {}) => ({ ok: true, service: 'egress-proxy', instanceId: GOOD_ID, pid: 7, startedAt: 'x', perimeter: { supported: true, pidns: 'pid:[222]', cgroup: '0::/proxy' }, halted: false, ...over });
function stubClient({ hello = helloFor(), registered = { ok: true }, lease = null, halt = null, gate = () => ({ open: true, reasons: [] }), bind = true, perimeter = { supported: true, pidns: 'pid:[111]', cgroup: '0::/studio' }, isolation = true } = {}) {
  const calls = [];
  const request = async ({ path, body }) => {
    calls.push({ path, body });
    if (path === '/v1/hello') return hello;
    if (path === '/v1/registered') return registered;
    if (path === '/v1/lease') return lease ? lease(body, calls) : { ok: true, halted: false, service: { halted: false }, proxy: { state: 'open', enabled: true }, gate: { open: true, reasons: [] } };
    if (path === '/v1/halt') return halt ? halt(body, calls) : { ok: true, tunnels: 0, pending: 0, grants: 0, haltId: 'h'.repeat(16) };
    return { ok: true };
  };
  const client = createEgressClient({ host: '127.0.0.1', port: 1, secret: SECRET, request, requireIsolation: isolation, perimeter, leaseEveryMs: 20, leaseTtlMs: 1000, haltRetryMs: 10, haltRetries: 2, registry: { enrollRemote: async () => ({ ok: true }), noteFailure() {}, clearFailure() {} } });
  if (bind) client.bindGate(gate);
  cleanup.push(() => client.close());
  return { client, calls, leases: () => calls.filter((c) => c.path === '/v1/lease') };
}

test('H-7 — le client REFUSE un service dont l\'identité n\'est pas conforme : même espace de noms PID, preuve d\'isolation absente, mauvais nom de service, inscription refusée', async () => {
  const cases = [
    ['espace de noms PID partagé', { hello: helloFor({ perimeter: { supported: true, pidns: 'pid:[111]', cgroup: '0::/proxy' } }) }, /espace de noms PID/],
    ['isolation non prouvée', { hello: helloFor({ perimeter: { supported: false, pidns: null, cgroup: null } }) }, /isolation/],
    ['mauvais nom de service', { hello: helloFor({ service: 'autre-chose' }) }, /inattendue/],
    ['inscription refusée', { registered: { ok: false } }, /refusé/]
  ];
  for (const [label, opts, expected] of cases) {
    const t = stubClient(opts); t.client.open();
    await until(() => t.client.status().link.registrationError, label);
    assert.match(t.client.status().link.registrationError, expected, label);
    assert.equal(t.client.status().registered, false, label);
    assert.equal(t.leases().length, 0, `${label} : aucun bail envoyé`);
    t.client.close();
  }
});

test('H-8 — le bail envoyé n\'est JAMAIS ouvert si la porte n\'est pas branchée, ni après un arrêt local (même si l\'ordre d\'arrêt distant est perdu), ni avec une porte « vraie » quelconque', async () => {
  const unbound = stubClient({ bind: false }); unbound.client.open();
  await until(() => unbound.leases().length >= 1, 'bail sans porte');
  assert.equal(unbound.leases()[0].body.gate.open, false, 'porte non branchée = fermée');
  const weird = stubClient({ gate: () => ({ reasons: [] }) }); weird.client.open();
  await until(() => weird.leases().length >= 1, 'bail porte vague');
  assert.equal(weird.leases()[0].body.gate.open, false, 'seul open:true ouvre');
  const lost = stubClient({ halt: () => { throw Object.assign(new Error('perdu'), { code: 'network' }); } });
  lost.client.open();
  await until(() => lost.leases().length >= 2, 'baux ouverts');
  assert.equal(lost.leases().at(-1).body.gate.open, true);
  lost.client.halt('essai');
  const n = lost.leases().length;
  await until(() => lost.leases().length >= n + 2, 'baux après arrêt');
  const after = lost.leases().slice(n);
  assert.ok(after.every((c) => c.body.gate.open === false && c.body.gate.reasons.includes('studio_halted')), 'après l\'arrêt local, plus aucun bail ouvert');
});

test('H-9 — après un arrêt, open() ne relance pas la boucle de bail ; un service redémarré (not_registered) est ré-inscrit', async () => {
  const t = stubClient(); t.client.halt('essai'); t.client.open();
  await sleep(150);
  assert.equal(t.leases().length, 0, 'arrêt local : open() ne relance rien');
  let first = true;
  const r = stubClient({ lease: () => { if (first) { first = false; throw Object.assign(new Error('x'), { code: 'not_registered' }); } return { ok: true, halted: false, proxy: { state: 'open', enabled: true }, service: { halted: false }, gate: { open: true, reasons: [] } }; } });
  r.client.open();
  await until(() => r.calls.filter((c) => c.path === '/v1/hello').length >= 2, 'ré-inscription après le redémarrage du service');
  assert.ok(r.calls.filter((c) => c.path === '/v1/registered').length >= 2);
});

// ---- superviseur du navigateur --------------------------------------------------------------------------------------------------------------------------------
function fakeOs() {
  const procs = new Map(), signals = []; let clock = 5000;
  const add = (pid, { name = 'chromium', start = ++clock, ignoreTerm = false } = {}) => { procs.set(pid, { ppid: 1, name, start: String(start), ignoreTerm }); return pid; };
  return {
    procs, signals, add, tableCalls: 0, reuse: null,
    table() { this.tableCalls += 1; return Promise.resolve({ ok: true, table: new Map([...procs].map(([pid, p]) => [pid, { ppid: p.ppid, name: p.name, start: this.reuse && this.reuse.after <= this.tableCalls && this.reuse.pid === pid ? 'REUSED' : p.start }])) }); },
    signal: (pid, level) => { signals.push([pid, level]); const p = procs.get(pid); if (p && (level === 'KILL' || !p.ignoreTerm)) procs.delete(pid); },
    alive: (pid) => procs.has(pid), pids: () => [...procs.keys()]
  };
}
async function supervisor({ os = fakeOs(), proof = { init: true, scope: 'pid_1', reason: null } } = {}) {
  const launched = [];
  const sup = createSandboxSupervisor({
    secret: SECRET_SB, controlBind: { host: '127.0.0.1', port: 0 }, graceMs: 80, forceMs: 80, prove: () => proof,
    table: () => os.table(), signal: os.signal, alive: os.alive, listPids: () => os.pids(),
    launchers: { probe: async () => { const pid = os.add(8000 + launched.length); launched.push(pid); return { pid, once() {} }; } }
  });
  const address = await sup.start(); cleanup.push(() => sup.stop());
  const call = (path, body = {}) => controlRequest({ host: '127.0.0.1', port: address.port, secret: SECRET_SB, path, body });
  let seq = 0;
  const lease = (gate = { open: true }, session = 'studio-session-A') => call('/v1/lease', { session, seq: ++seq, ttlMs: 5000, gate, instanceId: sup.instance.id });
  const register = (session = 'studio-session-A') => call('/v1/registered', { instanceId: sup.instance.id, session });
  const launch = (id = 'a'.repeat(24)) => call('/v1/launch', { launchId: id, kind: 'probe' });
  return { sup, os, call, lease, register, launch, launched };
}
const ready = async (t) => { await t.register(); await t.lease({ open: true }); const a = await t.launch(); return a; };

test('S-H1 — une porte du Studio FERMÉE (bail) termine tout le périmètre ; ce n\'est pas seulement un refus de lancer', async () => {
  const t = await supervisor(); const a = await ready(t);
  assert.ok(t.os.alive(a.pid));
  await t.lease({ open: false, reasons: ['test'] });
  assert.equal(t.os.alive(a.pid), false); assert.equal(t.sup.view().halted, true);
});

test('S-H2 — nouvelle session du Studio : périmètre terminé À L\'INSCRIPTION, et, séparément, AU BAIL', async () => {
  const a = await supervisor(); const pa = await ready(a);
  await a.register('studio-session-B');
  assert.equal(a.os.alive(pa.pid), false, 'terminé à l\'inscription d\'une autre session');
  const b = await supervisor(); const pb = await ready(b);
  await b.lease({ open: true }, 'studio-session-B');
  assert.equal(b.os.alive(pb.pid), false, 'terminé au bail d\'une autre session');
});

test('S-H3 — arrêt forcé : l\'identité (numéro + heure de départ) est RELUE juste avant SIGKILL ; un numéro réattribué entre-temps n\'est jamais tué', async () => {
  const os = fakeOs(); os.add(1, { name: 'init' }); os.add(9000, { name: 'obstine', ignoreTerm: true });
  const t = await supervisor({ os });
  await t.register(); await t.lease({ open: true });
  os.reuse = { pid: 9000, after: os.tableCalls + 2 };   // à la seconde lecture de la table, le numéro 9000 désigne un autre processus
  const r = await t.call('/v1/kill', { reason: 'essai' });
  assert.ok(!os.signals.some(([pid, level]) => pid === 9000 && level === 'KILL'), 'aucun SIGKILL sur un processus dont l\'identité a changé');
  assert.ok(r.report.refused.some((x) => x.pid === 9000 && x.why === 'identity_changed'));
});

test('S-H4 — après un arrêt, un bail « porte ouverte » ne rend pas la main : aucun lancement tant que la reprise n\'est pas confirmée', async () => {
  const t = await supervisor(); await ready(t);
  await t.call('/v1/kill', { reason: 'essai' });
  const reply = await t.lease({ open: true });
  assert.equal(reply.halted, true);
  await assert.rejects(t.launch('b'.repeat(24)), (e) => e.code === 'gate_closed');
});

// ---- registre : l'intention doit être RELUE ---------------------------------------------------------------------------------------------------------------------
test('C1-H — si l\'intention de lancement est écrite mais ne se RELIT pas à l\'identique, intend() refuse (aucun lancement sans trace durable fiable)', () => {
  const dir = tmpDir();
  const reg = createProcessRegistry({ dir, refreshMs: 0, rename: (from, to) => { writeFileSync(to, '{"v":1,"id":"autre"}'); rmSync(from, { force: true }); } });
  const r = reg.intend({ kind: 'chromium', mode: 'isolated' });
  assert.equal(r.ok, false); assert.match(r.reason, /relecture|relue/);
});
