import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createStudio } from '../src/studio.js';
import { createApp } from '../src/app.js';
import { loadAgentFiles } from '../src/agent-files.js';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { runClaude, claudeArgs, missionsPrompt, MAX_MISSIONS, runnerEnv, RUNNER_ENV_FORCED } from '../src/claude-reply.js';

// Faux processus pour vérifier la lecture du flux ; l'appel réel est vérifié séparément sur une base temporaire.
const fakeSpawn = (lines, code = 0) => (command, args, options) => {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill() {} });
  child.spawned = { command, args, options };
  let input = '';
  child.stdin.on('data', (d) => { input += d; });
  child.stdin.on('finish', () => { child.input = input; for (const l of lines) child.stdout.write(JSON.stringify(l) + '\n'); child.stdout.end(); setImmediate(() => child.emit('close', code)); });
  fakeSpawn.last = child;
  return child;
};
const delta = (text) => ({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });

test('claude runs without any tool, MCP server, hook or session file', () => {
  const args = claudeArgs('sonnet', 'fiche');
  assert.equal(args[args.indexOf('--tools') + 1], '');
  for (const flag of ['-p', '--strict-mcp-config', '--safe-mode', '--disable-slash-commands', '--no-session-persistence']) assert.ok(args.includes(flag), flag);
  assert.ok(!args.includes('--mcp-config'));
});

const hostEnv = {
  PATH: '/bin', SystemRoot: 'C:\\Windows', TEMP: '/tmp', USERPROFILE: 'C:\\Users\\x', LANG: 'fr_FR',
  ANTHROPIC_BASE_URL: 'http://127.0.0.1:9', ANTHROPIC_API_KEY: 'sk-test', CLAUDE_CONFIG_DIR: '/cfg', CLAUDE_CODE_OAUTH_TOKEN: 'tok',
  CLAUDE_CODE_USER_EMAIL: 'someone@example.test', CLAUDE_CODE_ACCOUNT_UUID: 'uuid', CLAUDE_CODE_ORGANIZATION_UUID: 'org',
  CLAUDE_CODE_PLUGIN_DIRS: '/mods/a;/mods/b', CLAUDE_CODE_MESSAGING_TOKEN: 'secret', CLAUDE_CODE_MESSAGING_SOCKET: 'sock',
  CLAUDE_CODE_HOST_SESSION_ID: 'h', CLAUDE_CODE_CHILD_SESSION: '1', CLAUDE_CODE_SIMPLE: '1', CLAUDECODE: '1',
  CLAUDE_AGENT_SDK_VERSION: '1', MCP_CONNECTION_NONBLOCKING: '1', SOME_STUDIO_SECRET: 'nope', ARCHIPEL_RUN_TOKEN: 'nope', GITHUB_TOKEN: 'nope',
};

test('runnerEnv keeps only what the CLI needs and drops identity, plugin and host-messaging variables', () => {
  const env = runnerEnv(hostEnv);
  for (const k of ['PATH', 'SystemRoot', 'TEMP', 'USERPROFILE', 'LANG', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN']) assert.equal(env[k], hostEnv[k], k);
  for (const k of ['CLAUDE_CODE_USER_EMAIL', 'CLAUDE_CODE_ACCOUNT_UUID', 'CLAUDE_CODE_ORGANIZATION_UUID', 'CLAUDE_CODE_PLUGIN_DIRS', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_MESSAGING_SOCKET',
    'CLAUDE_CODE_HOST_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SIMPLE', 'CLAUDECODE', 'CLAUDE_AGENT_SDK_VERSION', 'MCP_CONNECTION_NONBLOCKING',
    'SOME_STUDIO_SECRET', 'ARCHIPEL_RUN_TOKEN', 'GITHUB_TOKEN']) assert.ok(!(k in env), k);
});

test('runnerEnv never mutates its input and a forbidden name stays out even if allowed by prefix', () => {
  const before = JSON.stringify(hostEnv);
  runnerEnv(hostEnv);
  assert.equal(JSON.stringify(hostEnv), before);
  assert.ok(!('CLAUDE_CODE_USER_EMAIL' in runnerEnv({ ...hostEnv, ANTHROPIC_CLAUDE_CODE_USER_EMAIL: 'x', CLAUDE_CODE_USER_EMAIL: 'x' })));
  assert.deepEqual(Object.keys(runnerEnv({})).sort(), Object.keys(RUNNER_ENV_FORCED).sort(), 'seules les variables imposées restent');
});

// Revue PR n° 25 (F1, F5) : le contexte privé de Claude Code (CLAUDE.md, mémoire automatique) et l'identité inutile ne passent pas au runner.
test('runnerEnv impose la coupure des CLAUDE.md et de la mémoire automatique, même si l\'hôte dit le contraire', () => {
  for (const host of [{}, { CLAUDE_CODE_DISABLE_CLAUDE_MDS: '0', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '0' }, { claude_code_disable_claude_mds: '', claude_code_disable_auto_memory: 'false' }]) {
    const env = runnerEnv({ PATH: '/bin', ...host });
    assert.equal(env.CLAUDE_CODE_DISABLE_CLAUDE_MDS, '1');
    assert.equal(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1');
    assert.equal(Object.keys(env).filter((k) => /disable_(claude_mds|auto_memory)/i.test(k)).length, 2, 'aucun doublon de casse');
  }
});

test('runnerEnv retire NODE_OPTIONS, le nom d\'utilisateur et de machine ; AWS et Google seulement avec Bedrock ou Vertex', () => {
  const host = { PATH: '/bin', NODE_OPTIONS: '--require ./x.js', USERNAME: 'u', COMPUTERNAME: 'c', AWS_SECRET_ACCESS_KEY: 's', AWS_SESSION_TOKEN: 't', AWS_PROFILE: 'p', GOOGLE_APPLICATION_CREDENTIALS: 'f', ANTHROPIC_API_KEY: 'k' };
  const plain = runnerEnv(host);
  for (const k of ['NODE_OPTIONS', 'USERNAME', 'COMPUTERNAME', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_PROFILE', 'GOOGLE_APPLICATION_CREDENTIALS']) assert.ok(!(k in plain), k);
  assert.equal(plain.ANTHROPIC_API_KEY, 'k');
  const bedrock = runnerEnv({ ...host, CLAUDE_CODE_USE_BEDROCK: '1' });
  assert.equal(bedrock.AWS_SECRET_ACCESS_KEY, 's'); assert.ok(!('GOOGLE_APPLICATION_CREDENTIALS' in bedrock) && !('NODE_OPTIONS' in bedrock));
  const vertex = runnerEnv({ ...host, CLAUDE_CODE_USE_VERTEX: 'true' });
  assert.equal(vertex.GOOGLE_APPLICATION_CREDENTIALS, 'f'); assert.ok(!('AWS_SECRET_ACCESS_KEY' in vertex));
  assert.ok(!('AWS_PROFILE' in runnerEnv({ ...host, CLAUDE_CODE_USE_BEDROCK: '0' })), '« 0 » n\'active pas Bedrock');
});

test('runClaude travaille dans un dossier vide créé pour l\'exécution, supprimé ensuite, avec les coupures imposées', async () => {
  await runClaude({ model: 'sonnet', system: 's', prompt: 'x', spawn: fakeSpawn([{ type: 'result', subtype: 'success', is_error: false, result: 'ok' }]) });
  const { cwd, env } = fakeSpawn.last.spawned.options;
  assert.match(cwd, /archipel-run-/);
  assert.notEqual(cwd, tmpdir(), 'jamais le dossier temporaire partagé');
  assert.equal(existsSync(cwd), false, 'supprimé à la fin');
  assert.equal(env.CLAUDE_CODE_DISABLE_CLAUDE_MDS, '1'); assert.equal(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1');
  // Le dossier est vide pendant l'exécution.
  let seen = null;
  await runClaude({ model: 'sonnet', system: 's', prompt: 'x', spawn: (c, a, o) => { seen = readdirSync(o.cwd); return fakeSpawn([{ type: 'result', subtype: 'success', is_error: false, result: 'ok' }])(c, a, o); } });
  assert.deepEqual(seen, []);
});

test('runClaude hands the sanitized environment to the process, not the whole one', async () => {
  const saved = { e: process.env.CLAUDE_CODE_USER_EMAIL, p: process.env.CLAUDE_CODE_PLUGIN_DIRS };
  process.env.CLAUDE_CODE_USER_EMAIL = 'leak@example.test'; process.env.CLAUDE_CODE_PLUGIN_DIRS = '/mods/x';
  try {
    await runClaude({ model: 'sonnet', system: 's', prompt: 'x', spawn: fakeSpawn([{ type: 'result', subtype: 'success', is_error: false, result: 'ok' }]) });
    const { env } = fakeSpawn.last.spawned.options;
    assert.ok(env && typeof env === 'object');
    assert.ok(!('CLAUDE_CODE_USER_EMAIL' in env) && !('CLAUDE_CODE_PLUGIN_DIRS' in env));
  } finally {
    for (const [k, v] of [['CLAUDE_CODE_USER_EMAIL', saved.e], ['CLAUDE_CODE_PLUGIN_DIRS', saved.p]]) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
});

test('streamed text arrives piece by piece and the final result is returned', async () => {
  const pieces = [];
  const text = await runClaude({ model: 'sonnet', system: 's', prompt: 'bonjour', onText: (t) => pieces.push(t),
    spawn: fakeSpawn([{ type: 'system', subtype: 'init' }, delta('Bon'), delta('jour'), { type: 'result', subtype: 'success', is_error: false, result: 'Bonjour' }]) });
  assert.deepEqual(pieces, ['Bon', 'jour']);
  assert.equal(text, 'Bonjour');
  assert.equal(fakeSpawn.last.input, 'bonjour');
  assert.equal(fakeSpawn.last.spawned.command, 'claude');
});

test('failures become readable French errors', async () => {
  await assert.rejects(runClaude({ model: 'sonnet', system: 's', prompt: 'x', spawn: fakeSpawn([{ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' }], 1) }), /pas connecté/);
  await assert.rejects(runClaude({ model: 'sonnet', system: 's', prompt: 'x', spawn: fakeSpawn([], 1) }), /n’a pas pu répondre/);
  const missing = () => { const c = fakeSpawn([])(); queueMicrotask(() => c.emit('error', Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' }))); return c; };
  await assert.rejects(runClaude({ model: 'sonnet', system: 's', prompt: 'x', spawn: missing }), /introuvable/);
});

async function withLucas(runner, fn) {
  const studio = createStudio(':memory:');
  const { profiles } = loadAgentFiles(fileURLToPath(new URL('../.claude/agents', import.meta.url)));
  studio.syncAgentFiles(profiles);
  const id = (slug) => studio.listAgentFiles().find((l) => l.slug === slug).agentId;
  const server = createApp({ studio, publicDir: fileURLToPath(new URL('../public', import.meta.url)), detect: () => false, runClaude: runner, agentFiles: { profiles } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { await fn({ studio, base, lucas: id('lucas'), olivia: id('olivia') }); }
  finally { await new Promise((r) => server.close(r)); studio.close(); }
}
const post = (url, data) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: data && JSON.stringify(data) });

test('reply route streams, saves the reply and passes the fiche and history', () => {
  let seen;
  const runner = async (opts) => { seen = opts; opts.onText('Bon'); opts.onText('jour'); return 'Bonjour'; };
  return withLucas(runner, async ({ studio, base, lucas, olivia }) => {
    const manual = studio.hireAgent({ name: 'Zoé', role: 'Recrutée à la main', departmentId: studio.listDepartments()[0].id });
    await post(`${base}/api/agents/${manual.id}/conversation`, { body: 'Bonjour' });
    assert.equal((await post(`${base}/api/agents/${manual.id}/reply`)).status, 403); // sans fiche, pas de réponse
    assert.equal((await post(`${base}/api/agents/${olivia}/reply`)).status, 400); // les autres agents répondent aussi ; ici rien à répondre
    assert.equal((await post(`${base}/api/agents/${lucas}/reply`)).status, 400); // rien à répondre
    await post(`${base}/api/agents/${lucas}/conversation`, { body: 'Audite la fiche du tapis' });
    const res = await post(`${base}/api/agents/${lucas}/reply`);
    const events = (await res.text()).trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(events.filter((e) => e.type === 'text').map((e) => e.text), ['Bon', 'jour']);
    const done = events.at(-1);
    assert.equal(done.type, 'done');
    assert.equal(done.message.senderType, 'assistant');
    assert.match(seen.system, /Responsable catalogue Shopify/);
    assert.match(seen.system, /aucun outil/);
    assert.match(seen.prompt, /Audite la fiche du tapis/);
    assert.equal(seen.model, 'sonnet');
    const items = studio.listConversation(lucas).items;
    assert.deepEqual(items.map((m) => m.senderType), ['assistant', 'user']);
    assert.equal(items[0].body, 'Bonjour');
    assert.equal((await post(`${base}/api/agents/${lucas}/reply`)).status, 400); // déjà répondu
    const next = studio.listConversation(lucas, Buffer.from(JSON.stringify({ createdAt: items[0].created_at, id: items[0].id })).toString('base64url'));
    assert.equal(next.items.length, 1); // le curseur accepte les réponses
  });
});

test('a failed call keeps the user message and stores no reply', () => withLucas(async () => { throw new Error('Claude n’a pas pu répondre : panne'); }, async ({ studio, base, lucas }) => {
  await post(`${base}/api/agents/${lucas}/conversation`, { body: 'Bonjour' });
  const events = (await (await post(`${base}/api/agents/${lucas}/reply`)).text()).trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(events, [{ type: 'error', error: 'Claude n’a pas pu répondre : panne' }]);
  assert.deepEqual(studio.listConversation(lucas).items.map((m) => m.senderType), ['user']);
}));

test('every agent with a fiche answers with its own fiche, model, missions and memory', () => {
  let seen;
  const runner = async (opts) => { seen = opts; return 'Réponse'; };
  return withLucas(runner, async ({ studio, base, lucas, olivia }) => {
    const alexander = studio.listAgentFiles().find((l) => l.slug === 'alexander').agentId;
    const mine = studio.createMission({ title: 'Point hebdo', assignedTo: olivia, collaborators: [lucas], priority: 'high', objective: 'Lister les blocages', contextLinks: ['https://exemple.fr/note'], constraints: 'Lecture seule' });
    studio.addMemory(mine.id, { kind: 'decision', body: 'Le point se fait le lundi', sourceAgentId: lucas });
    const old = studio.addMemory(mine.id, { kind: 'fact', body: 'Note périmée' });
    studio.updateMemory(mine.id, old.id, { archived: true });
    studio.createMission({ title: 'Mission d’un autre', assignedTo: alexander });
    await post(`${base}/api/agents/${olivia}/conversation`, { body: 'Où en est le point hebdo ?' });
    const events = (await (await post(`${base}/api/agents/${olivia}/reply`)).text()).trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(events.at(-1).type, 'done');
    assert.match(seen.system, /Coordinatrice des missions/);
    assert.match(seen.system, /ne peux pas contacter les autres agents/);
    assert.match(seen.prompt, /Mission « Point hebdo » \(ton rôle : responsable ; priorité haute/);
    assert.match(seen.prompt, /collaborateurs : Lucas/);
    assert.match(seen.prompt, /Liens de référence \(non consultés, tu ne peux pas les ouvrir\) :\n- https:\/\/exemple\.fr\/note/);
    assert.match(seen.prompt, /Décision \(source : Lucas\) : Le point se fait le lundi/);
    assert.doesNotMatch(seen.prompt, /Note périmée/); // archivée
    assert.doesNotMatch(seen.prompt, /Mission d’un autre/);
    assert.match(seen.prompt, /Où en est le point hebdo \?/);
    await post(`${base}/api/agents/${alexander}/conversation`, { body: 'Bonjour' });
    await (await post(`${base}/api/agents/${alexander}/reply`)).text();
    assert.equal(seen.model, 'opus'); // le modèle de sa fiche
    assert.match(seen.prompt, /Mission « Mission d’un autre » \(ton rôle : responsable/);
    assert.equal(studio.listConversation(olivia).items[0].body, 'Réponse');
  });
});

test('mission context says when nothing is assigned and keeps a bounded size', () => {
  assert.match(missionsPrompt([], 'a', () => 'X', () => []), /aucune mission/);
  const many = Array.from({ length: MAX_MISSIONS + 5 }, (_, i) => ({ id: `m${i}`, title: `M${i}`, assigned_to: 'a', collaborators: [], state: 'draft', priority: 'normal', contextLinks: [], requiresApproval: true }));
  const text = missionsPrompt(many, 'a', () => 'X', () => []);
  assert.equal(text.match(/Mission « /g).length, MAX_MISSIONS);
  assert.match(text, /Mémoire : aucune note\./);
});

test('team thread: only designated members answer, each reading the mission, its memory and colleagues', () => {
  let seen, release;
  const runner = async (opts) => { seen = opts; if (opts.prompt.includes('BLOQUER')) await new Promise((r) => { release = r; }); return `Réponse de ${opts.system.match(/Tu es (\w+)/)[1]}`; };
  return withLucas(runner, async ({ studio, base, lucas, olivia }) => {
    const id = (slug) => studio.listAgentFiles().find((l) => l.slug === slug).agentId;
    const manual = studio.hireAgent({ name: 'Zoé', role: 'Sans fiche', departmentId: studio.listDepartments()[0].id });
    const m = studio.createMission({ title: 'Point hebdo', assignedTo: olivia, collaborators: [lucas, manual.id] });
    studio.addMemory(m.id, { kind: 'decision', body: 'Le lundi avant 11 h' });
    const url = (agent) => `${base}/api/missions/${m.id}/discussion/reply/${agent}`;
    const events = async (agent) => (await (await post(url(agent))).text()).trim().split('\n').map((l) => JSON.parse(l));
    assert.equal((await post(url(olivia))).status, 400); // fil vide
    assert.equal((await post(`${base}/api/missions/${m.id}/discussion`, { body: 'Qui relit le point ?' })).status, 200);
    assert.equal((await post(url(id('noah')))).status, 403); // pas membre
    assert.equal((await post(url(manual.id))).status, 403); // membre sans fiche
    assert.equal((await events(olivia)).at(-1).type, 'done');
    assert.match(seen.prompt, /Mission « Point hebdo » \(ton rôle : responsable/);
    assert.match(seen.prompt, /Le lundi avant 11 h/);
    assert.match(seen.prompt, /Participants : l'Utilisateur, Olivia, Lucas, Zoé/);
    assert.match(seen.prompt, /C'est à toi, Olivia, de prendre la parole/);
    assert.equal((await post(url(olivia))).status, 400); // vient de répondre
    assert.equal((await events(lucas)).at(-1).message.body, 'Réponse de Lucas');
    assert.match(seen.prompt, /\] Olivia :\nRéponse de Olivia/); // Lucas lit sa collègue
    assert.match(seen.prompt, /ton rôle : collaborateur/);
    assert.deepEqual(studio.listDiscussion(m.id).map((x) => x.agentId), [null, olivia, lucas]);
    assert.equal(studio.listConversation(olivia).items.length, 0); // la Discussion personnelle n'est pas touchée
    assert.equal(studio.listEvents(lucas)[0].kind, 'team.reply.sent');
    await post(`${base}/api/missions/${m.id}/discussion`, { body: 'BLOQUER' });
    const first = post(url(olivia));
    while (!release) await new Promise((r) => setTimeout(r, 5));
    assert.equal((await post(url(lucas))).status, 409); // une réponse à la fois par mission
    release(); await (await first).text();
    assert.equal((await post(`${base}/api/missions/inconnue/discussion/reply/${olivia}`)).status, 404);
    assert.equal((await post(`${base}/api/missions/${m.id}/discussion`, { body: '  ' })).status, 400);
  });
});
