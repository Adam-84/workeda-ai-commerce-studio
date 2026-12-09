// LABORATOIRE SEULEMENT (Phase 14.3) — superviseur du navigateur avec des lanceurs de SONDE (aucun Chromium, aucune navigation) pour éprouver périmètre, bail et arrêt.
// Il utilise le MÊME module que la production (src/sandbox-supervisor.js) ; seuls les lanceurs diffèrent.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createSandboxSupervisor } from '../../src/sandbox-supervisor.js';

const secret = readFileSync(process.env.ARCHIPEL_SANDBOX_SECRET_FILE, 'utf8').trim();
const [host, port] = process.env.ARCHIPEL_SANDBOX_CONTROL_BIND.split(':');
const idle = 'setInterval(() => {}, 1000)';
const launchers = {
  // Un processus inerte portant la balise (argument ET environnement), comme le ferait Chromium.
  probe: async ({ launchId, env }) => {
    const child = spawn(process.execPath, ['-e', idle, '--', `--archipel-launch=${launchId}`], { env: { ...process.env, ...env, ARCHIPEL_LAUNCH_ID: launchId }, stdio: 'ignore' });
    return child;
  },
  // Un processus qui engendre un petit-fils détaché puis disparaît : le petit-fils devient orphelin (rattaché au processus 1), comme un moteur de rendu qui survit à son parent.
  orphan: async ({ launchId }) => {
    const child = spawn(process.execPath, ['-e', `require('child_process').spawn(process.execPath, ['-e', '${idle}', '--', '--orphan-of=${launchId}'], { detached: true, stdio: 'ignore' }).unref(); ${idle}`], { stdio: 'ignore' });
    return child;
  }
};
const supervisor = createSandboxSupervisor({ secret, controlBind: { host, port: Number(port) }, launchers, log: (e) => process.stdout.write(`${JSON.stringify(e)}\n`) });
const a = await supervisor.start();
process.stdout.write(`${JSON.stringify({ evt: 'ready', control: a.port, instanceId: supervisor.instance.id, containment: supervisor.view().containment })}\n`);
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => void supervisor.stop().finally(() => process.exit(0)));
