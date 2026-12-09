// Phase 14.0 — P1 : registre durable des processus d'Archipel et récupération après un plantage du Studio.
// Aucun modèle, aucun vrai « claude », aucun accès Internet. Trois niveaux de preuve :
//  - un faux système (table de processus programmable) pour les cas limites (numéro réutilisé, registre corrompu, échec d'arrêt…) ;
//  - l'orchestrateur réel avec de faux runners pour la reprise des missions et l'arrêt d'urgence ;
//  - de VRAIS processus Node (un faux Studio tué brutalement, ses enfants survivants, un voisin sans lien) sous Windows comme sous Linux.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createStudio } from '../src/studio.js';
import { loadAgentFiles } from '../src/agent-files.js';
import { createOrchestrator } from '../src/comm-run.js';
import { isAlive, processTable } from '../src/process-control.js';
import { createProcessRegistry } from '../src/process-registry.js';

const { profiles } = loadAgentFiles(fileURLToPath(new URL('../.claude/agents', import.meta.url)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (condition, label, ms = 8000) => { const end = Date.now() + ms; while (!(await condition())) { if (Date.now() > end) throw new Error(`délai dépassé : ${label}`); await sleep(20); } };
const FAST = { graceMs: 30, forceMs: 30, pollMs: 5 };
const tmp = (prefix = 'p14-') => mkdtempSync(join(tmpdir(), prefix));
const cleanups = [];
test.after(() => { for (const fn of cleanups.reverse()) try { fn(); } catch { /* sans conséquence */ } });
const scratch = (prefix) => { const d = tmp(prefix); cleanups.push(() => rmSync(d, { recursive: true, force: true })); return d; };

// ---- Faux système d'exploitation : table des processus, signaux, fin programmable -------------------------------------------------------------------
function fakeOs({ boot = 'boot-1' } = {}) {
  const procs = new Map(), signals = [], rules = new Map();
  let clock = 1000, down = false;
  const add = (pid, { ppid = 1, name = 'node', start, dies = { TERM: true, KILL: true } } = {}) => { procs.set(pid, { ppid, name, start: String(start ?? ++clock) }); rules.set(pid, dies); return pid; };
  const table = async () => (down ? { ok: false, error: 'table indisponible' } : { ok: true, table: new Map(procs) });
  const signal = (pid, level) => { signals.push([pid, level]); if (rules.get(pid)?.[level]) procs.delete(pid); };
  const alive = (pid) => procs.has(pid);
  return { procs, signals, add, table, signal, alive, boot, startOf: (pid) => procs.get(pid)?.start, breakTable: () => { down = true; }, killedPids: () => signals.map(([pid]) => pid) };
}
const registryOn = (os, dir, { studio = { pid: 9100, start: 'studio-b' }, tmpRoot, extra = {} } = {}) => {
  if (!os.procs.has(studio.pid)) os.add(studio.pid, { name: 'node', start: studio.start });
  return createProcessRegistry({ dir, table: os.table, alive: os.alive, signal: os.signal, identity: studio, boot: os.boot, tmpRoot, refreshMs: 0, stop: FAST, ...extra });
};
// Registre d'un Studio qui « plante » : son identité n'existe pas dans la table (le processus est mort).
const crashedRegistry = (os, dir, { tmpRoot } = {}) => createProcessRegistry({ dir, table: os.table, alive: os.alive, signal: os.signal, identity: { pid: 9000, start: 'studio-a' }, boot: os.boot, tmpRoot, refreshMs: 0, stop: FAST });
const entriesOnDisk = (dir) => readdirSync(dir).filter((f) => f.endsWith('.json'));

// ---- 1. Contenu et écriture du registre ---------------------------------------------------------------------------------------------------------
test('P1 — le registre identifie exécution, agent, mission, processus (numéro + heure réelle de départ + nom) et ne contient aucun secret', async () => {
  const os = fakeOs(), dir = scratch(), tmpRoot = scratch();
  const canaries = { token: 'tok_' + 'Z'.repeat(8) + Math.random().toString(36).slice(2), prompt: 'PROMPT_' + Math.random().toString(36).slice(2), cookie: 'cookie=' + Math.random().toString(36).slice(2) };
  const reg = registryOn(os, dir, { tmpRoot });
  await reg.ready;
  os.add(5001, { name: 'claude' });
  await reg.register({ runId: 'run-1', taskId: 'task-1', agentId: 'agent-1', missionId: 'mission-1', kind: 'task', pid: 5001, ...canaries, env: { SECRET: canaries.token }, system: canaries.prompt });
  const files = entriesOnDisk(dir);
  assert.equal(files.length, 1);
  const raw = readFileSync(join(dir, files[0]), 'utf8'), entry = JSON.parse(raw);
  for (const value of Object.values(canaries)) assert.equal(raw.includes(value), false, 'aucun secret, jeton, cookie ni contenu de prompt dans le registre');
  assert.equal(entry.runId, 'run-1'); assert.equal(entry.taskId, 'task-1'); assert.equal(entry.agentId, 'agent-1'); assert.equal(entry.missionId, 'mission-1');
  assert.deepEqual(entry.root, { pid: 5001, start: os.startOf(5001), name: 'claude' });
  assert.deepEqual(entry.studio, { pid: 9100, start: 'studio-b' });
  assert.equal(entry.state, 'running'); assert.equal(entry.boot, 'boot-1');
  assert.match(entry.checksum, /^[a-f0-9]{64}$/);
  assert.deepEqual(readdirSync(dir).filter((f) => f.includes('.tmp')), [], 'aucun fichier temporaire après une écriture');
});

test('P1 — les descendants (serveur MCP…) sont relevés avec leur heure de départ ; un processus plus ancien que son « parent » n’en est pas un', async () => {
  const os = fakeOs(), dir = scratch();
  const reg = registryOn(os, dir); await reg.ready;
  os.add(5001, { name: 'claude' }); os.add(5002, { ppid: 5001, name: 'node' }); os.add(5003, { ppid: 5002, name: 'node' });
  os.add(5004, { ppid: 5001, name: 'unrelated', start: 1 }); // numéro de parent réutilisé : démarré AVANT « claude » → pas son enfant
  await reg.register({ runId: 'run-1', pid: 5001, kind: 'task' });
  await reg.refresh();
  const entry = JSON.parse(readFileSync(join(dir, entriesOnDisk(dir)[0]), 'utf8'));
  assert.deepEqual(entry.descendants.map((d) => d.pid).sort(), [5002, 5003]);
  assert.ok(entry.descendants.every((d) => d.start && d.name));
});

// ---- 2. Récupération (faux système) -------------------------------------------------------------------------------------------------------------
test('P1 — plantage : le processus Archipel survivant, son serveur MCP et son descendant orphelin sont arrêtés ; un voisin sans lien n’est jamais touché', async () => {
  const os = fakeOs(), dir = scratch(), tmpRoot = scratch();
  const runDir = join(tmpRoot, 'archipel-run-AbC123'), mcpDir = join(tmpRoot, 'archipel-mcp-XyZ789'), other = join(tmpRoot, 'mes-documents');
  for (const d of [runDir, mcpDir, other]) mkdirSync(d);
  writeFileSync(join(mcpDir, 'mcp.json'), JSON.stringify({ env: { ARCHIPEL_RUN_TOKEN: 'jeton-' + Math.random().toString(36).slice(2) } }));
  writeFileSync(join(other, 'important.txt'), 'à conserver');
  os.add(5001, { name: 'claude' }); os.add(5002, { ppid: 5001, name: 'node' }); os.add(5003, { ppid: 5001, name: 'node' });
  const neighbor = os.add(7001, { name: 'claude' }), vscode = os.add(7002, { name: 'code' }), codex = os.add(7003, { name: 'codex' }); // sessions personnelles : mêmes noms, aucune trace dans le registre
  const crashed = crashedRegistry(os, dir, { tmpRoot });
  await crashed.register({ runId: 'run-1', taskId: 't1', agentId: 'a1', missionId: 'm1', kind: 'task', pid: 5001, dirs: [runDir, mcpDir, other] });
  await crashed.refresh();
  os.procs.delete(5003); // le descendant 5003 est mort avant le plantage ; 5002 (MCP) survit
  os.add(5003, { ppid: 1, name: 'node', start: os.startOf(5001) }); // le numéro 5003 est réutilisé par un autre processus (heure de départ différente de celle enregistrée)

  const reg = registryOn(os, dir, { tmpRoot });
  const report = await reg.recover();
  assert.deepEqual(os.killedPids().filter((p) => ![5001, 5002].includes(p)), [], 'seuls la racine et le serveur MCP enregistrés sont signalés');
  assert.equal(os.procs.has(5001), false); assert.equal(os.procs.has(5002), false);
  for (const pid of [neighbor, vscode, codex, 5003]) assert.equal(os.procs.has(pid), true, `processus ${pid} intact`);
  assert.equal(report.interrupted.length, 1);
  assert.equal(report.interrupted[0].runId, 'run-1');
  assert.equal(report.terminated, 2);
  assert.equal(report.residual.length, 0);
  assert.equal(existsSync(runDir), false); assert.equal(existsSync(mcpDir), false, 'dossier MCP (avec son ancien jeton) supprimé');
  assert.equal(existsSync(join(other, 'important.txt')), true, 'un dossier qui n’est pas un dossier temporaire d’Archipel n’est jamais supprimé');
  assert.equal(report.released.dirs, 2);
  assert.deepEqual(entriesOnDisk(dir), [], 'registre nettoyé');
});

test('P1 — un Chromium résiduel (navigateur + rendus) est arrêté, un navigateur personnel du même nom ne l’est pas', async () => {
  const os = fakeOs(), dir = scratch();
  os.add(6001, { name: 'chrome' }); os.add(6002, { ppid: 6001, name: 'chrome' }); os.add(6003, { ppid: 6001, name: 'chrome' });
  const perso = os.add(7100, { name: 'chrome' }), persoChild = os.add(7101, { ppid: 7100, name: 'chrome' });
  const crashed = crashedRegistry(os, dir);
  await crashed.attach({ id: 'chromium-6001', kind: 'chromium', pid: 6001, mode: 'isolated', runId: 'run-2' });
  await crashed.refresh();
  const report = await registryOn(os, dir).recover();
  for (const pid of [6001, 6002, 6003]) assert.equal(os.procs.has(pid), false);
  for (const pid of [perso, persoChild]) assert.equal(os.procs.has(pid), true, 'navigateur personnel intact');
  assert.equal(report.terminated, 3);
  assert.equal(report.interrupted[0].kind, 'chromium');
});

test('P1 — numéro réutilisé : un processus vivant dont l’heure de départ diffère n’est PAS terminé et n’est pas compté comme orphelin', async () => {
  const os = fakeOs(), dir = scratch();
  os.add(5001, { name: 'claude' });
  const crashed = crashedRegistry(os, dir);
  await crashed.register({ runId: 'run-1', pid: 5001, kind: 'task' });
  os.procs.delete(5001); os.add(5001, { name: 'claude' }); // même numéro, même nom, autre processus (autre heure de départ)
  const report = await registryOn(os, dir).recover();
  assert.deepEqual(os.signals, []);
  assert.equal(os.procs.has(5001), true);
  assert.equal(report.interrupted[0].outcome, 'pid_reused');
  assert.equal(report.terminated, 0); assert.equal(report.residual.length, 0);
  assert.deepEqual(entriesOnDisk(dir), [], 'l’entrée périmée est retirée');
  // même numéro, même heure mais autre nom de programme : refusé aussi
  const os2 = fakeOs(), dir2 = scratch();
  os2.add(5001, { name: 'claude' });
  const c2 = crashedRegistry(os2, dir2); await c2.register({ runId: 'run-2', pid: 5001, kind: 'task' });
  os2.procs.get(5001).name = 'firefox';
  const r2 = await registryOn(os2, dir2).recover();
  assert.deepEqual(os2.signals, []); assert.equal(r2.interrupted[0].outcome, 'pid_reused');
});

test('P1 — identité invérifiable (entrée incomplète, table des processus indisponible) : rien n’est terminé, le processus est signalé « non identifié »', async () => {
  const os = fakeOs(), dir = scratch();
  os.add(5001, { name: 'claude' });
  // entrée sans heure de départ : le Studio a planté avant d'avoir relevé l'identité
  const noIdentity = createProcessRegistry({ dir, table: async () => ({ ok: false, error: 'indisponible' }), alive: os.alive, signal: os.signal, identity: { pid: 9000, start: 'studio-a' }, boot: os.boot, refreshMs: 0, stop: FAST });
  await noIdentity.register({ runId: 'run-1', pid: 5001, kind: 'task' });
  assert.equal(JSON.parse(readFileSync(join(dir, entriesOnDisk(dir)[0]), 'utf8')).root.start, null);
  const report = await registryOn(os, dir).recover();
  assert.deepEqual(os.signals, []); assert.equal(os.procs.has(5001), true);
  assert.equal(report.unidentified.length, 1);
  assert.equal(report.unidentified[0].pid, 5001);
  assert.equal(report.interrupted[0].outcome, 'unverifiable');
  assert.equal(entriesOnDisk(dir).length, 1, 'l’entrée est conservée pour examen');
  // table des processus indisponible au moment de la récupération
  const os3 = fakeOs(), dir3 = scratch(); os3.add(5001, { name: 'claude' });
  const c3 = crashedRegistry(os3, dir3); await c3.register({ runId: 'run-3', pid: 5001, kind: 'task' });
  const reg3 = registryOn(os3, dir3); os3.breakTable();
  const r3 = await reg3.recover();
  assert.deepEqual(os3.signals, []); assert.ok(r3.errors.some((e) => /table des processus/i.test(e)));
  assert.equal(r3.unidentified.length, 1);
});

test('P1 — registre incomplet ou corrompu : aucun arrêt hasardeux, fichier mis en quarantaine, sauvegarde valide restaurée, écriture interrompue ignorée', async () => {
  const os = fakeOs(), dir = scratch();
  os.add(5001, { name: 'claude' }); os.add(5002, { name: 'claude' });
  const crashed = crashedRegistry(os, dir);
  await crashed.register({ runId: 'run-good', pid: 5001, kind: 'task' });
  await crashed.register({ runId: 'run-bak', pid: 5002, kind: 'task' });
  const good = readFileSync(join(dir, 'run-good.json'), 'utf8');
  // 1) fichier illisible
  writeFileSync(join(dir, 'run-garbage.json'), '\u0000\u0000{{ pas du json');
  // 2) JSON tronqué (coupure d'alimentation en pleine écriture)
  writeFileSync(join(dir, 'run-trunc.json'), good.slice(0, Math.floor(good.length / 2)));
  // 3) somme de contrôle fausse (contenu modifié)
  writeFileSync(join(dir, 'run-tamper.json'), good.replace('"run-good"', '"run-tamper"').replace(/"pid":5001/, '"pid":7001'));
  // 4) champs manquants / valeurs dangereuses
  writeFileSync(join(dir, 'run-empty.json'), JSON.stringify({ v: 1 }));
  // 5) fichier principal détruit mais sauvegarde valide : restaurée
  writeFileSync(join(dir, 'run-bak.json.bak'), readFileSync(join(dir, 'run-bak.json'), 'utf8')); writeFileSync(join(dir, 'run-bak.json'), 'x');
  // 6) reste d'une écriture interrompue
  writeFileSync(join(dir, 'run-good.json.tmp-123'), good.slice(0, 40));
  os.add(7001, { name: 'claude' }); // la cible visée par le fichier falsifié : doit rester intacte
  const report = await registryOn(os, dir).recover();
  assert.equal(os.procs.has(7001), true, 'une entrée falsifiée ne peut pas désigner un autre processus');
  assert.equal(os.procs.has(5001), false); assert.equal(os.procs.has(5002), false, 'l’entrée restaurée depuis la sauvegarde a été traitée');
  assert.equal(report.corrupt.length, 4);
  assert.ok(readdirSync(dir).some((f) => f.startsWith('run-garbage.json.corrupt')), 'fichier corrompu conservé en quarantaine, jamais supprimé');
  assert.equal(readdirSync(dir).some((f) => f.includes('.tmp-')), false, 'reste d’écriture interrompue nettoyé');
  assert.equal(report.restoredFromBackup.length, 1);
  assert.ok(report.errors.some((e) => /illisible|corrompu/i.test(e)));
});

test('P1 — échec de fermeture : le processus encore vivant après l’arrêt forcé est « résiduel », l’entrée est conservée, puis soldée au passage suivant', async () => {
  const os = fakeOs(), dir = scratch();
  os.add(5001, { name: 'claude', dies: {} }); // ignore TERM et KILL
  const crashed = crashedRegistry(os, dir); await crashed.register({ runId: 'run-1', pid: 5001, kind: 'task' });
  const reg = registryOn(os, dir);
  const report = await reg.recover();
  assert.deepEqual(os.signals.map(([, l]) => l), ['TERM', 'KILL'], 'progressif puis forcé');
  assert.equal(report.terminated, 0);
  assert.deepEqual(report.residual.map((r) => r.pid), [5001]);
  assert.equal(report.interrupted[0].outcome, 'residual');
  assert.equal(report.complete, false);
  assert.equal(entriesOnDisk(dir).length, 1);
  assert.equal(JSON.parse(readFileSync(join(dir, entriesOnDisk(dir)[0]), 'utf8')).state, 'residual');
  os.procs.get(5001); os.signals.length = 0; os.procs.delete(5001); // l'opérateur l'arrête à la main
  const again = await registryOn(os, dir).recover();
  assert.equal(again.residual.length, 0); assert.equal(entriesOnDisk(dir).length, 0);
});

test('P1 — deux exécutions simultanées : chacune est traitée séparément ; l’une résiste à l’arrêt progressif et n’est terminée qu’à l’étape forcée', async () => {
  const os = fakeOs(), dir = scratch();
  os.add(5001, { name: 'claude' }); os.add(5002, { ppid: 5001, name: 'node' });
  os.add(5101, { name: 'claude', dies: { KILL: true } }); os.add(5102, { ppid: 5101, name: 'node', dies: { KILL: true } });
  const crashed = crashedRegistry(os, dir);
  await crashed.register({ runId: 'run-a', taskId: 'ta', agentId: 'ag-a', missionId: 'm', kind: 'task', pid: 5001 });
  await crashed.register({ runId: 'run-b', taskId: 'tb', agentId: 'ag-b', missionId: 'm', kind: 'task', pid: 5101 });
  await crashed.refresh();
  const report = await registryOn(os, dir).recover();
  assert.equal(report.interrupted.length, 2);
  assert.deepEqual(report.interrupted.map((r) => r.runId).sort(), ['run-a', 'run-b']);
  assert.equal(os.procs.size, 1, 'seul le Studio de remplacement reste');
  assert.equal(report.terminated, 4);
  assert.ok(os.signals.some(([pid, level]) => pid === 5101 && level === 'KILL'));
  assert.equal(os.signals.filter(([pid, level]) => pid === 5001 && level === 'KILL').length, 0, 'l’exécution qui obéit n’est pas forcée');
});

test('P1 — un Studio encore vivant (autre instance) ou un registre d’avant un redémarrage de la machine : rien n’est terminé', async () => {
  const os = fakeOs(), dir = scratch();
  os.add(5001, { name: 'claude' });
  os.add(9000, { name: 'node', start: 'studio-a' }); // l'ancien Studio tourne encore : ce n'est pas un plantage
  const other = crashedRegistry(os, dir); await other.register({ runId: 'run-live', pid: 5001, kind: 'task' });
  const report = await registryOn(os, dir).recover();
  assert.deepEqual(os.signals, []);
  assert.equal(report.interrupted[0].outcome, 'studio_alive');
  assert.equal(entriesOnDisk(dir).length, 1);
  // la machine a redémarré : les numéros enregistrés ne désignent plus rien de nous
  const os2 = fakeOs({ boot: 'boot-1' }), dir2 = scratch(); os2.add(5001, { name: 'claude' });
  const old = crashedRegistry(os2, dir2); await old.register({ runId: 'run-old', pid: 5001, kind: 'task' });
  const os3 = fakeOs({ boot: 'boot-2' }); os3.add(5001, { name: 'claude', start: os2.startOf(5001) });
  const r3 = await registryOn(os3, dir2).recover();
  assert.deepEqual(os3.signals, []); assert.equal(r3.interrupted[0].outcome, 'stale_boot');
  assert.equal(entriesOnDisk(dir2).length, 0);
});

test('P1 — Studio d’origine dont l’heure de départ est inconnue et dont le numéro est encore porté : on ne devine pas, rien n’est terminé (une autre instance peut tourner)', async () => {
  const os = fakeOs(), dir = scratch();
  os.add(5001, { name: 'claude' }); os.add(9000, { name: 'node' });
  const other = createProcessRegistry({ dir, table: os.table, alive: os.alive, signal: os.signal, identity: { pid: 9000, start: null }, boot: os.boot, refreshMs: 0, stop: FAST });
  await other.register({ runId: 'run-x', pid: 5001, kind: 'task' });
  const report = await registryOn(os, dir).recover();
  assert.deepEqual(os.signals, []); assert.equal(os.procs.has(5001), true);
  assert.equal(report.interrupted[0].outcome, 'unverifiable'); assert.equal(report.unidentified.length, 1);
  assert.equal(entriesOnDisk(dir).length, 1);
});

test('P1 — un processus apparu après le dernier relevé mais descendant d’un processus Archipel vérifié est aussi arrêté ; jamais le Studio, son parent ni un numéro système', async () => {
  const os = fakeOs(), dir = scratch();
  os.add(5001, { name: 'claude' });
  const crashed = crashedRegistry(os, dir); await crashed.register({ runId: 'run-1', pid: 5001, kind: 'task' });
  os.add(5050, { ppid: 5001, name: 'node' }); // lancé après le dernier relevé
  const reg = registryOn(os, dir); await reg.recover();
  assert.equal(os.procs.has(5050), false);
  // entrée forgée visant le Studio lui-même, son parent ou un numéro système, avec une identité « correcte »
  const os2 = fakeOs(), dir2 = scratch();
  const reg2 = registryOn(os2, dir2); await reg2.ready;
  for (const [name, pid] of [['self', 9100], ['system', 4]]) {
    if (!os2.procs.has(pid)) os2.add(pid, { name: 'node' });
    const forged = crashedRegistry(os2, dir2); await forged.register({ runId: `run-${name}`, pid, kind: 'task' });
  }
  const report = await reg2.recover();
  assert.deepEqual(os2.signals, [], 'aucun signal vers le Studio ni vers un numéro système');
  assert.ok(report.interrupted.every((r) => r.outcome === 'protected'));
});

test('P1 — l’écriture est atomique : un échec de renommage laisse l’ancienne version intacte et ne laisse rien derrière', async () => {
  const os = fakeOs(), dir = scratch();
  os.add(5001, { name: 'claude' });
  let fail = false;
  const reg = registryOn(os, dir, { extra: { rename: (a, b) => { if (fail) throw Object.assign(new Error('disque plein'), { code: 'ENOSPC' }); return renameSync(a, b); } } });
  await reg.ready;
  await reg.register({ runId: 'run-1', pid: 5001, kind: 'task' });
  const before = readFileSync(join(dir, 'run-1.json'), 'utf8');
  os.add(5002, { ppid: 5001, name: 'node' }); // nouveau descendant : le relevé veut réécrire l'entrée
  fail = true;
  await reg.refresh();
  assert.equal(readFileSync(join(dir, 'run-1.json'), 'utf8'), before, 'ancienne version intacte');
  assert.equal(readdirSync(dir).some((f) => f.includes('.tmp')), false, 'fichier temporaire retiré après échec');
  assert.ok(reg.status().writeErrors >= 1, 'l’échec d’écriture est compté et signalé');
});

// ---- 3. Orchestrateur : reprise après plantage, arrêt d'urgence, reprise automatique interdite -------------------------------------------------
function world({ boot = 'boot-1' } = {}) {
  const os = fakeOs({ boot }), dir = scratch(), tmpRoot = scratch();
  const studio = createStudio(':memory:'); studio.syncAgentFiles(profiles);
  const ids = Object.fromEntries(studio.listAgentFiles().map((f) => [f.slug, f.agentId]));
  const calls = [];
  const runnerFor = (behaviour) => async (opts) => { calls.push(opts); return behaviour(opts, calls); };
  const boot_ = (name, { runner, identity, resumeable = true } = {}) => {
    const registry = identity ? createProcessRegistry({ dir, table: os.table, alive: os.alive, signal: os.signal, identity, boot: os.boot, tmpRoot, refreshMs: 0, stop: FAST }) : registryOn(os, dir, { tmpRoot });
    const orch = createOrchestrator({ studio, profiles: () => profiles, runner: runnerFor(runner ?? (async () => { throw new Error('aucun appel attendu'); })), stop: { ...FAST, alive: os.alive }, processRegistry: registry });
    return { registry, orch, name };
  };
  const task = (slug, extra = {}) => studio.comm.createTask({ assigneeId: ids[slug], instruction: `Étudier le sujet ${slug} avec soin.`, requiresSources: false, requiresApproval: false, ...extra }).task;
  return { os, dir, tmpRoot, studio, comm: studio.comm, ids, calls, boot: boot_, task };
}
const hang = (os, pid, extra = {}) => (opts) => { os.add(pid, { name: 'claude', ...extra }); opts.onProcess?.(pid, { cwd: opts.__cwd }); return new Promise(() => {}); }; // runner « claude » qui ne rend jamais la main

test('P1 — plantage du Studio puis redémarrage : orphelin arrêté, exécution close, mission NON reprise automatiquement, reprise explicite possible', async () => {
  const w = world();
  const first = w.boot('studio-a', { identity: { pid: 9000, start: 'studio-a' }, runner: hang(w.os, 5001) });
  const t = w.task('sophia');
  first.orch.pump();
  await until(() => w.comm.activeRuns().length === 1 && existsSyncEntries(w.dir) === 1, 'exécution enregistrée');
  await first.registry.settle();
  assert.equal(w.os.procs.has(5001), true);
  // plantage brutal : plus aucun code du Studio ne s'exécute (pas d'arrêt, pas de finish) ; l'identité 9000 n'existe plus dans la table
  const second = w.boot('studio-b', { runner: async () => { throw new Error('aucun appel de modèle attendu après un plantage'); } });
  second.orch.start();
  const report = await second.orch.recovery();
  assert.equal(w.os.procs.has(5001), false, 'le processus orphelin a été arrêté');
  assert.equal(report.terminated, 1); assert.equal(report.interrupted[0].taskId, t.id);
  assert.equal(w.comm.activeRuns().length, 0);
  const after = w.comm.task(t.id);
  assert.equal(after.state, 'failed', 'jamais remise en file d’elle-même');
  assert.match(after.stateNote, /reprise manuelle|propriétaire/i);
  second.orch.pump(); await second.orch.idle();
  assert.equal(w.calls.length, 1, 'aucun nouvel appel (seul l’appel d’origine, interrompu, a eu lieu)');
  // le propriétaire relance explicitement : seulement alors la mission repart
  w.comm.retryTask(t.id);
  assert.equal(w.comm.task(t.id).state, 'queued');
  assert.equal(second.orch.emergencyStatus().recovery.terminated, 1, 'bilan exposé au centre de contrôle');
});
const existsSyncEntries = (dir) => entriesOnDisk(dir).length;

test('P1 — deux exécutions simultanées interrompues par un plantage : les deux orphelins sont arrêtés, aucune mission ne repart seule', async () => {
  const w = world();
  let n = 0;
  const first = w.boot('a', { identity: { pid: 9000, start: 'studio-a' }, runner: (opts) => hang(w.os, 5001 + 100 * n++)(opts) });
  const a = w.task('sophia'), b = w.task('noah');
  first.orch.pump();
  await until(() => w.comm.activeRuns().length === 2 && existsSyncEntries(w.dir) === 2, 'deux exécutions enregistrées');
  await first.registry.settle();
  const second = w.boot('b');
  second.orch.start(); const report = await second.orch.recovery();
  assert.equal(report.terminated, 2);
  assert.deepEqual([w.comm.task(a.id).state, w.comm.task(b.id).state], ['failed', 'failed']);
  second.orch.pump(); await second.orch.idle();
  assert.equal(w.calls.length, 2);
});

test('P1 — redémarrage après arrêt d’urgence : l’arrêt reste actif, les orphelins sont quand même arrêtés, rien ne démarre, la reprise exige la confirmation du propriétaire', async () => {
  const w = world();
  const first = w.boot('a', { identity: { pid: 9000, start: 'studio-a' }, runner: hang(w.os, 5001) });
  w.task('sophia'); first.orch.pump();
  await until(() => w.comm.activeRuns().length === 1 && existsSyncEntries(w.dir) === 1, 'exécution enregistrée');
  await first.registry.settle();
  w.comm.setMeta('emergency_stop', JSON.stringify({ at: new Date().toISOString(), reason: 'arrêt avant le plantage' })); // l'indicateur durable posé par l'arrêt d'urgence
  const later = w.task('noah');
  const second = w.boot('b');
  assert.equal(second.orch.halted, true);
  second.orch.start(); await second.orch.recovery();
  assert.equal(w.os.procs.has(5001), false);
  second.orch.pump(); await second.orch.idle();
  assert.equal(w.comm.task(later.id).state, 'queued'); assert.equal(w.calls.length, 1);
  assert.equal(second.orch.halted, true);
  assert.throws(() => second.orch.resume({}), (e) => e.status === 403);
  second.orch.resume({ confirm: true });
  assert.equal(second.orch.halted, false);
});

test('P1 — un orphelin qui refuse de mourir place le Studio en arrêt d’urgence : reprise refusée tant qu’il vit, sauf reconnaissance explicite', async () => {
  const w = world();
  const first = w.boot('a', { identity: { pid: 9000, start: 'studio-a' }, runner: hang(w.os, 5001, { dies: {} }) });
  const t = w.task('sophia'); first.orch.pump();
  await until(() => existsSyncEntries(w.dir) === 1, 'entrée'); await first.registry.settle();
  const second = w.boot('b');
  second.orch.start(); const report = await second.orch.recovery();
  assert.equal(report.residual.length, 1);
  assert.equal(second.orch.halted, true, 'arrêt d’urgence posé : plus rien ne démarre');
  const later = w.task('noah'); second.orch.pump(); await second.orch.idle();
  assert.equal(w.comm.task(later.id).state, 'queued');
  assert.equal(w.comm.task(t.id).state, 'failed');
  const status = second.orch.emergencyStatus();
  assert.equal(status.halted, true);
  assert.equal(status.recovery.residual.length, 1);
  assert.throws(() => second.orch.resume({ confirm: true }), (e) => e.status === 409 && /processus/.test(e.message));
  second.orch.resume({ confirm: true, acknowledgeResidual: true });
  assert.equal(second.orch.halted, false);
});

test('P1 — fonctionnement normal : l’entrée du registre disparaît à la fin de l’exécution ; un résidu signalé par l’arrêt reste enregistré', async () => {
  const w = world();
  const ok = w.boot('a', { runner: async (opts) => { w.os.add(5001, { name: 'claude' }); await opts.onProcess?.(5001, {}); await sleep(15); w.os.procs.delete(5001); return JSON.stringify({ status: 'done', summary: 'Fait.', report: 'Rapport.' }); } });
  w.task('sophia'); ok.orch.pump();
  await until(() => w.comm.activeRuns().length === 0 && w.calls.length === 1, 'exécution terminée');
  await ok.orch.idle(); await ok.registry.settle();
  assert.equal(existsSyncEntries(w.dir), 0, 'exécution terminée normalement : rien à récupérer');
  assert.equal(ok.registry.status().tracked, 0);
});

// ---- 4. VRAIS processus ---------------------------------------------------------------------------------------------------------------------------
const spawned = [];
const sleeper = (extra = '') => { const p = spawn(process.execPath, ['-e', `${extra};setInterval(()=>{},1000)`], { stdio: 'ignore', windowsHide: true }); spawned.push(p); return p; };
test.after(() => { for (const p of spawned) try { process.kill(p.pid, 'SIGKILL'); } catch { /* déjà arrêté */ } });
const gone = (pid) => until(() => !isAlive(pid), `processus ${pid} arrêté`, 15_000);
const ARCH_IMPORT = pathToFileURL(fileURLToPath(new URL('../src/process-registry.js', import.meta.url))).href;

test('P1 (processus réels) — un faux Studio tué brutalement laisse un « claude », son serveur MCP et un descendant ; le Studio suivant les arrête, pas le voisin', async () => {
  const dir = scratch(), tmpRoot = scratch(), work = scratch('p14-sim-');
  const mcpDir = join(tmpRoot, 'archipel-mcp-Rl1234'); mkdirSync(mcpDir); writeFileSync(join(mcpDir, 'mcp.json'), '{}');
  const sim = join(work, 'studio-sim.mjs');
  writeFileSync(sim, `
    import { spawn } from 'node:child_process';
    import { createProcessRegistry } from ${JSON.stringify(ARCH_IMPORT)};
    const [dir, tmpRoot, mcpDir] = process.argv.slice(2);
    const registry = createProcessRegistry({ dir, tmpRoot, refreshMs: 0 });
    await registry.ready;
    // « claude » simulé : lance lui-même un « serveur MCP » puis un petit-enfant, et reste vivant
    const code = "const {spawn}=require('node:child_process');const o={stdio:['ignore','pipe','ignore'],windowsHide:true};"
      + "const mcp=spawn(process.execPath,['-e','const {spawn}=require(\\\\'node:child_process\\\\');const g=spawn(process.execPath,[\\\\'-e\\\\',\\\\'setInterval(()=>{},1000)\\\\'],{stdio:\\\\'ignore\\\\',windowsHide:true});console.log(g.pid);setInterval(()=>{},1000)'],o);"
      + "mcp.stdout.once('data',(d)=>console.log(mcp.pid+' '+String(d).trim()));setInterval(()=>{},1000)";
    // Sous Windows, libuv place les enfants non détachés dans un Job Object « kill on close » : ils meurent avec le Studio. Un orphelin n'y survit que s'il s'en est détaché (« detached »).
    const claude = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, detached: process.platform === 'win32' });
    const [mcpPid, grandPid] = await new Promise((resolve) => claude.stdout.once('data', (d) => resolve(String(d).trim().split(' ').map(Number))));
    await registry.register({ runId: 'run-real', taskId: 't', agentId: 'a', missionId: 'm', kind: 'task', pid: claude.pid, dirs: [mcpDir] });
    await registry.refresh();
    console.log(JSON.stringify({ studio: process.pid, claude: claude.pid, mcp: mcpPid, grand: grandPid }));
    setInterval(() => {}, 1000);
  `);
  const neighbor = sleeper();
  const studioSim = spawn(process.execPath, [sim, dir, tmpRoot, mcpDir], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true }); spawned.push(studioSim);
  const pids = await new Promise((resolve, reject) => { const t = setTimeout(() => reject(new Error('le faux Studio n’a pas démarré')), 30_000); studioSim.stdout.on('data', (d) => { const m = /\{.*\}/.exec(String(d)); if (m) { clearTimeout(t); resolve(JSON.parse(m[0])); } }); });
  spawned.push({ pid: pids.claude }, { pid: pids.mcp }, { pid: pids.grand });
  for (const pid of [pids.claude, pids.mcp, pids.grand]) assert.equal(isAlive(pid), true);
  const entry = JSON.parse(readFileSync(join(dir, 'run-real.json'), 'utf8'));
  const recorded = entry.descendants.map((d) => d.pid);
  assert.ok(recorded.includes(pids.mcp) && recorded.includes(pids.grand), 'serveur MCP et petit-enfant relevés par le registre : ' + recorded);
  // plantage brutal du Studio : aucun arrêt ordonné, aucun « finish »
  process.kill(pids.studio, 'SIGKILL');
  await gone(pids.studio);
  for (const pid of [pids.claude, pids.mcp, pids.grand]) assert.equal(isAlive(pid), true, 'les processus orphelins survivent au plantage');
  const reg = createProcessRegistry({ dir, tmpRoot, refreshMs: 0, stop: { graceMs: 1500, forceMs: 4000, pollMs: 50 } });
  await reg.ready;
  const report = await reg.recover();
  for (const pid of [pids.claude, pids.mcp, pids.grand]) await gone(pid).catch((e) => { throw new Error(`${e.message} — bilan : ${JSON.stringify(report)}`); });
  assert.equal(isAlive(neighbor.pid), true, 'le processus voisin, sans lien avec Archipel, est intact');
  assert.equal(isAlive(process.pid), true);
  assert.equal(report.terminated >= 3, true, JSON.stringify(report));
  assert.equal(report.residual.length, 0); assert.equal(report.interrupted[0].runId, 'run-real');
  assert.equal(existsSync(mcpDir), false, 'dossier MCP supprimé');
  assert.deepEqual(entriesOnDisk(dir), []);
  const second = await createProcessRegistry({ dir, tmpRoot, refreshMs: 0 }).recover();
  assert.equal(second.interrupted.length, 0, 'une seconde récupération ne trouve plus rien (idempotent)');
});

test('P1 (processus réels) — un numéro réutilisé : l’entrée désigne un vrai processus voisin avec une mauvaise heure de départ → le voisin survit', async () => {
  const dir = scratch(), neighbor = sleeper();
  const reg = createProcessRegistry({ dir, refreshMs: 0, identity: { pid: 2_000_000_000, start: 'mort' } });
  await reg.ready;
  await reg.register({ runId: 'run-reuse', pid: neighbor.pid, kind: 'task' });
  const file = join(dir, 'run-reuse.json'), entry = JSON.parse(readFileSync(file, 'utf8'));
  assert.ok(entry.root.start, 'la vraie heure de départ du voisin a été relevée');
  assert.ok(entry.root.name);
  // l'entrée est réécrite avec une autre heure de départ (le numéro appartenait à un processus mort, réattribué depuis)
  const forged = { ...entry, root: { ...entry.root, start: entry.root.start === '1' ? '2' : '1' }, descendants: [] }; delete forged.checksum;
  const { createHash } = await import('node:crypto');
  forged.checksum = createHash('sha256').update(JSON.stringify(forged)).digest('hex');
  writeFileSync(file, JSON.stringify(forged));
  const report = await createProcessRegistry({ dir, refreshMs: 0 }).recover();
  assert.equal(isAlive(neighbor.pid), true, 'le voisin n’a pas été terminé');
  assert.equal(report.interrupted[0].outcome, 'pid_reused');
});

test('P1 (processus réels) — la table des processus du système donne, pour ce processus, une heure de départ stable et un nom ; analyse Windows et Linux', async () => {
  const first = await processTable(), second = await processTable();
  assert.equal(first.ok, true, first.error);
  const mine = first.table.get(process.pid);
  assert.ok(mine?.start && mine?.name && Number.isInteger(mine.ppid), JSON.stringify(mine));
  assert.equal(second.table.get(process.pid).start, mine.start, 'heure de départ identique d’un relevé à l’autre');
  const child = sleeper(); await sleep(50);
  const t = (await processTable()).table;
  assert.equal(t.get(child.pid)?.ppid, process.pid);
  assert.notEqual(t.get(child.pid).start, mine.start);
  // analyseurs, avec des sorties simulées des deux systèmes
  const win = await processTable({ platform: 'win32', exec: async () => ({ error: null, stdout: '4|0|133000000000000000|System\r\n812|4|133000000000000100|claude.exe\r\n900|812|133000000000000200|node.exe\r\nbruit sans format\r\n' }) });
  assert.deepEqual([...win.table.keys()], [4, 812, 900]);
  assert.deepEqual(win.table.get(812), { ppid: 4, start: '133000000000000100', name: 'claude' });
  const files = { '/proc/812/stat': '812 (claude) S 1 812 812 0 -1 4194304 0 0 0 0 1 1 0 0 20 0 5 0 987654 0 0', '/proc/900/stat': '900 (my (odd) name) Z 812 812 812 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 987700 0 0', '/proc/901/stat': '901 (node) R 812 812 812 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 987800 0 0' };
  const lin = await processTable({ platform: 'linux', readdir: () => ['812', '900', '901', 'self', 'cpuinfo'], read: (p) => { if (!(p in files)) throw new Error('absent'); return files[p]; } });
  assert.deepEqual([...lin.table.keys()], [812, 901], 'les zombies sont comptés comme morts');
  assert.deepEqual(lin.table.get(901), { ppid: 812, start: '987800', name: 'node' });
});

// ---- 5. Jetons, interface, HTTP ------------------------------------------------------------------------------------------------------------------
import http from 'node:http';
import { createApp } from '../src/app.js';
import { createBrowserBridge } from '../src/browser-bridge.js';
import { safetyLines } from '../public/comm-view.js';

test('P1 — après un redémarrage, aucun ancien jeton MCP n’est reconnu (les jetons ne vivent qu’en mémoire du pont) ; leur fichier de configuration est supprimé par la récupération', async () => {
  const before = createBrowserBridge({ engine: {} });
  const grant = before.issue({ agent: 'noah', missionId: 'm1', runId: 'run-1' });
  const after = createBrowserBridge({ engine: {} }); // nouveau processus du Studio : nouveau pont
  await assert.rejects(() => after.call(grant.token, 'browser_status', {}), (e) => e.status === 401);
  // le jeton se trouvait dans le dossier de configuration MCP de l'exécution : il est supprimé avec elle
  const os = fakeOs(), dir = scratch(), tmpRoot = scratch(), mcpDir = join(tmpRoot, 'archipel-mcp-Tk0001');
  mkdirSync(mcpDir); writeFileSync(join(mcpDir, 'mcp.json'), JSON.stringify({ env: { ARCHIPEL_RUN_TOKEN: grant.token } }));
  os.add(5001, { name: 'claude' });
  const crashed = crashedRegistry(os, dir, { tmpRoot }); await crashed.register({ runId: 'run-1', pid: 5001, kind: 'task', dirs: [mcpDir] });
  await registryOn(os, dir, { tmpRoot }).recover();
  assert.equal(existsSync(mcpDir), false, 'plus aucune copie du jeton sur le disque');
});

test('P1 — centre de contrôle : l’état de l’arrêt d’urgence et le bilan de récupération sont affichés avec leurs chiffres, erreurs comprises', () => {
  const calm = safetyLines({ halted: false, recovering: false, recovery: { interrupted: [], terminated: 0, residual: [], unidentified: [], corrupt: [], released: { dirs: 0, entries: 0 }, errors: [] }, report: null });
  assert.equal(calm.state.tone, 'ok'); assert.match(calm.items[0], /Aucune exécution à récupérer/);
  const bad = safetyLines({
    halted: true, report: { reason: 'Récupération après plantage', errors: ['échec X'] }, tracking: { writeErrors: 2, lastWriteError: 'disque plein' },
    recovery: { interrupted: [{}, {}], terminated: 3, residual: [{ pid: 12, name: 'node' }], unidentified: [{ pid: 13, name: 'claude' }], corrupt: [{ file: 'a.json' }], released: { dirs: 2, entries: 1 }, errors: ['registre corrompu'] }
  });
  assert.equal(bad.state.tone, 'err'); assert.match(bad.state.text, /ACTIF/); assert.match(bad.state.text, /Reprise manuelle/);
  const all = bad.items.join('\n');
  for (const part of ['récupérées après un plantage : 2', 'orphelins arrêtés : 3', 'non identifiés : 1', 'encore vivants après l’arrêt forcé : 1', '2 dossier(s) temporaire(s), 1 entrée(s)', 'corrompus (mis en quarantaine) : 1']) assert.match(all, new RegExp(part.replace(/[()]/g, '\\$&')), part);
  assert.deepEqual(bad.problems.slice(0, 2), ['registre corrompu', 'échec X']); assert.match(bad.problems.at(-1), /2 écriture\(s\) en échec/);
  assert.equal(safetyLines(null).state.tone, 'note');
  assert.equal(safetyLines({ halted: false, recovering: true }).state.text.startsWith('Récupération'), true);
});

test('P1 — route /api/comm/emergency-status : bilan de récupération pour le propriétaire local ; refusé sous un autre nom d’hôte', async () => {
  const w = world();
  const first = w.boot('a', { identity: { pid: 9000, start: 'studio-a' }, runner: hang(w.os, 5001) });
  w.task('sophia'); first.orch.pump();
  await until(() => existsSyncEntries(w.dir) === 1, 'entrée'); await first.registry.settle();
  const registry = registryOn(w.os, w.dir, { tmpRoot: w.tmpRoot });
  const server = createApp({ studio: w.studio, publicDir: fileURLToPath(new URL('../public', import.meta.url)), detect: () => true, runClaude: async () => { throw new Error('aucun appel de modèle'); }, agentFiles: { profiles }, processRegistry: registry });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const get = (path, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => { let body = ''; res.on('data', (c) => { body += c; }); res.on('end', () => resolve({ status: res.statusCode, body: body ? JSON.parse(body) : null })); });
    req.on('error', reject); req.end();
  });
  try {
    server.orchestrator.start(); await server.orchestrator.recovery();
    const ok = await get('/api/comm/emergency-status');
    assert.equal(ok.status, 200);
    assert.equal(ok.body.recovery.terminated, 1); assert.equal(ok.body.recovery.interrupted.length, 1);
    assert.equal(ok.body.halted, false); assert.equal(ok.body.recovering, false);
    assert.equal(JSON.stringify(ok.body).includes(w.tmpRoot), false, 'aucun chemin du disque dans le bilan');
    assert.equal((await get('/api/comm/emergency-status', { host: 'evil.example' })).status >= 400, true, 'jamais servi à un autre nom d’hôte (rebinding DNS)');
    assert.equal(w.os.procs.has(5001), false);
  } finally { await new Promise((r) => server.close(r)); w.studio.close(); }
});
