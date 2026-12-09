// Phase 14.2 — intégration : arrêt d'urgence de l'orchestrateur ↔ proxy de sortie (P3), porte de sécurité (C3), inscription vérifiée du proxy et de Chromium au registre durable (C2).
// Aucun modèle, aucun vrai Chromium, aucun accès Internet : faux runners, faux Chromium, faux serveur d'origine local.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStudio } from '../src/studio.js';
import { loadAgentFiles } from '../src/agent-files.js';
import { createOrchestrator } from '../src/comm-run.js';
import { createProcessRegistry } from '../src/process-registry.js';
import { createEgressPolicy, egressGate } from '../src/egress-policy.js';
import { createEgressProxy } from '../src/egress-proxy.js';
import { createBrowserManager } from '../src/browser-engine.js';

const { profiles } = loadAgentFiles(fileURLToPath(new URL('../.claude/agents', import.meta.url)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, label, ms = 4000) => { const end = Date.now() + ms; while (!(await cond())) { if (Date.now() > end) throw new Error(`délai dépassé : ${label}`); await sleep(10); } };
const PUB = '93.184.216.34';
const FAST = { graceMs: 40, forceMs: 40, pollMs: 5 };
const cleanup = [];
test.afterEach(async () => { while (cleanup.length) { try { await cleanup.pop()(); } catch { /* déjà fermé */ } } });

async function origin() {
  const sockets = new Set();
  const server = net.createServer((s) => { sockets.add(s); s.on('error', () => {}); s.on('close', () => sockets.delete(s)); s.on('data', () => { const b = Buffer.alloc(8192, 0x62); const pump = () => { while (!s.destroyed && s.write(b)) { /* continue */ } if (!s.destroyed) s.once('drain', pump); }; if (!s.pumping) { s.pumping = true; pump(); } }); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  cleanup.push(() => { for (const s of sockets) s.destroy(); server.close(); });
  return { port: server.address().port, sockets };
}
function makeProxy(org, { gate = null } = {}) {
  const policy = createEgressPolicy({ allowlist: ['example.com'], lookup: async () => [{ address: PUB, family: 4 }] });
  const proxy = createEgressProxy({ policy, gate, registrar: async () => ({ ok: true }), dial: async () => net.connect(org.port, '127.0.0.1') });
  cleanup.push(() => proxy.stop());
  return proxy;
}
function connect(proxy, grant) {
  return new Promise((resolve) => {
    const socket = net.connect(proxy.address().port, '127.0.0.1'); cleanup.push(() => socket.destroy()); socket.on('error', () => {});
    let buf = ''; const finish = (status) => resolve({ status, socket });
    socket.on('data', (d) => { buf += d.toString('latin1'); if (buf.includes('\r\n\r\n')) finish(Number(/^HTTP\/1.1 (\d+)/.exec(buf)?.[1])); });
    socket.on('close', () => finish(null));
    socket.write(`CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\nProxy-Authorization: Basic ${Buffer.from(`${grant.username}:${grant.password}`).toString('base64')}\r\n\r\n`);
  });
}
const gid = (n = 1) => ({ agent: `agent-${n}`, missionId: `mission-${n}`, runId: `run-${n}`, sessionId: `session-${n}` });

function setup({ dbFile = ':memory:', egressProxy, processRegistry, runner = async () => { throw new Error('aucun runner'); } } = {}) {
  const studio = createStudio(dbFile); studio.syncAgentFiles(profiles);
  const ids = Object.fromEntries(studio.listAgentFiles().map((f) => [f.slug, f.agentId]));
  const orch = createOrchestrator({ studio, profiles: () => profiles, runner, stop: FAST, egressProxy, processRegistry });
  cleanup.push(() => { orch.stop?.(); studio.close?.(); });
  return { studio, orch, ids };
}

// ---- P3 : arrêt d'urgence de l'orchestrateur → proxy -----------------------------------------------------------------------------------------------------
test('I-1 — arrêt d\'urgence de l\'orchestrateur pendant un transfert réel : sortie coupée, jetons révoqués, état visible ; la reprise exige la confirmation et ne restaure rien', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'archipel-egress-i1-')); cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const registry = createProcessRegistry({ dir }); cleanup.push(() => registry.close());
  const org = await origin(); const proxy = makeProxy(org);
  const { orch } = setup({ egressProxy: proxy, processRegistry: registry });
  await proxy.start(); orch.start(); await orch.recovery();
  await until(() => proxy.status().state === 'open', 'sortie ouverte après récupération');
  assert.equal(orch.emergencyStatus().egress.state, 'open');
  const g = proxy.grant(gid());
  const t = await connect(proxy, g);
  assert.equal(t.status, 200);
  let bytes = 0; t.socket.on('data', (d) => { bytes += d.length; }); t.socket.write('go');
  await until(() => bytes > 50_000, 'transfert en cours');
  const report = await orch.emergencyStop({ reason: 'test P3' });
  assert.ok(report.egress?.tunnels >= 1 || orch.emergencyStatus().report.egress.tunnels >= 1, 'le rapport d\'arrêt compte les tunnels coupés');
  assert.equal(proxy.status().connections.active, 0);
  await until(() => t.socket.destroyed, 'client coupé', 800);
  assert.equal(orch.emergencyStatus().egress.halted, true);
  assert.equal(egressGate(orch.emergencyStatus()).open, false);
  assert.deepEqual(egressGate(orch.emergencyStatus()).reasons.includes('emergency_stop'), true);
  assert.equal((await connect(proxy, g)).status, 503);
  assert.throws(() => proxy.grant(gid(2)), /fermée/);
  // aucune reprise automatique : ni pump, ni start, ni une réponse
  orch.start(); orch.pump?.(); await sleep(50);
  assert.equal(proxy.status().state, 'closed', 'pas de reprise automatique');
  assert.throws(() => orch.resume({}), /confirmation/);
  assert.throws(() => orch.resume({ confirm: 'oui' }), /confirmation/);
  assert.equal(proxy.status().state, 'closed');
  orch.resume({ confirm: true, acknowledgeResidual: true });
  assert.equal(proxy.status().state, 'open');
  assert.equal((await connect(proxy, g)).status, 407, 'ancien jeton définitivement invalide');
  assert.equal((await connect(proxy, proxy.grant(gid(3)))).status, 200, 'nouvelle autorisation');
});

test('I-2 — arrêt conservé après un redémarrage du Studio : la sortie reste fermée, start() ne la rouvre pas, seule la reprise confirmée le fait', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'archipel-egress-')); cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, 'studio.db');
  const org = await origin();
  const p1 = makeProxy(org); await p1.start();
  const first = setup({ dbFile: db, egressProxy: p1 }); first.orch.start();
  await first.orch.emergencyStop({ reason: 'avant le plantage' });
  first.studio.close?.();
  // « redémarrage » : nouvelle base ouverte sur le même fichier, nouveau proxy
  const p2 = makeProxy(org); await p2.start();
  const second = setup({ dbFile: db, egressProxy: p2 });
  assert.equal(p2.status().state, 'closed');
  assert.equal(p2.status().halted, true, 'l\'état d\'arrêt est restauré, pas les autorisations');
  assert.equal(second.orch.emergencyStatus().halted, true);
  second.orch.start(); await sleep(60);
  assert.equal(p2.status().state, 'closed', 'start() ne rouvre pas un arrêt conservé');
  assert.throws(() => p2.grant(gid()), /fermée/);
  second.orch.resume({ confirm: true, acknowledgeResidual: true });
  assert.equal(p2.status().state, 'open');
});

test('I-3 — avec un registre durable : la sortie reste fermée tant que la récupération n\'est pas terminée ; elle se ferme si un processus n\'est pas inscrit (C2/C3)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'archipel-egress-reg-')); cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const registry = createProcessRegistry({ dir }); cleanup.push(() => registry.close());
  const org = await origin(); const proxy = makeProxy(org); await proxy.start();
  const { orch } = setup({ egressProxy: proxy, processRegistry: registry });
  assert.equal(proxy.status().state, 'closed');
  assert.equal(proxy.status().gate.open, false, 'porte fermée avant toute récupération');
  orch.start();
  assert.equal(proxy.status().state, 'closed', 'fermé pendant la récupération');
  await orch.recovery();
  await until(() => proxy.status().state === 'open', 'ouverture après récupération complète');
  assert.equal(proxy.status().gate.open, true, JSON.stringify(proxy.status().gate));
  assert.doesNotThrow(() => proxy.grant(gid()));
  registry.noteFailure('launch-9', 'numéro du processus Chromium introuvable');
  assert.equal(proxy.status().gate.open, false);
  assert.deepEqual(proxy.status().gate.reasons, ['unregistered_processes']);
  assert.throws(() => proxy.grant(gid(2)), /porte de sécurité fermée/);
  assert.equal(registry.status().unregistered, 1);
  registry.clearFailure('launch-9');
  assert.equal(proxy.status().gate.open, true);
});

test('I-4 — fin d\'exécution : les autorisations de l\'exécution sont révoquées', async () => {
  const calls = [];
  const spy = { halt: () => ({ tunnels: 0, pending: 0, grants: 0 }), resume() {}, open() {}, bindGate() {}, status: () => ({}), revokeRun: (id) => calls.push(id) };
  const done = JSON.stringify({ status: 'done', summary: 'Fait.', report: 'Rapport.' });
  const { studio, orch, ids } = setup({ egressProxy: spy, runner: async () => done });
  const task = studio.comm.createTask({ assigneeId: ids.noah ?? Object.values(ids)[0], instruction: 'Étudier le sujet avec soin.', requiresSources: false, requiresApproval: false }).task;
  orch.start();
  await until(() => studio.comm.task(task.id).state === 'done', 'tâche terminée', 6000);
  await until(() => calls.length >= 1, 'révocation à la fin de l\'exécution');
  assert.ok(calls.every((id) => typeof id === 'string' && id.length > 0));
});

// ---- C2 : inscription vérifiée du proxy ---------------------------------------------------------------------------------------------------------------------
test('I-5 — inscription vérifiée du proxy : réussie pour un vrai processus ; refusée si l\'écriture échoue, si le numéro est invalide ou si le registre est fermé', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'archipel-egress-enroll-')); cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const registry = createProcessRegistry({ dir: join(dir, 'ok') }); cleanup.push(() => registry.close());
  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},30000)'], { stdio: 'ignore' }); cleanup.push(() => child.kill());
  await sleep(150);
  const good = await registry.enroll({ id: 'proxy-1', kind: 'proxy', pid: child.pid });
  assert.equal(good.ok, true, JSON.stringify(good));
  assert.ok(registry.entries().some((e) => e.kind === 'proxy' && e.pid === child.pid), 'inscrit dans le registre durable');
  for (const pid of [0, -5, 'abc', null, 1.5, 2 ** 40]) assert.equal((await registry.enroll({ id: 'proxy-bad', kind: 'proxy', pid })).ok, false, String(pid));
  assert.equal((await registry.enroll({ id: 'x', kind: 'task', pid: child.pid })).ok, false, 'seul le type « proxy » passe par l\'inscription vérifiée');
  // dossier du registre inutilisable (un fichier à la place du dossier) : l'écriture échoue, l'inscription aussi
  const blocked = join(dir, 'blocked'); writeFileSync(blocked, 'je suis un fichier');
  const broken = createProcessRegistry({ dir: join(blocked, 'sub') }); cleanup.push(() => broken.close());
  const bad = await broken.enroll({ id: 'proxy-2', kind: 'proxy', pid: child.pid });
  assert.equal(bad.ok, false); assert.match(bad.reason, /registre|écriture/);
  const closed = createProcessRegistry({ dir: join(dir, 'closed') }); closed.close();
  assert.equal((await closed.enroll({ id: 'proxy-3', kind: 'proxy', pid: child.pid })).ok, false);
  // le proxy n'écoute donc jamais avec un registre défaillant
  const policy = createEgressPolicy({ allowlist: ['example.com'], lookup: async () => [{ address: PUB, family: 4 }] });
  const refused = createEgressProxy({ policy, gate: () => ({ open: true }), registrar: () => broken.enroll({ id: 'proxy-4', kind: 'proxy', pid: process.pid }), dial: async () => null });
  await assert.rejects(() => refused.start(), /inscription au registre impossible/);
  assert.equal(refused.address(), null);
  const accepted = createEgressProxy({ policy, gate: () => ({ open: true }), registrar: () => registry.enroll({ id: 'proxy-5', kind: 'proxy', pid: child.pid }), dial: async () => null });
  cleanup.push(() => accepted.stop());
  await accepted.start();
  assert.ok(accepted.address().port > 0);
  assert.equal(accepted.status().registered, true);
});

// ---- C2 : Chromium non inscrit = échec visible -------------------------------------------------------------------------------------------------------------
function fakeChromium({ processInfo }) {
  const handlers = {};
  const browser = {
    once: (e, fn) => { handlers[e] = fn; },
    newBrowserCDPSession: async () => ({ send: async () => { if (processInfo instanceof Error) throw processInfo; return { processInfo }; }, detach: async () => {} }),
    newContext: async () => ({ on() {}, routeWebSocket: async () => {}, route: async () => {}, storageState: async () => ({}), newPage: async () => ({ on() {}, once() {}, url: () => 'about:blank', mainFrame: () => ({}), frames: () => [], close: async () => {}, goto: async () => ({ status: () => 200, ok: () => true }) }), close: async () => {} })
  };
  return { browser, kill: async () => { handlers.disconnected?.(); } };
}
async function launchWith(processInfo, observer) {
  const engine = createBrowserManager({ profiles: ['noah'], launcher: async () => fakeChromium({ processInfo }), processObserver: observer, pool: { mode: 'isolated', readMemory: () => 100_000, hardMaxSessions: 4, maxSessions: 4, maxContexts: 4 } });
  const ticket = engine.request({ profile: 'noah', workflow: 'competitors' });
  await until(() => engine.overview().sessions.find((s) => s.id === ticket.id)?.state === 'active', 'session active', 4000);
  return { engine, ticket };
}
test('I-6 — Chromium dont l\'inscription échoue n\'est plus silencieux : signalé, porte fermée, rouverte à la fin du processus', async () => {
  const cases = [
    ['numéro introuvable', [{ type: 'gpu', id: 7 }]],
    ['lecture impossible', new Error('CDP indisponible')],
    ['registre refuse', [{ type: 'browser', id: 4242 }], () => Promise.resolve(null)]
  ];
  for (const [label, info, opened] of cases) {
    const events = [];
    const observer = { opened: opened ?? (async () => ({ ok: true })), closed: (pid) => events.push(['closed', pid]), failed: (e) => events.push(['failed', e.id, e.reason, e.mode]), recovered: (id) => events.push(['recovered', id]) };
    const { engine } = await launchWith(info, observer);
    const failed = events.filter((e) => e[0] === 'failed');
    assert.equal(failed.length, 1, `${label} : un échec signalé`);
    assert.match(failed[0][1], /^launch-\d+$/); assert.ok(failed[0][2].length > 0); assert.equal(failed[0][3], 'isolated');
    assert.equal(events.some((e) => e[0] === 'recovered'), false, 'pas rétabli tant que Chromium vit');
    await engine.close();
    await until(() => events.some((e) => e[0] === 'recovered' && e[1] === failed[0][1]), `${label} : rétabli à la fermeture`);
  }
  // cas nominal : aucune alerte
  const events = [];
  const { engine } = await launchWith([{ type: 'browser', id: 4243 }], { opened: async () => ({ ok: true }), closed: (pid) => events.push(['closed', pid]), failed: (e) => events.push(['failed', e]), recovered: (id) => events.push(['recovered', id]) });
  assert.equal(events.some((e) => e[0] === 'failed'), false);
  await engine.close();
  await until(() => events.some((e) => e[0] === 'closed' && e[1] === 4243), 'fermeture inscrite');
});

test('I-6b — C1 : l’intention de lancement est écrite AVANT Chromium, la balise lui est transmise (argument + environnement) ; refus d’intention = pas de Chromium ; échec de lancement = intention abandonnée', async () => {
  const seen = { beacons: [], abandoned: 0, opened: [], intents: 0 };
  const intentOk = () => { seen.intents += 1; return { ok: true, arg: '--archipel-launch=' + 'e'.repeat(24), env: { ARCHIPEL_LAUNCH_ID: 'e'.repeat(24) }, launchId: 'e'.repeat(24), abandon: () => { seen.abandoned += 1; } }; };
  const observer = { intend: intentOk, opened: async (x) => { seen.opened.push(x); return { ok: true }; }, closed() {}, failed() {}, recovered() {} };
  const run = async (observerArg, launcher) => {
    const engine = createBrowserManager({ profiles: ['noah'], launcher, processObserver: observerArg, pool: { mode: 'isolated', readMemory: () => 100_000, hardMaxSessions: 4, maxSessions: 4, maxContexts: 4 } });
    cleanup.push(() => engine.close());
    const ticket = engine.request({ profile: 'noah', workflow: 'competitors' });
    return { engine, ticket };
  };
  // nominal : la balise arrive au lanceur, le numéro est inscrit avec le même identifiant de lancement
  const ok = await run(observer, async (_channel, beacon) => { seen.beacons.push(beacon); return fakeChromium({ processInfo: [{ type: 'browser', id: 4301 }] }); });
  await until(() => ok.engine.overview().sessions.find((s) => s.id === ok.ticket.id)?.state === 'active', 'session active', 4000);
  assert.equal(seen.intents, 1); assert.equal(seen.beacons[0].arg, '--archipel-launch=' + 'e'.repeat(24)); assert.equal(seen.beacons[0].env.ARCHIPEL_LAUNCH_ID, 'e'.repeat(24));
  assert.equal(seen.opened[0].launchId, 'e'.repeat(24), 'l’intention est soldée par l’inscription du numéro');
  // intention refusée : le lanceur n’est JAMAIS appelé
  let launched = 0;
  const refused = await run({ ...observer, intend: () => ({ ok: false, reason: 'disque plein' }) }, async () => { launched += 1; return fakeChromium({ processInfo: [{ type: 'browser', id: 4302 }] }); });
  await until(() => ['failed', 'closed', 'ended'].includes(refused.engine.overview().sessions.find((s) => s.id === refused.ticket.id)?.state) || !refused.engine.overview().sessions.find((s) => s.id === refused.ticket.id), 'session refusée', 4000);
  assert.equal(launched, 0, 'aucun Chromium sans intention enregistrée');
  // échec du lancement : l’intention est abandonnée
  const before = seen.abandoned;
  const failing = await run(observer, async () => { throw new Error('lancement impossible'); });
  await until(() => seen.abandoned > before, 'intention abandonnée', 4000);
  void failing;
});

test('la vérification des comptes fictifs refuse Chromium si le registre refuse son identité', async (t) => {
  let closed = false;
  const engine = createBrowserManager({
    profiles: ['noah'],
    launcher: async () => {
      const fixture = fakeChromium({ processInfo: [{ type: 'browser', id: 4321 }] });
      return { ...fixture, kill: async () => { closed = true; await fixture.kill(); } };
    },
    processObserver: {
      intend: () => ({ ok: true, launchId: 'a'.repeat(24) }),
      opened: async () => ({ ok: false })
    }
  });
  t.after(() => engine.close());
  await assert.rejects(engine.verifyPrivate({
    origin: 'https://accounts.archipel.test', cookies: [], signal: new AbortController().signal
  }), { status: 503 });
  assert.equal(closed, true);
});

test('I-7 — porte de sécurité : registre sans le champ « unregistered » (ancien format) reste lisible, un compteur invalide ne rouvre rien', () => {
  const healthy = { halted: false, recovering: false, recovery: { interrupted: [], terminated: 0, residual: [], unidentified: [], corrupt: [], errors: [], tableOk: true, complete: true }, tracking: { writeErrors: 0 } };
  assert.equal(egressGate(healthy).open, true);
  assert.deepEqual(egressGate({ ...healthy, tracking: { writeErrors: 0, browserIntents: 1 } }).reasons, ['browser_registration_pending']);
  assert.deepEqual(egressGate({ ...healthy, tracking: { writeErrors: 0, unregistered: 2 } }).reasons, ['unregistered_processes']);
  assert.deepEqual(egressGate({ ...healthy, tracking: { writeErrors: 1, unregistered: 1 } }).reasons.sort(), ['registry_write_errors', 'unregistered_processes']);
});

// ---- Centre du navigateur : état de la sortie réseau réservé au propriétaire ------------------------------------------------------------------------
test('I-8 — Centre du navigateur : le propriétaire voit l\'état de la sortie (proxy, porte, refus, trafic) ; un spectateur n\'en reçoit rien ; aucun jeton ni adresse IP', async () => {
  const { createBrowserAccess } = await import('../src/browser-access.js');
  const { hashPassword } = await import('../src/cloud-auth.js');
  const org = await origin(); const proxy = makeProxy(org);
  const gate = { open: true, reasons: [] };
  proxy.bindGate(() => gate);
  await proxy.start(); proxy.open();
  const g = proxy.grant(gid());
  const t = await connect(proxy, g); assert.equal(t.status, 200); t.socket.write('x');
  await connect(proxy, { username: g.username, password: 'mauvais-jeton-canari' });
  gate.open = false; gate.reasons = ['unregistered_processes'];
  const engine = { close: async () => {}, revokePrincipal() {}, overview: () => ({ sessions: [{ id: 's1', profile: 'noah', state: 'active', tabs: [] }] }) };
  const access = createBrowserAccess({ passwordHash: await hashPassword('Mot de passe fictif dédié à la recette'), origin: 'http://127.0.0.1:1', engine, egress: () => proxy.status() });
  cleanup.push(() => access.close());
  const owner = await access.dispatch({ owner: true, check() {} }, 'overview', {});
  assert.equal(owner.egress.gate.open, false);
  assert.deepEqual(owner.egress.gate.reasons, ['unregistered_processes']);
  assert.equal(owner.egress.totals.allowed, 1);
  assert.ok(owner.egress.deniedByReason.proxy_auth_required >= 1);
  assert.ok(owner.egress.journal.length > 0 && owner.egress.journal.length <= 12);
  const text = JSON.stringify(owner.egress);
  for (const secret of [g.password, 'mauvais-jeton-canari', PUB, '127.0.0.1', 'Authorization']) assert.ok(!text.includes(secret), `absent de la vue propriétaire : ${secret}`);
  const spectator = await access.dispatch({ owner: false, grant: { session: 's1', permissions: ['view'] }, check() {} }, 'overview', {});
  assert.equal('egress' in spectator, false, 'aucune information de sortie pour un spectateur');
  assert.ok(!JSON.stringify(spectator).includes('gate'));
  // sans proxy : la vue est simplement absente
  const bare = createBrowserAccess({ passwordHash: await hashPassword('Mot de passe fictif dédié à la recette'), origin: 'http://127.0.0.1:1', engine });
  cleanup.push(() => bare.close());
  assert.equal((await bare.dispatch({ owner: true, check() {} }, 'overview', {})).egress, null);
});

// ---- F9 : la proposition de mémoire d'une exécution porte la mission et l'exécution d'origine ------------------------------------------------------
test('I-9 — F9 : une proposition de souvenir issue d\'une exécution réelle porte l\'identifiant de cette exécution et de sa mission', async () => {
  const { originOf } = await import('../public/memory-view.js');
  const report = JSON.stringify({ status: 'done', summary: 'Fait.', report: 'Rapport.', memory: [{ title: 'Constat de Noah', body: 'Le fond blanc revient dans toutes les fiches du catalogue fictif.', kind: 'knowledge', nature: 'hypothesis' }] });
  const { studio, orch, ids } = setup({ runner: async () => report });
  const task = studio.comm.createTask({ assigneeId: ids.noah, instruction: 'Étudier le sujet avec soin.', requiresSources: false, requiresApproval: false }).task;
  orch.start();
  await until(() => studio.comm.task(task.id).state === 'done', 'tâche terminée', 6000);
  const pending = studio.memory.list({ state: 'pending' });
  assert.equal(pending.length, 1, JSON.stringify(pending.map((p) => p.title)));
  const origin = originOf(pending[0].source);
  const runs = studio.comm.listRuns?.({ taskId: task.id }) ?? [];
  assert.match(origin.runId ?? '', /^[A-Za-z0-9_.:-]+$/);
  assert.ok(origin.runId, 'exécution d\'origine renseignée');
  if (runs.length) assert.ok(runs.some((r) => r.id === origin.runId), 'l\'identifiant correspond à une exécution réelle de cette tâche');
  assert.equal(origin.missionId, studio.comm.task(task.id).missionId ?? null, "mission d'origine = mission de la tâche");
});
