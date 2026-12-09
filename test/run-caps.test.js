// Plafonds d'exécutions : global journalier réglable, par mission, réservation atomique avant chaque exécution.
// Tout est simulé (runner factice, base en mémoire) : aucun appel à un modèle.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createStudio } from '../src/studio.js';
import { loadAgentFiles } from '../src/agent-files.js';
import { createOrchestrator } from '../src/comm-run.js';
import { LIMITS } from '../src/comm-core.js';

const { profiles } = loadAgentFiles(fileURLToPath(new URL('../.claude/agents', import.meta.url)));
function setup(script = {}) {
  const studio = createStudio(':memory:');
  studio.syncAgentFiles(profiles);
  const ids = Object.fromEntries(studio.listAgentFiles().map((f) => [f.slug, f.agentId]));
  const calls = [];
  const runner = async (opts) => { const name = /^Tu es ([^,]+),/.exec(opts.system)?.[1]; calls.push(name); const s = script[name]; return typeof s === 'function' ? s(opts, calls.filter((c) => c === name).length) : s ?? JSON.stringify({ status: 'done', report: `Résultat de ${name}.` }); };
  const orch = createOrchestrator({ studio, profiles: () => profiles, runner });
  return { studio, comm: studio.comm, ids, orch, calls };
}
const json = (o) => JSON.stringify(o);
const fan = (n) => (opts, k) => (k === 1
  ? json({ status: 'done', report: 'Plan.', delegate: [{ to: 'Sophia', task: 'Pièce Sophia sur les tendances.' }, { to: 'Noah', task: 'Pièce Noah sur la concurrence.' }], consolidate: 'Assembler les deux pièces.' })
  : json({ status: 'done', report: 'Assemblé.' }));

test('le plafond journalier est réglable, borné, et arrête les exécutions quand il est atteint', async () => {
  const { comm, ids, orch, calls } = setup();
  assert.equal(comm.limits().runsPerDay, LIMITS.maxRunsPerDay, 'défaut = valeur du Studio');
  for (const bad of [0, -1, 1.5, 'x', null, LIMITS.maxRunsPerDayCeiling + 1]) assert.throws(() => comm.setLimits({ runsPerDay: bad }), /entier/, String(bad));
  comm.setLimits({ runsPerDay: 2 });
  assert.equal(comm.limits().runsPerDay, 2);
  for (const [slug, text] of [['sophia', 'Pièce un'], ['noah', 'Pièce deux'], ['lucas', 'Pièce trois']]) comm.createTask({ assigneeId: ids[slug], instruction: text });
  orch.pump(); await orch.idle(); orch.pump(); await orch.idle();
  assert.equal(calls.length, 2, 'jamais plus de deux exécutions');
  assert.equal(orch.activity().lastPump.quota, true);
  assert.equal(comm.listTasks({ state: 'queued' }).length, 1, 'la troisième attend, rien n’est perdu');
  const q = comm.usage().quota;
  assert.deepEqual([q.runsPerDay, q.remaining], [2, 0]);
});

test('le plafond par mission compte les tâches, consolidation et nouveaux essais ; il bloque, puis reprend quand le propriétaire l’augmente', async () => {
  const { comm, ids, orch, calls } = setup({ Alexander: fan() });
  const root = comm.createTask({ assigneeId: ids.alexander, title: 'Plafond', instruction: 'Analyser les accessoires PC.', requiresApproval: false }).task;
  assert.equal(root.runCap, LIMITS.maxRunsPerRoot, 'plafond par défaut visible sur la demande racine');
  assert.throws(() => comm.setRootRunCap(root.id, 0), /entier/);
  assert.throws(() => comm.setRootRunCap(root.id, LIMITS.maxRunsPerRootCeiling + 1), /entier/);
  comm.setRootRunCap(root.id, 2);
  for (let i = 0; i < 4; i += 1) { orch.pump(); await orch.idle(); }
  assert.equal(calls.length, 2, 'Alexander puis une seule pièce, puis arrêt');
  const tasks = comm.listTasks({ rootTaskId: root.id });
  const blocked = tasks.filter((t) => t.state === 'blocked');
  assert.ok(blocked.some((t) => /Plafond d’exécutions de la mission atteint \(2 sur 2\)/.test(t.stateNote)), JSON.stringify(tasks.map((t) => [t.state, t.stateNote])));
  assert.equal(comm.task(root.id).runsUsed, 2);
  comm.setRootRunCap(root.id, 4);
  for (let i = 0; i < 6; i += 1) { orch.pump(); await orch.idle(); }
  assert.equal(calls.length, 4, 'exactement quatre exécutions au total : Alexander, deux pièces, consolidation');
  assert.ok(comm.listTasks({ rootTaskId: root.id }).every((t) => t.state === 'done' || t.state === 'review'));
});

test('réservation atomique : une tâche choisie mais pas encore démarrée compte déjà dans le plafond', () => {
  const { comm, ids } = setup();
  comm.setLimits({ runsPerDay: 1 });
  comm.createTask({ assigneeId: ids.sophia, instruction: 'Pièce un' });
  comm.createTask({ assigneeId: ids.noah, instruction: 'Pièce deux' });
  const a = comm.claimNext(), b = comm.claimNext();
  assert.ok(a.task, 'une réservation');
  assert.equal(b.task ?? null, null);
  assert.equal(b.quota, true, 'la seconde est refusée avant toute exécution, alors que la première n’a pas encore démarré');
});

test('dernier garde-fou : startRun refuse lui-même un dépassement, y compris pour une réponse dans un fil', () => {
  const { comm, ids } = setup();
  comm.setLimits({ runsPerDay: 1 });
  comm.startRun({ agentId: ids.sophia, kind: 'reply' });
  assert.throws(() => comm.startRun({ agentId: ids.noah, kind: 'reply' }), (e) => e.status === 429 && e.limit === 'day');
  // Les appels locaux immédiats (chat) ne sont pas des exécutions comptées : ils ne sont pas concernés.
  assert.ok(comm.startRun({ agentId: ids.noah, kind: 'chat' }).id);
  assert.equal(comm.usage().today.runs, 2);
});

test('une exécution qui démarre pour sa propre tâche réservée ne se compte pas deux fois', async () => {
  const { comm, ids, orch, calls } = setup();
  comm.setLimits({ runsPerDay: 1 });
  comm.createTask({ assigneeId: ids.sophia, instruction: 'Une seule pièce' });
  orch.pump(); await orch.idle();
  assert.equal(calls.length, 1);
  assert.equal(comm.listTasks({ state: 'done' }).length + comm.listTasks({ state: 'review' }).length, 1);
});

test('comptabilité : coût équivalent API, dépenses facturées, quota local et abonnement sont séparés, sans pourcentage inventé', () => {
  const { comm } = setup();
  const u = comm.usage();
  assert.equal(u.accounting.apiEquivalent.kind, 'api-equivalent');
  assert.match(u.accounting.apiEquivalent.note, /équivalent API/);
  assert.equal(u.accounting.billed.amountUsd, null, 'Archipel ne connaît pas la facturation réelle');
  assert.match(u.accounting.billed.note, /compte Claude/);
  assert.deepEqual(Object.keys(u.accounting.local).sort(), ['runsPerDay', 'runsPerRoot']);
  assert.equal(u.accounting.subscription.known, false);
  assert.match(u.accounting.subscription.note, /Claude Code/);
  assert.doesNotMatch(JSON.stringify(u.accounting), /percent|pourcent|%/i);
});
