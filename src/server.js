import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { createStudio } from './studio.js';
import { createApp } from './app.js';
import { loadAgentFiles } from './agent-files.js';
import { createSkillManager } from './skills-manager.js';

const dbFile = process.env.WORKEDA_DB || 'data/workeda.db';
await mkdir(dirname(dbFile), { recursive: true });
const root = fileURLToPath(new URL('..', import.meta.url));
// Mémoire des agents : la base est locale, le journal memory/journal/<appareil>.jsonl voyage avec git (synchro entre PC).
const scenario = process.env.WORKEDA_SCENARIO === 'fictive' ? 'fictive' : undefined; // essai avec données inventées : base vide hors dépôt, aucun accès extérieur
const studio = createStudio(dbFile, { scenario, fictiveBrowser: scenario === 'fictive' && process.env.ARCHIPEL_BROWSER_ENGINE === '1' && process.env.ARCHIPEL_AGENT_BROWSER === '1', memoryJournalDir: process.env.WORKEDA_MEMORY_JOURNAL || join(root, 'memory', 'journal'), commJournalDir: process.env.WORKEDA_COMM_JOURNAL || join(root, 'comm', 'journal') });
const memorySync = studio.memory.importJournal();
if (memorySync.applied) console.log(`Mémoire : ${memorySync.applied} changement(s) reçu(s) d'un autre ordinateur.`);
for (const w of memorySync.warnings) console.warn(`Mémoire : ${w}`);
// Communication : les fils, messages et tâches reçus d'un autre ordinateur sont recopiés ; rien n'est exécuté par un import.
// L'import attend que les fiches soient reliées aux agents (plus bas) : il est donc fait après « syncAgentFiles ».

// Fiches lues une seule fois : une modification demande de relancer npm start.
const loaded = loadAgentFiles(fileURLToPath(new URL('../.claude/agents', import.meta.url)));
const synced = studio.syncAgentFiles(loaded.profiles);
const warnings = [...loaded.warnings, ...synced.warnings];
if (synced.created.length) console.log(`Agents recrutés depuis .claude/agents : ${synced.created.join(', ')}`);
for (const w of warnings) console.warn(`Fiche ignorée : ${w.file} (${w.reason})`);
const commSync = studio.comm.importJournal();
if (commSync.applied) console.log(`Communication : ${commSync.applied} changement(s) reçu(s) d'un autre ordinateur.`);
for (const w of commSync.warnings) console.warn(`Communication : ${w}`);

// Bibliothèque de Skills : le disque (skills/) fait foi, la base n'en est que le reflet. Au démarrage on signale
// seulement l'écart avec les copies générées ; « npm run skills:sync » ou une affectation dans l'interface les écrit.
const skills =createSkillManager({ root, studio, profiles: loaded.profiles });
const boot = skills.startup();
for (const p of boot.problems) console.warn(`Skills : ${p}`);
const drift = boot.drift;
if (!drift.inSync || drift.conflict.length) console.warn(`Skills : copies Claude Code / Codex à régénérer (« npm run skills:sync »), ${drift.missing.length} absente(s), ${drift.outdated.length} périmée(s), ${drift.conflict.length} dossier(s) non géré(s).`);

const port = Number(process.env.PORT || 4318);
const accountsRequested = scenario === 'fictive' && process.env.ARCHIPEL_ACCOUNTS === '1';
const accountManager = accountsRequested
  ? (await import('./browser-accounts.js')).createBrowserAccounts({
    filename: join(dirname(dbFile), 'browser-accounts.sqlite'),
    profiles: loaded.profiles.map(profile => profile.slug),
    ownerKey: (await readFile(process.env.ARCHIPEL_ACCOUNTS_OWNER_KEY_FILE, 'utf8')).trim()
  })
  : undefined;
let browserAuth;
if (scenario === 'fictive' && process.env.ARCHIPEL_BROWSER_ENGINE === '1') {
  try {
    const passwordHash = (await readFile(process.env.ARCHIPEL_BROWSER_PASSWORD_HASH_FILE, 'utf8')).trim();
    if (!/^scrypt\$[a-f0-9]{32}\$[a-f0-9]{128}$/.test(passwordHash)) throw new Error();
    browserAuth = { passwordHash, origin: process.env.ARCHIPEL_BROWSER_ORIGIN };
  } catch {
    console.warn('Browser Center désactivé : empreinte du propriétaire indisponible ou invalide.');
  }
}
// Registre durable des processus lancés par Archipel (Phase 14.0, P1) : le Studio suivant arrête ceux qu'un plantage aurait laissés derrière lui.
const processRegistry = (await import('./process-registry.js')).createProcessRegistry({ dir: join(dirname(dbFile), 'process-registry') });
// Phase 14.3 bis : si ARCHIPEL_SANDBOX_CONTROL (« ip:port ») et ARCHIPEL_SANDBOX_SECRET_FILE sont fournis, TOUT navigateur du Browser Center est lancé par le superviseur du conteneur « Browser Sandbox »
// (identité vérifiée, inscrite durablement, bail borné) : aucun repli sur un lancement local. Sinon (développement local) : lancement direct, comme avant.
const studioSession = randomBytes(12).toString('hex'); // UNE session par démarrage du Studio, partagée par le client du proxy de sortie et celui du superviseur du navigateur
let sandboxClient = null;
if (process.env.ARCHIPEL_SANDBOX_CONTROL) {
  const m = /^([0-9.]+|\[[0-9a-fA-F:]+\]):(\d{1,5})$/.exec(process.env.ARCHIPEL_SANDBOX_CONTROL);
  if (!m || !process.env.ARCHIPEL_SANDBOX_SECRET_FILE) { console.error('Browser Sandbox : ARCHIPEL_SANDBOX_CONTROL (ip:port) et ARCHIPEL_SANDBOX_SECRET_FILE sont requis ; démarrage refusé.'); process.exit(1); }
  const { readFileSync } = await import('node:fs');
  sandboxClient = (await import('./sandbox-client.js')).createSandboxClient({ host: m[1].replace(/^\[|\]$/g, ''), port: Number(m[2]), secret: readFileSync(process.env.ARCHIPEL_SANDBOX_SECRET_FILE, 'utf8').trim(), registry: processRegistry, session: studioSession });
}
const supervisedLauncher = sandboxClient ? (await import('./supervised-launcher.js')).createSupervisedLauncher({ sandbox: sandboxClient }) : undefined;
const browserManager = browserAuth
  ? (await import('./browser-engine.js')).createBrowserManager({
    launcher: supervisedLauncher,
    profiles: loaded.profiles.map(profile => profile.slug),
    processObserver: {
      intend: ({ mode }) => { const r = processRegistry.intend({ kind: 'chromium', mode, supervised: Boolean(sandboxClient) }); return r.ok ? { ok: true, arg: r.arg, env: r.env, launchId: r.launchId, abandon: () => processRegistry.abandonIntent(r.launchId) } : { ok: false, reason: r.reason }; },
      opened: ({ pid, mode, launchId }) => processRegistry.enroll({ id: 'chromium-' + pid, kind: 'chromium', pid, mode, launchId }), closed: (pid) => processRegistry.finish('chromium-' + pid),
      // Condition C2 : un Chromium dont l'inscription échoue ferme la porte de sortie réseau tant qu'il vit (plus d'échec silencieux).
      openedRemote: ({ launchId, instanceId, pid, start, mode }) => processRegistry.enrollBrowser({ launchId, instanceId, pid, start, mode }), closedRemote: (launchId) => processRegistry.forgetRemote('browser-' + launchId),
      failed: ({ id, reason }) => { processRegistry.noteFailure(id, reason); console.warn('Chromium non inscrit au registre durable : ' + reason); }, recovered: (id) => processRegistry.clearFailure(id)
    },
    browserChannel: process.env.ARCHIPEL_BROWSER_CHANNEL || undefined,
    profileStore: accountManager?.navigation
  })
  : undefined;
// Un coffre de comptes fictifs peut rester disponible avec sa propre clé lorsque le Browser Center est désactivé.
// Pont agent : désactivé par défaut. Jamais sans Browser Engine, ni hors scénario fictif.
const browserBridge = browserManager && process.env.ARCHIPEL_AGENT_BROWSER === '1'
  ? (await import('./browser-bridge.js')).createBrowserBridge({ engine: browserManager, authorizeRun: ({ runId }) => studio.comm?.getRun?.(runId)?.state === 'running' })
  : undefined;
// Proxy de sortie (Phase 14.2) : CRÉÉ mais JAMAIS DÉMARRÉ ici. Liste blanche vide, aucun serveur DNS, aucune écoute : il ne laisse rien passer tant que les conditions P2, P3, P4 et C1 à C4 ne sont pas satisfaites
// et que la Phase 14.3 ne l'active pas explicitement. Il reçoit sa porte de sécurité de l'orchestrateur (état réel de l'arrêt d'urgence et du registre).
const { createEgressPolicy } = await import('./egress-policy.js');
// Phase 14.3 : si ARCHIPEL_EGRESS_CONTROL (« ip:port ») et ARCHIPEL_EGRESS_SECRET_FILE sont fournis, la sortie est confiée au proxy INDÉPENDANT (conteneur dédié) par le canal de contrôle authentifié ;
// le client ne l'ouvre jamais seul (identité vérifiée et inscrite, bail borné, porte de sécurité). Sinon : le proxy local ci-dessous, jamais démarré.
const remoteEgress = process.env.ARCHIPEL_EGRESS_CONTROL;
let egressProxy;
if (remoteEgress) {
  const m = /^([0-9.]+|\[[0-9a-fA-F:]+\]):(\d{1,5})$/.exec(remoteEgress);
  if (!m || !process.env.ARCHIPEL_EGRESS_SECRET_FILE) { console.error('Proxy de sortie indépendant : ARCHIPEL_EGRESS_CONTROL (ip:port) et ARCHIPEL_EGRESS_SECRET_FILE sont requis ; démarrage refusé.'); process.exit(1); }
  const { readFileSync } = await import('node:fs');
  egressProxy = (await import('./egress-client.js')).createEgressClient({ host: m[1].replace(/^\[|\]$/g, ''), port: Number(m[2]), secret: readFileSync(process.env.ARCHIPEL_EGRESS_SECRET_FILE, 'utf8').trim(), registry: processRegistry, session: studioSession });
} else {
  egressProxy = (await import('./egress-proxy.js')).createEgressProxy({
    policy: createEgressPolicy({ allowlist: [], lookup: async () => { throw new Error('Aucun résolveur configuré.'); } })
  });
}
const server = createApp({ studio, skills, browserManager, browserAuth, browserBridge, accountManager, processRegistry, egressProxy, sandbox: sandboxClient, publicDir: fileURLToPath(new URL('../public', import.meta.url)), agentFiles: { profiles: loaded.profiles, warnings }, pumpEveryMs: 5000 });
server.on('error', (e) => {
  if (e.code !== 'EADDRINUSE') throw e;
  console.error(`Le port ${port} est déjà utilisé : le studio tourne peut-être déjà. Fermez l'autre fenêtre ou choisissez un autre port avec PORT.`);
  process.exit(1);
});
server.listen(port, '127.0.0.1', () => {
  console.log(`Workeda AI Commerce Studio : http://localhost:${server.address().port}`);
  // Reprise des tâches interrompues par un arrêt, puis passage régulier : une tâche approuvée démarre dès qu'un agent est libre.
  server.orchestrator?.start();
  server.automationRunner?.start();
});
