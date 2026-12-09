// Phase 14.3 — proxy de sortie INDÉPENDANT (service + client Studio + canal de contrôle + bail + profil D12). Réseau local réel (boucle locale), fausse origine, faux résolveur :
// aucun accès Internet, aucun conteneur. Les épreuves en conteneur (pare-feu, topologie) sont dans tools/network-lab.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clampLimits, LIMITS } from '../src/egress-proxy.js';
import { resolveProfile, PROFILES } from '../src/egress-profiles.js';
import { checkSecret, createControlServer, controlRequest, createLease, refuse } from '../src/control-channel.js';
import { createEgressService } from '../src/egress-service.js';
import { createEgressClient } from '../src/egress-client.js';

const SECRET = 'k7Qp-2xV9mLr_TnB4wZc8yHd5JfAe3GsU1oN6iXb';
const PUB = '93.184.216.34';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, label, ms = 5000) => { const end = Date.now() + ms; while (!(await cond())) { if (Date.now() > end) throw new Error(`délai dépassé : ${label}`); await sleep(15); } };
const cleanup = [];
test.afterEach(async () => { while (cleanup.length) { try { await cleanup.pop()(); } catch { /* déjà fermé */ } } });

async function origin() {
  const sockets = new Set();
  const server = net.createServer((s) => { sockets.add(s); s.on('error', () => {}); s.on('close', () => sockets.delete(s)); s.on('data', () => { s.write(Buffer.alloc(4096, 0x62)); }); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  cleanup.push(() => { for (const s of sockets) s.destroy(); server.close(); });
  return { port: server.address().port, sockets };
}
const fakeResolver = () => ({ lookup: async () => [{ address: PUB, family: 4 }], cancel() {}, status: () => ({ servers: 1, inflight: 0 }) });
function dirOf() { const d = mkdtempSync(join(tmpdir(), 'archipel-svc-')); cleanup.push(() => rmSync(d, { recursive: true, force: true })); return d; }

async function makeService({ org, stateFile, leaseMaxMs = 15_000, extra = {} } = {}) {
  const service = createEgressService({
    allowlist: ['example.com'], dnsServers: ['127.0.0.1:9'], secret: SECRET, stateFile, proxyBind: { host: '127.0.0.1', port: 0 }, controlBind: { host: '127.0.0.1', port: 0 }, leaseMaxMs,
    resolver: fakeResolver(), dial: async () => net.connect(org.port, '127.0.0.1'), ...extra
  });
  const address = await service.start();
  cleanup.push(() => service.stop());
  return { service, port: address.port };
}
function makeRegistry({ failEnroll = false } = {}) {
  const calls = { enrolled: [], failures: [] };
  return { calls, enrollRemote: async (e) => { calls.enrolled.push(e); return failEnroll ? { ok: false, reason: 'disque plein' } : { ok: true, id: e.id }; }, noteFailure: (id, why) => calls.failures.push([id, why]), clearFailure() {} };
}
function makeClient(port, { gateOpen = true, registry = makeRegistry(), isolation = false, extra = {} } = {}) {
  const gate = { open: gateOpen };
  const client = createEgressClient({ host: '127.0.0.1', port, secret: SECRET, registry, requireIsolation: isolation, leaseEveryMs: 80, leaseTtlMs: 1000, haltRetryMs: 30, ...extra });
  client.bindGate(() => (gate.open ? { open: true, reasons: [] } : { open: false, reasons: ['test_gate_closed'] }));
  cleanup.push(() => client.close());
  return { client, gate, registry };
}
function connectVia(proxyPort, grant, { host = 'example.com' } = {}) {
  return new Promise((resolve) => {
    const socket = net.connect(proxyPort, '127.0.0.1'); cleanup.push(() => socket.destroy()); socket.on('error', () => {});
    let buf = ''; const finish = (status) => resolve({ status, socket });
    socket.on('data', (d) => { buf += d.toString('latin1'); if (buf.includes('\r\n\r\n')) finish(Number(/^HTTP\/1.1 (\d+)/.exec(buf)?.[1])); });
    socket.on('close', () => finish(null));
    socket.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\nProxy-Authorization: Basic ${Buffer.from(`${grant.username}:${grant.password}`).toString('base64')}\r\n\r\n`);
  });
}
const grantInput = (n = 1) => ({ agent: `agent-${n}`, missionId: `mission-${n}`, runId: `run-${n}`, sessionId: `session-${n}` });
const canConnect = (port) => new Promise((resolve) => { const s = net.connect(port, '127.0.0.1'); s.once('connect', () => { s.destroy(); resolve(true); }); s.once('error', () => resolve(false)); });

// ---- profil D12 et plafonds du moteur -------------------------------------------------------------------------------------------------------------------------
test('S-1 — le profil D12 applique les valeurs validées et ne dépasse jamais les maxima du moteur', () => {
  const p = resolveProfile();
  assert.equal(p.name, 'vps-4g-2cpu');
  assert.equal(p.ipv6, false);
  assert.equal(p.limits.maxActive, 12); assert.equal(p.limits.grantActive, 6); assert.equal(p.limits.grantConnections, 300);
  assert.equal(p.limits.grantBytes, 32 * 1024 * 1024); assert.equal(p.limits.tunnelMs, 120_000); assert.equal(p.limits.idleMs, 30_000); assert.equal(p.limits.maxPending, 8);
  assert.ok(p.limits.maxGrantTtlMs <= 30 * 60_000);
  for (const [k, v] of Object.entries(p.limits)) if (typeof LIMITS[k] === 'number') assert.ok(v <= LIMITS[k], `${k} dépasse le maximum du moteur`);
  assert.throws(() => resolveProfile('inconnu'));
  assert.ok(Object.keys(PROFILES).length >= 2);
});
test('S-2 — clampLimits : une demande supérieure au moteur, non numérique, nulle ou négative retombe sur le maximum ; jamais au-dessus', () => {
  const c = clampLimits({ maxActive: 10_000, grantActive: 'beaucoup', grantConnections: -5, grantBytes: 0, tunnelMs: Infinity, idleMs: NaN, maxPending: 3, grantTtlMs: 10 ** 12 });
  assert.equal(c.maxActive, LIMITS.maxActive); assert.equal(c.grantActive, LIMITS.grantActive); assert.equal(c.grantConnections, LIMITS.grantConnections); assert.equal(c.grantBytes, LIMITS.grantBytes);
  assert.equal(c.tunnelMs, LIMITS.tunnelMs); assert.equal(c.idleMs, LIMITS.idleMs); assert.equal(c.maxPending, 3);
  assert.ok(c.grantTtlMs <= c.maxGrantTtlMs);
  assert.equal(clampLimits({ maxActive: 4 }).maxActive, 4);
});

// ---- canal de contrôle ---------------------------------------------------------------------------------------------------------------------------------------
test('S-3 — secret faible refusé ; canal : sans secret 401, mauvais secret 401, GET refusé, chemin inconnu 404, JSON invalide 400, corps trop gros coupé ; aucune réponse ne contient le secret', async () => {
  for (const weak of ['', 'court', 'a'.repeat(40), 'abcdefgh'.repeat(2), 'contient des espaces et assez long pour le reste ok', undefined, 12345]) assert.throws(() => checkSecret(weak), /Secret de contrôle refusé/);
  const server = createControlServer({ secret: SECRET, routes: { '/v1/echo': async (b) => ({ ok: true, b }), '/v1/boom': async () => { throw new Error(`détail interne avec ${SECRET}`); }, '/v1/no': async () => { throw refuse(403, 'non', 'refusé'); } } });
  const a = await server.listen({ host: '127.0.0.1', port: 0 }); cleanup.push(() => server.close());
  const raw = (path, { method = 'POST', headers = {}, body = '' } = {}) => new Promise((resolve) => {
    const s = net.connect(a.port, '127.0.0.1'); let buf = ''; s.on('data', (d) => { buf += d; }); s.on('close', () => resolve(buf)); s.on('error', () => resolve(buf));
    s.write(`${method} ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\ncontent-length: ${Buffer.byteLength(body)}\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n${body}`);
  });
  const auth = { authorization: `Bearer ${SECRET}` };
  assert.match(await raw('/v1/echo'), /^HTTP\/1.1 401/);
  assert.match(await raw('/v1/echo', { headers: { authorization: 'Bearer faux-secret-faux-secret-faux-secret-xx' } }), /^HTTP\/1.1 401/);
  assert.match(await raw('/v1/echo', { headers: { authorization: `Basic ${SECRET}` } }), /^HTTP\/1.1 401/);
  assert.match(await raw('/v1/echo', { method: 'GET', headers: auth }), /^HTTP\/1.1 405/);
  assert.match(await raw('/v1/inconnu', { headers: auth, body: '{}' }), /^HTTP\/1.1 404/);
  assert.match(await raw('/v1/echo', { headers: auth, body: '{pas du json' }), /^HTTP\/1.1 400/);
  assert.match(await raw('/v1/echo', { headers: auth, body: '[1,2]' }), /^HTTP\/1.1 400/);
  const ok = await raw('/v1/echo', { headers: auth, body: '{"x":1}' });
  assert.match(ok, /^HTTP\/1.1 200/); assert.ok(!ok.includes(SECRET));
  const boom = await raw('/v1/boom', { headers: auth, body: '{}' });
  assert.match(boom, /^HTTP\/1.1 500/); assert.ok(!boom.includes(SECRET) && !boom.includes('détail interne'), '500 sans détail');
  const no = await raw('/v1/no', { headers: auth, body: '{}' }); assert.match(no, /^HTTP\/1.1 403/);
  const big = await raw('/v1/echo', { headers: auth, body: JSON.stringify({ x: 'a'.repeat(40_000) }) }); assert.ok(!/^HTTP\/1.1 200/.test(big), 'corps trop gros refusé');
  assert.match(await raw('/healthz', { method: 'GET' }), /^HTTP\/1.1 200/);
  assert.ok(server.stats.authFailures >= 3);
  await assert.rejects(controlRequest({ host: '127.0.0.1', port: a.port, secret: 'x'.repeat(40) + 'abcdefgh', path: '/v1/echo', body: {} }), (e) => e.status === 401);
});

// ---- bail ---------------------------------------------------------------------------------------------------------------------------------------------------
test('S-4 — bail : durée bornée, numéros d\'ordre monotones, nouvelle session signalée, expiration = porte fermée', () => {
  let t = 1_000_000; const lease = createLease({ maxTtlMs: 15_000, minTtlMs: 1_000, now: () => t });
  assert.deepEqual(lease.gate(), { open: false, reasons: ['no_lease'] });
  assert.equal(lease.renew({ session: 'short', seq: 0, ttlMs: 5000, gate: { open: true } }).reason, 'bad_session');
  assert.equal(lease.renew({ session: 'session-aaaa', seq: -1, ttlMs: 5000, gate: { open: true } }).reason, 'bad_seq');
  assert.equal(lease.renew({ session: 'session-aaaa', seq: 0, ttlMs: 10 ** 9, gate: { open: true } }).ok, true);
  assert.equal(lease.expiresInMs(), 15_000, 'durée plafonnée');
  assert.equal(lease.gate().open, true);
  assert.equal(lease.renew({ session: 'session-aaaa', seq: 0, ttlMs: 5000, gate: { open: true } }).reason, 'stale_seq');
  assert.equal(lease.renew({ session: 'session-aaaa', seq: 1, ttlMs: 5000, gate: { open: false, reasons: ['x'] } }).ok, true);
  assert.deepEqual(lease.gate(), { open: false, reasons: ['x'] });
  assert.equal(lease.renew({ session: 'session-bbbb', seq: 0, ttlMs: 1, gate: { open: true } }).newSession, true);
  assert.equal(lease.expiresInMs(), 1_000, 'durée minimale');
  t += 1_500;
  assert.equal(lease.valid(), false); assert.deepEqual(lease.gate(), { open: false, reasons: ['lease_expired'] });
  lease.reset(); assert.equal(lease.session(), null);
});

// ---- inscription (C2) et ouverture ----------------------------------------------------------------------------------------------------------------------------
test('S-5 — avant l\'inscription vérifiée le proxy N\'ÉCOUTE PAS ; après inscription et bail « porte ouverte » un tunnel réel passe ; porte du Studio fermée = refus', async () => {
  const org = await origin(); const dir = dirOf();
  const { service, port } = await makeService({ org, stateFile: join(dir, 'halt.json') });
  assert.equal(service.proxyAddress(), null, 'aucune écoute avant l\'inscription');
  assert.equal(service.gate().open, false);
  const { client, gate, registry } = makeClient(port);
  client.open();
  await until(() => service.proxyAddress() && client.status().enabled && service.gate().open, 'ouverture');
  assert.equal(registry.calls.enrolled.length, 1, 'inscription durable avant l\'écoute');
  assert.equal(registry.calls.enrolled[0].identity.instanceId, service.instance.id);
  const g = await client.grant(grantInput());
  const r = await connectVia(service.proxyAddress().port, g);
  assert.equal(r.status, 200, 'tunnel établi');
  r.socket.destroy();
  gate.open = false;
  await until(() => service.gate().open === false, 'porte refermée');
  const refused = await connectVia(service.proxyAddress().port, g);
  assert.notEqual(refused.status, 200, 'porte du Studio fermée : aucun nouveau tunnel');
  assert.ok(!JSON.stringify(client.status()).includes(g.password), 'aucun jeton dans le statut');
});
test('S-6 — identité non prouvée ou inscription durable en échec : le service n\'est jamais inscrit, donc jamais ouvert', async () => {
  const org = await origin(); const dir = dirOf();
  const { service, port } = await makeService({ org, stateFile: join(dir, 'halt.json') });
  const failing = makeClient(port, { registry: makeRegistry({ failEnroll: true }) });
  failing.client.open();
  await until(() => failing.client.status().link.registrationError, 'échec d\'inscription');
  assert.match(failing.client.status().link.registrationError, /inscription durable impossible/);
  await sleep(300);
  assert.equal(service.proxyAddress(), null); assert.equal(service.gate().open, false);
  assert.ok(failing.registry.calls.failures.length >= 1);
  failing.client.close();
  // Isolation exigée : le service de ce test partage l'espace de noms PID du client → refus.
  const strict = makeClient(port, { isolation: true });
  strict.client.open();
  await until(() => strict.client.status().link.registrationError, 'refus d\'isolation');
  assert.match(strict.client.status().link.registrationError, /isolation|espace de noms|périmètre/i);
  await sleep(200);
  assert.equal(service.proxyAddress(), null);
  assert.equal(strict.registry.calls.enrolled.length, 0, 'rien n\'est inscrit sans preuve');
});

// ---- P3 : arrêt distribué --------------------------------------------------------------------------------------------------------------------------------------
test('S-7 — arrêt d\'urgence distribué : tunnels actifs coupés, jetons révoqués, arrêt persistant sur disque, reprise exigeant confirmation et identifiant d\'arrêt', async () => {
  const org = await origin(); const dir = dirOf(); const stateFile = join(dir, 'halt.json');
  const { service, port } = await makeService({ org, stateFile });
  const { client } = makeClient(port); client.open();
  await until(() => client.status().enabled && service.gate().open, 'ouverture');
  const g = await client.grant(grantInput());
  const a = await connectVia(service.proxyAddress().port, g); assert.equal(a.status, 200);
  const closed = new Promise((r) => a.socket.once('close', r));
  const handle = client.halt('essai d\'arrêt');
  assert.equal(client.status().halted, true, 'synchrone côté Studio');
  const confirmation = await handle.confirmed; assert.equal(confirmation.ok, true); assert.ok(confirmation.tunnels >= 1);
  await closed;
  assert.equal(service.state().halted, true);
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).halted, true, 'arrêt écrit sur disque');
  const after = await connectVia(service.proxyAddress().port, g); assert.notEqual(after.status, 200, 'jeton révoqué / sortie fermée');
  // Le Studio continue d'envoyer des baux : aucun ne rouvre.
  await sleep(400); assert.equal(service.gate().open, false);
  // Reprise sans confirmation / avec un mauvais identifiant : refusée.
  await assert.rejects(controlRequest({ host: '127.0.0.1', port, secret: SECRET, path: '/v1/resume', body: { haltId: service.state().haltId } }), (e) => e.code === 'confirmation_required');
  await assert.rejects(controlRequest({ host: '127.0.0.1', port, secret: SECRET, path: '/v1/resume', body: { confirm: true, haltId: 'perime' } }), (e) => e.code === 'stale_halt');
  assert.equal(service.state().halted, true);
  await client.resume();
  await until(() => service.state().halted === false && service.gate().open, 'reprise confirmée');
  assert.equal((await connectVia(service.proxyAddress().port, g)).status !== 200, true, 'l\'ancien jeton reste révoqué après la reprise');
  const g2 = await client.grant(grantInput(2)); const b = await connectVia(service.proxyAddress().port, g2); assert.equal(b.status, 200); b.socket.destroy();
});
test('S-8 — perte du Studio : sans renouvellement le bail expire, la sortie se ferme seule et reste fermée (arrêt persistant) ; les tunnels en cours sont coupés', async () => {
  const org = await origin(); const dir = dirOf();
  const { service, port } = await makeService({ org, stateFile: join(dir, 'halt.json') });
  const { client } = makeClient(port); client.open();
  await until(() => client.status().enabled && service.gate().open, 'ouverture');
  const g = await client.grant(grantInput());
  const a = await connectVia(service.proxyAddress().port, g); assert.equal(a.status, 200);
  const closed = new Promise((r) => a.socket.once('close', r));
  client.close(); // le Studio « plante » : plus aucun bail
  await closed;
  await until(() => service.state().halted, 'arrêt persistant sur perte du bail', 4000);
  assert.match(service.state().reason, /bail/);
  assert.equal(service.gate().open, false);
  const late = await connectVia(service.proxyAddress().port, g); assert.notEqual(late.status, 200);
});
test('S-9 — un Studio relancé (nouvelle session) ne rouvre jamais la sortie seul : arrêt persistant, reprise explicite requise', async () => {
  const org = await origin(); const dir = dirOf();
  const { service, port } = await makeService({ org, stateFile: join(dir, 'halt.json') });
  const first = makeClient(port); first.client.open();
  await until(() => first.client.status().enabled && service.gate().open, 'ouverture');
  first.client.close();
  const second = makeClient(port); second.client.open(); // nouvelle session
  await until(() => second.client.status().halted && service.state().halted, 'arrêt à la nouvelle session');
  await sleep(400);
  assert.equal(service.gate().open, false, 'le Studio relancé ne rouvre pas la sortie');
  assert.equal(second.client.status().halted, true);
  await second.client.resume();
  await until(() => !service.state().halted && service.gate().open, 'reprise explicite');
});
test('S-10 — redémarrage du proxy : l\'arrêt persiste, aucune autorisation n\'est restaurée, le Studio doit s\'inscrire de nouveau ; un fichier d\'état illisible = arrêté', async () => {
  const org = await origin(); const dir = dirOf(); const stateFile = join(dir, 'halt.json');
  const one = await makeService({ org, stateFile });
  const c1 = makeClient(one.port); c1.client.open();
  await until(() => c1.client.status().enabled && one.service.gate().open, 'ouverture');
  const g = await c1.client.grant(grantInput());
  c1.client.halt('avant redémarrage'); await c1.client.haltSettled();
  c1.client.close(); await one.service.stop();
  const two = await makeService({ org, stateFile });
  assert.equal(two.service.state().halted, true, 'l\'arrêt survit au redémarrage');
  assert.equal(two.service.proxyAddress(), null, 'rien n\'écoute avant l\'inscription');
  assert.equal(two.service.proxy.status().grants.active, 0, 'aucune autorisation restaurée');
  assert.equal(two.service.gate().open, false);
  void g;
  writeFileSync(stateFile, '{pas du json');
  const three = await makeService({ org, stateFile });
  assert.equal(three.service.state().halted, true); assert.equal(three.service.state().unreadable, true);
  writeFileSync(stateFile, JSON.stringify({ v: 1, halted: false }));
  const four = await makeService({ org, stateFile });
  assert.equal(four.service.state().halted, false);
  assert.equal(four.service.proxyAddress(), null, 'même sans arrêt, pas d\'écoute avant l\'inscription');
});
test('S-11 — l\'écriture de l\'arrêt sur disque échoue : l\'arrêt reste effectif en mémoire et l\'échec est visible', async () => {
  const org = await origin(); const dir = dirOf();
  const { service, port } = await makeService({ org, stateFile: join(dir, 'halt.json'), extra: { write: () => { throw new Error('disque plein'); } } });
  const { client } = makeClient(port); client.open();
  await until(() => client.status().enabled && service.gate().open, 'ouverture');
  client.halt('test'); await client.haltSettled();
  assert.equal(service.gate().open, false);
  assert.match(service.snapshot().service.persistError, /disque plein/);
});

// ---- aucun secret ni jeton dans les vues ------------------------------------------------------------------------------------------------------------------
test('S-12 — ni le secret de contrôle ni les jetons n\'apparaissent dans les journaux, le statut du service ou celui du client', async () => {
  const org = await origin(); const dir = dirOf(); const lines = [];
  const { service, port } = await makeService({ org, stateFile: join(dir, 'halt.json'), extra: { log: (e) => lines.push(JSON.stringify(e)) } });
  const { client } = makeClient(port); client.open();
  await until(() => client.status().enabled && service.gate().open, 'ouverture');
  const g = await client.grant(grantInput());
  const c = await connectVia(service.proxyAddress().port, g); c.socket.destroy();
  client.halt('fin'); await client.haltSettled();
  const everything = JSON.stringify([lines, service.snapshot(), client.status()]);
  assert.ok(!everything.includes(SECRET), 'secret absent'); assert.ok(!everything.includes(g.password), 'jeton absent');
  assert.ok(!existsSync(join(dir, 'halt.json')) || !readFileSync(join(dir, 'halt.json'), 'utf8').includes(g.password));
});
test('S-13 — le service refuse de démarrer sans adresses distinctes, sans fichier d\'état ou avec un secret faible', () => {
  const base = { allowlist: ['example.com'], dnsServers: ['127.0.0.1:9'], secret: SECRET, stateFile: 'x.json', proxyBind: { host: '127.0.0.1', port: 0 }, controlBind: { host: '127.0.0.1', port: 0 } };
  assert.throws(() => createEgressService({ ...base, stateFile: null }), /Fichier d’état/);
  assert.throws(() => createEgressService({ ...base, proxyBind: { host: '127.0.0.1', port: 3128 }, controlBind: { host: '127.0.0.1', port: 3128 } }), /Le port de contrôle/);
  assert.throws(() => createEgressService({ ...base, proxyBind: null }), /Adresses/);
  assert.throws(() => createEgressService({ ...base, secret: 'faible' }), /Secret de contrôle refusé/);
  assert.throws(() => createEgressService({ ...base, dnsServers: [] }), /serveurs DNS/);
});
