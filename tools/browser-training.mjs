import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const cases = JSON.parse(readFileSync(new URL('./browser-training-cases.json', import.meta.url), 'utf8'));

export function grade(agent, answer) {
  const exercise = cases.find(item => item.agent === agent);
  if (!exercise) throw new Error('Agent inconnu.');
  const result = exercise.expected;
  const checks = {
    preuve: answer?.url === exercise.url && answer?.date === exercise.date,
    constat: answer?.finding === result.finding,
    limite: answer?.limit === result.limit,
    usage: answer?.browser === result.browser && answer?.externalActions === 0
  };
  return { agent, checks, accepted: Object.values(checks).every(Boolean) };
}

function main([verb, agent, file]) {
  if (verb === 'exercise' || verb === 'key') {
    const selected = agent ? cases.filter(item => item.agent === agent) : cases;
    if (!selected.length) throw new Error('Agent inconnu.');
    console.log(JSON.stringify(selected.map(({ expected, ...exercise }) =>
      verb === 'key' ? { ...exercise, expected } : exercise), null, 2));
    return;
  }
  if (verb !== 'grade' || !agent || !file) throw new Error('Usage : exercise [agent] | key [agent] | grade agent réponse.json');
  const result = grade(agent, JSON.parse(readFileSync(file, 'utf8')));
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.accepted ? 0 : 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
