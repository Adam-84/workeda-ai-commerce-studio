import { randomBytes, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { defaultProtector } from './secret-store.js';

const services = [
  { id: 'boutique', label: 'Boutique fictive', origin: 'https://accounts.archipel.test' },
  { id: 'analytics', label: 'Analytics fictif', origin: 'https://analytics.archipel.test' }
];
const minute = 60_000;
const invalid = (message, status = 400) => Object.assign(new Error(message), { status });
const equals = (value, wanted) => {
  if (typeof value !== 'string' || value.length > 200) return false;
  const a = Buffer.from(value), b = Buffer.from(wanted);
  return a.length === b.length && timingSafeEqual(a, b);
};

export function createBrowserAccounts({ filename, profiles, ownerKey, protector = defaultProtector(), now = Date.now }) {
  if (typeof ownerKey !== 'string' || ownerKey.length < 32 || ownerKey.length > 200) {
    throw invalid('Clé du propriétaire manquante ou invalide.', 503);
  }
  if (!protector.available) throw invalid('Protection du coffre indisponible.', 503);
  const db = new DatabaseSync(filename);
  db.exec('PRAGMA busy_timeout=5000');
  db.exec('PRAGMA secure_delete=ON');
  db.exec('PRAGMA journal_mode=DELETE');
  db.exec('PRAGMA foreign_keys=ON');
  db.exec('CREATE TABLE IF NOT EXISTS account_state (service TEXT PRIMARY KEY, expires INTEGER NOT NULL, payload TEXT NOT NULL, signed_in INTEGER NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS account_grant (service TEXT NOT NULL, agent TEXT NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY(service, agent));' +
    'CREATE TABLE IF NOT EXISTS account_access (seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, service TEXT NOT NULL, agent TEXT, action TEXT NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS navigation_state (agent TEXT PRIMARY KEY, expires INTEGER NOT NULL, payload TEXT NOT NULL);');
  const agents = new Set(profiles);
  const attempts = new Map();
  const verification = new Map();

  function transact(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  let closed = false;

  function log(service, action, agent = null) {
    if (closed) return;
    db.prepare('INSERT INTO account_access(at, service, agent, action) VALUES (?, ?, ?, ?)').run(now(), service, agent, action);
    db.exec('DELETE FROM account_access WHERE seq <= (SELECT max(seq) - 250 FROM account_access)');
  }

  function expire() {
    const time = now();
    for (const [id, attempt] of attempts) {
      if (attempt.until <= time && attempt.next <= time) attempts.delete(id);
    }
    const expired = db.prepare('DELETE FROM account_grant WHERE expires <= ? RETURNING service, agent').all(time);
    for (const { service, agent } of expired) log(service, 'permission_expired', agent);
    const stale = db.prepare('DELETE FROM account_state WHERE expires <= ? RETURNING service').all(time);
    for (const { service } of stale) log(service, 'session_expired');
    db.prepare('DELETE FROM navigation_state WHERE expires <= ?').run(time);
  }

  function readAccount(service) {
    const row = db.prepare('SELECT payload, expires FROM account_state WHERE service = ? AND expires > ?').get(service, now());
    if (!row) return null;
    return { ...row, cookies: decrypt('manual:' + service, row.payload) };
  }

  function decrypt(scope, payload) {
    try {
      const envelope = JSON.parse(protector.unprotect(payload));
      if (envelope.scope !== scope || !Array.isArray(envelope.cookies)) throw new Error();
      return envelope.cookies;
    } catch {
      throw invalid('État chiffré indisponible. Révoquez la session avant de recommencer.', 409);
    }
  }

  function saveAccount(service, expires, cookies) {
    const payload = protector.protect(JSON.stringify({ scope: 'manual:' + service, cookies }));
    db.prepare('INSERT INTO account_state VALUES (?, ?, ?, ?) ON CONFLICT(service) DO UPDATE SET expires=excluded.expires,payload=excluded.payload,signed_in=excluded.signed_in')
      .run(service, expires, payload, Number(cookies.some(cookie => cookie.name === '__Host-archipel-demo')));
  }

  function overview() {
    return {
      profiles: [...agents],
      services: services.map(service => {
        const row = db.prepare('SELECT expires, signed_in FROM account_state WHERE service = ?').get(service.id);
        const grants = db.prepare('SELECT agent, expires FROM account_grant WHERE service = ? ORDER BY agent').all(service.id);
        return { ...service, expires: row?.signed_in ? row.expires : null, grants, verifying: verification.has(service.id) };
      }),
      history: db.prepare('SELECT at, service, agent, action FROM account_access ORDER BY seq DESC LIMIT 60').all()
    };
  }

  function cancel(service, agent) {
    const check = verification.get(service);
    if (check && (!agent || agent === check.agent)) check.controller.abort();
  }

  // Essais ratés de la clé propriétaire : 8 échecs en 60 s verrouillent le centre de comptes 60 s (même une bonne clé est alors refusée).
  const keyFailures = { count: 0, since: 0, lockedUntil: 0 };
  async function command(data, key, browser) {
    if (keyFailures.lockedUntil > now()) throw invalid('Trop d’essais. Réessayez dans une minute.', 429);
    if (!equals(key, ownerKey)) {
      if (now() - keyFailures.since > minute) Object.assign(keyFailures, { count: 0, since: now() });
      if (++keyFailures.count >= 8) keyFailures.lockedUntil = now() + minute;
      throw invalid('Autorisation du propriétaire requise.', 403);
    }
    keyFailures.count = 0;
    if (!data || typeof data !== 'object' || typeof data.action !== 'string') throw invalid('Commande compte invalide.');
    transact(expire);
    if (data.action === 'overview') return overview();
    if (data.action === 'clearProfile') {
      if (!agents.has(data.agent)) throw invalid('Profil inconnu.');
      await browser?.resetProfile(data.agent);
      transact(() => {
        db.prepare('DELETE FROM navigation_state WHERE agent = ?').run(data.agent);
        log('navigation', 'profile_cleared', data.agent);
      });
      return { ok: true };
    }

    const service = services.find(item => item.id === data.service);
    if (!service) throw invalid('Service inconnu.');
    const { id, origin } = service;
    if (data.action === 'begin') {
      const previous = attempts.get(id);
      if (previous?.next > now()) throw invalid('Nouvelle tentative temporairement indisponible.', 429);
      attempts.set(id, { until: now() + 2 * minute, next: now() + 3000, passwordOk: false });
      if (!equals(data.password, 'Atelier-fictif-13.5')) {
        log(id, 'authentication_denied');
        throw invalid('Identifiant fictif incorrect.', 403);
      }
      attempts.get(id).passwordOk = true;
      log(id, 'factor_required');
      return { factorRequired: true };
    }
    if (data.action === 'factor') {
      const attempt = attempts.get(id);
      if (!attempt?.passwordOk || attempt.until <= now()) throw invalid('Étape de connexion expirée.', 409);
      attempt.passwordOk = false;
      if (!equals(data.code, '135246')) {
        log(id, 'authentication_denied');
        throw invalid('Second facteur fictif incorrect. Recommencez la connexion.', 403);
      }
      const expires = now() + 15 * minute;
      const cookies = [
        { name: '__Host-archipel-demo', value: randomBytes(32).toString('hex'), httpOnly: true },
        { name: '__Host-archipel-locale', value: 'fr', httpOnly: true }
      ];
      cancel(id);
      transact(() => { saveAccount(id, expires, cookies); log(id, 'signed_in'); });
      return { expires };
    }
    if (data.action === 'grant' || data.action === 'revokeGrant') {
      if (!agents.has(data.agent)) throw invalid('Profil inconnu.');
      if (data.action === 'grant' && ![15, 60].includes(data.minutes)) throw invalid('Durée invalide.');
      cancel(id, data.agent);
      transact(() => {
        if (data.action === 'grant') db.prepare('INSERT INTO account_grant VALUES (?, ?, ?) ON CONFLICT(service,agent) DO UPDATE SET expires=excluded.expires')
          .run(id, data.agent, now() + data.minutes * minute);
        else db.prepare('DELETE FROM account_grant WHERE service = ? AND agent = ?').run(id, data.agent);
        log(id, data.action === 'grant' ? 'permission_granted' : 'permission_revoked', data.agent);
      });
      return { ok: true };
    }
    if (data.action === 'logout' || data.action === 'revoke') {
      cancel(id);
      attempts.delete(id);
      transact(() => {
        db.prepare('DELETE FROM account_state WHERE service = ?').run(id);
        if (data.action === 'revoke') db.prepare('DELETE FROM account_grant WHERE service = ?').run(id);
        log(id, data.action === 'revoke' ? 'session_revoked' : 'signed_out');
      });
      return { ok: true };
    }
    if (data.action === 'clearCookie') {
      const name = { session: '__Host-archipel-demo', preference: '__Host-archipel-locale' }[data.cookie];
      if (!['session', 'preference'].includes(data.cookie)) throw invalid('Cookie fictif inconnu.');
      cancel(id);
      if (data.cookie === 'session') attempts.delete(id);
      transact(() => {
        const state = readAccount(id);
        if (state) saveAccount(id, state.expires, state.cookies.filter(cookie => cookie.name !== name));
        log(id, data.cookie === 'session' ? 'session_cookie_removed' : 'preference_cookie_removed');
      });
      return { ok: true };
    }
    if (data.action !== 'verify' || !agents.has(data.agent)) throw invalid('Commande compte invalide.');
    const permission = db.prepare('SELECT expires FROM account_grant WHERE service = ? AND agent = ? AND expires > ?')
      .get(id, data.agent, now());
    if (!permission) {
      log(id, 'access_denied', data.agent);
      throw invalid('Agent non autorisé pour ce domaine.', 403);
    }
    const state = readAccount(id);
    if (!state?.cookies.some(cookie => cookie.name === '__Host-archipel-demo')) throw invalid('Connexion fictive requise.', 409);
    if (!browser) throw invalid('Moteur navigateur indisponible.', 503);
    if (verification.has(id)) throw invalid('Vérification déjà en cours.', 409);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(state.expires, permission.expires) - now()).unref();
    verification.set(id, { controller, agent: data.agent });
    try {
      const ok = await browser.verifyPrivate({ origin, cookies: state.cookies, signal: controller.signal });
      if (!ok || controller.signal.aborted || now() >= Math.min(state.expires, permission.expires)) {
        throw invalid('Session privée interrompue ou refusée.', 409);
      }
      log(id, 'access_verified', data.agent);
      return { verified: true };
    } catch (error) {
      log(id, 'access_failed', data.agent);
      throw invalid(error.status === 503 ? 'Aucun créneau navigateur disponible.' : 'Session privée interrompue ou refusée.', error.status === 503 ? 503 : 409);
    } finally {
      clearTimeout(timer);
      verification.delete(id);
    }
  }

  const cleanup = setInterval(() => {
    try { transact(expire); } catch { /* Les vérifications restent refusées si la base est indisponible. */ }
  }, 30_000).unref();
  return {
    command,
    navigation: {
      load(agent) {
        const row = db.prepare('SELECT payload FROM navigation_state WHERE agent = ? AND expires > ?').get(agent, now());
        return row ? { cookies: decrypt('automatic:' + agent, row.payload), origins: [] } : undefined;
      },
      save(agent, state) {
        // Seule la préférence de la fixture est admissible. Aucun stockage Web ni cookie d'authentification.
        const cookie = state.cookies.find(c => c.name === 'fixture' && c.value === '1' && c.domain === 'archipel.test' && c.path === '/');
        if (!cookie) {
          db.prepare('DELETE FROM navigation_state WHERE agent = ?').run(agent);
          return;
        }
        const payload = protector.protect(JSON.stringify({ scope: 'automatic:' + agent, cookies: [{ ...cookie, expires: -1 }] }));
        db.prepare('INSERT INTO navigation_state VALUES (?, ?, ?) ON CONFLICT(agent) DO UPDATE SET expires=excluded.expires,payload=excluded.payload')
          .run(agent, now() + 24 * 60 * minute, payload);
      }
    },
    close() {
      if (closed) return;
      closed = true;
      clearInterval(cleanup);
      for (const { controller } of verification.values()) controller.abort();
      db.close();
    }
  };
}
