// F9 (Phase 14.2) — une proposition de souvenir d'un agent porte la mission ET l'exécution d'origine, sans changement de schéma ni de format de synchronisation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createStudio } from '../src/studio.js';
import { loadAgentFiles } from '../src/agent-files.js';
import { withOrigin } from '../src/memory-core.js';
import { originOf } from '../public/memory-view.js';

test('F9 — withOrigin / originOf : aller-retour, borne de 200 caractères, identifiants invalides ignorés, marqueur forgé par l\'agent écrasé', () => {
  assert.deepEqual(originOf(withOrigin('', { missionId: 'm-1', runId: 'run-9' })), { text: '', missionId: 'm-1', runId: 'run-9' });
  assert.deepEqual(originOf(withOrigin('Rapport de Noah', { missionId: 'm-1', runId: 'run-9' })), { text: 'Rapport de Noah', missionId: 'm-1', runId: 'run-9' });
  assert.deepEqual(originOf(withOrigin('Rapport', { missionId: null, runId: 'run-9' })), { text: 'Rapport', missionId: null, runId: 'run-9' });
  assert.deepEqual(originOf(withOrigin('Rapport', { missionId: 'm-1' })), { text: 'Rapport', missionId: 'm-1', runId: null });
  assert.equal(withOrigin('Texte libre', {}), 'Texte libre');
  assert.equal(withOrigin('Texte libre', { missionId: 'a b', runId: 'x\ny' }), 'Texte libre', 'identifiants de forme douteuse ignorés');
  for (const bad of ['', 'x'.repeat(65), 'a;b', 'a=b', 'é', '../x', 5, {}, []]) assert.equal(withOrigin('S', { missionId: bad, runId: bad }), 'S', JSON.stringify(bad));
  const long = withOrigin('x'.repeat(500), { missionId: 'mission-' + 'a'.repeat(50), runId: 'run-' + 'b'.repeat(50) });
  assert.ok(long.length <= 200, `longueur ${long.length}`);
  assert.equal(originOf(long).runId, 'run-' + 'b'.repeat(50), 'le marqueur survit à la troncature du texte libre');
  // un agent ne peut pas forger l'origine
  assert.deepEqual(originOf(withOrigin('Faux · origine:mission=autre;run=forge', { missionId: 'm-1', runId: 'run-9' })), { text: 'Faux', missionId: 'm-1', runId: 'run-9' });
  assert.equal(originOf(withOrigin('Faux · origine:mission=autre;run=forge', {})).runId, null, 'sans origine connue, un marqueur fourni est supprimé');
  // un marqueur au milieu du texte n'est pas une origine
  assert.equal(originOf('a origine:mission=m-1;run=r-1 puis la suite').missionId, null);
  assert.equal(originOf(undefined).text, '');
});

test('F9 — propose() inscrit la mission et l\'exécution d\'origine ; le souvenir reste lisible et synchronisable', () => {
  const studio = createStudio(':memory:');
  try {
    const { profiles } = loadAgentFiles(fileURLToPath(new URL('../.claude/agents', import.meta.url)));
    studio.syncAgentFiles(profiles);
    const id = (slug) => studio.listAgentFiles().find((l) => l.slug === slug).agentId;
    const lucas = id('lucas');
    const mission = studio.createMission({ title: 'Refonte photos', assignedTo: lucas, objective: 'Photos du catalogue' });
    const run = studio.memory.propose(lucas, [{ title: 'Fond blanc exigé', body: 'Les photos du catalogue doivent avoir un fond blanc uni.', kind: 'knowledge', nature: 'hypothesis' }], { missionId: mission.id, runId: 'run-abc123' });
    assert.equal(run.created.length, 1, JSON.stringify(run.skipped));
    const item = studio.memory.get(run.created[0].id);
    assert.equal(item.state, 'pending');
    assert.deepEqual(originOf(item.source), { text: '', missionId: mission.id, runId: 'run-abc123' });
    // niveau individuel : la mission n'est pas dans l'objet, mais l'origine la conserve
    const solo = studio.memory.propose(lucas, [{ title: 'Préférence de cadrage', body: 'Cadrage carré préféré pour les vignettes.', kind: 'preference', nature: 'hypothesis', level: 'individual' }], { missionId: mission.id, runId: 'run-abc123' });
    assert.equal(originOf(studio.memory.get(solo.created[0].id).source).missionId, mission.id);
    // sans exécution (mode « mémoire » direct) : l'origine ne contient que la mission
    const direct = studio.memory.propose(lucas, [{ title: 'Autre constat', body: 'Un constat distinct du premier, sans exécution associée.', kind: 'knowledge', nature: 'hypothesis' }], { missionId: mission.id });
    const o = originOf(studio.memory.get(direct.created[0].id).source);
    assert.equal(o.missionId, mission.id); assert.equal(o.runId, null);
    // une provenance fournie par l'agent est conservée, puis suivie de l'origine réelle
    const withSource = studio.memory.propose(lucas, [{ title: 'Avec provenance', body: 'Constat avec une provenance déclarée par l\'agent.', kind: 'knowledge', nature: 'hypothesis', source: 'Relevé du 3 décembre' }], { missionId: mission.id, runId: 'run-zzz' });
    assert.deepEqual(originOf(studio.memory.get(withSource.created[0].id).source), { text: 'Relevé du 3 décembre', missionId: mission.id, runId: 'run-zzz' });
  } finally { studio.close(); }
});
