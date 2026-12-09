import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createCloudAuth } from './cloud-auth.js';

const deny = (status, message) => Object.assign(new Error(message), { status });
const keyOf = value => createHash('sha256').update(value).digest('hex');
const read = new Set(['status', 'tabs', 'screenshot', 'metrics']);
const control = new Set(['take', 'release', 'pause', 'resume', 'navigate', 'newTab', 'closeTab', 'pointer', 'type', 'click', 'fill', 'scroll']);
const rights = new Set(['view', 'control', 'stop']);

export function createBrowserAccess({ passwordHash, origin, engine, now = Date.now, sessionTtlMs, onHalt = null, egress = () => null }) {
  const grants = new Map(), hashes = new Map(), ownerWatches = new Map();
  function endOwner(id) {
    const current = ownerWatches.get(id);
    ownerWatches.delete(id);
    if (current) { clearTimeout(current.timer); current.controller.abort(); }
    engine.revokePrincipal(id);
  }

  const auth = createCloudAuth({
    passwordHash, origin, now, sessionTtlMs, pathPrefix: '/api/browser/auth',
    sessionCookie: 'archipel_browser_owner', onSessionEnd: id => endOwner('owner:' + id)
  });

  function owner(req) {
    const credential = auth.principal(req);
    const id = 'owner:' + credential.id;
    let watch = ownerWatches.get(id);
    if (!watch) {
      watch = { controller: new AbortController() };
      ownerWatches.set(id, watch);
    }
    clearTimeout(watch.timer);
    watch.timer = setTimeout(() => endOwner(id), Math.max(0, Math.min(credential.expires - now(), 30 * 60_000))).unref();
    return { id, owner: true, signal: watch.controller.signal, check: () => {
      if (watch.controller.signal.aborted) throw deny(401, 'Connexion terminée.');
      auth.principal(req);
    } };
  }

  function revoke(id) {
    const grant = grants.get(id);
    if (!grant) return;
    clearTimeout(grant.timer);
    grants.delete(id);
    hashes.delete(grant.hash);
    grant.controller.abort();
    engine.revokePrincipal(id);
  }

  function identify(req) {
    auth.checkRequest(req);
    const token = req.headers['x-archipel-browser-access'];
    if (token === undefined) return owner(req);
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw deny(401, 'Autorisation requise.');
    const id = hashes.get(keyOf(token)), grant = grants.get(id);
    const check = () => {
      if (!grant || grant.controller.signal.aborted || now() >= grant.until) {
        revoke(id);
        throw deny(401, 'Autorisation expirée ou retirée.');
      }
    };
    check();
    return { id, owner: false, grant, signal: grant.controller.signal, check };
  }

  function egressView() { try { const s = egress(); return s ? { ...s, journal: Array.isArray(s.journal) ? s.journal.slice(-12) : [] } : null; } catch { return null; } }

  function dispatch(actor, route, data) {
    actor.check();
    if (route === 'overview') {
      const current = engine.overview();
      // État de la sortie réseau (proxy, porte de sécurité, refus, trafic) : RÉSERVÉ au propriétaire. Jamais de jeton, d'adresse IP de destination ni d'en-tête ; un spectateur n'en reçoit rien.
      if (actor.owner) return { ...current, egress: egressView(), access: { owner: true }, grants: [...grants.values()]
        .map(({ id, session, permissions, until }) => ({ id, session, permissions, until })) };
      const sessions = current.sessions.filter(session => session.id === actor.grant.session).map(session =>
        actor.grant.permissions.includes('view') ? { ...session, agent: null } : { id: session.id, profile: session.profile, state: session.state, tabs: [] });
      return { profiles: sessions.map(item => item.profile), sessions, history: [],
        access: { owner: false, permissions: actor.grant.permissions } };
    }
    if (route === 'command') {
      if (!actor.owner) {
        const grant = actor.grant, action = data?.action;
        if (data?.id !== grant.session ||
            !(read.has(action) && grant.permissions.includes('view') ||
              control.has(action) && grant.permissions.includes('control') ||
              action === 'stop' && grant.permissions.includes('stop'))) throw deny(403, 'Action ou session non autorisée.');
        // Dans un Chromium partagé, « metrics » mesure TOUT le navigateur (CPU, mémoire, processus des autres agents) : propriétaire seulement.
        if (action === 'metrics' && engine.overview().sessions.find(item => item.id === grant.session)?.mode === 'pooled') throw deny(403, 'Mesure réservée au propriétaire pour une session partagée.');
      }
      return engine.ownerCommand(data, actor.lease, actor.id, actor.check);
    }
    if (route === 'frame') {
      // Aperçu binaire : mêmes droits que « screenshot » (propriétaire, ou spectateur avec « view » sur CETTE session), même masquage et même budget.
      // Seuls id, onglet et clé d'image sont transmis au moteur ; rien d'autre ne passe.
      if (!data || typeof data !== 'object' || (!actor.owner && (data.id !== actor.grant.session || !actor.grant.permissions.includes('view')))) throw deny(403, 'Action ou session non autorisée.');
      const request = { id: data.id, action: 'screenshot', tab: data.tab, ...(data.since === undefined ? {} : { since: data.since }) };
      return engine.ownerCommand(request, actor.lease, actor.id, actor.check).then(shot => ({ frame: shot.unchanged ? null : Buffer.from(shot.base64, 'base64'), key: shot.key, mime: shot.mime }));
    }
    if (!actor.owner) throw deny(403, 'Action réservée au propriétaire.');
    if (route === 'settings') return engine.configure(data);
    // Totaux par Chromium vivant (jamais d'identifiant de processus) : un Chromium partagé n'est compté qu'une fois.
    if (route === 'resources') return engine.resources().then(list => list.map(({ pids, ...entry }) => entry));
    if (route === 'profiles') return engine.profiles();
    if (route === 'session') return engine.request(data);
    if (route === 'halt') {
      for (const id of grants.keys()) revoke(id);
      // Arrêt global : les agents Archipel (processus Claude, serveurs MCP, baux) sont d'abord arrêtés, puis le moteur est fermé.
      return Promise.resolve(onHalt?.()).catch(() => {}).then(() => engine.close()).then(() => ({ halted: true }));
    }
    if (route === 'revoke') {
      revoke(data?.id);
      return { revoked: true };
    }
    if (route === 'grant') {
      const permissions = data?.permissions;
      if (!Array.isArray(permissions) || !permissions.length || permissions.length > rights.size ||
          permissions.some(right => !rights.has(right)) || new Set(permissions).size !== permissions.length ||
          !Number.isInteger(data.seconds) || data.seconds < 1 || data.seconds > 3600) throw deny(400, 'Autorisation invalide.');
      if (!engine.overview().sessions.some(item => item.id === data.session)) throw deny(404, 'Session inconnue.');
      if (grants.size >= 24) throw deny(429, 'Nombre maximal d’autorisations.');
      const id = randomUUID(), token = randomBytes(32).toString('base64url'), hash = keyOf(token);
      const until = now() + data.seconds * 1000;
      const timer = setTimeout(() => revoke(id), data.seconds * 1000).unref();
      grants.set(id, { id, hash, session: data.session, permissions: [...permissions], until, timer, controller: new AbortController() });
      hashes.set(hash, id);
      return { id, token, until };
    }
    throw deny(404, 'Introuvable.');
  }

  return { auth, identify, dispatch,
    close() {
      for (const id of grants.keys()) revoke(id);
      for (const id of ownerWatches.keys()) endOwner(id);
    }
  };
}
