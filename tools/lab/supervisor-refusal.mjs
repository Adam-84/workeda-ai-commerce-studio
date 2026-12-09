// LABORATOIRE SEULEMENT (Phase 14.3, E18) — superviseur lancé par `docker exec` : il n'est NI le processus 1 NI l'enfant du processus 1 du conteneur, donc il ne peut PAS prouver que /proc est
// « son » périmètre. Il doit REFUSER de terminer le voisin non identifié et ne viser que l'enfant qu'il a lui-même lancé (identité relue).
import { spawn } from 'node:child_process';
import { createSandboxSupervisor } from '../../src/sandbox-supervisor.js';
import { controlRequest } from '../../src/control-channel.js';

const secret = 'lab-refusal-secret-0123456789-abcdefXYZ';
const idle = 'setInterval(() => {}, 1000)';
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const neighbour = spawn(process.execPath, ['-e', idle, '--', '--lab-neighbour'], { detached: true, stdio: 'ignore' }); neighbour.unref();
const supervisor = createSandboxSupervisor({
  secret, controlBind: { host: '127.0.0.1', port: 0 }, graceMs: 300, forceMs: 600,
  launchers: { probe: async () => spawn(process.execPath, ['-e', idle, '--', '--lab-own-child'], { stdio: 'ignore' }) }
});
const a = await supervisor.start();
const call = (path, body = {}) => controlRequest({ host: '127.0.0.1', port: a.port, secret, path, body });
const hello = await call('/v1/hello');
await call('/v1/registered', { instanceId: hello.instanceId, session: 'lab-refusal-session' });
await call('/v1/lease', { session: 'lab-refusal-session', seq: 1, ttlMs: 5000, gate: { open: true }, instanceId: hello.instanceId });
const launched = await call('/v1/launch', { launchId: 'f'.repeat(24), kind: 'probe' });
const { report } = await call('/v1/kill', { reason: 'épreuve de refus' });
const result = {
  containment: hello.containment, scope: report.scope, proof: report.proof, terminated: report.terminated, refused: report.refused,
  ownChildAlive: alive(launched.pid), neighbourAlive: alive(neighbour.pid)
};
try { process.kill(neighbour.pid, 'SIGKILL'); } catch { /* déjà parti */ }
await supervisor.stop();
process.stdout.write(`${JSON.stringify(result)}\n`);
process.exit(0);
