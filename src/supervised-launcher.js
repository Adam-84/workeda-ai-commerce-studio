// Phase 14.3 bis — lanceur de navigateur du Browser Center qui passe OBLIGATOIREMENT par le superviseur du conteneur « Browser Sandbox ».
//
// Le moteur (src/browser-engine.js) garde son interface : `launcher(channel, beacon) → { browser, kill }`. Ici :
//  1. l'intention de lancement a déjà été écrite durablement par le moteur (beacon.launchId) ; pas d'intention = pas de lancement ;
//  2. le superviseur crée Chromium DANS son conteneur (jamais dans le Studio) et rend son identité (numéro + heure de départ) ; aucun point d'accès n'est encore donné ;
//  3. le moteur écrit durablement l'identité du navigateur (registre), puis appelle connect() : le superviseur ne livre le point d'accès qu'à ce moment (ready) ;
//  4. Playwright se connecte alors au serveur du navigateur du conteneur : même API pour le reste du moteur (sessions, Live View, prise de contrôle manuelle…).
// Aucun repli sur un lancement local : si le superviseur est indisponible, la session est refusée.
import { chromium } from 'playwright';

export function createSupervisedLauncher({ sandbox, connect = (endpoint) => chromium.connect(endpoint, { timeout: 15_000 }) } = {}) {
  if (!sandbox || typeof sandbox.launch !== 'function') throw new TypeError('Client du superviseur requis.');
  return async function supervisedLauncher(_channel, beacon) {
    if (!beacon?.launchId) throw Object.assign(new Error('Lancement refusé : aucune intention de lancement durable.'), { status: 503 });
    await sandbox.whenReady?.(); // vérifié, inscrit, bail ouvert : sinon la session est refusée après une attente bornée (jamais de repli local)
    const identity = await sandbox.launch({ launchId: beacon.launchId, kind: 'chromium' });
    const server = {
      browser: null,
      remote: { launchId: identity.launchId, instanceId: identity.instanceId, pid: identity.pid, start: identity.start },
      // Appelé par le moteur APRÈS l'inscription durable : seulement alors le point d'accès est livré.
      async connect() {
        const { endpoint } = await sandbox.ready({ launchId: identity.launchId });
        if (!endpoint) throw new Error('Le superviseur n’a livré aucun point d’accès.');
        server.browser = await connect(endpoint);
      },
      kill: async () => {
        try { await server.browser?.close({ reason: 'Archipel : fin de session' }); } catch { /* le superviseur termine de toute façon */ }
        return sandbox.closeBrowser(identity.launchId); // true seulement si le superviseur a confirmé l'arrêt
      }
    };
    return server;
  };
}
