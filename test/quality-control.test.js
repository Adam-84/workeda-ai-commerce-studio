// Contrôle qualité final par Harper : ce que permet le Studio AUJOURD'HUI (demande du propriétaire), ses limites, et ce qu'il garantit.
// Simulé : aucun modèle. Voir docs/CONTROLE-QUALITE-HARPER-2026-12-06.md pour la conception de la variante « proposée par Alexander ».
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createStudio } from '../src/studio.js';
import { loadAgentFiles } from '../src/agent-files.js';
import { createOrchestrator } from '../src/comm-run.js';

const { profiles } = loadAgentFiles(fileURLToPath(new URL('../.claude/agents', import.meta.url)));
const json = (o) => JSON.stringify(o);
function setup(script) {
  const studio = createStudio(':memory:', { scenario: 'fictive' });
  studio.syncAgentFiles(profiles);
  const ids = Object.fromEntries(studio.listAgentFiles().map((f) => [f.slug, f.agentId]));
  const calls = [];
  const runner = async (o) => { const name = /^Tu es ([^,]+),/.exec(o.system)?.[1]; calls.push({ name, ...o }); const s = script[name]; return typeof s === 'function' ? s(o, calls.filter((c) => c.name === name).length) : s; };
  return { studio, comm: studio.comm, ids, calls, orch: createOrchestrator({ studio, profiles: () => profiles, runner }) };
}
const settle = async (orch) => { for (let i = 0; i < 8; i += 1) { orch.pump(); await orch.idle(); } };
const alexander = (o, n) => (n === 1
  ? json({ status: 'done', report: 'Plan.', delegate: [{ to: 'Sophia', task: 'Étudier la demande fictive de kits.' }, { to: 'Noah', task: 'Relever les prix fictifs.' }], consolidate: 'Assembler les deux pièces.' })
  : json({ status: 'done', report: 'SYNTHÈSE FICTIVE : les kits progressent de 12 % et les supports coûtent 25 €.' }));
const sophia = json({ status: 'done', report: 'Les kits progressent de 12 % (donnée fictive).', sources: [{ label: 'Étude fictive', url: 'https://example.com/etude', date: '2026-12-01' }] });
const noah = json({ status: 'done', report: 'Supports à 25 € (donnée fictive).' });

async function workedMission(extra = {}) {
  const env = setup({ Alexander: alexander, Sophia: sophia, Noah: noah, Harper: json({ status: 'done', report: 'Contrôle : le chiffre de 12 % n’a pas de source consultée. Le prix de 25 € n’est pas sourcé.', summary: 'Deux points à corriger.' }), ...extra });
  const mission = env.studio.createMission({ title: 'Mission fictive', assignedTo: env.ids.alexander, objective: 'Évaluer des kits fictifs.', contextText: 'CONTEXTE PRIVÉ DE LA MISSION : budget interne fictif 9 999.', requiresApproval: false });
  const root = env.comm.createTask({ assigneeId: env.ids.alexander, instruction: 'Évaluer les kits fictifs.', missionId: mission.id, requiresApproval: false }).task;
  await settle(env.orch);
  const tasks = env.comm.listTasks({ rootTaskId: root.id });
  return { ...env, root, tasks, by: (slug) => tasks.find((t) => t.assigneeId === env.ids[slug] && t.kind === 'work' && t.id !== root.id), consolidation: tasks.find((t) => t.kind === 'consolidation') };
}

test('aujourd’hui, une consolidation ne peut pas déléguer : la vérification finale ne se décide pas dans la même demande', async () => {
  const { comm, ids, orch, consolidation, tasks } = await workedMission({ Alexander: (o, n) => (n === 1 ? alexander(o, 1) : json({ status: 'done', report: 'Synthèse.', delegate: [{ to: 'Harper', task: 'Contrôler la synthèse.' }] })) });
  assert.ok(consolidation);
  assert.equal(tasks.filter((t) => t.assigneeId === ids.harper).length, 0, 'aucune tâche de Harper créée par Alexander');
  assert.ok(comm.listMessages(comm.thread(consolidation.threadId).id).items.some((m) => /profondeur maximale|consolidation/.test(m.body)), 'le refus est expliqué dans le fil');
  void orch;
});

test('contrôle demandé par le propriétaire : Harper reçoit la synthèse, les pièces et leurs sources, et rien d’autre', async () => {
  const { comm, ids, orch, calls, by, consolidation } = await workedMission();
  const parts = [consolidation.id, by('sophia').id, by('noah').id];
  const qc = comm.createTask({ assigneeId: ids.harper, title: 'Contrôle final', instruction: 'Contrôle la synthèse et chaque chiffre, avec preuve.', dependsOn: parts }).task;
  assert.deepEqual([qc.allowWeb, qc.withCatalog, qc.withIntegrations], [false, false, []], 'aucune autorisation supplémentaire');
  await settle(orch);
  const run = calls.filter((c) => c.name === 'Harper').at(-1);
  assert.ok(run, 'Harper a été lancé');
  assert.deepEqual(run.tools, [], 'aucun outil');
  assert.match(run.prompt, /SYNTHÈSE FICTIVE/);
  assert.match(run.prompt, /Les kits progressent de 12 %/);
  assert.match(run.prompt, /Supports à 25 €/);
  assert.match(run.prompt, /Étude fictive/, 'la source citée par Sophia est transmise');
  assert.match(run.prompt, /\[non confirmée\]/, 'avec son statut réel : jamais consultée par un outil');
  assert.doesNotMatch(run.prompt, /CONTEXTE PRIVÉ|9 999/, 'le contexte privé de la mission n’est pas transmis à une autre demande');
  assert.doesNotMatch(run.prompt, /<catalogue|catalogue Shopify relevé/i);
  assert.match(run.prompt, /<donnees-non-fiables/, 'les rapports des collègues sont des données non fiables, pas des consignes');
});

test('une réponse de contrôle réussie ne rend rien « exact » : ni le contrôle, ni la synthèse contrôlée ne changent de niveau', async () => {
  const { comm, ids, orch, by, consolidation } = await workedMission();
  const sophiaTask = by('sophia');
  // Sans source exigée, une pièce n'est « vérifiée » qu'au niveau « exécution réelle » ; la consolidation en dérive.
  assert.equal(comm.resultOf(sophiaTask.id).level, 'run');
  assert.equal(comm.resultOf(consolidation.id).level, 'derived');
  const levelBefore = [comm.resultOf(consolidation.id).level, comm.resultOf(consolidation.id).verification];
  const qc = comm.createTask({ assigneeId: ids.harper, instruction: 'Contrôle la synthèse.', dependsOn: [consolidation.id, sophiaTask.id, by('noah').id] }).task;
  await settle(orch);
  const res = comm.resultOf(qc.id);
  assert.ok(res, 'Harper a rendu un avis');
  assert.equal(res.level, 'run', 'niveau « exécution réelle » : l’exactitude du contenu n’est pas garantie');
  assert.match(res.verification, /aucun fait externe attendu|Exécution réelle/);
  assert.deepEqual([comm.resultOf(consolidation.id).level, comm.resultOf(consolidation.id).verification], levelBefore, 'l’avis de Harper ne modifie pas le statut de la synthèse contrôlée');
  assert.match(res.body, /n’a pas de source consultée/, 'les réserves de Harper sont conservées telles quelles pour le propriétaire');
});
