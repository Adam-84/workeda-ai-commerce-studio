// Phase 14.3 bis — lanceur Chromium du superviseur (src/sandbox-supervisor.js) : s'exécute DANS le conteneur « Browser Sandbox ».
//
// Réutilise les mêmes réglages de durcissement que le moteur du Browser Center (src/browser-engine.js, launchSandbox) : bac à sable Chromium, aucun réseau d'arrière-plan, aucun QUIC,
// résolution de noms interdite (tout passe par le proxy), WebRTC sans UDP direct, proxy par défaut sans issue. Chromium est lancé en SERVEUR Playwright (launchServer) : le Studio s'y connecte
// par le canal de contrôle APRÈS l'inscription durable de son identité ; le point d'accès contient un chemin aléatoire et n'est livré qu'à ce moment-là.
// Ce module ne lit AUCUNE variable d'environnement : la configuration vient de src/sandbox-supervisor-main.js.
import { randomBytes } from 'node:crypto';
import { chromium } from 'playwright';

const ENV_ALLOWED = /^(PATH|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR|USERPROFILE|LOCALAPPDATA|HOME|LANG|XDG_RUNTIME_DIR|PLAYWRIGHT_BROWSERS_PATH)$/i;
const FIXED_ARGS = ['--disable-background-networking', '--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'];
// La résolution de noms est interdite SAUF pour la boucle locale et pour l'adresse du proxy de sortie (une adresse littérale est elle aussi soumise à la règle « MAP * ~NOTFOUND » : sans cette exception,
// Chromium ne pourrait pas joindre le proxy). Toute autre destination n'est jamais résolue par le navigateur : le proxy résout, après décision de la politique.
export const hardeningArgs = (proxyHost = null) => Object.freeze([...FIXED_ARGS, `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1${proxyHost ? `, EXCLUDE ${proxyHost}` : ''}`]);
export const HARDENING_ARGS = hardeningArgs();
const HEX = /^[0-9a-f]{16,32}$/;

export function createChromiumLauncher({
  wsHost, wsPorts, proxyHost = null, channel, executablePath, env = process.env, launchServer = (options) => chromium.launchServer(options), timeoutMs = 15_000,
  proxy = { server: 'http://127.0.0.1:1', bypass: '<-loopback>' }, chromiumSandbox = true
} = {}) {
  if (proxyHost !== null && (typeof proxyHost !== 'string' || !/^[0-9.]{7,15}$/.test(proxyHost))) throw new TypeError('Adresse IPv4 du proxy de sortie attendue.');
  if (!wsHost || !Array.isArray(wsPorts) || !wsPorts.length || wsPorts.some((p) => !Number.isInteger(p) || p < 1 || p > 65535)) throw new TypeError('Adresse et ports du serveur de navigateur requis.');
  const used = new Set();
  const baseEnv = Object.fromEntries(Object.entries(env).filter(([key]) => ENV_ALLOWED.test(key)));
  return async function chromiumLauncher({ launchId } = {}) {
    if (!HEX.test(String(launchId))) throw new TypeError('Identifiant de lancement invalide.');
    const port = wsPorts.find((p) => !used.has(p));
    if (port === undefined) throw Object.assign(new Error('Plus de port libre pour un navigateur.'), { status: 429, code: 'too_many_browsers' });
    used.add(port);
    let server;
    try {
      server = await launchServer({
        chromiumSandbox, timeout: timeoutMs, ...(channel ? { channel } : {}), ...(executablePath ? { executablePath } : {}), host: wsHost, port, wsPath: `/${randomBytes(18).toString('hex')}`,
        env: { ...baseEnv, ARCHIPEL_LAUNCH: launchId }, proxy, args: [...hardeningArgs(proxyHost), `--archipel-launch=${launchId}`]
      });
    } catch (error) { used.delete(port); throw error; }
    const child = server.process();
    child.once('exit', () => used.delete(port));
    return { pid: child.pid, once: (event, listener) => child.once(event, listener), endpoint: server.wsEndpoint(), stop: () => server.close() };
  };
}
