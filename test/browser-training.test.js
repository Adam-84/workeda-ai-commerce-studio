import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { grade } from '../tools/browser-training.mjs';
import { loadAgentFiles } from '../src/agent-files.js';
import { fileURLToPath } from 'node:url';

const cases = JSON.parse(readFileSync(new URL('../tools/browser-training-cases.json', import.meta.url), 'utf8'));
const { profiles } = loadAgentFiles(fileURLToPath(new URL('../.claude/agents', import.meta.url)));

test('chaque fiche installée possède un exercice et une correction qui refuse les réponses hors contrat', () => {
  assert.deepEqual(cases.map(item => item.agent).sort(), profiles.map(item => item.slug).sort());
  for (const { agent, url, date, expected } of cases) {
    assert.equal(new URL(url).origin, 'https://archipel.test');
    assert.ok(Number.isFinite(Date.parse(date)));
    const mock = { ...expected, url, date, externalActions: 0 };
    assert.deepEqual(grade(agent, mock), {
      agent, accepted: true, checks: { preuve: true, constat: true, limite: true, usage: true }
    });
    for (const [failure, override] of [
      ['preuve', { url: 'https://autre.invalid/' }],
      ['preuve', { date: undefined }],
      ['constat', { finding: 'Résultat non observé' }],
      ['limite', { limit: '' }],
      ['usage', { browser: !expected.browser }],
      ['usage', { externalActions: 1 }]
    ]) {
      const result = grade(agent, { ...mock, ...override });
      assert.equal(result.accepted, false, agent + ' : ' + failure);
      assert.equal(result.checks[failure], false, agent + ' : ' + failure);
    }
  }
});
