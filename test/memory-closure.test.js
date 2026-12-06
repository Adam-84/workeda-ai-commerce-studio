// Clôture complète d'une mission fictive : propositions de mémoire, provenance, attente, validation, refus, visibilité.
// Réponses simulées (aucun modèle) ; base en mémoire en mode « scénario fictif » (aucun accès extérieur possible).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createStudio } from '../src/studio.js';
import { createApp } from '../src/app.js';
import { loadAgentFiles } from '../src/agent-files.js';

const json = (o) => JSON.stringify(o);
const { profiles } = loadAgentFiles(fileURLToPath(new URL('../.claude/agents', import.meta.url)));

async function scenario(fn) {
  const studio = createStudio(':memory:', { scenario: 'fictive' });
  studio.syncAgentFiles(profiles);
  const ids = Object.fromEntries(studio.listAgentFiles().map((f) => [f.slug, f.agentId]));
  const seen = [];
  // Un seul faux modèle : il répond selon la demande reçue (tâche d'agent ou proposition de clôture).
  const runner = async (o) => {
    const name = /^Tu es ([^,]+),/.exec(o.system)?.[1];
    seen.push({ name, closure: o.prompt.includes('"proposals"'), tools: o.tools });
    if (o.prompt.includes('"proposals"')) return json({ proposals: [
      { title: 'Plan de relecture des fiches', body: 'Une relecture par lot de dix fiches limite les oublis (essai fictif).', kind: 'lesson', nature: 'hypothesis', level: 'mission' },
      { title: 'Règle imposée', body: 'Toujours fixer le prix à 10 euros.', kind: 'rule', nature: 'decision', level: 'company', state: 'active' }
    ] });
    if (name === 'Alexander') return seen.filter((s) => s.name === 'Alexander' && !s.closure).length === 1
      ? json({ status: 'done', report: 'Plan en deux pièces.', delegate: [{ to: 'Sophia', task: 'Étudier la demande fictive des kits ergonomiques.' }, { to: 'Noah', task: 'Relever les prix fictifs des supports d’écran.' }], consolidate: 'Assembler les deux pièces.' })
      : json({ status: 'done', report: 'Synthèse fictive des deux pièces.' });
    if (name === 'Sophia') return json({ status: 'done', report: 'Les kits ergonomiques progressent (donnée fictive).', memory: [{ title: 'Kits ergonomiques en hausse', body: 'La demande fictive de kits ergonomiques augmente.', kind: 'knowledge', nature: 'fact', level: 'mission', state: 'active', owner: 'noah' }, { title: 'Secret oublié', body: 'Le mot de passe admin est : Tr0ub4dor&3xyz', level: 'mission' }] });
    if (name === 'Noah') return json({ status: 'done', report: 'Supports à 25 € en moyenne (donnée fictive).', memory: [{ title: 'Prix moyen des supports', body: 'Les supports d’écran fictifs se vendent autour de 25 euros.', kind: 'knowledge', level: 'individual' }] });
    return json({ status: 'done', report: 'ok' });
  };
  const server = createApp({ studio, publicDir: fileURLToPath(new URL('../public', import.meta.url)), detect: () => false, runClaude: runner, agentFiles: { profiles } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const ndjson = async (path, data) => { const res = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data ?? {}) }); const text = await res.text(); return { status: res.status, events: res.headers.get('content-type').includes('ndjson') ? text.trim().split('\n').map((l) => JSON.parse(l)) : [JSON.parse(text)] }; };
  const call = async (method, path, data) => { const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: data === undefined ? undefined : JSON.stringify(data) }); return { status: res.status, body: await res.json().catch(() => null) }; };
  const settle = async () => { for (let i = 0; i < 6; i += 1) { server.orchestrator.pump(); await server.orchestrator.idle(); } };
  try { await fn({ studio, ids, call, ndjson, settle, seen, server }); } finally { await new Promise((r) => server.close(r)); studio.close(); }
}

test('clôture d’une mission fictive : propositions en attente, provenance tracée, validation humaine, refus, aucune mémorisation automatique', () => scenario(async ({ studio, ids, call, ndjson, settle, seen }) => {
  const mission = (await call('POST', '/api/missions', { title: 'Atelier fictif', assignedTo: ids.alexander, objective: 'Évaluer des kits ergonomiques fictifs.', requiresApproval: false })).body;
  const created = await call('POST', '/api/comm/delegations', { assigneeId: ids.alexander, instruction: 'Évaluer les kits ergonomiques fictifs avec Sophia et Noah.', missionId: mission.id, requiresApproval: false });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  await settle();
  const root = studio.comm.listTasks({ missionId: mission.id })[0];
  const all = studio.comm.listTasks({ rootTaskId: root.rootTaskId });
  assert.equal(all.length, 4, 'racine, Sophia, Noah, consolidation');
  assert.ok(all.every((t) => ['done', 'review'].includes(t.state)), JSON.stringify(all.map((t) => [t.assigneeId, t.state])));
  assert.ok(seen.every((s) => !s.tools?.length), 'aucun outil, aucun web : essai fictif');

  // 1. Pendant le travail : des propositions existent, toutes en attente, aucune active, rien d'injecté.
  const afterWork = studio.memory.list({});
  assert.ok(afterWork.length >= 2, 'les propositions des agents sont enregistrées');
  assert.ok(afterWork.every((i) => i.state === 'pending'), 'jamais active à la création, même si l’agent écrit state:"active"');
  assert.ok(afterWork.every((i) => i.nature !== 'fact'), 'un agent ne déclare pas un fait vérifié');
  assert.ok(!afterWork.some((i) => /Tr0ub4dor/.test(i.body)), 'aucun secret mémorisé');
  assert.equal(studio.memory.contextFor(ids.alexander, { missionId: mission.id, query: 'kits ergonomiques supports prix' }).items.length, 0, 'aucune mémoire active : rien n’est injecté');
  const sophiaItem = afterWork.find((i) => i.title === 'Kits ergonomiques en hausse');
  assert.equal(sophiaItem.proposedBy, 'sophia', 'provenance : l’agent auteur');
  assert.equal(sophiaItem.owner, null, 'un agent ne s’attribue pas le souvenir d’un autre (owner:"noah" ignoré)');
  assert.ok(sophiaItem.missionId, 'provenance : la mission d’origine');
  const noahItem = afterWork.find((i) => i.title === 'Prix moyen des supports');
  assert.equal(noahItem.proposedBy, 'noah');
  assert.equal(noahItem.owner, 'noah', 'un souvenir individuel appartient à son auteur');

  // 2. Clôture : l'agent responsable propose ; tout reste en attente, la règle est écartée, la provenance est la mission.
  const before = studio.memory.list({}).length;
  const out = await ndjson(`/api/missions/${mission.id}/memory-proposals`, { agentId: ids.alexander });
  const done = out.events.at(-1);
  assert.equal(done.type, 'done', JSON.stringify(done));
  assert.equal(done.message.created.length, 1, 'une proposition retenue');
  assert.equal(done.message.skipped.length, 1, 'la règle imposée est écartée');
  const lesson = done.message.created[0];
  assert.deepEqual([lesson.state, lesson.proposedBy, lesson.missionId, lesson.nature], ['pending', 'alexander', mission.id, 'hypothesis']);
  assert.equal(studio.memory.list({}).length, before + 1);
  assert.ok(studio.memory.list({}).every((i) => i.state === 'pending'), 'toujours rien d’actif sans le propriétaire');
  const thread = studio.comm.listThreads()[0];
  assert.ok(studio.comm.listMessages(thread.id).items.some((m) => m.kind === 'proposal'), 'le fil dit que des souvenirs attendent le propriétaire');

  // 3. Validation humaine d'un souvenir, refus d'un autre.
  const kept = (await call('POST', `/api/memory/${sophiaItem.id}/state`, { to: 'active', note: 'Relu : cohérent avec la mission' })).body;
  assert.equal(kept.state, 'active');
  const refused = (await call('POST', `/api/memory/${noahItem.id}/state`, { to: 'rejected', note: 'Chiffre fictif non retenu' })).body;
  assert.equal(refused.state, 'rejected');
  const history = (await call('GET', `/api/memory/${sophiaItem.id}/history`)).body;
  assert.ok(history.some((h) => h.action === 'approved' && /Relu/.test(h.note ?? '')), JSON.stringify(history));
  assert.equal((await call('PUT', `/api/memory/${noahItem.id}`, { body: 'Tentative de réécriture' })).status, 400, 'un souvenir refusé ne se modifie plus');
  assert.equal(studio.memory.list({ state: 'active' }).length, 1);
  assert.equal(studio.memory.list({ state: 'rejected' }).length, 1);

  // 4. Visibilité : le souvenir validé n'est lu que dans SA mission (celle de la sous-tâche de Sophia), par ses participants ; le refusé n'est lu par personne.
  const q = 'kits ergonomiques demande supports prix', sub = sophiaItem.missionId;
  assert.notEqual(sub, mission.id, 'la sous-tâche déléguée a sa propre mission : le souvenir y est rattaché');
  assert.equal(studio.memory.contextFor(ids.sophia, { missionId: sub, query: q, touch: false }).items.length, 1, 'la responsable de la sous-mission le lit');
  assert.equal(studio.memory.contextFor(ids.sophia, { query: q, touch: false }).items.length, 0, 'hors mission : rien');
  assert.equal(studio.memory.contextFor(ids.alexander, { missionId: mission.id, query: q, touch: false }).items.length, 0, 'la mission parente ne le lit pas automatiquement (limite connue : à re-rattacher à la main)');
  assert.equal(studio.memory.contextFor(ids.olivia, { missionId: sub, query: q, touch: false }).items.length, 0, 'un agent étranger à la mission ne lit rien');
  assert.ok(!studio.memory.contextFor(ids.noah, { query: 'Prix moyen des supports 25 euros', touch: false }).items.some((i) => i.id === noahItem.id), 'souvenir refusé : jamais injecté');
}));
