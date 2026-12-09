import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAgentOutput, taskPrompt } from '../src/comm-core.js';
import { verificationLine, levelLabel } from '../public/comm-view.js';

// Constats de l'essai réel du 6 décembre 2026 (docs/VALIDATION-AGENTS-CLAUDE-RESULTATS-2026-12-06.md, §7).

const baseTask = { instruction: 'Fais la revue.', depth: 0, title: 'Revue' };

test('le contexte d’une mission demandée par le propriétaire est transmis à l’agent, cadré comme donnée non fiable', () => {
  const p = taskPrompt({ task: baseTask, requester: { type: 'user' }, mission: { title: 'M', objective: 'Obj', contextText: 'Lampe Aube : 49,90 €' } });
  assert.match(p, /Lampe Aube : 49,90 €/);
  assert.match(p, /<donnees-non-fiables origine="[^"]*contexte[^"]*">[^<]*Lampe Aube/);
});

test('le contexte reste borné et absent des sous-missions déléguées par un agent', () => {
  const long = taskPrompt({ task: baseTask, requester: { type: 'user' }, mission: { title: 'M', contextText: `${'a'.repeat(3000)}FIN` } });
  assert.ok(!long.includes('FIN'), 'contexte coupé à 2 000 caractères');
  const sub = taskPrompt({ task: baseTask, requester: { type: 'agent', name: 'Alexander' }, mission: { title: 'M', contextText: 'SECRET-CONTEXTE' } });
  assert.ok(!sub.includes('SECRET-CONTEXTE'), 'une sous-mission ne reçoit que la demande de son collègue');
  const none = taskPrompt({ task: baseTask, requester: { type: 'user' }, mission: { title: 'M', contextText: '' } });
  assert.ok(!/Contexte/.test(none), 'pas de bloc vide');
});

test('une réponse JSON avec un échappement invalide ou un saut de ligne brut est tout de même analysée', () => {
  const bad = '{"status":"done","summary":"ok","report":"A VALIDER\nligne\NA VALIDER suite","sources":[],"delegate":[],"consolidate":"","blocker":"","memory":[]}';
  const p = parseAgentOutput(bad);
  assert.equal(p.structured, true);
  assert.match(p.report, /A VALIDER/);
  assert.match(p.report, /\NA VALIDER suite/, 'la barre oblique inverse est conservée telle quelle');
  const raw = '{"status":"done","summary":"s","report":"ligne 1\nligne 2","sources":[]}';
  const q = parseAgentOutput(raw);
  assert.equal(q.structured, true);
  assert.equal(q.report, 'ligne 1\nligne 2');
});

test('un texte qui n’est pas du JSON reste un texte libre, et un JSON valide est inchangé', () => {
  assert.equal(parseAgentOutput('Voici {mon avis} : oui.').structured, false);
  const ok = parseAgentOutput(JSON.stringify({ report: 'Total : 42 €', summary: 'x' }));
  assert.equal(ok.structured, true);
  assert.equal(ok.report, 'Total : 42 €');
});

test('« exécution réelle » n’est plus présentée comme « Vérifié » : l’exactitude n’est pas garantie', () => {
  const run = verificationLine({ verified: true, level: 'run', verification: 'Exécution réelle de l’agent.' });
  assert.ok(!/^Vérifié/.test(run), run);
  assert.match(run, /^Exécution terminée/);
  assert.match(levelLabel('run'), /exactitude/i);
  assert.match(verificationLine({ verified: true, level: 'observed', verification: '2 source(s)' }), /^Vérifié · Sources confirmées/);
  assert.match(verificationLine({ verified: false, level: 'none', verification: 'x' }), /^Non vérifié/);
});

// Constat du scénario D (13.8 bis, 9 décembre 2026) : le prompt ne décrivait pas le format d'un souvenir proposé ;
// l'agent a deviné des noms de champs et le Studio a écarté ses 4 propositions (« Le titre : obligatoire »).
test('le prompt décrit le format d’un souvenir proposé et interdit secrets, règles et consignes', () => {
  const p = taskPrompt({ task: baseTask, requester: { type: 'user' }, mission: { title: 'M' } });
  for (const field of ['title', 'body', 'kind', 'nature', 'level', 'sources']) assert.match(p, new RegExp(`"${field}"`), `champ « ${field} » décrit`);
  assert.match(p, /fact\|hypothesis\|proposal/);
  assert.match(p, /jamais de secret/i);
  assert.match(p, /décision appartient au propriétaire/i);
});
