// Phase 14.3 — canal de contrôle authentifié entre le Studio et un service indépendant (proxy de sortie, superviseur du navigateur), et BAIL (heartbeat) borné.
//
// Principes : refus par défaut ; seule la méthode POST sur des chemins connus ; secret partagé comparé à durée constante ; corps JSON borné ; le secret n'est JAMAIS
// journalisé ni renvoyé ; une erreur interne ne détaille rien. Le canal ne vit que sur un réseau Docker « interne » réservé au Studio et au service : le secret n'est pas monté
// ailleurs. Ce module ne lit AUCUNE variable d'environnement et n'a aucun mode de test.
import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';

const sha = (text) => createHash('sha256').update(String(text)).digest();
export const MIN_SECRET_LENGTH = 32;
export const BODY_MAX = 16 * 1024;

// Un secret trop court ou manifestement factice est refusé : une configuration faible ferme le service, elle ne l'ouvre pas.
export function checkSecret(secret) {
  if (typeof secret !== 'string' || secret.length < MIN_SECRET_LENGTH || !/^[\x21-\x7e]+$/.test(secret) || new Set(secret).size < 8) {
    throw new TypeError(`Secret de contrôle refusé : ${MIN_SECRET_LENGTH} caractères imprimables au moins et suffisamment variés.`);
  }
  return secret;
}

// Serveur de contrôle. `routes` : { '/v1/nom': async (body, ctx) => objet JSON }. Une route qui lève → 500 sans détail ; { status, error } lève une réponse précise.
export function createControlServer({ secret, routes, maxBody = BODY_MAX, now = Date.now } = {}) {
  const expected = sha(checkSecret(secret));
  const known = new Map(Object.entries(routes ?? {}));
  const stats = { authFailures: 0, badRequests: 0, calls: 0 };
  const reply = (res, status, body) => {
    const data = JSON.stringify(body ?? {});
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(data), 'cache-control': 'no-store', connection: 'close' });
    res.end(data);
  };
  const server = http.createServer({ maxHeaderSize: 4096, requestTimeout: 5_000, headersTimeout: 3_000, keepAliveTimeout: 1_000 }, (req, res) => {
    const finish = (status, body) => { try { reply(res, status, body); } catch { /* client parti */ } };
    // Santé sans secret : n'expose RIEN d'autre que « le processus répond » (sert au healthcheck du conteneur).
    if (req.method === 'GET' && req.url === '/healthz') return finish(200, { ok: true });
    const given = /^Bearer ([\x21-\x7e]{1,256})$/.exec(String(req.headers.authorization ?? ''));
    const same = timingSafeEqual(sha(given ? given[1] : ''), expected);
    if (!given || !same) { stats.authFailures += 1; req.resume(); return finish(401, { error: 'unauthorized' }); }
    if (req.method !== 'POST') { stats.badRequests += 1; req.resume(); return finish(405, { error: 'method_not_allowed' }); }
    const handler = known.get(String(req.url).split('?')[0]);
    if (!handler) { stats.badRequests += 1; req.resume(); return finish(404, { error: 'not_found' }); }
    const chunks = []; let size = 0, tooBig = false;
    req.on('data', (chunk) => { size += chunk.length; if (size > maxBody) { tooBig = true; req.destroy(); } else chunks.push(chunk); });
    req.on('error', () => {});
    req.on('end', async () => {
      if (tooBig) return;
      let body = {};
      try { const raw = Buffer.concat(chunks).toString('utf8'); body = raw ? JSON.parse(raw) : {}; if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new Error('forme'); } catch { stats.badRequests += 1; return finish(400, { error: 'bad_json' }); }
      stats.calls += 1;
      try { finish(200, await handler(body, { now: now() })); } catch (error) {
        if (error && Number.isInteger(error.status) && error.status >= 400 && error.status < 500) return finish(error.status, { error: String(error.code ?? 'refused').slice(0, 60), message: String(error.publicMessage ?? '').slice(0, 160) });
        stats.badRequests += 1; finish(500, { error: 'internal_error' });
      }
    });
  });
  server.on('clientError', (_e, socket) => { try { socket.destroy(); } catch { /* déjà fermé */ } });
  return {
    server, stats,
    listen: ({ host, port }) => new Promise((resolve, reject) => { server.once('error', reject); server.listen({ host, port }, () => resolve(server.address())); }),
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); })
  };
}

export const refuse = (status, code, publicMessage = '') => Object.assign(new Error(code), { status, code, publicMessage });

// Appel du Studio vers un service. Délai borné ; n'enregistre ni ne renvoie le secret ; toute réponse non JSON ou non 2xx est une erreur typée.
export function controlRequest({ host, port, secret, path, body = {}, timeoutMs = 3_000 }) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body ?? {});
    const fail = (code, message, status = null) => reject(Object.assign(new Error(message), { code, status }));
    const req = http.request({ host, port, path, method: 'POST', timeout: timeoutMs, agent: false, headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } }, (res) => {
      const chunks = []; let size = 0;
      res.on('data', (c) => { size += c.length; if (size > BODY_MAX) { res.destroy(); fail('too_large', 'réponse trop grande'); } else chunks.push(c); });
      res.on('end', () => {
        let data = null; try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return fail('bad_response', 'réponse illisible', res.statusCode); }
        if (res.statusCode >= 200 && res.statusCode < 300) resolve(data); else fail(String(data?.error ?? 'http_error'), `refus ${res.statusCode}`, res.statusCode);
      });
      res.on('error', () => fail('network', 'réponse interrompue'));
    });
    req.on('timeout', () => { req.destroy(); fail('timeout', 'délai dépassé'); });
    req.on('error', (error) => fail(String(error.code ?? 'network'), 'service injoignable'));
    req.end(payload);
  });
}

// ---- bail ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// Le bail est la preuve, renouvelée par le Studio, que l'état de sécurité peut encore être vérifié. Durée BORNÉE (jamais plus de maxTtlMs) ; sans renouvellement il EXPIRE : le service
// se ferme. Les numéros d'ordre ne reculent jamais (un message rejoué ou arrivé dans le désordre est ignoré). Une nouvelle session du Studio est signalée à l'appelant.
export function createLease({ maxTtlMs = 15_000, minTtlMs = 1_000, now = Date.now, elapsed = now === Date.now ? () => performance.now() : now } = {}) {
  let session = null, seq = -1, until = 0, gate = { open: false, reasons: ['no_lease'] }, renewedAt = null, count = 0;
  return {
    // → { ok, newSession, reason }
    renew({ session: s, seq: n, ttlMs, gate: g } = {}) {
      if (typeof s !== 'string' || !/^[A-Za-z0-9_.:-]{8,64}$/.test(s)) return { ok: false, reason: 'bad_session' };
      if (!Number.isSafeInteger(n) || n < 0) return { ok: false, reason: 'bad_seq' };
      const newSession = session !== null && s !== session;
      if (!newSession && session !== null && n <= seq) return { ok: false, reason: 'stale_seq' };
      const ttl = Number.isFinite(ttlMs) ? Math.min(Math.max(Math.floor(ttlMs), minTtlMs), maxTtlMs) : minTtlMs;
      session = s; seq = n; until = elapsed() + ttl; renewedAt = now(); count += 1;
      gate = g && g.open === true ? { open: true, reasons: [] } : { open: false, reasons: Array.isArray(g?.reasons) && g.reasons.length ? g.reasons.slice(0, 12).map((r) => String(r).slice(0, 60)) : ['studio_gate_closed'] };
      return { ok: true, newSession };
    },
    valid: () => until > elapsed(),
    expiresInMs: () => Math.max(0, until - elapsed()),
    gate: () => (until > elapsed() ? gate : { open: false, reasons: [session === null ? 'no_lease' : 'lease_expired'] }),
    session: () => session,
    clear() { until = 0; gate = { open: false, reasons: ['no_lease'] }; },
    // Oublie la session (reprise confirmée par le propriétaire) : le prochain bail, même d'un Studio relancé, repart de zéro.
    reset() { session = null; seq = -1; until = 0; gate = { open: false, reasons: ['no_lease'] }; },
    snapshot: () => ({ session: session ? `${session.slice(0, 4)}…` : null, valid: until > elapsed(), expiresInMs: Math.max(0, until - elapsed()), renewals: count, lastRenewedAt: renewedAt })
  };
}
