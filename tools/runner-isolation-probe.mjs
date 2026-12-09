// tools/runner-isolation-probe.mjs — sonde HORS LIGNE de l'isolation du runner Claude : AUCUN appel à un modèle, aucun coût.
// La CLI « claude » est lancée avec les arguments et l'environnement EXACTS du runner (claudeArgs, runnerEnv), mais pointée vers un faux serveur
// d'API local (boucle locale, clé factice) qui enregistre la première requête puis répond par une erreur. On lit ainsi ce que le modèle recevrait.
// Un dossier de configuration FACTICE contient des canaris (CLAUDE.md utilisateur et parent, mémoire automatique, skill, hook) : aucun fichier réel
// de l'utilisateur n'est lu ni modifié. Chaque scénario est joué avec les coupures d'Archipel et, en témoin, sans elles.
// Usage : node tools/runner-isolation-probe.mjs
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { claudeArgs, isolationFlags, runnerEnv, RUNNER_ENV_FORCED } from '../src/claude-reply.js';
import { TOOL_NAMES, mcpName, MCP_SERVER } from '../src/browser-bridge-tools.js';

const MCP_SCRIPT = fileURLToPath(new URL('../tools/browser-mcp-server.mjs', import.meta.url));
const CANARIES = {
  'CLAUDE.md utilisateur': 'CANARI-CLAUDEMD-UTILISATEUR-91c4',
  'CLAUDE.md d\'un dossier parent': 'CANARI-CLAUDEMD-PARENT-3b8f',
  'mémoire automatique': 'CANARI-MEMOIRE-AUTO-55ab',
  'skill personnel': 'CANARI-SKILL-PERSONNEL-7d2e',
  'réglages / hook personnel': 'CANARI-REGLAGES-HOOK-0c19'
};

const root = realpathSync(mkdtempSync(join(tmpdir(), 'archipel-probe-')));
const cfg = join(root, 'config'), work = join(root, 'work'), hookMarker = join(root, 'HOOK-EXECUTE.txt');
mkdirSync(join(cfg, 'skills', 'canari'), { recursive: true }); mkdirSync(work, { recursive: true });
writeFileSync(join(root, 'CLAUDE.md'), `# Consignes d'un dossier parent\n${CANARIES['CLAUDE.md d\'un dossier parent']}\n`);
writeFileSync(join(cfg, 'CLAUDE.md'), `# Consignes personnelles\n${CANARIES['CLAUDE.md utilisateur']}\n`);
writeFileSync(join(cfg, 'skills', 'canari', 'SKILL.md'), `---\nname: canari\ndescription: ${CANARIES['skill personnel']}\n---\nSkill factice.\n`);
const hookCommand = process.platform === 'win32' ? `cmd /c echo ${CANARIES['réglages / hook personnel']}> "${hookMarker}"` : `echo ${CANARIES['réglages / hook personnel']} > '${hookMarker}'`;
writeFileSync(join(cfg, 'settings.json'), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: hookCommand }] }] }, env: { CANARI_REGLAGES: CANARIES['réglages / hook personnel'] } }));
const slug = work.replace(/[^a-zA-Z0-9]/g, '-');
mkdirSync(join(cfg, 'projects', slug, 'memory'), { recursive: true });
writeFileSync(join(cfg, 'projects', slug, 'memory', 'MEMORY.md'), `- ${CANARIES['mémoire automatique']}\n`);
const mcpConfig = join(root, 'mcp.json');
writeFileSync(mcpConfig, JSON.stringify({ mcpServers: { [MCP_SERVER]: { type: 'stdio', command: process.execPath, args: [MCP_SCRIPT], env: { ARCHIPEL_BRIDGE_URL: 'http://127.0.0.1:9', ARCHIPEL_RUN_TOKEN: 'x'.repeat(43) } } } }));

let captured = [];
const server = createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    captured.push({ url: req.url, body: Buffer.concat(chunks).toString('utf8') });
    res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'sonde hors ligne' } }));
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

async function play({ mcp, guarded }) {
  captured = []; rmSync(hookMarker, { force: true });
  const args = claudeArgs('haiku', 'SYSTEME-FICTIF-DE-LA-SONDE', mcp ? { mcp: { config: mcpConfig, allowed: TOOL_NAMES.map(mcpName) } } : { isolation: isolationFlags() });
  const host = { ...process.env, CLAUDE_CONFIG_DIR: cfg, ANTHROPIC_BASE_URL: base, ANTHROPIC_API_KEY: ['sk', 'ant', 'api03', 'CLE-FACTICE-DE-LA-SONDE'].join('-'), ANTHROPIC_AUTH_TOKEN: undefined, CLAUDE_CODE_OAUTH_TOKEN: undefined };
  let env = runnerEnv(host);
  if (!guarded) for (const k of Object.keys(RUNNER_ENV_FORCED)) delete env[k]; // témoin : sans les coupures imposées par Archipel
  const child = spawn('claude', args, { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let events = '';
  child.stdout.on('data', (d) => { events += d; });
  child.stderr.on('data', () => {});
  child.stdin.end('DEMANDE-FICTIVE-DE-LA-SONDE');
  const started = Date.now();
  while (Date.now() - started < 45_000 && !captured.some((c) => c.url.includes('/v1/messages'))) await new Promise((r) => setTimeout(r, 250));
  await new Promise((r) => setTimeout(r, 500));
  child.kill();
  const request = captured.find((c) => c.url.includes('/v1/messages'));
  const body = request?.body ?? '';
  let tools = [];
  try { tools = (JSON.parse(body).tools ?? []).map((t) => t.name); } catch { /* corps illisible */ }
  const initTools = (() => { try { return events.split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.type === 'system' && e.subtype === 'init')?.tools ?? null; } catch { return null; } })();
  const everything = body + events;
  return {
    requeteCapturee: Boolean(request),
    canarisTransmis: Object.entries(CANARIES).filter(([, v]) => everything.includes(v)).map(([k]) => k),
    hookExecute: existsSync(hookMarker),
    outils: tools.length ? tools : (initTools ?? []),
    contientSkillOuMemoire: /CANARI-|skills?-available|MEMORY\.md/i.test(body),
    autresUrls: captured.filter((c) => !c.url.includes('/v1/messages')).map((c) => c.url).slice(0, 4)
  };
}

const report = {};
for (const mcp of [false, true]) {
  for (const guarded of [true, false]) {
    const name = `${mcp ? 'avec pont MCP' : 'sans MCP (--safe-mode)'} | ${guarded ? 'ISOLE (Archipel)' : 'TEMOIN (sans les deux coupures)'}`;
    report[name] = await play({ mcp, guarded });
  }
}
server.close();
rmSync(root, { recursive: true, force: true });
console.log(JSON.stringify(report, null, 2));
const bad = Object.entries(report).filter(([k, v]) => k.includes('ISOLE') && (!v.requeteCapturee || v.canarisTransmis.length || v.hookExecute));
// « DeferredToolPlaceholder » est un marqueur interne de la CLI (outils MCP différés), pas un outil appelable : sans lui, seuls les 11 outils browser_* doivent figurer.
const allowedMcp = new Set([...TOOL_NAMES.map(mcpName), 'DeferredToolPlaceholder']);
const badTools = Object.entries(report).filter(([k, v]) => k.includes('ISOLE') && ((k.startsWith('avec') && (!v.outils.every((t) => allowedMcp.has(t)) || v.outils.filter((t) => t !== 'DeferredToolPlaceholder').length !== TOOL_NAMES.length)) || (k.startsWith('sans') && v.outils.length)));
console.log(bad.length || badTools.length ? 'ECHEC : fuite ou requête non capturée dans un scénario isolé.' : 'OK : aucun canari transmis dans les scénarios isolés.');
process.exit(bad.length || badTools.length ? 1 : 0);
