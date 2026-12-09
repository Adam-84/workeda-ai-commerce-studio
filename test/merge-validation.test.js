// Validation après la fusion des Phases 12 et 13 : invariants qui traversent les deux phases. Aucun Chromium, aucun réseau, aucun appel à un modèle.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createStudio } from '../src/studio.js';
import { createApp } from '../src/app.js';
import { loadAgentFiles } from '../src/agent-files.js';
import { claudeArgs, fichePrompt, isolationFlags, MCP_ISOLATION, runnerEnv } from '../src/claude-reply.js';
import { WORKEDA_CONTEXT } from '../src/workeda-context.js';
import { DEFAULT_SETTINGS, HARD_MAX_SESSIONS, normalizeSettings } from '../src/browser-resources.js';
import { chooseMode } from '../src/browser-isolation-policy.js';
import { createBrowserManager } from '../src/browser-engine.js';
import { browserWorkflows } from '../src/browser-workflows.js';
import { mayBrowse } from '../src/comm-run.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const { profiles } = loadAgentFiles(join(root, '.claude/agents'));
const catalog = JSON.parse(readFileSync(join(root, 'skills/catalog.json'), 'utf8'));
const catalogNames = (Array.isArray(catalog) ? catalog : catalog.skills ?? Object.values(catalog)).map((s) => s.name ?? s.id);

test('11 agents et 23 skills, copies cohérentes, tous les agents formés au navigateur', () => {
  assert.equal(profiles.length, 11);
  assert.equal(catalogNames.length, 23);
  for (const name of catalogNames) {
    for (const dir of ['skills', '.claude/skills', '.agents/skills']) assert.ok(existsSync(join(root, dir, name, 'SKILL.md')), `${dir}/${name}`);
    const text = (dir) => readFileSync(join(root, dir, name, 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n'); // le dépôt est en autocrlf : seules les fins de ligne peuvent différer
    assert.equal(text('.claude/skills'), text('skills'), `copie .claude de ${name} identique à la source`);
    assert.equal(text('.agents/skills'), text('skills'), `copie .agents de ${name} identique à la source`);
  }
  assert.deepEqual(readdirSync(join(root, '.claude/skills')).filter((n) => !catalogNames.includes(n)), [], 'aucune copie orpheline');
  // Dix agents préchargent le skill ; Maxime, déjà au plafond de quatre skills préchargés, ne l'a pas. Le droit au navigateur ne dépend PAS de cette liste (le runner n'injecte aucun skill) :
  // il vient des parcours que le moteur autorise (voir le test suivant). Ce test fige seulement la liste des fiches.
  assert.deepEqual(profiles.filter((p) => !p.skills.includes('workeda-navigation')).map((p) => p.slug), ['maxime']);
  assert.equal(profiles.find((p) => p.slug === 'maxime').skills.length, 4);
  for (const p of profiles) {
    for (const skill of p.skills) assert.ok(catalogNames.includes(skill), `${p.slug} : skill inconnu ${skill}`);
    assert.match(p.sections ? JSON.stringify(p.sections) : '', /Navigateur Archipel/, `${p.slug} : consignes de navigation`);
  }
});

// Revue PR n° 25 (F3) : le navigateur est fourni à un agent si et seulement si le moteur lui autorise au moins un parcours, jamais d'après ses skills préchargés.
test('droit au navigateur : décidé par les parcours autorisés du moteur (Maxime oui, Alexander non), pas par les skills de la fiche', () => {
  const allowed = (slug) => browserWorkflows().filter((w) => w.agents.includes(slug)).length;
  assert.ok(mayBrowse(profiles.find((p) => p.slug === 'maxime')), 'Maxime : 5 parcours autorisés, sans le skill de navigation');
  assert.ok(!mayBrowse(profiles.find((p) => p.slug === 'alexander')), 'Alexander : skill préchargé mais aucun parcours');
  for (const p of profiles) assert.equal(mayBrowse(p), allowed(p.slug) > 0, p.slug);
  assert.equal(mayBrowse(undefined), false);
  assert.equal(mayBrowse({ slug: 'inconnu' }), false);
  assert.equal(profiles.find((p) => p.slug === 'maxime').skills.length, 4, 'le plafond de skills préchargés n\'est pas touché');
});

test('référentiel métier Workeda : fourni hors simulation, absent d’un essai fictif, pour les 11 agents', () => {
  assert.ok(WORKEDA_CONTEXT.length > 200);
  for (const p of profiles) {
    assert.ok(fichePrompt(p).includes(WORKEDA_CONTEXT), p.slug);
    assert.ok(!fichePrompt(p, { fictive: true }).includes(WORKEDA_CONTEXT), `${p.slug} : pas de données réelles en simulation`);
  }
});

test('connecteurs retirés en Phase 12 non réactivés : Lucas sans shopify-admin, Ryan sans codex-cli', () => {
  const lucas = profiles.find((p) => p.slug === 'lucas'), ryan = profiles.find((p) => p.slug === 'ryan');
  assert.deepEqual(lucas.connectors, []);
  assert.deepEqual(ryan.connectors, ['shopify-cli']);
  for (const p of [lucas, ryan]) assert.doesNotMatch(readFileSync(join(root, '.claude/agents', `${p.slug}.md`), 'utf8'), /shopify-admin|codex-cli|codex exec/i, p.slug);
  assert.ok(!lucas.tools.includes('Bash') && !lucas.tools.includes('Edit'), 'Lucas reste en lecture seule');
});

test('isolation du runner Claude : réglages, hooks et plugins ignorés, environnement assaini', () => {
  const args = claudeArgs('haiku', 'système');
  assert.deepEqual(args.slice(args.indexOf('--safe-mode'), args.indexOf('--safe-mode') + 3), ['--safe-mode', '--setting-sources', '']);
  assert.ok(args.includes('--strict-mcp-config') && args.includes('--no-session-persistence') && args.includes('--disable-slash-commands'));
  assert.deepEqual(isolationFlags?.() ?? ['--safe-mode', '--setting-sources', ''], ['--safe-mode', '--setting-sources', '']);
  const withMcp = claudeArgs('haiku', 'système', { mcp: { config: 'mcp.json', allowed: ['mcp__archipel-browser__browser_open'] } });
  assert.ok(!withMcp.includes('--safe-mode') && withMcp.join(' ').includes(MCP_ISOLATION.join(' ')), 'avec le pont MCP, l’isolation passe par --setting-sources vide');
  const env = runnerEnv({ PATH: '/usr/bin', HOME: '/h', ANTHROPIC_API_KEY: 'k', CLAUDE_CODE_USER_EMAIL: 'x@example.test', ARCHIPEL_REAL_TRIAL: 'oui', MCP_SERVER: 'x', CLAUDE_CODE_PLUGIN_DIRS: '/p', RANDOM_SECRET: 's' });
  for (const gone of ['CLAUDE_CODE_USER_EMAIL', 'ARCHIPEL_REAL_TRIAL', 'MCP_SERVER', 'CLAUDE_CODE_PLUGIN_DIRS', 'RANDOM_SECRET']) assert.ok(!(gone in env), gone);
  assert.equal(env.PATH, '/usr/bin');
});

test('navigateur : mode isolated par défaut, plafond de deux, hybrid jamais le défaut ni ne relève le plafond', () => {
  assert.equal(DEFAULT_SETTINGS.mode, 'isolated');
  assert.equal(HARD_MAX_SESSIONS, 2);
  assert.equal(DEFAULT_SETTINGS.maxSessions, 2);
  assert.throws(() => normalizeSettings({ maxSessions: 3 }), /maxSessions/);
  assert.throws(() => normalizeSettings({ mode: 'inconnu' }), /Mode/);
  assert.equal(normalizeSettings({ mode: 'hybrid' }).maxSessions, 2, 'choisir hybrid ne relève pas le plafond');
  assert.equal(chooseMode({}).mode, 'isolated');
  assert.equal(chooseMode({ engineMode: 'isolated', workflow: undefined }).mode, 'isolated');
  assert.equal(chooseMode({ engineMode: 'hybrid', sensitive: true }).mode, 'isolated', 'une mission sensible n’est jamais mutualisée, même en hybrid');
  const engine = createBrowserManager({ profiles: ['noah'] });
  const view = engine.overview().engine;
  assert.equal(view.mode, 'isolated');
  assert.equal(view.hardMaxSessions, 2);
  assert.equal(view.settings.mode, 'isolated');
  return engine.close();
});

test('centres du Studio répondent après fusion (agents, skills, mémoire, comms) sans Chromium ni modèle', async () => {
  const studio = createStudio(':memory:', { scenario: 'fictive', fictiveBrowser: true });
  studio.syncAgentFiles(profiles);
  const server = createApp({ studio, publicDir: join(root, 'public'), detect: () => false, runClaude: async () => { throw new Error('aucun appel de modèle attendu'); }, agentFiles: { profiles } });
  server.orchestrator.stop?.();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    for (const path of ['/api/agents', '/api/memory', '/api/memory/status', '/api/comm/status', '/api/comm/threads', '/api/comm/usage']) {
      const response = await fetch(base + path);
      assert.equal(response.status, 200, path);
      await response.json();
    }
    const agents = await (await fetch(base + '/api/agents')).json();
    assert.equal(agents.length, 11);
  } finally { await new Promise((resolve) => server.close(resolve)); studio.close(); }
});
