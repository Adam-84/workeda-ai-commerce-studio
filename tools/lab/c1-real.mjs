// LABORATOIRE SEULEMENT (Phase 14.3, C1) — preuve de propriété avec de VRAIS processus Linux (/proc réel : utilisateur, espace de noms PID, cgroup, heure de départ), plantage simulé à chaque
// étape du lancement par un « Studio » tué brutalement :
//   étape a : plantage APRÈS l'intention, AVANT la création du processus  → rien à terminer
//   étape b : plantage APRÈS la création, AVANT l'inscription du numéro   → retrouvé par sa balise ET prouvé, puis terminé
//   étape c : plantage APRÈS l'inscription du numéro                       → récupération normale
// Usage : node c1-real.mjs            (parent : lance les trois scénarios et rend un JSON)
//         node c1-real.mjs child <dossier> <étape>   (interne : le « Studio » qui plante)
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProcessRegistry } from '../../src/process-registry.js';
import { processTable } from '../../src/process-control.js';

const idle = 'setInterval(() => {}, 1000)';
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (process.argv[2] === 'child') {
  const [, , , dir, step] = process.argv;
  const registry = createProcessRegistry({ dir, refreshMs: 0 });
  await registry.ready;
  const intent = registry.intend({ kind: 'chromium', mode: 'lab' });
  if (!intent.ok) { process.stdout.write(`${JSON.stringify({ error: intent.reason })}\n`); process.exit(2); }
  if (step === 'a') { process.stdout.write(`${JSON.stringify({ step, launchId: intent.launchId })}\n`); process.kill(process.pid, 'SIGKILL'); }
  const target = spawn(process.execPath, ['-e', idle, '--', intent.arg], { env: { ...process.env, ...intent.env }, stdio: 'ignore' });
  if (step === 'b') { process.stdout.write(`${JSON.stringify({ step, launchId: intent.launchId, pid: target.pid })}\n`); await sleep(100); process.kill(process.pid, 'SIGKILL'); }
  await registry.attach({ id: `chromium-${target.pid}`, pid: target.pid, mode: 'lab', launchId: intent.launchId });
  process.stdout.write(`${JSON.stringify({ step, launchId: intent.launchId, pid: target.pid })}\n`); await sleep(100); process.kill(process.pid, 'SIGKILL');
} else {
  const results = [];
  for (const step of ['a', 'b', 'c']) {
    const dir = mkdtempSync(join(tmpdir(), `c1-${step}-`));
    const crashed = await new Promise((resolve) => {
      const child = spawn(process.execPath, [new URL(import.meta.url).pathname, 'child', dir, step], { stdio: ['ignore', 'pipe', 'inherit'] });
      let out = ''; child.stdout.on('data', (d) => { out += d; }); child.on('exit', (code, signal) => resolve({ code, signal, out: out.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).at(-1) ?? null }));
    });
    const pid = crashed.out?.pid ?? null;
    const before = pid ? alive(pid) : null;
    const entriesBefore = readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')));
    const registry = createProcessRegistry({ dir, refreshMs: 0 });
    await registry.ready;
    const report = await registry.recover();
    await sleep(300);
    const after = pid ? alive(pid) : null;
    const nowRec = pid ? (await processTable()).table?.get(pid) ?? null : null;
    results.push({ nowRec, entriesBefore: entriesBefore.map((e) => ({ id: e.id, state: e.state, root: e.root, studio: e.studio })), report: undefined, step, crashedBySignal: crashed.signal, targetAliveBeforeRecovery: before, targetAliveAfterRecovery: after, terminated: report.terminated, unidentified: report.unidentified.length, entriesLeft: readdirSync(dir).filter((f) => f.endsWith('.json')).length, complete: report.complete });
    if (pid && alive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* déjà parti */ } }
    rmSync(dir, { recursive: true, force: true });
  }
  process.stdout.write(`${JSON.stringify({ results })}\n`);
}
