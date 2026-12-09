// Phase 14.0 — P1, avec un VRAI Chromium (pages fictives uniquement, aucun accès Internet, aucun modèle). Activé par ARCHIPEL_BROWSER_E2E=1.
// Un agent ouvre une session par le pont et le moteur réels : le Chromium lancé est enregistré dans le registre durable. Le Studio « A » « plante » (aucun arrêt ordonné,
// aucune libération) ; le Studio « B » retrouve ce Chromium d'après le registre et l'arrête, sans toucher au processus voisin.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBrowserManager } from '../src/browser-engine.js';
import { createBrowserBridge } from '../src/browser-bridge.js';
import { createProcessRegistry } from '../src/process-registry.js';
import { isAlive } from '../src/process-control.js';

const e2e = { skip: !process.env.ARCHIPEL_BROWSER_E2E };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, label, ms = 20_000) => { const end = Date.now() + ms; while (!(await cond())) { if (Date.now() > end) throw new Error(`délai dépassé : ${label}`); await sleep(50); } };

test('P1 (Chromium réel) — le Chromium ouvert par un agent est enregistré ; après un plantage du Studio, la récupération l’arrête et vide le registre', e2e, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'p14-chromium-'));
  const neighbor = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore', windowsHide: true });
  const registryA = createProcessRegistry({ dir, refreshMs: 0, identity: { pid: 2_000_000_000, start: 'studio-planté' } }); // identité d'un Studio qui n'existe plus
  const engine = createBrowserManager({
    profiles: ['noah'], browserChannel: process.env.ARCHIPEL_BROWSER_CHANNEL || undefined, idleMs: 20_000,
    processObserver: { opened: ({ pid, mode }) => registryA.attach({ id: `chromium-${pid}`, pid, mode }), closed: () => {} } // « closed » volontairement muet : le Studio plante avant toute libération
  });
  const bridge = createBrowserBridge({ engine, openWaitMs: 20_000 });
  let browserPid = null;
  t.after(async () => {
    try { neighbor.kill(); } catch { /* déjà arrêté */ }
    if (browserPid && isAlive(browserPid)) { try { process.kill(browserPid, 'SIGKILL'); } catch { /* déjà arrêté */ } }
    await bridge.halt().catch(() => {}); await engine.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  const { token } = bridge.issue({ agent: 'noah', missionId: 'mission-p14', runId: 'run-p14-chromium', label: 'Récupération' });
  assert.equal((await bridge.call(token, 'browser_open', { service: 'competitors' })).state, 'active');
  await registryA.settle();
  const files = readdirSync(dir).filter((f) => f.endsWith('.json'));
  assert.equal(files.length, 1, 'le Chromium lancé par le moteur est enregistré');
  await registryA.refresh();
  const entry = JSON.parse(readFileSync(join(dir, files[0]), 'utf8'));
  browserPid = entry.root.pid;
  assert.equal(entry.kind, 'chromium'); assert.ok(entry.root.start && entry.root.name, 'identité (heure de départ, nom) relevée');
  assert.equal(isAlive(browserPid), true);
  // le Studio A plante ici : le Studio B ne dispose que du registre
  const registryB = createProcessRegistry({ dir, refreshMs: 0, stop: { graceMs: 1500, forceMs: 5000, pollMs: 50 } });
  await registryB.ready;
  const report = await registryB.recover();
  await until(() => !isAlive(browserPid), 'Chromium arrêté par la récupération');
  assert.equal(report.residual.length, 0, JSON.stringify(report));
  assert.ok(report.terminated >= 1);
  assert.equal(report.interrupted[0].kind, 'chromium');
  assert.equal(isAlive(neighbor.pid), true, 'le processus voisin est intact');
  assert.equal(readdirSync(dir).filter((f) => f.endsWith('.json')).length, 0, 'registre vidé');
});
