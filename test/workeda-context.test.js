import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadAgentFiles } from '../src/agent-files.js';
import { fichePrompt, systemPrompt } from '../src/claude-reply.js';

const { profiles, warnings } = loadAgentFiles(fileURLToPath(new URL('../.claude/agents/', import.meta.url)));

test('les onze profils reçoivent le référentiel daté et leur procédure dans le prompt du Studio', () => {
  assert.deepEqual(warnings, []);
  assert.equal(profiles.length, 11);
  for (const profile of profiles) {
    const prompt = systemPrompt(profile);
    assert.match(prompt, /observation publique du 6 décembre 2026/);
    assert.match(prompt, /supports PC et écran, lampes LED, tapis de souris/);
    assert.match(prompt, /KPI :/);
    assert.ok(profile.skills.length <= 4);
  }
});

test('la simulation garde la procédure métier, sans importer les observations de la boutique réelle', () => {
  const lucas = profiles.find(({ slug }) => slug === 'lucas');
  for (const prompt of [fichePrompt(lucas, { fictive: true }), systemPrompt(lucas, null, { fictive: true })]) {
    assert.match(prompt, /Product\/Offer/);
    assert.doesNotMatch(prompt, /observation publique du 6 décembre 2026/);
  }
});
