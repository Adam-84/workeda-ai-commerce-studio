// Phase 14.3 — point d'entrée du conteneur « Browser Sandbox » : le superviseur du périmètre navigateur (PID 1 ou enfant direct du PID 1 du conteneur).
// SEUL endroit qui lit la configuration. Aucun lanceur de navigateur n'est branché en 14.3 : « chromium » arrive avec la qualification du Browser Sandbox (14.5/14.6) ; sans lanceur,
// le superviseur ne peut RIEN lancer (il sert déjà de preuve de bail, de périmètre et d'arrêt).
//   ARCHIPEL_SANDBOX_SECRET_FILE  chemin du secret de contrôle du superviseur (secret Docker ; jamais une variable d'environnement)
//   ARCHIPEL_SANDBOX_CONTROL_BIND « ip:port » d'écoute du contrôle (réseau du Studio)
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { createSandboxSupervisor } from './sandbox-supervisor.js';

const fail = (message) => { process.stderr.write(`browser-sandbox : démarrage refusé : ${message}\n`); process.exit(78); };
const need = (name) => { const v = process.env[name]; if (!v) fail(`${name} manquant`); return v; };
const m = /^(\[[0-9a-fA-F:]+\]|[0-9.]+):(\d{1,5})$/.exec(need('ARCHIPEL_SANDBOX_CONTROL_BIND'));
const host = m?.[1]?.replace(/^\[|\]$/g, '');
if (!m || !isIP(host) || !(Number(m[2]) > 0 && Number(m[2]) < 65536) || /^(0\.0\.0\.0|::)$/.test(host)) fail('ARCHIPEL_SANDBOX_CONTROL_BIND invalide (adresse IP explicite et port attendus)');
let secret;
try { secret = readFileSync(need('ARCHIPEL_SANDBOX_SECRET_FILE'), 'utf8').trim(); } catch (error) { fail(`secret illisible (${error.code ?? 'erreur'})`); }

let supervisor;
try { supervisor = createSandboxSupervisor({ secret, controlBind: { host, port: Number(m[2]) }, launchers: {}, log: (event) => process.stdout.write(`${JSON.stringify(event)}\n`) }); } catch (error) { fail(error.message); }
const address = await supervisor.start().catch((error) => fail(`écoute du contrôle impossible (${error.code ?? error.message})`));
process.stdout.write(`${JSON.stringify({ evt: 'ready', control: address.port, instanceId: supervisor.instance.id, containment: supervisor.view().containment })}\n`);

let stopping = false;
const shutdown = async (signal) => { if (stopping) return; stopping = true; process.stdout.write(`${JSON.stringify({ evt: 'signal', signal })}\n`); await supervisor.stop().catch(() => {}); process.exit(0); };
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => void shutdown(s));
process.on('uncaughtException', (error) => { process.stderr.write(`browser-sandbox : erreur fatale : ${error?.message}\n`); void supervisor.killPerimeter('erreur fatale').finally(() => process.exit(70)); });
