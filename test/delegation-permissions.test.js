// Une délégation n'étend jamais, même en silence, les autorisations de la mission initiale ; le mode « scénario fictif » reste étanche.
// Tout est simulé (runner factice, bases temporaires) : aucun modèle, aucun réseau.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createStudio } from '../src/studio.js';
import { loadAgentFiles } from '../src/agent-files.js';
import { createOrchestrator } from '../src/comm-run.js';
import { inspectScenarioData } from '../src/scenario-guard.js';

const { profiles } = loadAgentFiles(fileURLToPath(new URL('../.claude/agents', import.meta.url)));
function setup({ script = {}, options = {}, tools = true } = {}) {
  const studio = createStudio(options.file ?? ':memory:', options);
  studio.syncAgentFiles(profiles);
  const ids = Object.fromEntries(studio.listAgentFiles().map((f) => [f.slug, f.agentId]));
  const calls = [];
  const runner = async (o) => { const name = /^Tu es ([^,]+),/.exec(o.system)?.[1]; calls.push({ name, ...o }); const s = script[name]; return typeof s === 'function' ? s(o, calls.filter((c) => c.name === name).length) : s ?? JSON.stringify({ status: 'done', report: `Résultat de ${name}.` }); };
  const orch = createOrchestrator({ studio, profiles: () => profiles, runner });
  return { studio, comm: studio.comm, ids, orch, calls };
}
const json = (o) => JSON.stringify(o);
// Auteur « agent » avec une vraie trace d'exécution (le Studio refuse un message d'agent sans exécution réelle).
const agentBy = (comm, ids, slug, taskId) => ({ type: 'agent', agentId: ids[slug], runId: comm.startRun({ agentId: ids[slug], kind: 'task', taskId }).id });
const child = (comm, rootId) => comm.listTasks({ rootTaskId: rootId }).find((t) => t.id !== rootId);

test('la recherche web ne se propage que si la mission la donne ET si l’agent destinataire en a le droit', async () => {
  const delegate = (to) => json({ status: 'done', report: 'Plan.', delegate: [{ to, task: `Travail confié à ${to} sur la veille.` }] });
  // Mission sans web : Noah a pourtant des outils web dans sa fiche, la tâche déléguée n'en reçoit pas.
  const a = setup({ script: { Alexander: delegate('Noah') } });
  const rootA = a.comm.createTask({ assigneeId: a.ids.alexander, instruction: 'Veille sans web.', requiresApproval: false }).task;
  a.orch.pump(); await a.orch.idle();
  assert.equal(child(a.comm, rootA.id).allowWeb, false);
  assert.ok(!a.calls.some((c) => c.name === 'Noah' && c.tools.length), 'aucun outil web donné à Noah');
  // Mission avec web : Noah (outils web) en reçoit, Isabella (aucun outil web dans sa fiche) n'en reçoit pas.
  const b = setup({ script: { Alexander: json({ status: 'done', report: 'Plan.', delegate: [{ to: 'Noah', task: 'Relever les prix concurrents.' }, { to: 'Isabella', task: 'Calculer la marge de ces prix.' }] }) } });
  const rootB = b.comm.createTask({ assigneeId: b.ids.alexander, instruction: 'Veille avec web.', allowWeb: true, requiresSources: false, requiresApproval: false }).task;
  b.orch.pump(); await b.orch.idle();
  const byName = Object.fromEntries(b.comm.listTasks({ rootTaskId: rootB.id }).filter((t) => t.id !== rootB.id).map((t) => [b.comm.nameOf(t.assigneeId), t]));
  assert.equal(byName.Noah.allowWeb, true);
  assert.equal(byName.Isabella.allowWeb, false);
});

test('un agent ne peut élargir ni le web, ni le catalogue, ni les intégrations, ni le budget, ni le moteur d’une tâche qu’il crée', () => {
  const { comm, ids } = setup();
  const root = comm.createTask({ assigneeId: ids.alexander, instruction: 'Mission restreinte.', budgetUsd: 0.5 }).task;
  const ROOT = root.id;
  assert.deepEqual([root.allowWeb, root.withCatalog, root.withIntegrations], [false, false, []]);
  const made = comm.createTask({ assigneeId: ids.noah, instruction: 'Tentative d’extension par un agent.', parentTaskId: root.id, allowWeb: true, withCatalog: true, withIntegrations: ['dsers', 'track17'], budgetUsd: 100, engine: { provider: 'claude', model: 'opus' }, requiresSources: false }, agentBy(comm, ids, 'alexander', ROOT)).task;
  assert.equal(made.allowWeb, false);
  assert.equal(made.withCatalog, false);
  assert.deepEqual(made.withIntegrations, []);
  assert.equal(made.budgetUsd, null, 'une sous-tâche n’a pas de budget propre : elle consomme celui de la racine');
  assert.notEqual(made.model, 'opus', 'un agent ne choisit pas le moteur');
  assert.equal(made.rootTaskId, root.id);
  // Une consolidation prolonge la tâche de son agent sans rien ajouter non plus.
  const cons = comm.createTask({ assigneeId: ids.alexander, kind: 'consolidation', instruction: 'Assembler.', parentTaskId: root.id, allowWeb: true, withCatalog: true, withIntegrations: ['dsers'], dependsOn: [made.id] }, agentBy(comm, ids, 'alexander', ROOT)).task;
  assert.deepEqual([cons.allowWeb, cons.withCatalog, cons.withIntegrations], [false, false, []]);
});

test('ce que la mission accorde est transmis tel quel, jamais davantage : catalogue et intégrations sont des sous-ensembles', () => {
  const { comm, ids } = setup();
  const root = comm.createTask({ assigneeId: ids.alexander, instruction: 'Mission avec catalogue et DSers.', withCatalog: true, withIntegrations: ['dsers'], allowWeb: false }).task;
  const ROOT = root.id;
  assert.deepEqual([root.withCatalog, root.withIntegrations], [true, ['dsers']]);
  const made = comm.createTask({ assigneeId: ids.isabella, instruction: 'Calcul sur ces données.', parentTaskId: root.id, withCatalog: true, withIntegrations: ['dsers', 'track17', 'manual_import'] }, agentBy(comm, ids, 'alexander', ROOT)).task;
  assert.equal(made.withCatalog, true);
  assert.deepEqual(made.withIntegrations, ['dsers'], 'track17 et manual_import n’ont pas été accordés à la mission');
  // Sans parent accordant, rien ne passe : le même agent ne peut pas « réclamer » un accès.
  const root2 = comm.createTask({ assigneeId: ids.alexander, instruction: 'Autre mission sans accès.' }).task;
  const ROOT2 = root2.id;
  const none = comm.createTask({ assigneeId: ids.isabella, instruction: 'Calcul sans données.', parentTaskId: root2.id, withCatalog: true, withIntegrations: ['dsers'] }, agentBy(comm, ids, 'alexander', ROOT2)).task;
  assert.deepEqual([none.withCatalog, none.withIntegrations], [false, []]);
});

test('le choix de moteur du propriétaire pour la mission s’impose aux tâches déléguées, même à un agent réglé sur un autre moteur', () => {
  const { studio, comm, ids } = setup();
  studio.engines.setAgentChoice(ids.noah, { provider: 'claude', model: 'opus' });
  const root = comm.createTask({ assigneeId: ids.alexander, instruction: 'Mission sur Haiku.', engine: { provider: 'claude', model: 'haiku' } }).task;
  const ROOT = root.id;
  const made = comm.createTask({ assigneeId: ids.noah, instruction: 'Pièce pour Noah.', parentTaskId: root.id }, agentBy(comm, ids, 'alexander', ROOT)).task;
  assert.equal(made.model, 'haiku', 'le moteur choisi pour la mission l’emporte sur le réglage de l’agent');
  assert.equal(made.engineSource, 'mission');
});

test('une délégation d’agent attend la validation du propriétaire et ne lance rien tant qu’elle n’est pas donnée', async () => {
  const { comm, ids, orch, calls } = setup({ script: { Alexander: json({ status: 'done', report: 'Plan.', delegate: [{ to: 'Sophia', task: 'Étudier les tendances des claviers.' }] }) } });
  const root = comm.createTask({ assigneeId: ids.alexander, instruction: 'Mission avec validation.' }).task; // requiresApproval par défaut
  orch.pump(); await orch.idle(); orch.pump(); await orch.idle();
  const made = child(comm, root.id);
  assert.equal(made.state, 'pending_approval');
  assert.deepEqual(calls.map((c) => c.name), ['Alexander'], 'Sophia n’a pas été lancée');
  comm.approveTask(made.id); orch.pump(); await orch.idle();
  assert.deepEqual(calls.map((c) => c.name), ['Alexander', 'Sophia']);
});

// --- mode « scénario fictif » ---------------------------------------------------------------------------------------------------

test('mode scénario fictif : ni web, ni catalogue, ni intégration, sur aucune tâche', () => {
  const { comm, ids } = setup({ options: { scenario: 'fictive' } });
  for (const bad of [{ allowWeb: true }, { withCatalog: true }, { withIntegrations: ['dsers'] }]) {
    assert.throws(() => comm.createTask({ assigneeId: ids.alexander, instruction: 'Essai fictif.', ...bad }), (e) => e.status === 403 && /scénario fictif/.test(e.message), JSON.stringify(bad));
  }
  assert.ok(comm.createTask({ assigneeId: ids.alexander, instruction: 'Essai fictif sans accès.' }).task.id);
});

test('mode scénario fictif : une tâche déjà écrite en base avec le catalogue réel ne le transmet jamais au modèle', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'archipel-scn-'));
  try {
    const file = join(dir, 'real-copy.db');
    // Base « normale » avec un catalogue réel (simulé) et une tâche qui le réclame.
    const real = setup({ options: { file, shopConnector: null } });
    const t = real.comm.createTask({ assigneeId: real.ids.sophia, instruction: 'Analyse du catalogue.', withCatalog: true }).task;
    assert.equal(t.withCatalog, true);
    real.studio.close();
    // Reprise de cette base en mode fictif : refusée (elle contient une tâche et des fiches de communication réelles).
    assert.throws(() => createStudio(file, { scenario: 'fictive' }), /scénario fictif.*données réelles/s);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('mode scénario fictif : la base réelle du dossier data/ est refusée avant toute ouverture', () => {
  const before = existsSync(new URL('../data/__scenario_must_not_exist__.db', import.meta.url));
  assert.throws(() => createStudio('data/__scenario_must_not_exist__.db', { scenario: 'fictive' }), /dossier data\//);
  assert.throws(() => createStudio(fileURLToPath(new URL('../data/workeda.db', import.meta.url)), { scenario: 'fictive' }), /base réelle/);
  assert.equal(existsSync(new URL('../data/__scenario_must_not_exist__.db', import.meta.url)), before, 'aucun fichier créé dans data/');
});

test('mode scénario fictif : une base vide est marquée, le même essai peut être repris, une copie de données réelles est refusée', () => {
  const dir = mkdtempSync(join(tmpdir(), 'archipel-scn-'));
  try {
    const file = join(dir, 'essai.db');
    const first = createStudio(file, { scenario: 'fictive' });
    first.syncAgentFiles(profiles);
    const id = first.listAgentFiles().find((f) => f.slug === 'sophia').agentId;
    first.comm.createTask({ assigneeId: id, instruction: 'Pièce fictive.' });
    first.close();
    const again = createStudio(file, { scenario: 'fictive' }); // même essai : repris
    assert.equal(again.comm.listTasks().length, 1);
    again.close();
    // Une base d'essai marquée ne contient rien de réel ; vérification directe des tables sensibles sur une base vierge.
    const fresh = new DatabaseSync(':memory:');
    fresh.exec('CREATE TABLE shop_snapshots (id TEXT)');
    assert.deepEqual(inspectScenarioData(fresh), []);
    fresh.exec("INSERT INTO shop_snapshots VALUES ('a')");
    assert.deepEqual(inspectScenarioData(fresh).map((r) => [r.table, r.rows]), [['shop_snapshots', 1]]);
    fresh.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
