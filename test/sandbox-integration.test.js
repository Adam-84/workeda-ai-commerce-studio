// Phase 14.3 bis — INTÉGRATION Studio ⇄ superviseur du navigateur ⇄ proxy de sortie (niveau L2, sans conteneur ni Internet) : la preuve de vie du superviseur et l'identité de la session navigateur
// décident de la sortie. Services et clients RÉELS (canal de contrôle HTTP authentifié, registre durable réel, lecture de preuve par défi) ; seuls le système d'exploitation (table des processus,
// signaux) et la création des navigateurs sont simulés ici. Le vrai Chromium est éprouvé dans test/sandbox-chromium-e2e.test.js ; le vrai /proc dans le laboratoire Docker (tools/network-lab.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { controlRequest } from '../src/control-channel.js';
import { createEgressService } from '../src/egress-service.js';
import { createEgressClient } from '../src/egress-client.js';
import { createSandboxSupervisor } from '../src/sandbox-supervisor.js';
import { createSandboxClient } from '../src/sandbox-client.js';
import { createSupervisedLauncher } from '../src/supervised-launcher.js';
import { createProcessRegistry } from '../src/process-registry.js';

const S_SANDBOX = 'Zk3-vN8qLw5_TpR2xYb7mHc4dJgAe9UsF6oQi1Vn';
const S_ATTEST = 'Qm7_Xr2-Lp9vTn4Bc8Wd5Hj3Fg6Ae1UsZo0Ni7Yk';
const S_EGRESS = 'k7Qp-2xV9mLr_TnB4wZc8yHd5JfAe3GsU1oN6iXb';
const PUB = '93.184.216.34';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, label, ms = 6000) => { const end = Date.now() + ms; while (!(await cond())) { if (Date.now() > end) throw new Error(`délai dépassé : ${label}`); await sleep(20); } };
const cleanup = [];
test.afterEach(async () => { while (cleanup.length) { try { await cleanup.pop()(); } catch { /* déjà fermé */ } } });
const tmpDir = () => { const d = mkdtempSync(join(tmpdir(), 'archipel-sbx-')); cleanup.push(() => rmSync(d, { recursive: true, force: true })); return d; };
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

async function origin() {
  const sockets = new Set(), hellos = [];
  const server = net.createServer((s) => { sockets.add(s); s.on('error', () => {}); s.on('close', () => sockets.delete(s)); s.on('data', (d) => { hellos.push(d.length); s.write(Buffer.alloc(8192, 0x62)); }); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  cleanup.push(() => { for (const s of sockets) s.destroy(); server.close(); });
  return { port: server.address().port, hellos, sockets };
}
// Système d'exploitation simulé du conteneur du navigateur : une table de processus que le superviseur interroge.
function fakeOs() {
  const procs = new Map(); let clock = 7000, next = 8000;
  return {
    procs,
    spawn: () => { const pid = ++next; procs.set(pid, { ppid: 1, name: 'chromium', start: String(++clock) }); return pid; },
    table: async () => ({ ok: true, table: new Map([...procs].map(([pid, p]) => [pid, { ...p }])) }),
    signal: (pid) => { procs.delete(pid); }, alive: (pid) => procs.has(pid), pids: () => [...procs.keys()]
  };
}

// Montage complet : superviseur + proxy (service) + Studio (registre, deux clients à session commune).
async function rig({ registerMs = 15_000, os = fakeOs(), org = null, ports = null } = {}) {
  org ??= await origin();
  const attestPort = ports?.attest ?? await freePort(), supPort = ports?.sup ?? await freePort(), egressPort = ports?.egress ?? await freePort();
  const launchers = { chromium: async ({ launchId }) => { const pid = os.spawn(); const exits = []; return { pid, once: (e, f) => { if (e === 'exit') exits.push(f); }, stop: async () => { os.procs.delete(pid); for (const f of exits) f(); }, endpoint: `ws://127.0.0.1:1/${launchId}` }; } };
  const supervisor = createSandboxSupervisor({
    secret: S_SANDBOX, controlBind: { host: '127.0.0.1', port: supPort }, attestation: { secret: S_ATTEST, bind: { host: '127.0.0.1', port: attestPort } }, launchers, registerMs,
    prove: () => ({ init: true, scope: 'pid_1', reason: null }), table: os.table, signal: os.signal, alive: os.alive, listPids: os.pids, graceMs: 50, forceMs: 50
  });
  await supervisor.start(); cleanup.push(() => supervisor.stop());
  const stateFile = join(tmpDir(), 'halt.json');
  const service = createEgressService({
    allowlist: ['example.com'], dnsServers: ['127.0.0.1:9'], secret: S_EGRESS, stateFile, proxyBind: { host: '127.0.0.1', port: 0 }, controlBind: { host: '127.0.0.1', port: egressPort },
    resolver: { lookup: async () => [{ address: PUB, family: 4 }], cancel() {}, status: () => ({ servers: 1, inflight: 0 }) }, dial: async () => net.connect(org.port, '127.0.0.1'),
    supervisor: (challenge) => controlRequest({ host: '127.0.0.1', port: attestPort, secret: S_ATTEST, path: '/v1/attest', body: { challenge }, timeoutMs: 650 })
  });
  await service.start(); cleanup.push(() => service.stop());
  return { os, org, supervisor, service, ports: { attest: attestPort, sup: supPort, egress: egressPort }, stateFile };
}
// Un « Studio » : registre durable + les deux clients partageant UNE session. gate.open pilote la porte de sécurité réelle.
function studio(r, { registryDir = tmpDir(), session = undefined } = {}) {
  const gate = { open: true };
  const gateFn = () => (gate.open ? { open: true, reasons: [] } : { open: false, reasons: ['test_gate_closed'] });
  const registry = createProcessRegistry({ dir: registryDir, refreshMs: 0 });
  const sandbox = createSandboxClient({ host: '127.0.0.1', port: r.ports.sup, secret: S_SANDBOX, registry, requireIsolation: false, leaseEveryMs: 100, leaseTtlMs: 2500, haltRetryMs: 30, session });
  const egress = createEgressClient({ host: '127.0.0.1', port: r.ports.egress, secret: S_EGRESS, registry, requireIsolation: false, leaseEveryMs: 100, leaseTtlMs: 2500, haltRetryMs: 30, session: sandbox.session() });
  sandbox.bindGate(gateFn); egress.bindGate(gateFn);
  sandbox.open(); egress.open();
  cleanup.push(() => { sandbox.close(); egress.close(); });
  // Les étapes du moteur du Browser Center : intention durable → lancement → inscription durable → point d'accès.
  async function openBrowser() {
    await sandbox.whenReady();
    const intent = registry.intend({ kind: 'chromium', mode: 'isolated' });
    assert.equal(intent.ok, true);
    const launcher = createSupervisedLauncher({ sandbox, connect: async () => ({ close: async () => {}, once() {} }) });
    const server = await launcher('x', { arg: intent.arg, env: intent.env, launchId: intent.launchId });
    const enrolled = await registry.enrollBrowser({ launchId: intent.launchId, instanceId: server.remote.instanceId, pid: server.remote.pid, start: server.remote.start, mode: 'isolated' });
    assert.equal(enrolled.ok, true);
    await server.connect();
    return { launchId: intent.launchId, server, pid: server.remote.pid };
  }
  return { gate, registry, sandbox, egress, openBrowser };
}
const GRANT = (launchId, n = 1) => ({ agent: `agent-${n}`, missionId: `mission-${n}`, runId: `run-${n}`, sessionId: launchId });
async function attested(s, launchId, n = 1, ms = 5000) {
  let grant = null, last = null;
  await until(async () => { try { grant = await s.egress.grant(GRANT(launchId, n)); return true; } catch (error) { last = error; return false; } }, `autorisation liée à ${launchId.slice(0, 6)} (${last?.code})`, ms);
  return grant;
}
function connectVia(proxyPort, grant, { host = 'example.com' } = {}) {
  return new Promise((resolve) => {
    const socket = net.connect(proxyPort, '127.0.0.1'); cleanup.push(() => socket.destroy());
    const seen = { status: null, bytes: 0, errorCode: null, closed: false, socket };
    let buf = '', head = false;
    socket.on('error', (e) => { seen.errorCode = e.code; });
    socket.on('close', () => { seen.closed = true; resolve(seen); });
    socket.on('data', (d) => { if (!head) { buf += d.toString('latin1'); const at = buf.indexOf('\r\n\r\n'); if (at < 0) return; head = true; seen.status = Number(/^HTTP\/1.1 (\d+)/.exec(buf)?.[1]); seen.bytes += buf.length - at - 4; if (seen.status === 200) resolve(seen); return; } seen.bytes += d.length; });
    socket.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\nProxy-Authorization: Basic ${Buffer.from(`${grant.username}:${grant.password}`).toString('base64')}\r\n\r\n`);
  });
}
const closedWithin = async (seen, ms) => { const t0 = Date.now(); await until(() => seen.closed, 'fermeture du tunnel', ms); return Date.now() - t0; };

test('SI-1 — ouverture normale : intention durable → superviseur → inscription durable → attestation → autorisation LIÉE à ce navigateur → tunnel vers le serveur fictif', async () => {
  const r = await rig(); const s = studio(r);
  await s.sandbox.whenReady(); await until(() => s.egress.status().registered, 'proxy inscrit');
  const b = await s.openBrowser();
  assert.equal(r.supervisor.children().length, 1);
  assert.equal(s.registry.status().intents, 0, 'l\'intention est retirée APRÈS l\'inscription durable de l\'identité');
  const grant = await attested(s, b.launchId);
  const t = await connectVia(r.service.proxyAddress().port, grant);
  assert.equal(t.status, 200);
  t.socket.write('GO'); await until(() => t.bytes > 0 && r.org.hellos.length > 0, 'octets échangés avec le serveur fictif');
  assert.equal(r.service.gate().open, true);
});

test('SI-2 — refus d\'un navigateur non enregistré : inconnu, lancé mais pas encore inscrit, ou identifiant d\'un autre navigateur', async () => {
  const r = await rig(); const s = studio(r);
  await s.sandbox.whenReady(); await until(() => s.egress.status().registered, 'proxy inscrit');
  await until(() => r.service.gate().open || r.service.gate().reasons.every((x) => !x.includes('unverified') || true), 'service prêt');
  await assert.rejects(s.egress.grant(GRANT('f'.repeat(24))), (e) => e.code === 'browser_unverified', 'identifiant inconnu');
  // lancé mais SANS inscription durable ni « ready » : ni attesté, ni joignable
  const intent = s.registry.intend({ kind: 'chromium' });
  const launched = await s.sandbox.launch({ launchId: intent.launchId });
  assert.ok(launched.pid); await sleep(700);
  await assert.rejects(s.egress.grant(GRANT(intent.launchId)), (e) => e.code === 'browser_unverified', 'lancé mais non inscrit');
  // sans intention durable, le lanceur du Studio refuse de lancer
  await assert.rejects(createSupervisedLauncher({ sandbox: s.sandbox })('x', undefined), /intention/);
  // l'inscription durable refuse un navigateur sans intention
  assert.equal((await s.registry.enrollBrowser({ launchId: 'a'.repeat(24), instanceId: launched.instanceId, pid: launched.pid, start: launched.start })).ok, false);
});

test('SI-3 — l\'autorisation est liée à l\'identité du navigateur : si CE processus disparaît, l\'autorisation est révoquée et son tunnel coupé, l\'autre navigateur continue', async () => {
  const r = await rig(); const s = studio(r);
  await s.sandbox.whenReady(); await until(() => s.egress.status().registered, 'proxy inscrit');
  const a = await s.openBrowser(), b = await s.openBrowser();
  const ga = await attested(s, a.launchId, 1), gb = await attested(s, b.launchId, 2);
  const ta = await connectVia(r.service.proxyAddress().port, ga), tb = await connectVia(r.service.proxyAddress().port, gb);
  assert.equal(ta.status, 200); assert.equal(tb.status, 200);
  r.os.procs.delete(a.pid);                    // le navigateur A meurt (ou son identité change) : le superviseur ne l'atteste plus
  const ms = await closedWithin(ta, 3000);
  assert.ok(ms < 3000);
  assert.equal(ta.errorCode, 'ECONNRESET', 'tunnel de A coupé de façon abortive');
  assert.equal(tb.closed, false, 'le tunnel de B est intact');
  const again = await connectVia(r.service.proxyAddress().port, ga);
  assert.notEqual(again.status, 200, 'l\'ancienne autorisation de A ne sert plus');
  assert.equal(r.service.gate().open, true, 'perdre UN navigateur ne ferme pas la sortie des autres');
});

test('SI-4 — perte du superviseur alors que le Studio reste actif : sortie fermée, autorisations révoquées, tunnels coupés, état d\'arrêt persistant (même si le Studio continue d\'envoyer des baux ouverts)', async () => {
  const r = await rig(); const s = studio(r);
  await s.sandbox.whenReady(); await until(() => s.egress.status().registered, 'proxy inscrit');
  const b = await s.openBrowser(); const g = await attested(s, b.launchId);
  const t = await connectVia(r.service.proxyAddress().port, g); assert.equal(t.status, 200); t.socket.write('GO');
  const leasesBefore = s.egress.status().link.lastOkAt;
  const t0 = Date.now();
  await r.supervisor.control.close();          // le superviseur disparaît (processus tué, conteneur arrêté) : plus de contrôle ni de lecture de preuve
  await r.supervisor.stop().catch(() => {});
  const ms = await closedWithin(t, 5000);
  assert.equal(t.errorCode, 'ECONNRESET');
  assert.ok(Date.now() - t0 < 4000, `coupure en ${Date.now() - t0} ms`);
  await until(() => r.service.state().halted, 'arrêt persistant');
  assert.match(r.service.state().reason, /superviseur/);
  assert.ok(r.service.gate().reasons.includes('proxy_halted'));
  assert.equal(r.service.proxy.status().grants.active, 0, 'plus aucune autorisation');
  assert.ok(s.egress.status().link.lastOkAt >= leasesBefore, 'le Studio, lui, est resté actif et joignable');
  const after = await connectVia(r.service.proxyAddress().port, g); assert.notEqual(after.status, 200);
  await assert.rejects(s.egress.grant(GRANT(b.launchId, 9)));
  assert.ok(ms >= 0);
});

test('SI-5 — arrêt d\'urgence pendant un transfert : tunnel coupé (RST), périmètre du navigateur terminé, autorisations mortes, reprise seulement sur confirmation, aucune ancienne autorisation restaurée', async () => {
  const r = await rig(); const s = studio(r);
  await s.sandbox.whenReady(); await until(() => s.egress.status().registered, 'proxy inscrit');
  const b = await s.openBrowser(); const g = await attested(s, b.launchId);
  const t = await connectVia(r.service.proxyAddress().port, g); assert.equal(t.status, 200); t.socket.write('GO');
  const eg = s.egress.halt('arrêt d\'urgence'), sb = s.sandbox.halt('arrêt d\'urgence');
  const [e1, s1] = await Promise.all([eg.confirmed, sb.confirmed]);
  assert.equal(e1.ok, true); assert.equal(s1.ok, true);
  await closedWithin(t, 3000); assert.equal(t.errorCode, 'ECONNRESET');
  assert.equal(r.os.procs.size, 0, 'le périmètre du navigateur est terminé');
  assert.equal(r.service.state().halted, true);
  await assert.rejects(s.sandbox.launch({ launchId: 'c'.repeat(24) }), /refusé/);
  assert.notEqual((await connectVia(r.service.proxyAddress().port, g)).status, 200, 'l\'ancienne autorisation est morte');
  // reprise confirmée : rien n'est restauré
  await Promise.all([s.egress.resume(), s.sandbox.resume()]);
  await until(() => !r.service.state().halted && r.supervisor.view().halted === false, 'reprise');
  assert.notEqual((await connectVia(r.service.proxyAddress().port, g)).status, 200, 'toujours morte après la reprise');
  const b2 = await s.openBrowser(); const g2 = await attested(s, b2.launchId, 3);
  assert.equal((await connectVia(r.service.proxyAddress().port, g2)).status, 200, 'une NOUVELLE autorisation, liée au nouveau navigateur, fonctionne');
});

test('SI-6 — plantage du Studio puis nouveau Studio : le périmètre navigateur est terminé, le proxy s\'arrête de façon persistante, les anciennes autorisations ne servent plus, reprise confirmée requise', async () => {
  const r = await rig(); const s1 = studio(r);
  await s1.sandbox.whenReady(); await until(() => s1.egress.status().registered, 'proxy inscrit');
  const b = await s1.openBrowser(); const g = await attested(s1, b.launchId);
  const t = await connectVia(r.service.proxyAddress().port, g); assert.equal(t.status, 200);
  s1.sandbox.close(); s1.egress.close();       // le Studio « plante » : plus aucun bail
  const s2 = studio(r);                        // un nouveau Studio démarre (nouvelle session)
  await until(() => r.service.state().halted, 'arrêt persistant sur nouvelle session', 8000);
  await until(() => r.os.procs.size === 0, 'périmètre navigateur terminé');
  await closedWithin(t, 3000);
  assert.notEqual((await connectVia(r.service.proxyAddress().port, g)).status, 200);
  await assert.rejects(s2.sandbox.launch({ launchId: 'd'.repeat(24) }));
  await Promise.all([s2.egress.resume(), s2.sandbox.resume()]);
  await until(() => !r.service.state().halted, 'reprise');
  const b2 = await s2.openBrowser(); const g2 = await attested(s2, b2.launchId, 4);
  assert.equal((await connectVia(r.service.proxyAddress().port, g2)).status, 200);
  assert.notEqual((await connectVia(r.service.proxyAddress().port, g)).status, 200, 'l\'ancienne autorisation reste morte');
});

test('SI-7 — redémarrage du superviseur (nouvelle instance) alors que le Studio et le proxy tournent : preuve d\'une autre instance = sortie fermée ; aucune autorisation ne survit', async () => {
  const r = await rig(); const s = studio(r);
  await s.sandbox.whenReady(); await until(() => s.egress.status().registered, 'proxy inscrit');
  const b = await s.openBrowser(); const g = await attested(s, b.launchId);
  const t = await connectVia(r.service.proxyAddress().port, g); assert.equal(t.status, 200);
  await r.supervisor.stop();
  const os2 = fakeOs();
  const attestPort = r.ports.attest;
  const sup2 = createSandboxSupervisor({
    secret: S_SANDBOX, controlBind: { host: '127.0.0.1', port: r.ports.sup }, attestation: { secret: S_ATTEST, bind: { host: '127.0.0.1', port: attestPort } },
    launchers: { chromium: async () => { const pid = os2.spawn(); return { pid, once() {}, stop: async () => os2.procs.delete(pid), endpoint: 'ws://x' }; } },
    prove: () => ({ init: true, scope: 'pid_1', reason: null }), table: os2.table, signal: os2.signal, alive: os2.alive, listPids: os2.pids, graceMs: 50, forceMs: 50
  });
  await sup2.start(); cleanup.push(() => sup2.stop());
  await closedWithin(t, 6000);
  await until(() => r.service.state().halted, 'arrêt persistant du proxy');
  assert.notEqual((await connectVia(r.service.proxyAddress().port, g)).status, 200);
});

test('SI-8 — un navigateur lancé mais jamais inscrit par le Studio dans le délai est terminé par le superviseur', async () => {
  const r = await rig({ registerMs: 300 }); const s = studio(r);
  await s.sandbox.whenReady();
  const intent = s.registry.intend({ kind: 'chromium' });
  await s.sandbox.launch({ launchId: intent.launchId });
  assert.equal(r.os.procs.size, 1);
  await until(() => r.os.procs.size === 0, 'navigateur non inscrit terminé', 3000);
  assert.equal(r.supervisor.view().halted, true);
});

test('SI-9 — porte de sécurité du Studio fermée : le périmètre navigateur est terminé et le proxy ferme sa sortie ; rien n\'est relancé tout seul à la réouverture de la porte', async () => {
  const r = await rig(); const s = studio(r);
  await s.sandbox.whenReady(); await until(() => s.egress.status().registered, 'proxy inscrit');
  const b = await s.openBrowser(); const g = await attested(s, b.launchId);
  const t = await connectVia(r.service.proxyAddress().port, g); assert.equal(t.status, 200);
  s.gate.open = false;
  await until(() => r.os.procs.size === 0, 'périmètre terminé porte fermée');
  await closedWithin(t, 4000);
  s.gate.open = true; await sleep(600);
  assert.equal(r.os.procs.size, 0, 'rien n\'est relancé tout seul');
  assert.notEqual((await connectVia(r.service.proxyAddress().port, g)).status, 200);
});
