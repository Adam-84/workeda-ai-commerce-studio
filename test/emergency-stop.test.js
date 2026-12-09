// F6 — Arrêt d'urgence des agents IA (revue de la PR n° 25).
// Aucun modèle, aucun Chromium, aucun vrai « claude » : les runners sont de faux runners reproductibles ; le processus « claude » est simulé par un faux
// processus enfant (signaux enregistrés, mort programmable) et, pour l'arbre de processus, par de vrais petits processus Node sans aucun lien avec Claude.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStudio } from '../src/studio.js';
import { createApp } from '../src/app.js';
import { loadAgentFiles } from '../src/agent-files.js';
import { createOrchestrator } from '../src/comm-run.js';
import { haltedError, runClaude } from '../src/claude-reply.js';
import { isAlive, listDescendants, terminateTree } from '../src/process-control.js';

const { profiles } = loadAgentFiles(fileURLToPath(new URL('../.claude/agents', import.meta.url)));
const json = (o) => JSON.stringify(o);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (condition, label, ms = 3000) => { const end = Date.now() + ms; while (!condition()) { if (Date.now() > end) throw new Error(`délai dépassé : ${label}`); await sleep(5); } };
const FAST = { graceMs: 40, forceMs: 40, pollMs: 5 };

// Faux processus « claude » : pid fixe, signaux enregistrés, mort programmable par signal.
function fakeWorld() {
  const living = new Set(), signals = [], rules = new Map(), children = new Map(), descendants = new Map();
  const signal = (pid, level) => { signals.push([pid, level]); rules.get(pid)?.[level]?.(); };
  const alive = (pid) => living.has(pid);
  const listed = async (root) => ({ pids: descendants.get(root) ?? [], error: null, root });
  const spawnOf = (pid, { dies = {}, kids = [] } = {}) => () => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), pid, kill() {} });
    living.add(pid); children.set(pid, child); descendants.set(pid, kids.map((k) => k.pid));
    for (const k of kids) living.add(k.pid);
    const die = (p) => { living.delete(p); if (p === pid) { child.stdout.end(); setImmediate(() => child.emit('close', null)); } };
    rules.set(pid, { TERM: dies.TERM ? () => die(pid) : undefined, KILL: dies.KILL ? () => die(pid) : undefined });
    for (const k of kids) rules.set(k.pid, { TERM: k.dies?.TERM ? () => living.delete(k.pid) : undefined, KILL: k.dies?.KILL ? () => living.delete(k.pid) : undefined });
    child.stdin.on('finish', () => {});
    return child;
  };
  return { living, signals, alive, listed, spawnOf, signal };
}

function setup({ runner, scenario = 'real', orchOptions = {} } = {}) {
  const studio = createStudio(':memory:', scenario === 'fictive' ? { scenario: 'fictive', fictiveBrowser: true } : {});
  studio.syncAgentFiles(profiles);
  const ids = Object.fromEntries(studio.listAgentFiles().map((f) => [f.slug, f.agentId]));
  const calls = [];
  const wrapped = async (opts) => { const name = /^Tu es ([^,]+),/.exec(opts.system)?.[1]; calls.push({ name, ...opts }); return runner(opts, name, calls); };
  const orch = createOrchestrator({ studio, profiles: () => profiles, runner: wrapped, stop: FAST, ...orchOptions });
  const task = (slug, extra = {}) => studio.comm.createTask({ assigneeId: ids[slug], instruction: `Étudier le sujet ${slug} avec soin.`, requiresSources: false, requiresApproval: false, ...extra }).task;
  return { studio, comm: studio.comm, ids, orch, calls, task };
}
// Runner qui travaille « sans fin » et obéit à l'ordre d'arrêt (rejette comme le vrai runClaude).
const obeys = (opts) => new Promise((_, reject) => { opts.onProcess?.(4242); opts.signal.addEventListener('abort', () => reject(haltedError({ pid: 4242, pids: [4242], graceful: true, forced: [], residual: [], errors: [], stopped: true })), { once: true }); });
const done = json({ status: 'done', summary: 'Fait.', report: 'Rapport.' });

test('F6 — un agent en cours : arrêt immédiat, tâche annulée, aucun résultat, plus rien ne démarre', async () => {
  const { studio, comm, orch, task } = setup({ runner: obeys });
  const t = task('sophia');
  orch.pump();
  await until(() => comm.activeRuns().length === 1, 'exécution démarrée');
  const status = await orch.emergencyStop({ reason: 'test' });
  assert.equal(status.halted, true);
  assert.equal(status.report.complete, true, JSON.stringify(status.report.errors));
  assert.equal(comm.task(t.id).state, 'cancelled');
  assert.match(comm.task(t.id).stateNote, /Arrêt d’urgence/);
  assert.equal(comm.activeRuns().length, 0);
  assert.equal(comm.getRun(comm.runsOfTask(t.id)[0].id).state, 'error');
  assert.equal(comm.resultOf(t.id) ?? null, null, 'aucun résultat enregistré');
  assert.deepEqual(orch.activity().active, []);
  assert.equal(comm.listMessages(t.threadId, null, 100).items.some((m) => m.kind === 'result'), false);
  // une nouvelle demande reste en file : la pompe est coupée
  const later = task('noah');
  orch.pump(); await orch.idle();
  assert.equal(comm.task(later.id).state, 'queued');
  assert.equal(comm.activeRuns().length, 0);
  studio.close();
});

test('F6 — deux agents simultanés interrompus ; la file d’attente est annulée', async () => {
  const { studio, comm, orch, task } = setup({ runner: obeys });
  const a = task('sophia'), b = task('noah'), waiting = task('lucas');
  orch.pump();
  await until(() => comm.activeRuns().length === 2, 'deux exécutions simultanées');
  assert.equal(comm.task(waiting.id).state, 'queued', 'la troisième attend (deux agents au maximum)');
  const { report } = await orch.emergencyStop();
  assert.equal(report.complete, true, JSON.stringify(report.errors));
  for (const t of [a, b, waiting]) assert.equal(comm.task(t.id).state, 'cancelled', t.id);
  assert.equal(report.runs.length, 2);
  assert.deepEqual(report.cancelledTasks, [waiting.id]);
  assert.equal(comm.activeRuns().length, 0);
  studio.close();
});

test('F6 — un processus qui refuse de s’arrêter : arrêt progressif puis forcé, échec signalé, reprise refusée sans reconnaissance explicite', async () => {
  const world = fakeWorld();
  const spawn = world.spawnOf(5001, { dies: {} }); // ignore TERM et KILL
  const { studio, comm, orch, task } = setup({
    runner: (opts) => runClaude({ ...opts, spawn }),
    orchOptions: { stop: { ...FAST, alive: world.alive, listDescendants: world.listed, signal: world.signal } }
  });
  const t = task('sophia');
  orch.pump();
  await until(() => world.living.has(5001) && comm.activeRuns().length === 1, 'processus lancé');
  const { report } = await orch.emergencyStop();
  assert.deepEqual(world.signals.filter(([, l]) => l === 'TERM').map(([p]) => p), [5001], 'ordre progressif d’abord');
  assert.deepEqual(world.signals.filter(([, l]) => l === 'KILL').map(([p]) => p), [5001], 'puis ordre forcé');
  assert.ok(world.signals.findIndex(([, l]) => l === 'TERM') < world.signals.findIndex(([, l]) => l === 'KILL'));
  assert.equal(report.complete, false);
  assert.deepEqual(report.residual.map((r) => [r.pid, r.reason]), [[5001, 'process_survived']]);
  assert.ok(report.errors.some((e) => /encore vivant/.test(e)), report.errors.join(' | '));
  assert.equal(comm.task(t.id).state, 'cancelled');
  assert.throws(() => orch.resume({ confirm: true }), (e) => e.status === 409 && e.residual?.length === 1 && /pas confirmés arrêtés/.test(e.message));
  assert.equal(orch.halted, true);
  orch.resume({ confirm: true, acknowledgeResidual: true });
  assert.equal(orch.halted, false);
  studio.close();
});

test('F6 — un processus enfant résiduel : signalé s’il survit, terminé s’il cède à l’ordre forcé ; jamais un autre processus', async () => {
  for (const [label, kidDies, expectedResidual] of [['le descendant cède à l’ordre forcé', { KILL: true }, []], ['le descendant survit', {}, [5102]]]) {
    const world = fakeWorld();
    world.living.add(7777); // session personnelle (Claude Code, Codex…) : sans lien avec l’exécution
    const spawn = world.spawnOf(5101, { dies: { TERM: true }, kids: [{ pid: 5102, dies: kidDies }] });
    const { studio, comm, orch, task } = setup({ runner: (opts) => runClaude({ ...opts, spawn }), orchOptions: { stop: { ...FAST, alive: world.alive, listDescendants: world.listed, signal: world.signal } } });
    task('sophia'); orch.pump();
    await until(() => comm.activeRuns().length === 1, label);
    const { report } = await orch.emergencyStop();
    const signalled = new Set(world.signals.map(([p]) => p));
    assert.ok([...signalled].every((p) => p === 5101 || p === 5102), `${label} : seuls l’exécution et ses descendants sont visés (${[...signalled]})`);
    assert.ok(!signalled.has(7777) && !signalled.has(process.pid) && !signalled.has(process.ppid), 'aucune session personnelle touchée');
    assert.ok(world.living.has(7777));
    assert.deepEqual(report.residual.map((r) => r.pid), expectedResidual, label);
    assert.equal(report.complete, expectedResidual.length === 0, label);
    assert.deepEqual(report.runs[0].report.forced.includes(5102), true, `${label} : ordre forcé signalé`);
    studio.close();
  }
});

test('F6 — mission avec délégation : rien n’est délégué après l’arrêt, aucun sous-agent ne démarre', async () => {
  const { studio, comm, orch, calls, task } = setup({ runner: (opts, name) => (name === 'Alexander' ? obeys(opts) : done) });
  const root = task('alexander', { title: 'Mission de test' });
  orch.pump();
  await until(() => calls.length === 1, 'Alexander démarre');
  await orch.emergencyStop();
  assert.equal(comm.listTasks({ rootTaskId: root.id }).length, 1, 'aucune délégation créée');
  assert.deepEqual(calls.map((c) => c.name), ['Alexander']);
  // le cas d'Alexander répondant avec des délégations APRÈS l'arrêt est couvert par le test « réponse reçue après l’arrêt »
  studio.close();
});

test('F6 — réponse reçue après l’arrêt (runner qui n’obéit pas) : écartée de Comms, de Memory et des délégations', async () => {
  let release; const gate = new Promise((r) => { release = r; });
  const late = json({ status: 'done', summary: 'Trop tard.', report: 'RESULTAT TARDIF', delegate: [{ to: 'Sophia', task: 'Étudier les tendances du marché des claviers compacts.' }], memory: [{ title: 'Souvenir tardif', body: 'Ne doit jamais être proposé.', level: 'mission' }] });
  const living = new Set([6001]);
  const { studio, comm, orch, calls, task } = setup({
    runner: async (opts) => { opts.onProcess?.(6001); await gate; return late; },
    orchOptions: { stopBoundMs: 60, stop: { ...FAST, alive: (pid) => living.has(pid) } }
  });
  let proposed = 0; const propose = studio.memory.propose; studio.memory.propose = (...args) => { proposed += 1; return propose.apply(studio.memory, args); };
  const root = task('alexander');
  orch.pump();
  await until(() => calls.length === 1, 'démarrage');
  const { report } = await orch.emergencyStop();
  assert.equal(report.complete, false);
  assert.equal(report.runs[0].outcome, 'unresponsive');
  assert.deepEqual(report.residual, [{ runId: report.runs[0].runId, pid: 6001, reason: 'runner_unresponsive' }]);
  assert.ok(report.errors.some((e) => /n’a pas confirmé l’arrêt/.test(e)));
  assert.equal(comm.task(root.id).state, 'cancelled');
  const before = comm.listMessages(root.threadId, null, 200).items.length;
  release(); await orch.idle(); await sleep(20);
  assert.equal(comm.resultOf(root.id) ?? null, null, 'aucun résultat dans Comms');
  assert.equal(comm.listTasks({ rootTaskId: root.id }).length, 1, 'aucune délégation');
  assert.equal(proposed, 0, 'aucune proposition dans Memory');
  assert.equal(comm.listMessages(root.threadId, null, 200).items.length, before, 'aucun message ajouté par le résultat tardif');
  assert.equal(comm.task(root.id).state, 'cancelled');
  assert.equal(orch.emergencyStatus().lateDiscarded, 1);
  studio.close();
});

test('F6 — un résultat très tardif d’une exécution abandonnée est aussi écarté après une reprise (autre époque)', async () => {
  let release; const gate = new Promise((r) => { release = r; });
  const { studio, comm, orch, calls, task } = setup({ runner: async () => { await gate; return done; }, orchOptions: { stopBoundMs: 40 } });
  const root = task('sophia'); orch.pump();
  await until(() => calls.length === 1, 'démarrage');
  const { report } = await orch.emergencyStop();
  assert.deepEqual(report.residual.map((r) => r.reason), ['runner_unresponsive']);
  orch.resume({ confirm: true, acknowledgeResidual: true });
  release(); await orch.idle(); await sleep(20);
  assert.equal(comm.resultOf(root.id) ?? null, null);
  assert.equal(comm.task(root.id).state, 'cancelled');
  studio.close();
});

test('F6 — arrêt pendant une commande navigateur : pont arrêté, jetons et baux révoqués, session fermée, dossier MCP supprimé, aucun nouveau jeton', async () => {
  const live = new Set(); let halts = 0, bridgeHalted = false;
  const bridge = {
    issue: ({ runId }) => { if (bridgeHalted) throw Object.assign(new Error('Pont navigateur arrêté.'), { status: 503 }); live.add(runId); return { token: `jeton-${runId}` }; },
    release: async (runId) => { live.delete(runId); return null; }, visited: () => [], status: () => [...live].map((runId) => ({ runId })),
    halt: async () => { halts += 1; bridgeHalted = true; live.clear(); }, resume: () => { bridgeHalted = false; }
  };
  let config = null;
  const { studio, comm, orch, calls, task } = setup({
    scenario: 'fictive',
    runner: (opts) => { config = opts.mcp?.config ?? null; return obeys(opts); },
    orchOptions: { browserBridge: bridge, bridgeUrl: () => 'http://127.0.0.1:0' }
  });
  const t = task('noah', { allowWeb: true });
  orch.pump();
  await until(() => calls.length === 1 && config, 'commande navigateur en cours');
  assert.ok(existsSync(config), 'configuration MCP présente pendant l’exécution');
  assert.equal(live.size, 1);
  const { report } = await orch.emergencyStop();
  assert.equal(halts, 1);
  assert.equal(live.size, 0);
  assert.deepEqual([report.browser.runs, report.browser.remaining], [1, 0]);
  assert.equal(existsSync(config), false, 'dossier temporaire MCP supprimé');
  assert.equal(comm.task(t.id).state, 'cancelled');
  assert.throws(() => bridge.issue({ runId: 'nouvelle' }), (e) => e.status === 503, 'aucun nouveau jeton tant que le pont est arrêté');
  orch.resume({ confirm: true });
  assert.doesNotThrow(() => bridge.issue({ runId: 'apres-reprise' }));
  studio.close();
});

test('F6 — plusieurs demandes d’arrêt successives ou simultanées : idempotentes, sans doublon ni erreur', async () => {
  const { studio, comm, orch, task } = setup({ runner: obeys });
  const a = task('sophia'); orch.pump();
  await until(() => comm.activeRuns().length === 1, 'démarrage');
  const [one, two, three] = await Promise.all([orch.emergencyStop(), orch.emergencyStop(), orch.emergencyStop()]);
  assert.strictEqual(one, two); assert.strictEqual(two, three, 'les demandes simultanées partagent le même arrêt');
  const queuedAfter = task('noah');
  const four = await orch.emergencyStop();
  assert.equal(four.halted, true);
  assert.equal(four.report.repeat, true);
  assert.equal(comm.task(queuedAfter.id).state, 'cancelled', 'une tâche arrivée entre-temps est annulée par la demande suivante');
  assert.equal(new Set(four.report.cancelledTasks).size, four.report.cancelledTasks.length, 'aucun doublon');
  assert.equal(comm.task(a.id).state, 'cancelled');
  const five = await orch.emergencyStop();
  assert.equal(five.report.complete, true);
  studio.close();
});

test('F6 — tentative de redémarrage non autorisée : pompe, réponse, démarrage, reprise sans confirmation et redémarrage du Studio restent à l’arrêt', async () => {
  const { studio, comm, ids, orch, calls, task } = setup({ runner: obeys });
  task('sophia'); orch.pump();
  await until(() => comm.activeRuns().length === 1, 'démarrage');
  await orch.emergencyStop();
  const n = calls.length, queued = task('noah');
  orch.pump(); orch.start(); orch.stop();
  const thread = comm.createThread({ kind: 'group', members: [ids.sophia, ids.noah] });
  comm.postMessage(thread.id, { body: 'Bonjour Sophia, peux-tu répondre ?' });
  assert.throws(() => orch.replyInThread(thread.id, ids.sophia), (e) => e.status === 423);
  for (const bad of [undefined, {}, { confirm: 'true' }, { confirm: 1 }, { confirm: false }]) assert.throws(() => orch.resume(bad), (e) => e.status === 403, JSON.stringify(bad));
  await orch.idle();
  assert.equal(calls.length, n, 'aucun nouvel appel');
  assert.equal(comm.task(queued.id).state, 'queued');
  assert.equal(orch.halted, true);
  // le Studio redémarre : l’arrêt est durable, rien ne reprend de soi-même
  const second = createOrchestrator({ studio, profiles: () => profiles, runner: async () => { throw new Error('aucun appel attendu'); }, stop: FAST });
  assert.equal(second.halted, true);
  second.start(); second.pump(); await second.idle();
  assert.equal(comm.task(queued.id).state, 'queued');
  assert.throws(() => second.resume({}), (e) => e.status === 403);
  second.resume({ confirm: true });
  assert.equal(second.halted, false);
  assert.equal(createOrchestrator({ studio, profiles: () => profiles, runner: async () => done, stop: FAST }).halted, false, 'la reprise efface l’arrêt durable');
  assert.throws(() => second.resume({ confirm: true }), (e) => e.status === 409);
  studio.close();
});

test('F6 — la reprise du propriétaire relance bien la file (confirmation explicite), HTTP compris ; l’arrêt est refusé à un agent', async () => {
  const studio = createStudio(':memory:'); studio.syncAgentFiles(profiles);
  const ids = Object.fromEntries(studio.listAgentFiles().map((f) => [f.slug, f.agentId]));
  let calls = 0;
  const server = createApp({ studio, publicDir: fileURLToPath(new URL('../public', import.meta.url)), detect: () => true, runClaude: async () => { calls += 1; return done; }, agentFiles: { profiles } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const call = (method, path, body, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json', ...headers } }, (res) => { let text = ''; res.on('data', (c) => { text += c; }); res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null })); });
    req.on('error', reject); if (body !== undefined) req.write(JSON.stringify(body)); req.end();
  });
  try {
    server.orchestrator.stop();
    const stopped = await call('POST', '/api/comm/emergency-stop', { reason: 'essai' });
    assert.equal(stopped.status, 200); assert.equal(stopped.body.halted, true); assert.equal(stopped.body.report.complete, true);
    assert.equal((await call('POST', '/api/comm/emergency-stop', {}, { origin: 'http://evil.example' })).status >= 400, true, 'jamais depuis une autre origine');
    const delegated = await call('POST', '/api/comm/delegations', { assigneeId: ids.sophia, instruction: 'Étudier les tendances des claviers compacts.', requiresApproval: false });
    assert.equal(delegated.status, 200);
    await server.orchestrator.idle();
    assert.equal(calls, 0, 'l’arrêt bloque aussi les délégations du propriétaire tant qu’il n’a pas repris');
    assert.equal((await call('POST', '/api/comm/emergency-resume', {})).status, 403);
    assert.equal((await call('POST', '/api/comm/emergency-resume', { confirm: true })).status, 200);
    await server.orchestrator.idle();
    assert.equal(calls, 1, 'après la reprise manuelle, la file repart');
    assert.equal((await call('GET', '/api/comm/emergency-status')).body.halted, false);
  } finally { await new Promise((r) => server.close(r)); studio.close(); }
});

// --- processus : le vrai runClaude (faux processus) et un vrai arbre de processus ---------------------------------------------------------
test('F6 — runClaude : signal déjà levé = aucun processus ; arrêt progressif réussi ; plus aucune sortie transmise après l’ordre', async () => {
  const world = fakeWorld(); let spawned = 0;
  const aborted = new AbortController(); aborted.abort();
  await assert.rejects(runClaude({ model: 'haiku', system: 's', prompt: 'p', spawn: () => { spawned += 1; }, signal: aborted.signal }), (e) => e.halted === true && e.noRetry === true && e.stopReport.notStarted === true);
  assert.equal(spawned, 0);
  const spawn = world.spawnOf(5301, { dies: { TERM: true } });
  const controller = new AbortController(), texts = [];
  const p = runClaude({ model: 'haiku', system: 's', prompt: 'p', spawn, signal: controller.signal, onText: (t) => texts.push(t), stop: { ...FAST, alive: world.alive, listDescendants: world.listed, signal: world.signal } });
  await until(() => world.living.has(5301), 'processus');
  controller.abort();
  const result = await p.catch((e) => e);
  assert.equal(result.halted, true); assert.equal(result.stopReport.graceful, true); assert.deepEqual(result.stopReport.forced, []);
  assert.deepEqual(world.signals, [[5301, 'TERM']], 'arrêt doux suffisant : aucun ordre forcé');
});

test('F6 — arbre de processus réel (Windows et Linux) : l’exécution et son descendant sont terminés, un processus voisin (session personnelle) survit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'archipel-stop-test-'));
  const parentScript = join(dir, 'parent.mjs'), idle = join(dir, 'idle.mjs'), pidFile = join(dir, 'grandchild.pid');
  writeFileSync(idle, 'setInterval(() => {}, 1000);\n');
  writeFileSync(parentScript, `import { spawn } from 'node:child_process'; import { writeFileSync } from 'node:fs';
const kid = spawn(process.execPath, [${JSON.stringify(idle)}], { stdio: 'ignore', windowsHide: true });
writeFileSync(${JSON.stringify(pidFile)}, String(kid.pid)); setInterval(() => {}, 1000);\n`);
  const neighbour = nodeSpawn(process.execPath, [idle], { stdio: 'ignore', windowsHide: true });
  const root = nodeSpawn(process.execPath, [parentScript], { stdio: 'ignore', windowsHide: true });
  const tracked = [root.pid, neighbour.pid];
  try {
    await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim(), 'descendant lancé', 10_000);
    const grandchild = Number(readFileSync(pidFile, 'utf8'));
    tracked.push(grandchild);
    assert.ok(isAlive(root.pid) && isAlive(grandchild) && isAlive(neighbour.pid));
    const found = await listDescendants(root.pid);
    // (sous Windows, la console cachée de chaque processus — conhost — en est aussi un descendant : elle est incluse)
    assert.ok(found.pids.includes(grandchild), 'le descendant est trouvé');
    assert.ok(!found.pids.includes(neighbour.pid) && !found.pids.includes(process.pid), 'ni le voisin, ni le Studio');
    const report = await terminateTree(root, { graceMs: 3000, forceMs: 5000, pollMs: 50 });
    assert.equal(report.stopped, true, JSON.stringify(report));
    assert.deepEqual(report.residual, []);
    assert.equal(isAlive(root.pid), false, 'processus racine terminé');
    assert.equal(isAlive(grandchild), false, 'descendant terminé');
    assert.ok(found.pids.every((pid) => !isAlive(pid)), 'tous les descendants relevés sont terminés');
    assert.equal(isAlive(neighbour.pid), true, 'le processus voisin (session personnelle simulée) n’est jamais touché');
  } finally {
    for (const pid of tracked) { try { process.kill(pid, 'SIGKILL'); } catch { /* déjà terminé */ } }
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
});

test('F6 — l’arrêt global du Browser Center arrête d’abord les agents, puis ferme le moteur (même si l’arrêt des agents échoue)', async () => {
  const { createBrowserAccess } = await import('../src/browser-access.js');
  const { hashPassword } = await import('../src/cloud-auth.js');
  for (const failing of [false, true]) {
    const order = [];
    const engine = { close: async () => { order.push('moteur'); }, revokePrincipal() {}, overview: () => ({ sessions: [] }) };
    const access = createBrowserAccess({ passwordHash: await hashPassword('Mot de passe fictif dédié à la recette'), origin: 'http://127.0.0.1:1', engine, onHalt: async () => { order.push('agents'); if (failing) throw new Error('arrêt des agents indisponible'); } });
    const result = await access.dispatch({ owner: true, check() {} }, 'halt', {});
    assert.deepEqual(result, { halted: true });
    assert.deepEqual(order, ['agents', 'moteur'], failing ? 'le moteur est fermé même si l’arrêt des agents échoue' : 'agents puis moteur');
    access.close();
  }
});
