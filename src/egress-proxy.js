// Phase 14.2 — proxy de sortie HTTPS (méthode CONNECT, port 443) qui applique réellement les décisions de src/egress-policy.js.
// Principes : refus par défaut ; l'identité est PROUVÉE par un jeton émis par le proxy (jamais déclarée par le client) ; la connexion se fait uniquement vers l'adresse IP
// validée et épinglée, revérifiée au moment de l'usage ; aucun déchiffrement TLS (le proxy ne voit ni méthode, ni chemin, ni type de ressource : voir docs/RAPPORT-PHASE-14-2.md) ;
// aucun en-tête du client n'est transmis à la destination ; l'arrêt d'urgence coupe tout, révoque tout et ne restaure rien.
// Ce module ne lit AUCUNE variable d'environnement et n'a AUCUN mode de test : le seul point d'injection du transport (`dial`) intervient APRÈS la décision et ne peut pas la contourner.
import http from 'node:http';
import net from 'node:net';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { classifyAddress, REASONS } from './egress-policy.js';

export const LIMITS = Object.freeze({
  maxActive: 32,            // tunnels simultanés, tous jetons confondus
  maxPending: 16,           // connexions acceptées mais pas encore authentifiées / décidées
  grantActive: 6,           // tunnels simultanés par autorisation
  grantConnections: 300,    // connexions ouvertes au total par autorisation
  grantBytes: 32 * 1024 * 1024, // octets (montants + descendants) par autorisation
  tunnelMs: 120_000,        // durée maximale d'un tunnel
  idleMs: 30_000,           // inactivité maximale d'un tunnel
  halfCloseMs: 1_000,       // délai accordé à l'autre côté après la fin d'un côté du tunnel
  handshakeMs: 5_000,       // délai pour envoyer une requête CONNECT complète (connexions incomplètes)
  dialMs: 5_000,            // délai pour établir la connexion vers la destination
  grantTtlMs: 10 * 60_000, maxGrantTtlMs: 30 * 60_000,
  headerBytes: 8192, journal: 300
});

// Les valeurs de LIMITS sont les MAXIMA du moteur : un profil (ex. VPS 4 Go / 2 vCPU) ne peut que les resserrer. Une valeur absente, non numérique, nulle, négative ou plus grande que le maximum
// est ramenée au maximum du moteur (jamais au-dessus) ; aucun réglage ne peut donc affaiblir un plafond.
export function clampLimits(requested = {}) {
  const out = { ...LIMITS };
  for (const key of Object.keys(LIMITS)) {
    const wanted = requested?.[key];
    if (Number.isFinite(wanted) && wanted > 0 && wanted < LIMITS[key]) out[key] = Math.floor(wanted) || LIMITS[key];
  }
  if (out.grantTtlMs > out.maxGrantTtlMs) out.grantTtlMs = out.maxGrantTtlMs;
  return out;
}

const ID = /^[A-Za-z0-9_.:-]{1,64}$/;
const GRANT_ID = /^[0-9a-f]{18}$/;
const sha = (text) => createHash('sha256').update(text).digest();
const DUMMY = sha('archipel-egress-dummy'); // comparaison à durée constante même pour un identifiant inconnu
const noLookup = (_host, _options, callback) => callback(Object.assign(new Error('Résolution implicite interdite dans le proxy de sortie.'), { code: 'ENODNSALLOWED' }));
const text = (value) => String(value ?? '').slice(0, 120);

// Transport de production : connexion TCP vers l'adresse validée, rien d'autre. Aucun DNS (le nom n'est jamais transmis), aucune autre destination.
export function dialPinned({ address, family, port }) {
  return new Promise((resolve, reject) => {
    const upstream = net.connect({ host: address, port, family, lookup: noLookup });
    upstream.once('connect', () => { upstream.removeListener('error', reject); resolve(upstream); });
    upstream.once('error', reject);
  });
}

export function createEgressProxy({ policy, gate = null, resolver = null, registrar = null, onStop = null, ipv6 = false, limits = {}, dial = dialPinned, now = Date.now } = {}) {
  if (!policy || typeof policy.decideAuthority !== 'function') throw new TypeError('Le proxy de sortie exige une politique de sortie (src/egress-policy.js).');
  const cap = clampLimits(limits);
  // Porte fermée tant qu'elle n'est pas fournie : un proxy sans porte ne laisse rien passer.
  let gateFn = gate;
  const gateState = () => { try { const g = gateFn ? gateFn() : null; return g?.open === true ? { open: true, reasons: [] } : { open: false, reasons: Array.isArray(g?.reasons) && g.reasons.length ? g.reasons.slice(0, 12) : ['gate_not_configured'] }; } catch { return { open: false, reasons: ['gate_error'] }; } };

  let state = 'closed';       // fermé au départ : seule open()/resume() l'ouvre (jamais restauré tout seul, y compris après un redémarrage du Studio)
  let epoch = 1;              // incrémenté par chaque arrêt : toute connexion née avant ne peut plus s'établir
  let halted = false, haltedAt = null, haltReason = null, registered = false, server = null, sweep = null;
  const grants = new Map();   // id → autorisation
  const pending = new Set();  // connexions en cours de décision ou de connexion sortante
  const tunnels = new Set();
  const handshake = new WeakMap();
  let unauthenticated = 0;
  const totals = { allowed: 0, denied: 0, bytesUp: 0, bytesDown: 0 };
  const deniedBy = Object.create(null), closedBy = Object.create(null);
  const log = [];

  // Le journal ne contient jamais de texte fourni par le client : seul un nom d'hôte de forme sûre (déjà normalisé par la politique) est conservé, jamais jeton, adresse IP ni en-tête.
  const safeHost = (h) => (typeof h === 'string' && /^[a-z0-9.-]{1,253}$/.test(h) ? h : null);
  const record = (entry) => { if ('host' in entry) entry = { ...entry, host: safeHost(entry.host) }; log.push({ t: now(), ...entry }); if (log.length > cap.journal) log.splice(0, log.length - cap.journal); };
  const bump = (map, key) => { map[key] = (map[key] ?? 0) + 1; };

  // ---- autorisations -------------------------------------------------------------------------------------------------------------------------------------
  // L'identité d'un client n'est jamais ce qu'il déclare : elle se déduit du jeton, émis ici, lié à (agent, mission, exécution, session) et révocable.
  function grant({ agent, missionId, runId, sessionId, ttlMs = cap.grantTtlMs, hosts = null, maxBytes = cap.grantBytes } = {}) {
    for (const [name, value] of Object.entries({ agent, missionId, runId, sessionId })) if (typeof value !== 'string' || !ID.test(value)) throw new TypeError(`Autorisation refusée : « ${name} » invalide.`);
    if (state !== 'open') throw new Error('Autorisation refusée : la sortie réseau est fermée.');
    if (!server) throw new Error('Autorisation refusée : le proxy de sortie n’est pas démarré.');
    const g0 = gateState(); if (!g0.open) throw new Error(`Autorisation refusée : porte de sécurité fermée (${g0.reasons.join(', ')}).`);
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new TypeError('Autorisation refusée : durée invalide.');
    let subset = null;
    if (hosts !== null) {
      if (!Array.isArray(hosts) || hosts.length === 0) throw new TypeError('Autorisation refusée : liste d\'hôtes invalide.');
      const allowed = new Set(policy.allowlist());
      for (const h of hosts) if (!allowed.has(h)) throw new TypeError(`Autorisation refusée : « ${text(h)} » n'est pas dans la liste blanche du propriétaire.`);
      subset = new Set(hosts);
    }
    const id = randomBytes(9).toString('hex'), token = randomBytes(32).toString('base64url');
    const expiresAt = now() + Math.min(ttlMs, cap.maxGrantTtlMs);
    grants.set(id, { id, hash: sha(token), agent, missionId, runId, sessionId, policySession: `${agent}|${missionId}|${runId}|${sessionId}|${id}`, // propre à CETTE autorisation : aucune épingle ne passe d'une autorisation à une autre, même pour la même exécution
       epoch, expiresAt, revoked: false, hosts: subset, maxBytes: Math.min(Number(maxBytes) || cap.grantBytes, cap.grantBytes), bytes: 0, connections: 0, active: 0 });
    return { id, username: id, password: token, expiresAt };
  }
  const usable = (g) => !g.revoked && g.epoch === epoch && g.expiresAt > now();
  function authenticate(header) {
    const m = /^Basic ([A-Za-z0-9+/=]{4,400})$/.exec(typeof header === 'string' ? header : '');
    let id = '', secret = '';
    if (m) { const raw = Buffer.from(m[1], 'base64').toString('utf8'), i = raw.indexOf(':'); if (i > 0) { id = raw.slice(0, i); secret = raw.slice(i + 1); } }
    const g = GRANT_ID.test(id) ? grants.get(id) : undefined;
    const same = timingSafeEqual(sha(secret), g ? g.hash : DUMMY);
    return g && same && usable(g) ? g : null;
  }
  // Une autorisation retirée emporte ses épingles DNS : rien de ce qu'elle avait validé ne survit.
  const forget = (g) => { grants.delete(g.id); try { policy.endSession?.(g.policySession); } catch { /* sans conséquence */ } };
  function revokeWhere(match, reason) {
    let n = 0;
    for (const g of grants.values()) if (!g.revoked && match(g)) { g.revoked = true; n += 1; }
    for (const t of [...tunnels]) if (t.grant.revoked) closeTunnel(t, reason);
    for (const c of pending) if (c.grant?.revoked) { c.aborted = true; c.abort?.(); }
    for (const g of [...grants.values()]) if (g.revoked && g.active === 0) forget(g);
    return n;
  }
  const revoke = (id) => revokeWhere((g) => g.id === id, 'revoked');
  const revokeRun = (runId) => revokeWhere((g) => g.runId === runId, 'revoked');
  const revokeSession = (sessionId) => revokeWhere((g) => g.sessionId === sessionId, 'revoked');
  const revokeAll = () => revokeWhere(() => true, 'revoked');

  // ---- tunnel ---------------------------------------------------------------------------------------------------------------------------------------------
  // Coupure décidée pour la SÉCURITÉ (arrêt d'urgence, révocation, porte fermée, autorisation expirée) : ABORTIVE (RST). Un simple close() laisse le noyau VIDER ses files d'envoi après l'arrêt
  // (laboratoire L3, E16 : ~12 Mio encore livrés pendant 12 s) ; le RST les jette. Les fins normales (pair fermé, plafond d'octets, inactivité) restent gracieuses.
  const ABORTIVE = new Set(['emergency_stop', 'revoked', 'gate_closed', 'expired']);
  const abortSocket = (s) => { try { if (!s.destroyed && typeof s.resetAndDestroy === 'function') s.resetAndDestroy(); else s.destroy(); } catch { try { s.destroy(); } catch { /* déjà détruit */ } } };
  function closeTunnel(t, reason) {
    if (t.closed) return;
    t.closed = true; tunnels.delete(t); t.grant.active -= 1;
    clearTimeout(t.timer);
    if (ABORTIVE.has(reason)) { abortSocket(t.client); abortSocket(t.upstream); } else { t.client.destroy(); t.upstream.destroy(); }
    bump(closedBy, reason);
    record({ outcome: 'closed', reason, grant: t.grant.id, host: t.host, port: t.port, up: t.up, down: t.down, ms: now() - t.started });
    if (t.grant.revoked && t.grant.active === 0) forget(t.grant);
  }
  // Retransmission manuelle (et non pipe) pour que le plafond d'octets soit EXACT : jamais un octet au-delà.
  function forward(t, from, to, dir) {
    from.on('data', (chunk) => {
      if (t.closed) return;
      let piece = chunk;
      const room = t.grant.maxBytes - t.grant.bytes;
      if (piece.length > room) piece = piece.subarray(0, Math.max(0, room));
      if (piece.length) {
        t.grant.bytes += piece.length; totals[dir === 'up' ? 'bytesUp' : 'bytesDown'] += piece.length; t[dir] += piece.length;
        if (!to.write(piece)) { from.pause(); to.once('drain', () => from.resume()); }
      }
      if (piece.length < chunk.length || t.grant.bytes >= t.grant.maxBytes) closeTunnel(t, 'byte_cap');
    });
    // Demi-fermeture (les sockets du serveur HTTP gardent « allowHalfOpen ») : la fin d'un côté est transmise à l'autre, puis le tunnel est forcé de se fermer après un court délai ;
    // sans cela un pair qui coupe sans réponse laisserait le tunnel et son compteur ouverts jusqu'à la limite de durée.
    from.once('end', () => { if (t.closed) return; try { to.end(); } catch { /* déjà fermé */ } const timer = setTimeout(() => closeTunnel(t, 'peer_closed'), cap.halfCloseMs); timer.unref?.(); });
    from.once('close', () => closeTunnel(t, t.closed ? 'closed' : 'peer_closed'));
    from.once('error', () => closeTunnel(t, 'error'));
  }

  const live = (c) => state === 'open' && epoch === c.epoch && !c.aborted && usable(c.grant) && gateState().open;
  const refuse = (socket, status, label, reason, extra = {}) => {
    totals.denied += 1; bump(deniedBy, reason);
    record({ outcome: 'denied', reason, ...extra });
    if (!socket.destroyed) socket.end(`HTTP/1.1 ${status} ${label}\r\nConnection: close\r\nContent-Length: 0\r\nX-Archipel-Egress-Reason: ${reason}\r\n${status === 407 ? 'Proxy-Authenticate: Basic realm="archipel-egress"\r\n' : ''}\r\n`);
  };

  async function onConnect(req, client, head) {
    clearTimeout(handshake.get(client)); if (handshake.delete(client)) unauthenticated -= 1;
    client.on('error', () => {}); client.setNoDelay(true);
    if (state !== 'open') return refuse(client, 503, 'Service Unavailable', REASONS.egress_closed);
    const g0 = gateState();
    if (!g0.open) return refuse(client, 503, 'Service Unavailable', REASONS.egress_closed);
    const g = authenticate(req.headers['proxy-authorization']);
    if (!g) return refuse(client, 407, 'Proxy Authentication Required', 'proxy_auth_required');
    if (tunnels.size + pending.size >= cap.maxActive || g.active >= cap.grantActive || g.connections >= cap.grantConnections || g.bytes >= g.maxBytes) return refuse(client, 429, 'Too Many Requests', 'limit_exceeded', { grant: g.id });
    g.connections += 1; g.active += 1;
    const c = { grant: g, client, epoch, aborted: false, abort: null };
    const aborted = new Promise((resolve) => { c.abort = () => resolve(null); });
    pending.add(c);
    // Un client parti n'occupe ni résolution ni connexion sortante. Les sockets gardent la demi-ouverture : un raccrochage se voit d'abord par « end » (jamais « close » tant qu'on n'a pas répondu).
    const gone = () => { c.aborted = true; c.abort?.(); };
    client.once('close', gone); client.once('end', gone);
    let upstream = null, release = true;
    try {
      // 1. décision : liste blanche, syntaxe, résolution, adresses publiques (une seule résolution, épinglée par la session de l'autorisation)
      const decision = await Promise.race([policy.decideAuthority(req.url, { session: g.policySession }), aborted]);
      if (!decision || !live(c)) return refuse(client, 503, 'Service Unavailable', REASONS.egress_closed, { grant: g.id });
      if (!decision.allow) return refuse(client, 403, 'Forbidden', decision.reason, { grant: g.id, host: decision.host, port: decision.port });
      if (g.hosts && !g.hosts.has(decision.host)) return refuse(client, 403, 'Forbidden', 'not_granted', { grant: g.id, host: decision.host, port: decision.port });
      // 2. revérification sur l'adresse QUI VA SERVIR à la connexion (jamais celle d'une vérification antérieure)
      const verdict = classifyAddress(decision.address);
      if (!verdict.public || verdict.family !== decision.family || decision.port !== 443) return refuse(client, 403, 'Forbidden', REASONS.resolved_non_public, { grant: g.id, host: decision.host, port: decision.port });
      if (decision.family === 6 && !ipv6) return refuse(client, 403, 'Forbidden', REASONS.ipv6_disabled, { grant: g.id, host: decision.host, port: decision.port });
      // 3. connexion vers l'adresse épinglée, bornée dans le temps et annulable ; une connexion qui s'établit trop tard est détruite
      const dialing = Promise.resolve().then(() => dial({ address: decision.address, family: decision.family, port: 443 }));
      let timer;
      const late = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), cap.dialMs); });
      const outcome = await Promise.race([dialing.then((s) => ({ s }), (error) => ({ error })), late, aborted.then(() => 'aborted')]);
      clearTimeout(timer);
      if (outcome === 'timeout' || outcome === 'aborted') { dialing.then((s) => s?.destroy?.(), () => {}); return refuse(client, outcome === 'timeout' ? 504 : 503, outcome === 'timeout' ? 'Gateway Timeout' : 'Service Unavailable', outcome === 'timeout' ? 'dial_timeout' : REASONS.egress_closed, { grant: g.id, host: decision.host, port: 443 }); }
      if (outcome.error) return refuse(client, 502, 'Bad Gateway', 'dial_failed', { grant: g.id, host: decision.host, port: 443 });
      upstream = outcome.s;
      upstream.on('error', () => {});
      // 4. dernier contrôle AVANT de répondre : un arrêt, une révocation ou une fermeture de porte survenus pendant la connexion l'annulent
      if (!live(c) || client.destroyed) { upstream.destroy(); return refuse(client, 503, 'Service Unavailable', REASONS.egress_closed, { grant: g.id }); }
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n'); // aucun en-tête du client n'est relayé : le jeton ne quitte jamais le proxy
      const t = { grant: g, client, upstream, host: decision.host, port: 443, up: 0, down: 0, started: now(), closed: false, timer: null };
      t.timer = setTimeout(() => closeTunnel(t, g.expiresAt <= now() ? 'expired' : 'duration'), Math.max(1, Math.min(cap.tunnelMs, g.expiresAt - now())));
      client.setTimeout(cap.idleMs, () => closeTunnel(t, 'idle')); upstream.setTimeout(cap.idleMs, () => closeTunnel(t, 'idle'));
      tunnels.add(t); totals.allowed += 1; release = false; pending.delete(c);
      record({ outcome: 'allowed', reason: REASONS.allowed, grant: g.id, host: decision.host, port: 443 });
      forward(t, client, upstream, 'up'); forward(t, upstream, client, 'down');
      if (head?.length) { client.unshift(head); } // octets déjà reçus après les en-têtes CONNECT : transmis par la même voie (donc comptés et plafonnés)
    } catch {
      upstream?.destroy();
      refuse(client, 500, 'Internal Server Error', 'internal_error', { grant: g.id });
    } finally {
      pending.delete(c);
      if (release) { g.active -= 1; if (g.revoked && g.active === 0) forget(g); }
    }
  }

  // ---- arrêt d'urgence (prérequis P3) ------------------------------------------------------------------------------------------------------------------
  // Synchrone : à son retour plus aucune connexion n'existe, plus aucune autorisation n'est valable, plus aucune résolution n'est en attente.
  function halt(reason = 'arrêt') {
    state = 'closed'; halted = true; haltedAt = now(); haltReason = text(reason); epoch += 1;
    const report = { tunnels: tunnels.size, pending: pending.size, grants: grants.size };
    for (const g of grants.values()) g.revoked = true;
    for (const c of pending) { c.aborted = true; c.abort?.(); abortSocket(c.client); }
    for (const t of [...tunnels]) closeTunnel(t, 'emergency_stop');
    grants.clear();
    try { resolver?.cancel?.(); } catch { /* le résolveur sera revalidé de toute façon */ }
    policy.reset?.();
    return report;
  }
  // Reprise : la sortie se rouvre, MAIS aucune ancienne autorisation n'est restaurée (elles ont été révoquées et l'époque a changé).
  function open() { if (state === 'open') return; halted = false; state = 'open'; }

  // ---- serveur ----------------------------------------------------------------------------------------------------------------------------------------------
  function build() {
    const s = http.createServer({ maxHeaderSize: cap.headerBytes, requestTimeout: cap.handshakeMs, headersTimeout: cap.handshakeMs, connectionsCheckingInterval: 250 }, (req, res) => {
      clearTimeout(handshake.get(req.socket)); if (handshake.delete(req.socket)) unauthenticated -= 1;
      totals.denied += 1; bump(deniedBy, 'method_not_allowed'); record({ outcome: 'denied', reason: 'method_not_allowed' });
      res.writeHead(405, { Allow: 'CONNECT', Connection: 'close', 'Content-Length': '0', 'X-Archipel-Egress-Reason': 'method_not_allowed' }); res.end();
    });
    s.maxConnections = cap.maxActive + cap.maxPending;
    s.on('connection', (socket) => {
      socket.on('error', () => {});
      if (unauthenticated >= cap.maxPending) { bump(deniedBy, 'too_many_pending'); socket.destroy(); return; }
      unauthenticated += 1;
      handshake.set(socket, setTimeout(() => { if (handshake.delete(socket)) unauthenticated -= 1; bump(deniedBy, 'handshake_timeout'); socket.destroy(); }, cap.handshakeMs));
      socket.once('close', () => { clearTimeout(handshake.get(socket)); if (handshake.delete(socket)) unauthenticated -= 1; });
    });
    s.on('connect', (req, socket, head) => { void onConnect(req, socket, head); });
    s.on('clientError', (_error, socket) => { bump(deniedBy, 'malformed_request'); socket.destroy(); });
    return s;
  }

  // Écoute SEULEMENT si le proxy est inscrit au registre durable et vérifié (condition C2) : aucune connexion n'est acceptée avant.
  async function start({ host = '127.0.0.1', port = 0 } = {}) {
    if (server) return server.address();
    if (typeof registrar !== 'function') throw new Error('Démarrage refusé : le proxy doit s\'inscrire au registre durable avant d\'écouter (condition C2).');
    if (policy.allowlist().length === 0) throw new Error('Démarrage refusé : la liste blanche du propriétaire est vide.');
    let result;
    try { result = await registrar(); } catch (error) { result = { ok: false, reason: text(error?.message) }; }
    if (result?.ok !== true) throw new Error(`Démarrage refusé : inscription au registre impossible (${text(result?.reason) || 'raison inconnue'}).`);
    registered = true;
    const s = build();
    await new Promise((resolve, reject) => { s.once('error', reject); s.listen({ host, port }, resolve); });
    server = s;
    sweep = setInterval(() => {
      for (const g of [...grants.values()]) if (g.expiresAt <= now()) { g.revoked = true; if (g.active === 0) forget(g); }
      for (const t of [...tunnels]) if (t.grant.expiresAt <= now()) closeTunnel(t, 'expired');
      // Condition C3 : si l'état de sécurité devient incertain (processus résiduel, erreur d'écriture, arrêt…), les tunnels ouverts sont coupés, pas seulement les nouvelles connexions.
      if (!gateState().open) {
        for (const t of [...tunnels]) closeTunnel(t, 'gate_closed');
        for (const c of pending) { c.aborted = true; c.abort?.(); }
      }
    }, 250); sweep.unref?.();
    return s.address();
  }
  async function stop() {
    halt('arrêt du proxy'); clearInterval(sweep); sweep = null;
    if (server) { const s = server; server = null; s.closeAllConnections?.(); await new Promise((resolve) => s.close(resolve)); }
    registered = false;
    try { await onStop?.(); } catch { /* le registre sera soldé au prochain démarrage */ }
  }

  return {
    start, stop, grant, revoke, revokeRun, revokeSession, revokeAll, halt, open, resume: open,
    // La porte ne se branche qu'UNE fois (par l'orchestrateur, sur l'état de sécurité réel) : aucune route ni aucun appel ultérieur ne peut la remplacer.
    bindGate(fn) { if (gateFn) throw new Error('La porte de sécurité est déjà branchée.'); if (typeof fn !== 'function') throw new TypeError('Porte invalide.'); gateFn = fn; },
    address: () => server?.address() ?? null,
    // Vue réservée au propriétaire : aucun jeton, aucune adresse IP de destination, aucun en-tête.
    status: () => ({
      enabled: Boolean(server), registered, state, halted, haltedAt: haltedAt ? new Date(haltedAt).toISOString() : null, haltReason, epoch, gate: gateState(), ipv6,
      grants: { active: [...grants.values()].filter(usable).length }, connections: { active: tunnels.size, pending: pending.size },
      totals: { ...totals }, deniedByReason: { ...deniedBy }, closedByReason: { ...closedBy }, limits: { ...cap },
      journal: log.slice(-50).map((e) => ({ ...e }))
    }),
    journal: () => log.map((e) => ({ ...e }))
  };
}
