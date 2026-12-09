// Phase 14.3 / 14.3 bis — point d'entrée du conteneur « Browser Sandbox » : le superviseur du périmètre navigateur (PID 1 ou enfant direct du PID 1 du conteneur).
// SEUL endroit qui lit la configuration. Le lanceur « chromium » (serveur Playwright dans ce conteneur) est celui du superviseur : aucun navigateur ne se lance ailleurs.
//   ARCHIPEL_SANDBOX_SECRET_FILE  chemin du secret de contrôle du superviseur (secret Docker ; jamais une variable d'environnement)
//   ARCHIPEL_SANDBOX_CONTROL_BIND « ip:port » d'écoute du contrôle (réseau du Studio)
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { createSandboxSupervisor } from './sandbox-supervisor.js';
import { createChromiumLauncher } from './sandbox-chromium-launcher.js';

const fail = (message) => { process.stderr.write(`browser-sandbox : démarrage refusé : ${message}\n`); process.exit(78); };
const need = (name) => { const v = process.env[name]; if (!v) fail(`${name} manquant`); return v; };
const m = /^(\[[0-9a-fA-F:]+\]|[0-9.]+):(\d{1,5})$/.exec(need('ARCHIPEL_SANDBOX_CONTROL_BIND'));
const host = m?.[1]?.replace(/^\[|\]$/g, '');
if (!m || !isIP(host) || !(Number(m[2]) > 0 && Number(m[2]) < 65536) || /^(0\.0\.0\.0|::)$/.test(host)) fail('ARCHIPEL_SANDBOX_CONTROL_BIND invalide (adresse IP explicite et port attendus)');
let secret;
try { secret = readFileSync(need('ARCHIPEL_SANDBOX_SECRET_FILE'), 'utf8').trim(); } catch (error) { fail(`secret illisible (${error.code ?? 'erreur'})`); }

// Navigateur : serveur Playwright dans CE conteneur, joignable par le Studio seul (pare-feu) sur deux ports contigus (deux navigateurs au plus).
//   ARCHIPEL_SANDBOX_WS_BIND            « ip:port » du premier port du serveur de navigateur (le suivant sert au second navigateur)
//   ARCHIPEL_SANDBOX_ATTEST_BIND        « ip:port » de la lecture de preuve (le proxy de sortie, et lui seul, l'interroge) — facultatif ensemble avec le secret
//   ARCHIPEL_SANDBOX_ATTEST_SECRET_FILE secret de la lecture de preuve (distinct du secret de contrôle du Studio)
const addr = (name) => { const a = /^(\[[0-9a-fA-F:]+\]|[0-9.]+):(\d{1,5})$/.exec(need(name)); const h = a?.[1]?.replace(/^\[|\]$/g, ''); if (!a || !isIP(h) || /^(0\.0\.0\.0|::)$/.test(h) || !(Number(a[2]) > 0 && Number(a[2]) < 65535)) fail(`${name} invalide (adresse IP explicite et port attendus)`); return { host: h, port: Number(a[2]) }; };
const ws = addr('ARCHIPEL_SANDBOX_WS_BIND'), outProxy = addr('ARCHIPEL_SANDBOX_PROXY');   // ARCHIPEL_SANDBOX_PROXY : « ip:port » du proxy de sortie (seule adresse que le navigateur peut joindre)
let attestation = null;
if (process.env.ARCHIPEL_SANDBOX_ATTEST_BIND) {
  try { attestation = { bind: addr('ARCHIPEL_SANDBOX_ATTEST_BIND'), secret: readFileSync(need('ARCHIPEL_SANDBOX_ATTEST_SECRET_FILE'), 'utf8').trim() }; } catch (error) { fail(`secret de preuve illisible (${error.code ?? 'erreur'})`); }
  if (attestation.secret === secret) fail('le secret de la lecture de preuve doit différer du secret de contrôle');
}
let supervisor;
try { supervisor = createSandboxSupervisor({ secret, controlBind: { host, port: Number(m[2]) }, attestation, launchers: { chromium: createChromiumLauncher({ wsHost: ws.host, wsPorts: [ws.port, ws.port + 1], proxyHost: outProxy.host, channel: process.env.ARCHIPEL_SANDBOX_CHANNEL || undefined }) }, log: (event) => process.stdout.write(`${JSON.stringify(event)}\n`) }); } catch (error) { fail(error.message); }
const address = await supervisor.start().catch((error) => fail(`écoute du contrôle impossible (${error.code ?? error.message})`));
process.stdout.write(`${JSON.stringify({ evt: 'ready', control: address.port, instanceId: supervisor.instance.id, containment: supervisor.view().containment })}\n`);

let stopping = false;
const shutdown = async (signal) => { if (stopping) return; stopping = true; process.stdout.write(`${JSON.stringify({ evt: 'signal', signal })}\n`); await supervisor.stop().catch(() => {}); process.exit(0); };
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => void shutdown(s));
process.on('uncaughtException', (error) => { process.stderr.write(`browser-sandbox : erreur fatale : ${error?.message}\n`); void supervisor.killPerimeter('erreur fatale').finally(() => process.exit(70)); });
