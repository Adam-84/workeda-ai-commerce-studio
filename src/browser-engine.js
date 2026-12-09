import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { browserFixtures } from './browser-fixtures.js';
import { allowsFixture, authorizeWorkflow, browserWorkflows } from './browser-workflows.js';
import { extractPage, projectObservation, signatureOf, RISKY, LIMITS as observeLimits } from './browser-observe.js';
import { chooseMode } from './browser-isolation-policy.js';
import { DEFAULT_SETTINGS, HARD_MAX_SESSIONS, PRIORITIES, admit, normalizeSettings, rankOf, readAvailableMb } from './browser-resources.js';

const origin = 'https://archipel.test';
const viewport = { width: 1280, height: 720 };
const timeout = 8_000;
const invalid = (message, status = 400) => Object.assign(new Error(message), { status });
const fields = {
  status: [], stop: [], pause: [], resume: [], take: [], release: [], pointer: ['tab', 'x', 'y'], type: ['tab', 'text'], tabs: [], newTab: [], closeTab: ['tab'],
  navigate: ['tab', 'url'], inspect: ['tab', 'frame'], screenshot: ['tab', 'since'],
  click: ['tab', 'frame', 'target'], fill: ['tab', 'frame', 'target', 'text'],
  scroll: ['tab', 'delta', 'to'], metrics: [],
  // Actions réservées aux agents via le Bridge : références stables plutôt que sélecteurs ou coordonnées.
  observe: ['tab', 'section', 'page', 'query', 'since', 'size'], activate: ['tab', 'ref'], enter: ['tab', 'ref', 'text'],
  wait: ['tab', 'ms', 'text'], back: ['tab'], focus: ['tab']
};
const integers = new Set(['page', 'size', 'ms']);
const agentActions = ['status', 'tabs', 'navigate', 'inspect', 'observe', 'activate', 'enter', 'scroll', 'wait', 'back', 'closeTab', 'newTab', 'focus', 'stop'];
const run = promisify(execFile);
const browserEnvironment = () => Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(PATH|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR|USERPROFILE|LOCALAPPDATA|HOME|LANG|XDG_RUNTIME_DIR)$/i.test(key)));

export async function launchSandbox(channel, beacon = null) {
  // Playwright utilise un pipe privé pour chromium.launch, sans serveur WebSocket local.
  const browser = await chromium.launch({
    chromiumSandbox: true, timeout: 15_000, channel, env: { ...browserEnvironment(), ...(beacon?.env ?? {}) },
    proxy: { server: 'http://127.0.0.1:1', bypass: '<-loopback>' },
    args: ['--disable-background-networking', '--disable-quic', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp', ...(beacon?.arg ? [beacon.arg] : [])]
  });
  return { browser, kill: () => browser.close({ reason: 'Archipel : fin de session' }) };
}

function sessionUrl(session, value) {
  const url = fixtureUrl(value);
  return url && allowsFixture(session.workflow, url.pathname) ? url : null;
}

function fixtureUrl(value) {
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.origin !== origin || url.username || url.password || url.search ||
      !Object.hasOwn(browserFixtures, url.pathname)) return null;
  return url;
}

const optional = { screenshot: ['since'], observe: ['section', 'page', 'query', 'since', 'size'], wait: ['ms', 'text'], inspect: ['frame'], click: ['frame'], fill: ['frame'], activate: [], enter: [], scroll: ['delta', 'to'] };
function validate(data) {
  if (!data || typeof data !== 'object' || typeof data.action !== 'string' || !Object.hasOwn(fields, data.action) ||
      Object.keys(data).some((key) => !['action', 'id', ...fields[data.action]].includes(key)) ||
      typeof data.id !== 'string' || !/^[a-f0-9-]{36}$/.test(data.id)) throw invalid('Commande navigateur invalide.');
  for (const key of fields[data.action]) {
    const value = data[key];
    if (value === undefined && (optional[data.action] ?? []).includes(key)) continue;
    if (key === 'x' || key === 'y') {
      if (!Number.isInteger(value) || value < 0 || value >= (key === 'x' ? viewport.width : viewport.height)) throw invalid('Coordonnées hors écran.');
      continue;
    }
    if (integers.has(key) ? !Number.isInteger(value) || value < 0 || value > 60_000
      : key === 'delta' ? !Number.isInteger(value) || Math.abs(value) > 720
      : typeof value !== 'string' || value.length > (key === 'text' ? 1000 : 256)) throw invalid('Paramètre navigateur invalide.');
  }
  if (data.url !== undefined && !fixtureUrl(data.url)) throw invalid('Destination navigateur interdite.', 403);
  if (data.target !== undefined && !/^[\w-]{1,64}$/.test(data.target)) throw invalid('Identifiant de cible invalide.');
  if (data.action === 'scroll' && (data.delta === undefined) === (data.to === undefined)) throw invalid('Défilement invalide.');
  if (data.to !== undefined && !['top', 'bottom'].includes(data.to)) throw invalid('Défilement invalide.');
  if (data.ref !== undefined && !/^e\d{1,6}-\d{1,4}$/.test(data.ref)) throw invalid('Référence d’élément invalide.');
  if (data.action === 'screenshot' && data.since !== undefined && !/^[a-f0-9]{16}$/.test(data.since)) throw invalid('Clé d’aperçu invalide.');
}

async function rssBytes(pids) {
  if (process.platform === 'win32') {
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '(Get-Process -Id ' + pids.join(',') + ' -ErrorAction SilentlyContinue | Measure-Object WorkingSet64 -Sum).Sum'],
    { timeout: 4000, windowsHide: true });
    return stdout.trim() ? Number(stdout.trim()) : null;
  }
  if (process.platform !== 'linux') return null;
  const stats = await Promise.all(pids.map(pid => readFile('/proc/' + pid + '/status', 'utf8').catch(() => '')));
  return stats.reduce((total, stat) => total + Number(stat.match(/^VmRSS:\s+(\d+)/m)?.[1] ?? 0) * 1024, 0) || null;
}

// Server-owned profiles and volatile queue. A server restart invalidates all tickets.
export function createBrowserManager({ profiles, browserChannel, profileStore, idleMs = 300_000, lifetimeMs = 900_000, queueMs = 300_000, now = Date.now, authorizeRun: initialAuthority = () => false, limits = {}, launcher = launchSandbox, pool = {}, processObserver = null }) {
  let authorizeRun = initialAuthority; // le Bridge installe l'autorité d'exécution après la création du moteur
  const rate = { operations: limits.operations ?? 90, frames: limits.frames ?? 120, bytes: limits.bytes ?? 12 * 1024 * 1024, observations: limits.observations ?? 300 };
  const { readMemory = readAvailableMb, hardMaxSessions = HARD_MAX_SESSIONS, ...poolSettings } = pool;
  if (!Number.isInteger(hardMaxSessions) || hardMaxSessions < 1 || hardMaxSessions > 32) throw invalid('Plafond de sessions invalide.');
  const hardMax = { hardMax: hardMaxSessions }; // plafond fixé par le code appelant (banc, tests) : ni l'interface ni l'API ne peuvent le relever
  // Réglages du propriétaire (mode, plafonds, budgets). Le mode par défaut reste « isolé » : un Chromium par session, comme avant.
  const settings = normalizeSettings({ maxSessions: hardMaxSessions, ...poolSettings }, { ...DEFAULT_SETTINGS, idleMs, estimates: { ...DEFAULT_SETTINGS.estimates } }, hardMax);
  let host = null; // Chromium partagé (mode mutualisé) : au plus un, créé à la demande, fermé après une période sans contexte
  let pooledActive = 0, pumpTimer = null;
  let cpuPct = 0, cpuSampling = false, cpuLast = null; // charge CPU des Chromium (100 = un cœur), relevée seulement si un budget CPU est défini
  const quarantined = new Set(); // Chromium dont l'arrêt n'est pas confirmé : le créneau reste occupé tant que le processus n'est pas mort
  const agentGrants = new Map();
  const agentHash = token => createHash('sha256').update(token).digest('hex');
  const states = new Map(profiles.map(profile => [profile, undefined]));
  const sessions = new Map();
  const completed = new Map();
  const history = [];
  const readActions = new Set(['tabs', 'inspect', 'screenshot', 'metrics', 'observe', 'wait', 'focus']);
  function log(session, action, actor = 'system', detail = {}) {
    session.events.unshift({ at: Date.now(), action, actor, ...detail });
    session.events.length = Math.min(session.events.length, 60);
  }

  function controller(session) {
    if (session.owner && session.owner.until <= Date.now()) {
      session.owner = null;
      log(session, 'lease_expired');
    }
    return session.owner ? 'manual' : session.paused ? 'paused' : 'agent';
  }

  function overview() {
    return {
      profiles: [...states.keys()],
      privateActive: privateRuns.size,
      halted: closed, quarantined: quarantined.size,
      engine: engineState(),
      workflows: browserWorkflows(),
      sessions: [...sessions.values()].map(session => {
        const { id, profile, state, events, metric, tabs, workflow } = session;
        return {
          id, profile, state, events, metric, workflow: workflow?.id, control: controller(session), activeTab: tabs.has(session.activeTab) ? session.activeTab : [...tabs.keys()][0] ?? null,
          agent: session.agent ?? null, since: session.created,
          mode: session.mode, modeReason: session.modeReason, priority: session.priority, waiting: session.state === 'queued' ? session.waiting ?? null : null,
          tabs: [...tabs].map(([tab, page]) => {
            const url = sessionUrl(session, page.url());
            return { id: tab, url: url ? url.origin + url.pathname : null, status: session.responses.get(page) };
          })
        };
      }),
      history
    };
  }
  const privateRuns = new Set();
  let active = 0; // Chromium indépendants (sessions isolées et vérifications privées) : plafond « maxIsolated »
  let closed = false;

  // État du moteur pour le Browser Center : jamais d'identifiant de processus ni de chemin, seulement des totaux.
  function engineState() {
    const live = [...sessions.values()];
    const waitingBy = reason => live.filter(session => session.state === 'queued' && session.waiting === reason).length;
    return {
      mode: settings.mode, hardMaxSessions, hosts: host && !host.dead ? 1 : 0, staleHosts: [...quarantined].filter(item => item.slot === 'host').length,
      contexts: pooledActive, isolated: active, queued: live.filter(session => session.state === 'queued').length,
      waiting: { sessions_full: waitingBy('sessions_full'), contexts_full: waitingBy('contexts_full'), isolated_full: waitingBy('isolated_full'), memory_budget: waitingBy('memory_budget'), memory_low: waitingBy('memory_low'), host_recovering: waitingBy('host_recovering'), cpu_high: waitingBy('cpu_high') },
      availableMb: Math.round(readMemory()), cpuPct: Math.round(cpuPct),
      settings: { ...settings, estimates: { ...settings.estimates } }
    };
  }

  // Suivi durable (Phase 14.0, P1 ; Phase 14.2, C2) : le numéro du processus principal de Chromium est enregistré pour que le Studio suivant puisse l'arrêter s'il plante.
  // Avec une intention durable, un échec d'inscription ferme Chromium avant qu'une session puisse l'utiliser.
  let launchSeq = 0;
  const remoteBrowsers = new WeakSet(); // navigateurs du conteneur « Browser Sandbox » : leurs numéros de processus n'existent pas ici, jamais lus dans /proc local
  // Phase 14.3 (C1) : l'intention de lancement est écrite durablement AVANT la création de Chromium (balise en argument et en variable d'environnement). Pas d'intention = pas de lancement.
  async function launchObserved(mode) {
    const intent = processObserver?.intend ? processObserver.intend({ mode }) : null;
    if (intent && intent.ok === false) throw new Error('Lancement de Chromium refusé : ' + String(intent.reason ?? 'intention non enregistrée').slice(0, 160));
    let server;
    try { server = await launcher(browserChannel, intent ? { arg: intent.arg, env: intent.env, launchId: intent.launchId } : undefined); } catch (error) { try { intent?.abandon?.(); } catch { /* sans effet */ } throw error; }
    return observe(server, mode, intent);
  }
  // Navigateur lancé par le SUPERVISEUR du conteneur « Browser Sandbox » (Phase 14.3 bis) : son numéro de processus n'existe que dans CE conteneur. L'inscription durable (registre du Studio) est
  // exigée AVANT toute connexion : sans intention, sans reçu vérifié ou sans connexion, le navigateur est fermé et la session refusée. Aucun repli sur un lancement local.
  async function observeRemote(server, mode, intent) {
    const launch = server.remote;
    const refuse = async (reason) => {
      const failure = 'remote-' + (launch?.launchId ?? 'inconnu');
      try { processObserver?.failed?.({ id: failure, mode, reason: String(reason).slice(0, 160) }); } catch { /* sans effet */ }
      let dead = false;
      try { dead = (await server.kill()) === true; } catch { dead = false; }
      try { processObserver?.closedRemote?.(launch?.launchId); } catch { /* sans effet */ }
      // La porte de sortie reste fermée tant que l'arrêt du navigateur n'est PAS confirmé par le superviseur (sinon : un navigateur non suivi pourrait vivre).
      if (dead) { try { intent?.abandon?.(); } catch { /* sans effet */ } try { processObserver?.recovered?.(failure); } catch { /* sans effet */ } }
      throw invalid('Chromium refusé : inscription non vérifiée.', 503);
    };
    if (!processObserver?.openedRemote || !intent) return refuse('inscription durable impossible (observateur ou intention absents)');
    let receipt = null;
    try { receipt = await processObserver.openedRemote({ launchId: launch.launchId, instanceId: launch.instanceId, pid: launch.pid, start: launch.start, mode }); } catch { receipt = null; }
    if (receipt?.ok !== true) return refuse('le registre a refusé l’inscription du navigateur');
    try { await server.connect(); } catch (error) { return refuse(error?.message ?? 'connexion au navigateur impossible'); }
    const closeOnce = (() => { let done = false; return () => { if (done) return; done = true; try { processObserver.closedRemote?.(launch.launchId); } catch { /* sans effet */ } }; })();
    const kill = server.kill;
    server.kill = async (...args) => { try { return await kill.apply(server, args); } finally { closeOnce(); } };
    server.browser?.once?.('disconnected', closeOnce);
    if (server.browser) remoteBrowsers.add(server.browser);
    return server;
  }
  async function observe(server, mode, intent = null) {
    if (server?.remote) return observeRemote(server, mode, intent);
    if (!processObserver) return server;
    const launchId = 'launch-' + (++launchSeq);
    const failed = (reason) => { registrationError = reason; try { processObserver.failed?.({ id: launchId, mode, reason: String(reason ?? 'inscription impossible').slice(0, 160) }); } catch { /* l'observateur ne doit pas casser le lancement */ } };
    const recovered = () => { try { processObserver.recovered?.(launchId); } catch { /* sans conséquence */ } };
    let pid = null;
    let registrationError = null;
    try {
      const cdp = await server.browser.newBrowserCDPSession();
      try {
        const { processInfo } = await cdp.send('SystemInfo.getProcessInfo');
        pid = processInfo.find(info => info.type === 'browser')?.id;
        if (!(Number.isSafeInteger(pid) && pid > 0)) { pid = null; failed('numéro du processus Chromium introuvable'); }
        else {
          const receipt = await processObserver.opened({ pid, mode, launchId: intent?.launchId ?? null });
          if (intent ? receipt?.ok !== true : !receipt) failed('le registre a refusé l’inscription de Chromium');
        }
      } finally { await cdp.detach().catch(() => {}); }
    } catch (error) { failed(error?.message ?? 'lecture du processus Chromium impossible'); }
    const closeOnce = (() => { let done = false; return () => { if (done) return; done = true; if (pid) void Promise.resolve(processObserver.closed?.(pid)).catch(() => {}); recovered(); }; })();
    const kill = server.kill;
    if (typeof kill === 'function') server.kill = async (...args) => { try { return await kill.apply(server, args); } finally { closeOnce(); } };
    server.browser?.once?.('disconnected', closeOnce);
    if (registrationError && intent) {
      await kill.call(server);
      closeOnce();
      throw invalid('Chromium refusé : inscription non vérifiée.', 503);
    }
    return server;
  }

  // ---- Chromium partagé (mode mutualisé) -------------------------------------------------------------------------------------------------------
  function startHost() {
    const created = { sessions: new Set(), dead: false, idleTimer: null, server: null, startedAt: Date.now(), launchMs: null };
    created.ready = launchObserved('pooled').then(server => {
      created.server = server;
      created.launchMs = Date.now() - created.startedAt;
      if (created.dead) { void server.kill().catch(() => {}); throw invalid('Chromium partagé arrêté pendant son démarrage.', 503); }
      server.browser.once('disconnected', () => hostDied(created));
      return created;
    });
    created.ready.catch(() => { created.dead = true; if (host === created) host = null; });
    host = created;
    return created;
  }
  // Panne ou arrêt du processus partagé : toutes ses sessions se terminent « disconnected » (échec fermé, rien n'est repris sur un autre
  // contexte). La demande suivante relance un Chromium neuf : c'est la récupération.
  function hostDied(h) {
    h.dead = true;
    if (host === h) host = null;
    clearTimeout(h.idleTimer);
    for (const session of [...h.sessions]) void stop(session, 'disconnected').catch(() => {});
  }
  async function killHost(h) {
    h.dead = true;
    if (host === h) host = null;
    clearTimeout(h.idleTimer);
    if (!h.server) return null;
    try { await h.server.kill(); return null; } catch { h.server.slot = 'host'; quarantined.add(h.server); return h.server; }
  }
  function releaseHost(h) {
    if (h.dead || h.sessions.size) return;
    clearTimeout(h.idleTimer);
    h.idleTimer = setTimeout(() => { if (!h.sessions.size && !h.dead) void killHost(h).catch(() => {}); }, settings.hostIdleMs);
    h.idleTimer.unref?.();
  }
  // Ferme le contexte d'une session. Si la fermeture échoue, le Chromium partagé est tué (échec fermé) : les autres sessions se terminent.
  async function closeContext(session) {
    const h = session.host;
    session.host = undefined;
    if (!h) return null;
    h.sessions.delete(session);
    let broken = false;
    if (session.context && !h.dead) {
      broken = await Promise.race([session.context.close().then(() => false, () => true), new Promise(resolve => setTimeout(resolve, 5000, true).unref())]);
    }
    if (broken) return killHost(h);
    releaseHost(h);
    return null;
  }

  function stop(session, reason, save = false) {
    if (session.closing) return session.closing;
    const wasQueued = session.state === 'queued';
    session.state = 'stopping';
    clearTimeout(session.timer);
    session.closing = Promise.resolve().then(async () => {
      let stuck = null, stuckHost = null;
      try {
        if (!save && session.server) {
          try { await session.server.kill(); } catch { throw invalid('Arrêt Chromium non confirmé.', 503); }
          session.server = undefined;
        }
        await session.startup;
        if (save && session.mode !== 'pooled' && session.context && !session.busy) { // une session partagée n'écrit jamais d'état de navigation
          const state = await Promise.race([
            session.context.storageState({ indexedDB: true }).catch(() => null),
            new Promise(resolve => setTimeout(resolve, 1500, null).unref())
          ]);
          if (state && profileStore) profileStore.save(session.profile, state);
          else if (state) states.set(session.profile, state);
        }
      } finally {
        // Le nettoyage s'exécute toujours : un second échec d'arrêt ne doit ni bloquer la session ni libérer le créneau à tort.
        if (session.server) { try { await session.server.kill(); } catch { stuck = session.server; } }
        if (session.mode === 'pooled') { try { stuckHost = await closeContext(session); } catch { /* l'hôte est recyclé ou en quarantaine */ } }
        for (const [hash, grant] of agentGrants) if (grant.id === session.id) agentGrants.delete(hash);
        sessions.delete(session.id);
        completed.set(session.profile, { id: session.id, state: reason });
        history.unshift({ profile: session.profile, state: reason, mode: session.mode, started: session.created, ended: Date.now(), events: session.events });
        history.length = Math.min(history.length, 50);
        if (stuck) quarantined.add(stuck);
        else if (!wasQueued && session.mode === 'pooled') pooledActive--;
        else if (!wasQueued) active--;
        pump();
      }
      if (stuck || stuckHost) throw invalid('Arrêt Chromium non confirmé.', 503);
      return { state: reason };
    });
    return session.closing;
  }

  function expire(session) {
    clearTimeout(session.timer);
    const idleAt = session.busy ? Infinity : session.touched + settings.idleMs;
    const due = Math.min(idleAt, session.deadline);
    session.timer = setTimeout(() => {
      const idle = idleAt < session.deadline;
      void stop(session, idle ? 'idle' : 'expired', idle).catch(() => {});
    }, Math.max(0, due - Date.now())).unref();
  }

  async function launch(session) {
    if (session.mode === 'pooled') {
      // Chromium partagé : un BrowserContext par agent. Le contexte se ferme avec la session ; le processus, après une période sans contexte.
      const h = host && !host.dead ? host : startHost();
      clearTimeout(h.idleTimer);
      h.sessions.add(session);
      session.host = h;
      await h.ready;
      if (session.state !== 'starting') return;
      session.browser = h.server.browser;
    } else {
      session.server = await launchObserved('isolated');
      if (session.state !== 'starting') return;
      session.browser = session.server.browser;
    }
    session.context = await session.browser.newContext({
      viewport, acceptDownloads: false, serviceWorkers: 'block',
      // Un contexte du Chromium partagé démarre toujours vierge : l'état enregistré d'un profil peut venir d'une session de compte (sensible).
      ...(session.mode === 'pooled' ? {} : { storageState: profileStore ? profileStore.load(session.profile) : states.get(session.profile) })
    });
    await session.context.routeWebSocket('**/*', socket => socket.close());
    await session.context.route('**/*', async route => {
      const request = route.request();
      const url = sessionUrl(session, request.url());
      if (!url || request.method() !== 'GET') return route.abort('blockedbyclient');
      const fixture = browserFixtures[url.pathname];
      if (fixture.status >= 300 && fixture.status < 400) {
        return route.fulfill({ status: 403, contentType: 'text/plain; charset=utf-8', body: 'Redirections désactivées en simulation.' });
      }
      await route.fulfill({
        status: fixture.status ?? 200,
        contentType: 'text/html; charset=utf-8', body: fixture.body ?? fixture,
        headers: { 'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-src 'self'; form-action 'none'; base-uri 'none'" }
      });
    });
    session.context.on('page', page => {
      if (session.tabs.size >= settings.maxTabs) {
        void page.close().catch(() => {});
        return;
      }
      const id = randomUUID();
      session.tabs.set(id, page);
      session.activeTab = id;
      session.pages.set(page, { generation: 1, refs: new Map(), raw: null });
      page.on('response', response => {
        if (response.request().isNavigationRequest() && response.frame() === page.mainFrame()) {
          session.responses.set(page, response.status());
        }
      });
      page.on('framenavigated', frame => {
        if (frame === page.mainFrame()) { const state = session.pages.get(page); if (state) { state.generation++; state.refs = new Map(); state.raw = null; } }
        for (const [key, candidate] of session.frames) {
          if (candidate === frame || frame === page.mainFrame() && candidate.page() === page) session.frames.delete(key);
        }
      });
      page.once('close', () => { session.tabs.delete(id); if (session.activeTab === id) session.activeTab = [...session.tabs.keys()].at(-1) ?? null; });
    });
    const page = await session.context.newPage();
    if (session.workflow) await page.goto(session.workflow.entry, { waitUntil: 'domcontentloaded', timeout });
    if (session.state !== 'starting') return;
    session.state = 'active';
    log(session, 'active');
    session.deadline = Date.now() + lifetimeMs;
    session.touched = Date.now();
    if (session.mode !== 'pooled') session.browser.once('disconnected', () => { void stop(session, 'disconnected').catch(() => {}); });
    expire(session);
  }

  // Admission : par priorité (avec vieillissement), puis ancienneté. Une demande bloquée par SON plafond n'empêche pas les autres types de
  // démarrer ; une pénurie de mémoire, elle, empêche les demandes moins prioritaires de passer devant.
  function pump() {
    if (closed) return;
    if (settings.cpuBudgetPct > 0) void sampleCpu();
    const waiting = [...sessions.values()].filter(session => session.state === 'queued')
      .sort((a, b) => rankOf(b, now()) - rankOf(a, now()) || a.created - b.created);
    const stale = [...quarantined].filter(item => item.slot === 'host').length;
    let blockedByMemory = false;
    for (const session of waiting) {
      const counts = { contexts: pooledActive, isolated: active, hostRunning: Boolean(host && !host.dead), staleHosts: stale, cpuPct };
      const verdict = blockedByMemory ? { ok: false, reason: 'memory_low', hard: true } : admit(session.mode, counts, settings, readMemory());
      session.waiting = verdict.ok ? null : verdict.reason;
      if (!verdict.ok) { blockedByMemory ||= Boolean(verdict.hard); continue; }
      clearTimeout(session.timer);
      if (session.mode === 'pooled') pooledActive++; else active++;
      session.state = 'starting';
      session.startup = launch(session).catch(() => {
        void stop(session, 'launch_failed').catch(() => {});
      });
    }
    // Place libérable : une session mutualisée inactive depuis assez longtemps cède sa place à une demande en attente.
    const starving = waiting.some(session => session.state === 'queued' && session.mode === 'pooled' && ['contexts_full', 'memory_budget', 'memory_low'].includes(session.waiting));
    if (starving) {
      const idle = [...sessions.values()].filter(item => item.mode === 'pooled' && item.state === 'active' && !item.busy && controller(item) === 'agent' && now() - Math.max(item.touched, item.used ?? 0) >= settings.evictAfterMs)
        .sort((a, b) => a.touched - b.touched)[0];
      if (idle) { log(idle, 'evicted'); void stop(idle, 'evicted', true).catch(() => {}); }
    }
    // Les conditions (mémoire disponible, inactivité) changent sans événement : revérifier tant que des demandes attendent.
    clearTimeout(pumpTimer);
    if (!closed && [...sessions.values()].some(session => session.state === 'queued')) { pumpTimer = setTimeout(pump, 2000); pumpTimer.unref?.(); }
  }

  function request(input) {
    drop(); // retente l'arrêt des Chromium en quarantaine : un créneau bloqué se libère dès que le processus est réellement mort
    if (!input || Object.keys(input).some(key => !['profile', 'workflow', 'priority', 'sensitive'].includes(key)) || !states.has(input.profile)) throw invalid('Profil inconnu.');
    const workflow = Object.hasOwn(input, 'workflow') ? authorizeWorkflow(input.workflow, input.profile) : undefined;
    if (input.priority !== undefined && !Object.hasOwn(PRIORITIES, input.priority)) throw invalid('Priorité inconnue.');
    if (input.sensitive !== undefined && typeof input.sensitive !== 'boolean') throw invalid('Indicateur de sensibilité invalide.');
    if (closed) throw invalid('Moteur arrêté.', 503);
    if ([...sessions.values()].some(session => session.profile === input.profile)) throw invalid('Profil déjà réservé.', 409);
    // Le mode vient du serveur (réglage du propriétaire + sensibilité du service), jamais de l'appelant. Un refus ici ne crée aucune session.
    const { mode, reason: modeReason } = chooseMode({ engineMode: settings.mode, workflow, sensitive: input.sensitive === true });
    const session = { id: randomUUID(), profile: input.profile, mode, modeReason, priority: input.priority ?? 'normal', state: 'queued', workflow, responses: new WeakMap(), tainted: new WeakSet(), budget: { since: 0, operations: 0, frames: 0, bytes: 0, observations: 0 }, created: Date.now(), events: [], paused: false, tabs: new Map(), frames: new Map(), pages: new WeakMap() };
    session.timer = setTimeout(() => { void stop(session, 'queue_expired').catch(() => {}); }, queueMs).unref();
    log(session, 'queued');
    sessions.set(session.id, session);
    pump();
    return { id: session.id, state: session.state };
  }

  const withTimeout = (promise, ms = timeout) => Promise.race([promise, new Promise((_, reject) => setTimeout(reject, ms, invalid('Page trop lente.', 409)).unref())]);
  const scopeOf = session => href => (sessionUrl(session, href) ? 'ici' : 'interdit');
  const sensitiveSelector = 'input[type=password], [data-private], [autocomplete=one-time-code], [autocomplete^=cc-]';
  // Extraction du cadre principal puis des cadres autorisés, avec une numérotation continue des références.
  async function collect(session, page, state) {
    const main = page.mainFrame();
    const grab = (frame, start) => withTimeout(frame.evaluate('(' + extractPage + ')(' + JSON.stringify({ gen: state.generation, start, limits: observeLimits }) + ')'));
    const raw = await grab(main, 0);
    const frames = [];
    let next = raw.count;
    for (const frame of page.frames().filter(child => child !== main && sessionUrl(session, child.url())).slice(0, observeLimits.frames)) {
      const part = await grab(frame, next);
      next = part.count;
      frames.push({ frame, path: new URL(frame.url()).pathname, raw: part });
    }
    return { raw, frames };
  }
  function remember(state, raw, frames) {
    const refs = new Map();
    const add = (control, index, path) => refs.set(control.ref, { index, path, sig: signatureOf(control), sensitive: control.sensitive, disabled: control.disabled, role: control.role, name: control.name });
    raw.controls.forEach(control => add(control, 0, null));
    frames.forEach((part, i) => part.raw.controls.forEach(control => add(control, i + 1, part.path)));
    state.refs = refs;
  }
  // Une référence n'est valable que pour la génération de page qui l'a produite ET pour l'élément qu'elle désignait.
  async function resolveRef(session, page, ref) {
    const state = session.pages.get(page);
    if (!state || ref.split('-')[0] !== 'e' + state.generation) throw invalid('Référence obsolète : la page a changé. Observer de nouveau.', 409);
    const known = state.refs.get(ref);
    if (!known) throw invalid('Référence inconnue : observer la page avant d’agir.', 409);
    const { raw, frames } = await collect(session, page, state);
    const fresh = [...raw.controls.map(control => ({ control, frame: page.mainFrame(), index: 0 })),
      ...frames.flatMap((part, i) => part.raw.controls.map(control => ({ control, frame: part.frame, index: i + 1, path: part.path })))].find(item => item.control.ref === ref);
    if (!fresh || signatureOf(fresh.control) !== known.sig || fresh.index !== known.index || (fresh.path ?? null) !== known.path) throw invalid('Référence obsolète : l’élément a changé. Observer de nouveau.', 409);
    if (fresh.control.sensitive || known.sensitive) throw invalid('Champ sensible : action refusée.', 403);
    if (RISKY.test(fresh.control.name) || RISKY.test(fresh.control.href ?? '')) throw invalid('Action à effet de bord refusée : réservée à un humain.', 403);
    if (fresh.control.disabled) throw invalid('Élément désactivé.', 409);
    return { ...fresh, locator: fresh.frame.locator('[data-ar="' + ref + '"]'), name: known.name };
  }

  async function perform(session, command) {
    const { action, tab } = command;
    if (action === 'tabs') return [...session.tabs].map(([id, page]) => ({ id, url: page.url(), status: session.responses.get(page) }));
    if (action === 'newTab') {
      if (session.tabs.size >= settings.maxTabs) throw invalid('Nombre maximal d’onglets.', 409);
      const page = await session.context.newPage();
      return { id: [...session.tabs].find(([, candidate]) => candidate === page)?.[0] };
    }
    if (action === 'metrics') {
      const cdp = await session.browser.newBrowserCDPSession();
      try {
        const { processInfo } = await cdp.send('SystemInfo.getProcessInfo');
        const pids = [...new Set(processInfo.map(info => info.id))].filter(pid => Number.isSafeInteger(pid) && pid > 0);
        const cpuSeconds = processInfo.reduce((sum, info) => sum + info.cpuTime, 0);
        const at = performance.now();
        const previous = session.sample;
        const byPid = new Map(processInfo.map(info => [info.id, info.cpuTime]));
        // Le cumul brut peut baisser lors d'un changement de renderer. Calculer le delta par processus.
        const delta = previous ? [...byPid].reduce((sum, [pid, seconds]) =>
          sum + Math.max(0, seconds - (previous.byPid.get(pid) ?? 0)), 0) : null;
        session.sample = { at, byPid };
        return session.metric = { cpuSeconds, cpuCores: delta === null ? null : delta * 1000 / (at - previous.at),
          rssBytes: pids.length && !remoteBrowsers.has(session.browser) ? await rssBytes(pids) : null, processes: pids.length, shared: session.mode === 'pooled' };
      } finally { await cdp.detach().catch(() => {}); }
    }

    const page = session.tabs.get(tab);
    if (!page) throw invalid('Onglet inconnu.', 404);
    if (action === 'closeTab') return page.close();
    if (action === 'focus') { session.activeTab = tab; return { ok: true }; }
    if (action === 'navigate') {
      if (!sessionUrl(session, command.url)) throw invalid('Destination hors du parcours autorisé.', 403);
      const response = await page.goto(command.url, { waitUntil: 'domcontentloaded', timeout });
      return { url: page.url(), status: response?.status(), ok: response?.ok() ?? false };
    }
    if (!sessionUrl(session, page.url())) throw invalid('Onglet hors périmètre.', 403);
    const secret = 'input[type=password], [data-private], [autocomplete=one-time-code], [autocomplete^=cc-]';
    if (action === 'fill' || action === 'type') session.tainted.add(page);
    if (action === 'screenshot' || action === 'inspect' || action === 'observe') {
      if (session.tainted.has(page) || (await Promise.all(page.frames().filter(frame => sessionUrl(session, frame.url()))
        .map(frame => frame.locator(secret).count()))).some(Boolean)) throw invalid('Observation suspendue pour cette page.', 403);
    }
    if (action === 'screenshot') {
      if (page.frames().some(frame => !sessionUrl(session, frame.url()))) throw invalid('Aperçu suspendu pour cette page.', 403);
      const image = await page.screenshot({ type: 'jpeg', quality: settings.previewQuality, timeout,
        mask: page.frames().map(frame => frame.locator(secret)), maskColor: '#171724' });
      // Clé d'image : si l'appelant a déjà cette image (« since »), on ne la renvoie pas. La capture, le masquage des champs sensibles
      // et le contrôle de page suspecte ont déjà eu lieu : rien n'est contourné, seul le transfert est évité.
      const key = createHash('sha1').update(image).digest('hex').slice(0, 16);
      if (command.since === key) return { mime: 'image/jpeg', unchanged: true, key };
      return { mime: 'image/jpeg', base64: image.toString('base64'), key };
    }
    const pageState = session.pages.get(page);
    if (action === 'observe') {
      const maxAge = command.page > 1 ? 30_000 : 3_000;
      let cached = pageState.raw;
      if (!cached || cached.generation !== pageState.generation || Date.now() - cached.at > maxAge) {
        const collected = await collect(session, page, pageState);
        remember(pageState, collected.raw, collected.frames);
        cached = pageState.raw = { ...collected, at: Date.now(), generation: pageState.generation };
      }
      const projected = projectObservation(cached.raw, cached.frames, command, { status: session.responses.get(page), generation: 'e' + pageState.generation,
        previousDigest: pageState.lastDigest, scope: scopeOf(session) });
      if (!command.since || !projected.unchanged) pageState.lastDigest = projected.digest;
      return projected;
    }
    if (action === 'wait') {
      const ms = Math.min(5000, command.ms ?? 500);
      if (command.text) {
        const found = await page.mainFrame().getByText(command.text).first().waitFor({ state: 'visible', timeout: ms }).then(() => true, () => false);
        return { found };
      }
      await new Promise(resolve => setTimeout(resolve, ms));
      return { waited: ms };
    }
    if (action === 'back') {
      pageState.raw = null;
      const response = await page.goBack({ waitUntil: 'domcontentloaded', timeout });
      if (!response && !sessionUrl(session, page.url())) return { ok: false, reason: 'no_history' };
      if (!sessionUrl(session, page.url())) { await page.goForward({ waitUntil: 'domcontentloaded', timeout }).catch(() => {}); return { ok: false, reason: 'no_history' }; }
      return { ok: true, url: page.url(), status: session.responses.get(page) };
    }
    if (action === 'activate' || action === 'enter') {
      const hit = await resolveRef(session, page, command.ref);
      pageState.raw = null;
      try {
        if (action === 'enter') {
          if (!['textbox', 'combobox', 'searchbox'].includes(hit.control.role)) throw invalid('Cet élément n’accepte pas de texte.', 409);
          await hit.locator.fill(command.text, { timeout });
          return { ok: true, ref: command.ref, chars: command.text.length, label: hit.name.slice(0, 50) };
        }
        const box = await hit.locator.boundingBox({ timeout });
        await hit.locator.click({ timeout });
        return { ok: true, ref: command.ref, label: hit.name.slice(0, 50), ...(box ? { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) } : {}) };
      } catch (error) {
        if (error.status) throw error;
        throw invalid('Élément non actionnable (masqué, recouvert ou désactivé).', 409);
      }
    }
    if (action === 'pointer') {
      await page.mouse.click(command.x, command.y);
      return { x: command.x, y: command.y };
    }
    if (action === 'type') return page.keyboard.insertText(command.text);
    if (action === 'scroll') {
      pageState.raw = null;
      if (command.to) return page.evaluate(to => window.scrollTo(0, to === 'top' ? 0 : document.documentElement.scrollHeight), command.to);
      return page.mouse.wheel(0, command.delta);
    }

    const main = page.mainFrame();
    const frame = command.frame ? session.frames.get(command.frame) : main;
    if (!frame || frame.page() !== page || frame.isDetached() || !sessionUrl(session, frame.url())) throw invalid('Frame indisponible.', 404);
    if (action === 'inspect') {
      const root = frame.locator('body');
      const [dom, accessibility, targets, metadata] = await Promise.all([
        root.evaluate(body => body.innerText.slice(0, 8000), undefined, { timeout }),
        root.ariaSnapshot({ timeout }),
        root.evaluate(body => Array.from(body.querySelectorAll('[data-testid]')).slice(0, 100)
          .map(element => ({ id: element.dataset.testid.slice(0, 64), tag: element.tagName.toLowerCase() })),
        undefined, { timeout }),
        root.evaluate(body => {
          const doc = body.ownerDocument;
          const meta = name => doc.querySelector('meta[name="' + name + '"]')?.content.slice(0, 400) ?? null;
          return { title: doc.title.slice(0, 240), description: meta('description'), robots: meta('robots'),
            headings: Array.from(doc.querySelectorAll('h1')).slice(0, 8).map(node => node.textContent.slice(0, 240)) };
        }, undefined, { timeout })
      ]);
      for (const [id, candidate] of session.frames) {
        if (candidate.isDetached() || candidate.page() === page) session.frames.delete(id);
      }
      return {
        dom, targets, metadata, accessibility: accessibility.slice(0, 12000),
        frames: page.frames().filter(child => child !== main && sessionUrl(session, child.url())).slice(0, 16).map(child => {
          const id = randomUUID();
          session.frames.set(id, child);
          return { id, url: child.url() };
        })
      };
    }
    const target = frame.getByTestId(command.target);
    if (action === 'click') {
      const box = await target.boundingBox({ timeout });
      await target.click({ timeout });
      return box ? { ok: true, x: box.x + box.width / 2, y: box.y + box.height / 2 } : { ok: true };
    }
    if (action === 'fill') await target.fill(command.text, { timeout });
    return { ok: true };
  }

  async function command(data, lease, owner = false, principal = 'local-engine', check = () => {}) {
    check();
    validate(data);
    const session = sessions.get(data.id);
    if (!session) {
      if (data.action === 'status') {
        const result = [...completed.values()].find(record => record.id === data.id);
        if (result) return { state: result.state };
      }
      throw invalid('Session inconnue ou terminée.', 404);
    }
    if (data.action === 'status') return { state: session.state, profile: session.profile };
    if (data.action === 'stop') {
      if (!owner && controller(session) !== 'agent') throw invalid('L’agent est suspendu.', 409);
      return stop(session, 'stopped');
    }
    if (session.state !== 'active') throw invalid('Session indisponible.', 409);
    if (session.busy && data.action !== 'release') {
      // Un relevé ou un aperçu en cours ne doit pas faire échouer une action légitime.
      // Un seul appel attend. Après l'observation, tous les droits sont vérifiés de nouveau.
      if (!session.observation || session.waiting || readActions.has(data.action)) throw invalid('Session indisponible.', 409);
      session.waiting = true;
      try { await session.observation.catch(() => {}); } finally { session.waiting = false; }
      return command(data, lease, owner, principal, check);
    }
    const mode = controller(session);
    if (data.action === 'pause' || data.action === 'resume' || data.action === 'take' || data.action === 'release') {
      if (!owner) throw invalid('Action réservée au propriétaire.', 403);
      if (mode === 'manual' && (lease !== session.owner.token || session.owner.principal !== principal)) throw invalid('Une autre vue détient le contrôle.', 409);
      if (data.action === 'take') {
        session.owner = { token: randomUUID(), principal, until: Date.now() + 60_000 };
        session.paused = true;
        session.touched = Date.now();
        expire(session);
        log(session, 'take', 'owner');
        return { lease: session.owner.token };
      }
      session.owner = null;
      session.paused = data.action !== 'resume';
      log(session, data.action, 'owner');
      return { control: controller(session) };
    }
    if (!owner && mode !== 'agent') throw invalid('L’agent est suspendu.', 409);
    const observation = readActions.has(data.action);
    const manual = owner && !observation && mode === 'manual' && lease === session.owner.token && session.owner.principal === principal;
    if (!observation && !manual && (lease !== undefined || mode !== 'agent' || ['pointer', 'type'].includes(data.action))) {
      throw invalid('La commande ne détient pas le contrôle.', 409);
    }
    const at = now();
    if (at - session.budget.since >= 60_000) session.budget = { since: at, operations: 0, frames: 0, bytes: 0, observations: 0 };
    if (data.action === 'screenshot') {
      if (session.budget.frames >= rate.frames || session.budget.bytes >= rate.bytes) throw invalid('Budget d’aperçu atteint.', 429);
      session.budget.frames++;
    } else if (observation) {
      if (session.budget.observations >= rate.observations) throw invalid('Budget d’observations atteint.', 429);
      session.budget.observations++;
    } else {
      if (session.budget.operations >= rate.operations) throw invalid('Budget d’actions atteint.', 429);
      session.budget.operations++;
    }
    if (manual) session.owner.until = Date.now() + 60_000;
    session.actor = manual ? principal : null;
    session.busy = true;
    expire(session);
    try {
      const execution = perform(session, data);
      if (observation) session.observation = execution;
      const result = await execution;
      check();
      if (result?.base64) {
        session.budget.bytes += Buffer.byteLength(result.base64);
        if (session.budget.bytes > rate.bytes) throw invalid('Budget d’aperçu atteint.', 429);
      }
      if (!observation) {
        const detail = Number.isFinite(result?.x) ? { tab: data.tab, x: result.x, y: result.y } : {};
        log(session, data.action, manual ? 'owner' : 'agent', { ...detail, status: result?.status, ...(result?.label ? { label: result.label } : {}), ...(result?.chars !== undefined ? { chars: result.chars } : {}) });
      } else if (data.action === 'observe' && !manual) {
        log(session, 'observe', 'agent', { tab: data.tab, ...(result?.unchanged ? { unchanged: true } : {}) });
      } else if (data.action === 'focus' && !manual) log(session, 'focus', 'agent', { tab: data.tab });
      return result ?? { ok: true };
    } catch (error) {
      if (error.status) throw error;
      throw invalid('Action Chromium interrompue ou expirée.', 409);
    } finally {
      session.observation = null;
      session.actor = null;
      session.busy = false;
      if (!observation) session.touched = Date.now();
      session.used = now(); // toute commande (lecture comprise) est une activité : seule l'éviction s'en sert, l'échéance d'inactivité reste inchangée
      if (session.state === 'active') expire(session);
    }
  }

  // Comptes du propriétaire : processus séparé et sans ticket, capture, DOM ou outils agent.
  async function verifyPrivate({ origin, cookies, signal }) {
    drop();
    if (closed || active >= settings.maxIsolated || active + (host?.sessions.size ?? 0) >= settings.maxSessions) throw invalid('Aucun créneau navigateur disponible.', 503);
    if (!['https://accounts.archipel.test', 'https://analytics.archipel.test'].includes(origin)) throw invalid('Domaine privé interdit.', 403);
    if (process.env.DEBUG || process.env.PWDEBUG || process.env.DEBUG_FILE) throw invalid('Diagnostic Playwright incompatible avec une session privée.', 409);
    signal.throwIfAborted();
    active++;
    const lifetime = new AbortController();
    const combined = AbortSignal.any([signal, lifetime.signal, AbortSignal.timeout(20_000)]);
    let server, kill;
    const abort = () => { if (server) { kill ??= server.kill(); void kill.catch(() => {}); } };
    combined.addEventListener('abort', abort);
    const runPrivate = async () => {
      try {
        server = await launchObserved('isolated');
        combined.throwIfAborted();
        const browser = server.browser;
        const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: 'block' });
        await context.addCookies(cookies.map(cookie => ({ ...cookie, url: origin, secure: true, sameSite: 'Strict' })));
        await context.routeWebSocket('**/*', socket => socket.close());
        const url = origin + '/dashboard';
        const expected = cookies.find(cookie => cookie.name === '__Host-archipel-demo')?.value;
        await context.route('**/*', async route => {
          const request = route.request();
          if (request.url() !== url || request.method() !== 'GET') return route.abort('blockedbyclient');
          const header = await request.headerValue('cookie');
          const ok = expected && header?.split('; ').includes('__Host-archipel-demo=' + expected);
          await route.fulfill({ status: ok ? 200 : 401, body: ok ? 'Compte fictif ouvert' : 'Connexion fictive requise',
            contentType: 'text/plain; charset=utf-8', headers: { 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'" } });
        });
        const page = await context.newPage();
        const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
        combined.throwIfAborted();
        return response?.status() === 200;
      } finally {
        combined.removeEventListener('abort', abort);
        if (server) await (kill ?? server.kill());
        active--;
        pump();
      }
    };
    const done = runPrivate();
    const record = { lifetime, done };
    privateRuns.add(record);
    try { return await done; } finally { privateRuns.delete(record); }
  }

  async function resetProfile(profile) {
    states.set(profile, undefined);
    const session = [...sessions.values()].find(item => item.profile === profile);
    if (session) await stop(session, 'stopped');
  }

  function revokePrincipal(principal) {
    for (const session of sessions.values()) {
      if (session.owner?.principal !== principal) continue;
      session.owner = null;
      session.paused = true;
      if (session.actor === principal) void stop(session, 'stopped').catch(() => {});
    }
  }

  function authorizeAgent(binding) {
    const session = sessions.get(binding?.id);
    if (!session?.workflow || session.profile !== binding.profile || session.workflow.id !== binding.workflow ||
        !binding.missionId || !binding.runId || !authorizeRun(binding)) throw invalid('Run navigateur non approuvé.', 403);
    for (const [hash, grant] of agentGrants) if (grant.until <= now()) agentGrants.delete(hash);
    if (agentGrants.size >= 24) throw invalid('Nombre maximal de runs navigateur.', 429);
    const token = randomBytes(32).toString('base64url');
    agentGrants.set(agentHash(token), { ...binding, until: now() + Math.min(binding.ttlMs ?? 60_000, 20 * 60_000) });
    return token;
  }

  async function agentCommand(token, data) {
    const hash = typeof token === 'string' && token.length === 43 ? agentHash(token) : null;
    const grant = agentGrants.get(hash);
    const check = () => {
      if (!grant || closed || agentGrants.get(hash) !== grant || grant.until <= now() || grant.id !== data?.id || !authorizeRun(grant)) throw invalid('Run navigateur non approuvé.', 403);
    };
    check();
    validate(data);
    if (!agentActions.includes(data.action)) throw invalid('Commande refusée pour un agent.', 403);
    if (data.action === 'inspect') {
      // La projection commune ne transporte aucun texte fourni par une page.
      const session = sessions.get(grant.id), page = session?.tabs.get(data.tab);
      if (!page || controller(session) !== 'agent' || !sessionUrl(session, page.url()) || session.tainted.has(page) || data.frame) {
        throw invalid('Observation indisponible pour cet agent.', 403);
      }
      return { service: grant.workflow, status: session.responses.get(page) ?? null,
        source: sessionUrl(session, page.url()).origin + sessionUrl(session, page.url()).pathname };
    }
    return command(data, undefined, false, 'agent-run', check);
  }

  const setRunAuthority = fn => { authorizeRun = fn; };
  const revokeAgentGrants = id => { for (const [hash, grant] of agentGrants) if (grant.id === id) agentGrants.delete(hash); };
  function annotate(id, info) { const session = sessions.get(id); if (session) session.agent = info ? { ...info } : null; }
  const drop = () => { for (const item of [...quarantined]) { void item.kill().then(() => { if (quarantined.delete(item)) { if (item.slot !== 'host') active--; pump(); } }, () => {}); } };

  // Réglages du propriétaire. Une baisse de plafond n'interrompt aucune session : elle ne s'applique qu'aux admissions suivantes.
  function configure(input) {
    Object.assign(settings, normalizeSettings(input, settings, hardMax));
    for (const session of sessions.values()) if (session.state === 'active') expire(session);
    pump();
    return engineState().settings;
  }

  async function sampleCpu() {
    if (cpuSampling) return;
    cpuSampling = true;
    try {
      const total = (await resources({ cpuOnly: true })).reduce((sum, entry) => sum + (entry.cpuSeconds ?? 0), 0), at = performance.now();
      if (cpuLast && at - cpuLast.at >= 1000) cpuPct = Math.max(0, (total - cpuLast.seconds) / ((at - cpuLast.at) / 1000) * 100);
      cpuLast = { at, seconds: total };
    } catch { /* mesure indisponible : le budget CPU ne bloque pas sur une valeur inconnue */ } finally { cpuSampling = false; }
  }

  // Mesure réelle (propriétaire, jamais exposée aux agents) : un relevé par Chromium vivant, partagé ou indépendant.
  // La mémoire d'un Chromium partagé est comptée UNE fois, pas une fois par session.
  async function resources({ cpuOnly = false } = {}) {
    const targets = [];
    if (host && !host.dead && host.server) targets.push({ kind: 'shared', browser: host.server.browser, sessions: host.sessions.size });
    for (const session of sessions.values()) if (session.mode !== 'pooled' && session.state === 'active' && session.browser) targets.push({ kind: 'isolated', browser: session.browser, sessions: 1 });
    const out = [];
    for (const target of targets) {
      let cdp;
      try {
        cdp = await target.browser.newBrowserCDPSession();
        const { processInfo } = await cdp.send('SystemInfo.getProcessInfo');
        const pids = [...new Set(processInfo.map(info => info.id))].filter(pid => Number.isSafeInteger(pid) && pid > 0);
        out.push({ kind: target.kind, sessions: target.sessions, processes: pids.length, pids, cpuSeconds: processInfo.reduce((sum, info) => sum + info.cpuTime, 0), rssBytes: !cpuOnly && pids.length && !remoteBrowsers.has(target.browser) ? await rssBytes(pids) : null });
      } catch { out.push({ kind: target.kind, sessions: target.sessions, error: true }); } finally { await cdp?.detach().catch(() => {}); }
    }
    return out;
  }

  return { annotate, setRunAuthority, revokeAgentGrants, profiles: () => [...states.keys()], overview, request, verifyPrivate, resetProfile, revokePrincipal,
    authorizeAgent, agentCommand, command: data => command(data), configure, resources, settings: () => engineState().settings,
    ownerCommand: (data, lease, principal, check) => command(data, lease, true, principal, check), async close() {
    closed = true;
    clearTimeout(pumpTimer);
    drop();
    for (const { lifetime } of privateRuns) lifetime.abort();
    agentGrants.clear();
    const stopped = await Promise.allSettled([...sessions.values()].map(session => stop(session, 'stopped')));
    await Promise.allSettled([...privateRuns].map(item => item.done));
    const remaining = host && !host.dead ? await killHost(host) : null;
    if (stopped.some(result => result.status === 'rejected') || remaining || active !== 0 || pooledActive !== 0) throw invalid('Arrêt global non confirmé.', 503);
  } };
}

