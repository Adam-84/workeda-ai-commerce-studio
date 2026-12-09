// Résumé d'une exécution de tests (rapport JUnit produit par « node --test ») → Markdown pour $GITHUB_STEP_SUMMARY, avec seuils anti-régression.
// Usage : node ci-summary.mjs <junit.xml> <titre> [--min-tests N] [--expect-skipped-max N] [--code C]
// Sort avec le code 1 si un seuil n'est pas respecté. N'exécute rien, ne lit que le fichier donné.
import { readFileSync, existsSync } from 'node:fs';

const [file, title = 'Tests', ...rest] = process.argv.slice(2);
const opt = (name, fallback) => { const i = rest.indexOf(name); return i >= 0 ? Number(rest[i + 1]) : fallback; };
const minTests = opt('--min-tests', 0), skippedMax = opt('--expect-skipped-max', Infinity), code = opt('--code', 0);

if (!file || !existsSync(file)) {
  console.log(`## ${title}\n\n**Aucun rapport de tests trouvé** (${file}). Les tests n'ont pas pu démarrer.`);
  process.exit(1);
}
const xml = readFileSync(file, 'utf8');
// Le rapport JUnit de Node : <testsuites tests= failures= skipped= …> en tête, puis un <testsuite> par fichier ou groupe.
const head = xml.match(/<testsuites\b[^>]*>/)?.[0] ?? '';
const attr = (tag, name) => Number(tag.match(new RegExp(`\\b${name}="(\\d+)"`))?.[1] ?? NaN);
let tests = attr(head, 'tests'), failures = attr(head, 'failures'), skipped = attr(head, 'skipped');
if ([tests, failures, skipped].some(Number.isNaN)) { // repli : compter les cas
  tests = (xml.match(/<testcase\b/g) ?? []).length;
  failures = (xml.match(/<failure\b/g) ?? []).length;
  skipped = (xml.match(/<skipped\b/g) ?? []).length;
}
const failedNames = [...xml.matchAll(/<testcase\b[^>]*\bname="([^"]*)"[^>]*>\s*<failure/g)].map((m) => m[1]).slice(0, 20);
const problems = [];
if (code !== 0) problems.push(`code de sortie de node --test : ${code}`);
if (failures > 0) problems.push(`${failures} test(s) en échec`);
if (tests < minTests) problems.push(`${tests} tests < plancher ${minTests} (suite tronquée ?)`);
if (skipped > skippedMax) problems.push(`${skipped} test(s) ignorés > ${skippedMax} attendus`);

console.log(`## ${title}\n`);
console.log('| Total | Réussis | Échecs | Ignorés | Plancher | Verdict |\n| --- | --- | --- | --- | --- | --- |');
console.log(`| ${tests} | ${tests - failures - skipped} | ${failures} | ${skipped} | ${minTests} | ${problems.length ? '❌ ÉCHEC' : '✅ OK'} |`);
if (failedNames.length) console.log(`\n**Tests en échec** :\n${failedNames.map((n) => `- ${n}`).join('\n')}`);
if (problems.length) console.log(`\n**Problèmes** :\n${problems.map((p) => `- ${p}`).join('\n')}`);
process.exit(problems.length ? 1 : 0);
