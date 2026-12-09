// Phase 14.3 bis — câblage du VRAI serveur (src/server.js) : quand le superviseur du navigateur est configuré, une session ouverte depuis le Browser Center passe par lui, dans l'ordre
// imposé : identité du superviseur vérifiée et inscrite durablement → intention de lancement DURABLE → lancement par le superviseur → inscription DURABLE du navigateur → seulement alors le point
// d'accès → connexion. Le superviseur est ici un FAUX serveur de contrôle (sans Chromium) qui relève l'état du registre du Studio à chaque appel : c'est la preuve de l'ordre, pas du navigateur
// (le navigateur réel est éprouvé dans test/sandbox-chromium-e2e.test.js et dans le laboratoire Docker). Aucun accès Internet.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createControlServer } from '../src/control-channel.js';
import { hashPassword } from '../src/cloud-auth.js';

const SECRET = 'Zk3-vN8qLw5_TpR2xYb7mHc4dJgAe9UsF6oQi1Vn';
const PASSWORD = 'Mot de passe fictif dédié à la recette';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, label, ms = 15_000) => { const end = Date.now() + ms; while (!(await cond())) { if (Date.now() > end) throw new Error(`délai dépassé : ${label}`); await sleep(40); } };
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const cleanup = [];
test.afterEach(async () => { while (cleanup.length) { try { await cleanup.pop()(); } catch { /* déjà fermé */ } } });

async function boot({ supervisorUp = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'archipel-wiring-')); cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const registryDir = join(dir, 'process-registry');
  const calls = [], snapshots = {};
  const instanceId = 'ab'.repeat(12);
  const snap = () => readdirSync(registryDir).filter((f) => f.endsWith('.json'));
  const routes = {
    '/v1/hello': async () => { calls.push('hello'); return { ok: true, service: 'browser-sandbox', instanceId, pid: 77, startedAt: 'x', perimeter: { supported: true, pidns: 'pid:[4026539999]', cgroup: '0::/sandbox' }, containment: { init: true }, halted: false }; },
    '/v1/registered': async () => { calls.push('registered'); snapshots.registered = snap(); return { ok: true }; },
    '/v1/lease': async ({ gate }) => { snapshots.lastGate = gate; return { ok: true, halted: false, browsers: 0, maxBrowsers: 2, containment: { init: true } }; },
    '/v1/launch': async ({ launchId, kind }) => { calls.push('launch'); snapshots.launch = snap(); snapshots.launchBody = { launchId, kind }; return { ok: true, pid: 4242, start: '777', launchId }; },
    '/v1/browser-ready': async ({ launchId }) => { calls.push('ready'); snapshots.ready = snap(); snapshots.readyLaunchId = launchId; return { ok: true, launchId, endpoint: 'ws://127.0.0.1:1/fictif' }; },
    '/v1/close-browser': async ({ launchId }) => { calls.push('close'); snapshots.closed = launchId; return { ok: true }; },
    '/v1/kill': async () => ({ ok: true, report: { terminated: [], residual: [] } }), '/v1/resume': async () => ({ ok: true }), '/v1/status': async () => ({ ok: true })
  };
  const supPort = await freePort();
  const control = createControlServer({ secret: SECRET, routes });
  if (supervisorUp) { await control.listen({ host: '127.0.0.1', port: supPort }); cleanup.push(() => control.close()); }
  writeFileSync(join(dir, 'sandbox.secret'), SECRET, { mode: 0o600 }); writeFileSync(join(dir, 'owner.hash'), await hashPassword(PASSWORD));
  const port = await freePort();
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/server.js', import.meta.url))], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(port), WORKEDA_DB: join(dir, 'essai.db'), WORKEDA_SCENARIO: 'fictive', ARCHIPEL_BROWSER_ENGINE: '1', ARCHIPEL_BROWSER_PASSWORD_HASH_FILE: join(dir, 'owner.hash'),
      ARCHIPEL_SANDBOX_CONTROL: `127.0.0.1:${supPort}`, ARCHIPEL_SANDBOX_SECRET_FILE: join(dir, 'sandbox.secret') }
  });
  let out = '', err = ''; child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8'); child.stdout.on('data', (c) => { out += c; }); child.stderr.on('data', (c) => { err += c; });
  const exited = new Promise((r) => child.once('exit', r));
  cleanup.push(async () => { child.kill(); await exited; });
  await until(() => /http:\/\/localhost:\d+/.test(out) || child.exitCode !== null, 'serveur démarré', 20_000);
  assert.equal(child.exitCode, null, `serveur arrêté : ${err}`);
  const root = `http://127.0.0.1:${port}`;
  // La récupération du démarrage doit être TERMINÉE avant toute session (une session ouverte pendant la récupération la verrait comme un lancement d'une instance précédente).
  await until(async () => { const st = await fetch(`${root}/api/comm/emergency-status`).then((r) => r.json()).catch(() => null); return st?.recovery && st.recovering === false; }, 'récupération du démarrage terminée', 20_000);
  const call = (path, data, extra = {}) => fetch(`${root}/api/browser/${path}`, { method: 'POST', headers: { origin: root, 'content-type': 'application/json', ...extra }, body: JSON.stringify(data) });
  const login = await call('auth/login', { password: PASSWORD }); assert.equal(login.status, 200);
  const cookie = (login.headers.get('set-cookie')).split(';')[0];
  return { calls, snapshots, owner: (path, data) => call(path, data, { cookie }), registryDir, out: () => out, emergency: () => fetch(`${root}/api/comm/emergency-status`).then((r) => r.json()) };
}

test('W-1 — le vrai serveur : une session du Browser Center passe par le superviseur dans l\'ordre imposé (identité inscrite, intention durable, lancement, inscription durable AVANT le point d\'accès, connexion)', { timeout: 60_000 }, async () => {
  const w = await boot();
  const r = await w.owner('session', { profile: 'lucas' }); assert.equal(r.status, 200);
  const { id } = await r.json();
  await until(() => w.calls.includes('close'), 'le navigateur fictif est refermé après l’échec de connexion', 30_000)
    .catch(async (e) => { const st = await w.emergency().catch(() => ({})); throw new Error(`${e.message} ; recovery=${JSON.stringify(st.recovery?.unidentified)} ${JSON.stringify(st.recovery?.errors)} tracking=${JSON.stringify(st.tracking)} ; appels=${JSON.stringify(w.calls)} ; porte=${JSON.stringify(w.snapshots.lastGate)} ; journal=${w.out().slice(-500)}`); });
  assert.deepEqual(w.calls.filter((c) => ['hello', 'registered', 'launch', 'ready', 'close'].includes(c)).slice(0, 5), ['hello', 'registered', 'launch', 'ready', 'close'], 'ordre des appels au superviseur');
  const { launchId } = w.snapshots.launchBody; assert.match(launchId, /^[0-9a-f]{24}$/); assert.equal(w.snapshots.launchBody.kind, 'chromium');
  assert.ok(w.snapshots.registered.includes('browser-sandbox.json'), 'l\'identité du superviseur est inscrite durablement AVANT l\'inscription auprès de lui');
  assert.ok(w.snapshots.launch.includes(`i-${launchId}.json`), 'l\'intention de lancement est durable AVANT le lancement');
  assert.ok(!w.snapshots.launch.includes(`browser-${launchId}.json`), 'le navigateur n\'est pas encore inscrit au lancement');
  assert.ok(w.snapshots.ready.includes(`browser-${launchId}.json`), 'l\'identité du navigateur est inscrite durablement AVANT la livraison du point d\'accès');
  assert.ok(!w.snapshots.ready.includes(`i-${launchId}.json`), 'l\'intention est retirée une fois l\'identité inscrite');
  assert.equal(w.snapshots.readyLaunchId, launchId); assert.equal(w.snapshots.closed, launchId, 'le navigateur est refermé par le superviseur, jamais laissé vivant');
  const status = await (await w.owner('command', { id, action: 'status' })).json();
  assert.notEqual(status.state, 'active', 'sans connexion réelle, la session n\'est pas active');
  assert.ok(!/chromium\.launch|Chromium local/i.test(w.out()), 'aucun lancement local');
});

test('W-2 — le vrai serveur : superviseur configuré mais injoignable → AUCUN navigateur (pas de repli sur un lancement local) ; la session échoue', { timeout: 60_000 }, async () => {
  const w = await boot({ supervisorUp: false });
  const r = await w.owner('session', { profile: 'lucas' }); assert.equal(r.status, 200);
  const { id } = await r.json();
  await until(async () => { const s = (await (await w.owner('command', { id, action: 'status' })).json()).state; return ['launch_failed', 'expired', 'stopped', 'disconnected'].includes(s); }, 'la session échoue', 40_000);
  assert.deepEqual(w.calls, [], 'rien n\'a été lancé : le superviseur n\'a reçu aucun appel');
  assert.ok(!readdirSync(w.registryDir).some((f) => f.startsWith('browser-') && f !== 'browser-sandbox.json'), 'aucune entrée de navigateur');
});
