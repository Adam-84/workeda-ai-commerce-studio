// Phase 14.3 bis — de bout en bout avec un VRAI Chromium : Studio → Browser Center (moteur réel) → superviseur → registre durable → Chromium → proxy de sortie → serveur fictif.
// Même chaîne que la production, sans conteneur : le superviseur et le proxy sont des services réels du même processus de test, Chromium est lancé par le LANCEUR DU SUPERVISEUR
// (src/sandbox-chromium-launcher.js, serveur Playwright) et le moteur s'y connecte APRÈS l'inscription durable. Aucun accès Internet : le « serveur externe » est une socket locale.
// Exige un Chromium : ARCHIPEL_BROWSER_E2E=1 (canal éventuel : ARCHIPEL_BROWSER_CHANNEL). Les identités de processus sont synthétiques ici (table simplifiée) ; le vrai /proc est éprouvé
// dans le laboratoire Docker.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBrowserManager } from '../src/browser-engine.js';
import { controlRequest } from '../src/control-channel.js';
import { createEgressService } from '../src/egress-service.js';
import { createEgressClient } from '../src/egress-client.js';
import { createSandboxSupervisor } from '../src/sandbox-supervisor.js';
import { createChromiumLauncher } from '../src/sandbox-chromium-launcher.js';
import { createSandboxClient } from '../src/sandbox-client.js';
import { createSupervisedLauncher } from '../src/supervised-launcher.js';
import { createProcessRegistry } from '../src/process-registry.js';

const skip = !process.env.ARCHIPEL_BROWSER_E2E;
const S_SANDBOX = 'Zk3-vN8qLw5_TpR2xYb7mHc4dJgAe9UsF6oQi1Vn', S_ATTEST = 'Qm7_Xr2-Lp9vTn4Bc8Wd5Hj3Fg6Ae1UsZo0Ni7Yk', S_EGRESS = 'k7Qp-2xV9mLr_TnB4wZc8yHd5JfAe3GsU1oN6iXb';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, label, ms = 15_000) => { const end = Date.now() + ms; while (!(await cond())) { if (Date.now() > end) throw new Error(`délai dépassé : ${label}`); await sleep(40); } };
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const cleanup = [];
test.afterEach(async () => { while (cleanup.length) { try { await cleanup.pop()(); } catch { /* déjà fermé */ } } });
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
// Table d'identité simplifiée : un processus vivant a l'identité (numéro, « chromium », heure de départ constante par numéro).
class LiveTable extends Map { get(pid) { return alive(pid) ? { ppid: 1, name: 'chromium', start: `L${pid}` } : undefined; } }

async function chain() {
  const hellos = [], sockets = new Set();
  const org = net.createServer((s) => { sockets.add(s); s.on('error', () => {}); s.on('close', () => sockets.delete(s)); s.once('data', (d) => { hellos.push(d[0]); s.destroy(); }); });
  await new Promise((r) => org.listen(0, '127.0.0.1', r)); cleanup.push(() => { for (const s of sockets) s.destroy(); org.close(); });
  const [attest, sup, egressCtl, ws] = [await freePort(), await freePort(), await freePort(), await freePort()];
  const supervisor = createSandboxSupervisor({
    secret: S_SANDBOX, controlBind: { host: '127.0.0.1', port: sup }, attestation: { secret: S_ATTEST, bind: { host: '127.0.0.1', port: attest } },
    launchers: { chromium: createChromiumLauncher({ wsHost: '127.0.0.1', wsPorts: [ws, ws + 1], channel: process.env.ARCHIPEL_BROWSER_CHANNEL || undefined, chromiumSandbox: process.platform === 'linux' }) },
    prove: () => ({ init: true, scope: 'pid_1', reason: null }), table: async () => ({ ok: true, table: new LiveTable() }), listPids: () => supervisor.children().map((c) => c.pid),
    signal: (pid, level) => { try { process.kill(pid, level === 'KILL' ? 'SIGKILL' : 'SIGTERM'); } catch { /* déjà parti */ } }, alive, graceMs: 500, forceMs: 1000
  });
  await supervisor.start(); cleanup.push(() => supervisor.stop());
  const dir = mkdtempSync(join(tmpdir(), 'archipel-sbx-e2e-')); cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const service = createEgressService({
    allowlist: ['example.com'], dnsServers: ['127.0.0.1:9'], secret: S_EGRESS, stateFile: join(dir, 'halt.json'), proxyBind: { host: '127.0.0.1', port: 0 }, controlBind: { host: '127.0.0.1', port: egressCtl },
    resolver: { lookup: async () => [{ address: '93.184.216.34', family: 4 }], cancel() {}, status: () => ({ servers: 1, inflight: 0 }) }, dial: async () => net.connect(org.address().port, '127.0.0.1'),
    supervisor: (challenge) => controlRequest({ host: '127.0.0.1', port: attest, secret: S_ATTEST, path: '/v1/attest', body: { challenge }, timeoutMs: 650 })
  });
  await service.start(); cleanup.push(() => service.stop());
  const registry = createProcessRegistry({ dir: join(dir, 'registry'), refreshMs: 0 });
  const gate = { open: true }, gateFn = () => (gate.open ? { open: true, reasons: [] } : { open: false, reasons: ['test'] });
  const sandbox = createSandboxClient({ host: '127.0.0.1', port: sup, secret: S_SANDBOX, registry, requireIsolation: false, leaseEveryMs: 150, leaseTtlMs: 3000 });
  const egress = createEgressClient({ host: '127.0.0.1', port: egressCtl, secret: S_EGRESS, registry, requireIsolation: false, leaseEveryMs: 150, leaseTtlMs: 3000, session: sandbox.session() });
  sandbox.bindGate(gateFn); egress.bindGate(gateFn); sandbox.open(); egress.open(); cleanup.push(() => { sandbox.close(); egress.close(); });
  const servers = [];
  const supervised = createSupervisedLauncher({ sandbox });
  const launcher = async (channel, beacon) => { const s = await supervised(channel, beacon); servers.push(s); return s; };
  const engine = createBrowserManager({
    profiles: ['lucas', 'ryan', 'harper'], launcher,
    processObserver: {
      intend: ({ mode }) => { const r = registry.intend({ kind: 'chromium', mode }); return r.ok ? { ok: true, arg: r.arg, env: r.env, launchId: r.launchId, abandon: () => registry.abandonIntent(r.launchId) } : { ok: false, reason: r.reason }; },
      openedRemote: (i) => registry.enrollBrowser(i), closedRemote: (launchId) => registry.forgetRemote('browser-' + launchId),
      failed: ({ id, reason }) => registry.noteFailure(id, reason), recovered: (id) => registry.clearFailure(id)
    }
  });
  cleanup.push(() => engine.close());
  await sandbox.whenReady(); await until(() => egress.status().registered, 'proxy inscrit');
  return { engine, supervisor, service, registry, sandbox, egress, servers, hellos, gate, dir, attest, ports: { ws } };
}
const command = (c, id, action, args = {}) => c.engine.command({ id, action, ...args });
async function active(c, id) { await until(async () => { const s = (await command(c, id, 'status')).state; assert.ok(!['launch_failed', 'disconnected', 'expired'].includes(s), s); return s === 'active'; }, 'session active'); }
const registryEntries = (c) => readdirSync(join(c.dir, 'registry')).filter((f) => /^browser-[0-9a-f]{24}.json$/.test(f));
async function attestedSessions(c) { const challenge = 'a'.repeat(48); const r = await controlRequest({ host: '127.0.0.1', port: c.attest, secret: S_ATTEST, path: '/v1/attest', body: { challenge } }); assert.equal(r.challenge, challenge); return r; }

test('CE-1 — chaque session du Browser Center passe par le superviseur : Chromium dans le périmètre du superviseur, identité inscrite durablement, attestée, fixtures et prise de contrôle manuelle intactes, deux sessions au plus', { skip }, async () => {
  const c = await chain();
  const a = c.engine.request({ profile: 'lucas' }), b = c.engine.request({ profile: 'ryan' }), third = c.engine.request({ profile: 'harper' });
  assert.equal(third.state, 'queued');
  await active(c, a.id); await active(c, b.id);
  assert.equal(c.supervisor.children().length, 2, 'les deux navigateurs vivent dans le périmètre du superviseur');
  assert.equal(c.servers.length, 2); assert.ok(c.servers.every((s) => s.remote && s.browser), 'aucun navigateur local : tous lancés par le superviseur');
  assert.equal(registryEntries(c).length, 2, 'une entrée durable par navigateur');
  assert.equal(c.registry.status().intents, 0, 'aucune intention en attente');
  assert.equal((await attestedSessions(c)).sessions.length, 2);
  assert.equal((await command(c, third.id, 'status')).state, 'queued', 'plafond de deux navigateurs simultanés');
  const [{ id: tab }] = await command(c, a.id, 'tabs');
  const metrics = await command(c, a.id, 'metrics');
  assert.ok(metrics.processes >= 1, 'les processus du navigateur distant sont comptés'); assert.equal(metrics.rssBytes, null, 'jamais de lecture du /proc local pour un navigateur d’un autre conteneur (les numéros ne désignent rien ici)');
  await command(c, a.id, 'navigate', { tab, url: 'https://archipel.test/' });
  assert.match((await command(c, a.id, 'inspect', { tab })).dom, /Boutique fictive/);
  const manual = await c.engine.ownerCommand({ id: a.id, action: 'take' });
  await assert.rejects(command(c, a.id, 'click', { tab, target: 'save' }), { status: 409 });
  await c.engine.ownerCommand({ id: a.id, action: 'release' }, manual.lease);
  await c.engine.ownerCommand({ id: a.id, action: 'resume' });
  await command(c, a.id, 'stop');
  await until(() => c.supervisor.children().length === 1, 'le navigateur fermé quitte le périmètre');
  await until(() => registryEntries(c).length === 1, 'entrée durable retirée');
});

test('CE-2 — le vrai Chromium traverse le proxy avec l\'autorisation LIÉE à son identité vers le serveur fictif ; sans cette autorisation, ou sans proxy, il ne sort pas', { skip }, async () => {
  const c = await chain();
  const s = c.engine.request({ profile: 'lucas' }); await active(c, s.id);
  const server = c.servers.at(-1), launchId = server.remote.launchId;
  const proxyUrl = `http://127.0.0.1:${c.service.proxyAddress().port}`;
  // grand refus : un identifiant qui n'est pas celui d'un navigateur attesté
  await assert.rejects(c.egress.grant({ agent: 'a', missionId: 'm', runId: 'r', sessionId: 'e'.repeat(24) }), (e) => e.code === 'browser_unverified');
  let grant = null; await until(async () => { try { grant = await c.egress.grant({ agent: 'lucas', missionId: 'm1', runId: 'r1', sessionId: launchId }); return true; } catch { return false; } }, 'autorisation liée au navigateur');
  // avec les identifiants de CE navigateur : le tunnel s'établit jusqu'au serveur fictif (le TLS n'aboutit pas : c'est une socket brute, seul le premier octet du ClientHello compte)
  const withGrant = await server.browser.newContext({ proxy: { server: proxyUrl, username: grant.username, password: grant.password } });
  const page = await withGrant.newPage();
  await page.goto('https://example.com/', { timeout: 8000 }).catch(() => {});
  await until(() => c.hellos.length > 0, 'le serveur fictif a reçu des octets via le tunnel');
  assert.equal(c.hellos[0], 0x16, 'premier octet d\'un ClientHello TLS : le trafic de Chromium a traversé le proxy');
  assert.ok(c.service.proxy.status().totals.allowed >= 1);
  // sans proxy (contexte par défaut) : aucune sortie, et le proxy ne voit rien de plus
  const before = c.service.proxy.status().totals.allowed + c.service.proxy.status().totals.denied;
  const bare = await server.browser.newContext(); const p2 = await bare.newPage();
  const failure = await p2.goto('http://203.0.113.9/', { timeout: 6000 }).then(() => null, (e) => String(e.message));
  assert.match(failure ?? '', /ERR_PROXY_CONNECTION_FAILED|Timeout/);
  assert.equal(c.service.proxy.status().totals.allowed + c.service.proxy.status().totals.denied, before);
  // mauvais mot de passe : refusé par le proxy (aucun nouveau tunnel)
  const allowed = c.service.proxy.status().totals.allowed;
  const wrong = await server.browser.newContext({ proxy: { server: proxyUrl, username: grant.username, password: 'x'.repeat(40) } });
  await (await wrong.newPage()).goto('https://example.com/', { timeout: 6000 }).catch(() => {});
  assert.equal(c.service.proxy.status().totals.allowed, allowed);
});

test('CE-3 — le processus Chromium meurt (ou est tué) : session fermée, entrée durable retirée, périmètre vide, autorisation révoquée et tunnel coupé', { skip }, async () => {
  const c = await chain();
  const s = c.engine.request({ profile: 'lucas' }); await active(c, s.id);
  const server = c.servers.at(-1), launchId = server.remote.launchId;
  let grant = null; await until(async () => { try { grant = await c.egress.grant({ agent: 'lucas', missionId: 'm1', runId: 'r1', sessionId: launchId }); return true; } catch { return false; } }, 'autorisation');
  process.kill(c.supervisor.children()[0].pid, 'SIGKILL');
  await until(async () => ['disconnected', 'launch_failed', 'closed', 'expired', 'stopped'].includes((await command(c, s.id, 'status').catch(() => ({ state: 'stopped' }))).state) || c.supervisor.children().length === 0, 'session fermée');
  await until(() => c.supervisor.children().length === 0, 'périmètre vide', 8000);
  await until(() => c.service.proxy.status().grants.active === 0, 'autorisation révoquée', 6000);
  await until(() => registryEntries(c).length === 0, 'entrée durable retirée', 8000);
  assert.ok(grant);
});

test('CE-4 — arrêt d\'urgence avec un vrai Chromium : sessions fermées, périmètre terminé, aucun lancement possible avant la reprise confirmée ; après reprise une nouvelle session fonctionne', { skip }, async () => {
  const c = await chain();
  const s = c.engine.request({ profile: 'lucas' }); await active(c, s.id);
  const eg = c.egress.halt('urgence'), sb = c.sandbox.halt('urgence');
  await Promise.all([eg.confirmed, sb.confirmed]);
  await until(() => c.supervisor.children().length === 0, 'périmètre terminé');
  const refused = c.engine.request({ profile: 'ryan' });
  await until(async () => (await command(c, refused.id, 'status').catch(() => ({ state: 'gone' }))).state !== 'queued', 'lancement refusé', 8000);
  assert.notEqual((await command(c, refused.id, 'status').catch(() => ({ state: 'gone' }))).state, 'active', 'aucun navigateur avant la reprise');
  assert.equal(c.supervisor.children().length, 0);
  // la session refusée est abandonnée (sinon une session encore en attente se lancerait d'elle-même à la reprise : ce n'est pas ce qui est éprouvé ici)
  await command(c, refused.id, 'stop').catch(() => {});
  // reprise confirmée : le superviseur et le proxy se rouvrent, et une NOUVELLE session passe de nouveau par le superviseur
  await Promise.all([c.egress.resume(), c.sandbox.resume()]);
  await c.sandbox.whenReady(15_000);
  const again = c.engine.request({ profile: 'harper' }); await active(c, again.id);
  assert.equal(c.supervisor.children().length, 1, 'exactement un navigateur : la nouvelle session, passée par le superviseur');
});
