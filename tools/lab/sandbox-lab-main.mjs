// LABORATOIRE SEULEMENT (Phase 14.3 / 14.3 bis) — superviseur du navigateur du laboratoire. Il utilise le MÊME module et la MÊME configuration d'attestation que la production
// (src/sandbox-supervisor.js, lecture de preuve par défi, serveur de navigateur) ; seules différences : (1) deux lanceurs de SONDE (processus inertes, pour éprouver périmètre et orphelins), et (2) Chromium
// est lancé SANS bac à sable Chromium (`chromiumSandbox: false`) parce que le conteneur du laboratoire n'a pas le profil seccomp examiné ; sa qualification est l'objet de la 14.5 (P4/C4).
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createSandboxSupervisor } from '../../src/sandbox-supervisor.js';
import { createChromiumLauncher } from '../../src/sandbox-chromium-launcher.js';

const split = (v) => { const [h, p] = String(v).split(':'); return { host: h, port: Number(p) }; };
const secret = readFileSync(process.env.ARCHIPEL_SANDBOX_SECRET_FILE, 'utf8').trim();
const control = split(process.env.ARCHIPEL_SANDBOX_CONTROL_BIND), ws = split(process.env.ARCHIPEL_SANDBOX_WS_BIND), attest = split(process.env.ARCHIPEL_SANDBOX_ATTEST_BIND);
const attestSecret = readFileSync(process.env.ARCHIPEL_SANDBOX_ATTEST_SECRET_FILE, 'utf8').trim();
const idle = 'setInterval(() => {}, 1000)';
const launchers = {
  chromium: createChromiumLauncher({ wsHost: ws.host, wsPorts: [ws.port, ws.port + 1], proxyHost: split(process.env.ARCHIPEL_SANDBOX_PROXY).host, chromiumSandbox: false }),
  // Un processus inerte portant la balise (argument ET environnement), comme le ferait Chromium.
  probe: async ({ launchId, env }) => spawn(process.execPath, ['-e', idle, '--', `--archipel-launch=${launchId}`], { env: { ...process.env, ...env, ARCHIPEL_LAUNCH_ID: launchId }, stdio: 'ignore' }),
  // Un processus qui engendre un petit-fils détaché puis disparaît : le petit-fils devient orphelin (rattaché au processus 1), comme un moteur de rendu qui survit à son parent.
  orphan: async ({ launchId }) => spawn(process.execPath, ['-e', `require('child_process').spawn(process.execPath, ['-e', '${idle}', '--', '--orphan-of=${launchId}'], { detached: true, stdio: 'ignore' }).unref(); ${idle}`], { stdio: 'ignore' })
};
const supervisor = createSandboxSupervisor({ secret, controlBind: control, attestation: { secret: attestSecret, bind: attest }, launchers, log: (e) => process.stdout.write(`${JSON.stringify(e)}\n`) });
const a = await supervisor.start();
process.stdout.write(`${JSON.stringify({ evt: 'ready', control: a.port, instanceId: supervisor.instance.id, containment: supervisor.view().containment })}\n`);
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => void supervisor.stop().finally(() => process.exit(0)));
