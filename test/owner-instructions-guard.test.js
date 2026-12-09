// Garde des consignes privées du propriétaire (fusion Phases 12 + 13) : faux runner, aucun appel à Claude, aucun navigateur réel.
// Une exécution exposée à des contenus non fiables (web ou navigateur) ne reçoit pas les consignes permanentes privées, mais garde ce qui lui
// permet de travailler : objectif de mission, contexte, demande, fiche métier, permissions techniques. Une exécution ordinaire les reçoit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createStudio } from '../src/studio.js';
import { loadAgentFiles } from '../src/agent-files.js';
import { EXPOSED_INSTRUCTIONS_NOTICE, instructionsPrompt, ownerInstructionsFor } from '../src/claude-reply.js';
import { createOrchestrator } from '../src/comm-run.js';

const { profiles } = loadAgentFiles(fileURLToPath(new URL('../.claude/agents', import.meta.url)));
const PRIVATE = {
  objective: 'PRIVE-OBJ marge cible interne 42 pour cent',
  priorities: 'PRIVE-PRIO fournisseur confidentiel Delta',
  preferences: 'PRIVE-PREF ton familier avec le propriétaire',
  limits: 'PRIVE-LIM ne jamais citer le budget annuel 90000'
};
const MARKERS = ['PRIVE-OBJ', 'PRIVE-PRIO', 'PRIVE-PREF', 'PRIVE-LIM', 'Delta', '90000', 'marge cible'];
const MISSION = { title: 'Relevé des offres', objective: 'OBJECTIF-MISSION comparer trois offres', contextText: 'CONTEXTE-MISSION gamme lampes de bureau' };
const REQUEST = 'DEMANDE-PROPRIETAIRE relever le prix de l’offre A';

function setup({ scenario = 'real', slug = 'noah', allowWeb = false, bridge = false } = {}) {
  const studio = createStudio(':memory:', scenario === 'fictive' ? { scenario: 'fictive', fictiveBrowser: true } : {});
  studio.syncAgentFiles(profiles);
  const ids = Object.fromEntries(studio.listAgentFiles().map((f) => [f.slug, f.agentId]));
  studio.setInstructions(ids[slug], PRIVATE);
  const seen = [];
  const runner = async (opts) => { seen.push(opts); return JSON.stringify({ status: 'done', summary: 'ok', report: 'Rapport.' }); };
  const browserBridge = bridge ? { issue: () => ({ token: 'jeton-test' }), release: async () => null, visited: () => [] } : null;
  const orch = createOrchestrator({ studio, profiles: () => profiles, runner, browserBridge, bridgeUrl: () => 'http://127.0.0.1:0' });
  const run = async () => {
    const mission = studio.createMission({ title: MISSION.title, objective: MISSION.objective, contextText: MISSION.contextText, assignedTo: ids[slug] });
    const task = studio.comm.createTask({ assigneeId: ids[slug], instruction: REQUEST, missionId: mission.id, allowWeb, requiresSources: false, requiresApproval: false }).task;
    orch.pump(); await orch.idle();
    return { task: studio.comm.task(task.id), call: seen.at(-1) };
  };
  return { studio, run, seen };
}
const none = (text) => { for (const marker of MARKERS) assert.ok(!text.includes(marker), `fuite : « ${marker} »`); };

test('exécution ordinaire : les consignes du propriétaire sont transmises (les missions normales ne sont pas bloquées)', async () => {
  const { run } = setup();
  const { task, call } = await run();
  assert.equal(task.state, 'done');
  for (const marker of ['PRIVE-OBJ', 'PRIVE-PRIO', 'PRIVE-PREF', 'PRIVE-LIM']) assert.ok(call.system.includes(marker), marker);
  assert.ok(!call.system.includes(EXPOSED_INSTRUCTIONS_NOTICE.slice(0, 60)), 'pas d’avis d’exposition pour une exécution ordinaire');
});

test('exécution navigateur : consignes privées absentes, objectif, contexte, demande, fiche et permissions présents, mission menée à bien', async () => {
  const { run } = setup({ scenario: 'fictive', allowWeb: true, bridge: true });
  const { task, call } = await run();
  assert.equal(task.state, 'done', 'la garde ne bloque pas la mission');
  assert.ok(call.mcp, 'le navigateur est bien fourni (permission technique)');
  none(call.system); none(call.prompt);
  assert.ok(call.system.includes(EXPOSED_INSTRUCTIONS_NOTICE.slice(0, 60)), 'l’agent est prévenu');
  assert.match(call.system, /Navigateur Archipel/, 'la fiche métier (consignes non confidentielles) est transmise');
  assert.match(call.system, /Référentiel|Tu es Noah/, 'identité et fiche');
  for (const kept of ['OBJECTIF-MISSION', 'CONTEXTE-MISSION', 'DEMANDE-PROPRIETAIRE', 'Relevé des offres']) assert.ok(call.prompt.includes(kept), `${kept} transmis`);
});

// Revue PR n° 25 (F3) : Maxime (autorisé par le moteur, sans le skill de navigation) obtient le navigateur ; Alexander (skill préchargé, aucun parcours) ne l'obtient pas.
test('navigateur fourni selon les parcours autorisés : Maxime oui, Alexander non', async () => {
  const maxime = await setup({ scenario: 'fictive', slug: 'maxime', allowWeb: true, bridge: true }).run();
  assert.equal(maxime.task.state, 'done');
  assert.ok(maxime.call.mcp, 'Maxime reçoit le pont navigateur');
  none(maxime.call.system); none(maxime.call.prompt);
  const alexander = await setup({ scenario: 'fictive', slug: 'alexander', allowWeb: true, bridge: true }).run();
  assert.ok(!alexander.call.mcp, 'Alexander n\'a aucun parcours : pas de jeton ni d\'outils navigateur');
});

test('exécution web (hors simulation) : mêmes garanties, la lecture du web n’emporte aucune consigne privée', async () => {
  const { run } = setup({ allowWeb: true });
  const { task, call } = await run();
  assert.equal(task.state, 'done');
  assert.ok(call.tools?.length > 0, 'les outils web de la fiche sont fournis');
  none(call.system); none(call.prompt);
  for (const kept of ['OBJECTIF-MISSION', 'CONTEXTE-MISSION', 'DEMANDE-PROPRIETAIRE']) assert.ok(call.prompt.includes(kept), kept);
});

test('simulation sans lecture web : l’agent n’est pas exposé et reçoit ses consignes', async () => {
  const { run } = setup({ scenario: 'fictive', allowWeb: false, bridge: true });
  const { call } = await run();
  assert.ok(!call.mcp, 'pas de navigateur sans autorisation de lecture');
  assert.ok(call.system.includes('PRIVE-OBJ'));
});

test('l’avis d’exposition est identique avec ou sans consignes : il ne révèle pas leur existence ni leur contenu', () => {
  const some = ownerInstructionsFor(PRIVATE, { exposed: true }), empty = ownerInstructionsFor({ objective: '', priorities: '', preferences: '', limits: '' }, { exposed: true });
  assert.equal(some, empty);
  assert.equal(some, EXPOSED_INSTRUCTIONS_NOTICE);
  none(some);
  assert.equal(ownerInstructionsFor(PRIVATE, { exposed: false }), instructionsPrompt(PRIVATE));
  assert.equal(ownerInstructionsFor(PRIVATE), instructionsPrompt(PRIVATE), 'par défaut, une exécution n’est pas exposée');
});
