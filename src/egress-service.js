// Phase 14.3 — service du proxy de sortie INDÉPENDANT du Studio (conteneur dédié « Egress Proxy »).
//
// Il n'a AUCUNE logique de sécurité propre : il assemble les modules existants (politique, résolveur à serveur désigné, proxy de 14.2) et y ajoute ce que l'indépendance exige :
//  - un canal de contrôle authentifié (réseau Docker interne réservé au Studio) ;
//  - une INSCRIPTION vérifiée par le Studio avant la moindre écoute (condition C2) ;
//  - un BAIL borné : sans bail valide et sans porte ouverte portée par ce bail, le proxy est FERMÉ (condition C3) ; la perte du bail est un ARRÊT PERSISTANT ;
//  - un arrêt persistant sur disque : un redémarrage du proxy ne rouvre rien, et ne restaure aucune autorisation (les jetons ne vivent qu'en mémoire) ;
//  - une reprise qui exige la confirmation du propriétaire (transmise par le Studio) ET l'identifiant de l'arrêt courant (une reprise périmée est refusée).
// Ce module ne lit AUCUNE variable d'environnement et n'a aucun mode de test : la lecture de la configuration est dans src/egress-service-main.js.
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createControlServer, createLease, refuse } from './control-channel.js';
import { createEgressPolicy } from './egress-policy.js';
import { createEgressProxy } from './egress-proxy.js';
import { resolveProfile } from './egress-profiles.js';
import { createEgressResolver } from './egress-resolver.js';
import { ownPerimeter } from './process-identity.js';

const SAFE = /^[A-Za-z0-9_.:-]{1,64}$/;
const TEXT = (v, n = 120) => String(v ?? '').slice(0, n);

// Arrêt persistant : fichier minuscule, écriture atomique. Illisible ou invalide = ARRÊTÉ (jamais l'inverse).
function readState(file, readFile = (p) => readFileSync(p, 'utf8')) {
  if (!existsSync(file)) return { halted: false, haltId: null, reason: null, at: null, unreadable: false };
  try {
    const s = JSON.parse(readFile(file));
    if (s && s.v === 1 && typeof s.halted === 'boolean' && (!s.halted || (SAFE.test(String(s.haltId)) && typeof s.at === 'string'))) return { halted: s.halted, haltId: s.haltId ?? null, reason: TEXT(s.reason), at: s.at ?? null, unreadable: false };
  } catch { /* illisible */ }
  return { halted: true, haltId: `unreadable-${randomBytes(4).toString('hex')}`, reason: 'état d’arrêt illisible', at: new Date().toISOString(), unreadable: true };
}
function writeState(file, state) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(3).toString('hex')}`;
  const fd = openSync(tmp, 'w', 0o600);
  try { writeSync(fd, JSON.stringify({ v: 1, ...state })); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, file);
}

export function createEgressService({
  allowlist, dnsServers, profile = 'vps-4g-2cpu', secret, stateFile, proxyBind, controlBind, leaseMaxMs = 15_000,
  now = Date.now, dial, resolver: injectedResolver = null, log = () => {}, readFile, write = writeState
} = {}) {
  if (!proxyBind?.host || !controlBind?.host) throw new TypeError('Adresses d’écoute du proxy et du contrôle requises (réseaux distincts).');
  if (proxyBind.port !== 0 && proxyBind.host === controlBind.host && proxyBind.port === controlBind.port) throw new TypeError('Le port de contrôle ne peut pas être celui du proxy.');
  if (!stateFile) throw new TypeError('Fichier d’état d’arrêt requis.');
  const prof = resolveProfile(profile);
  const resolver = injectedResolver ?? createEgressResolver({ servers: dnsServers, ipv6: false, timeoutMs: 2000, tries: 1 });
  const policy = createEgressPolicy({ allowlist, lookup: (name) => resolver.lookup(name), ipv6: false, now });
  const lease = createLease({ maxTtlMs: leaseMaxMs, now });
  const instance = { id: randomBytes(12).toString('hex'), pid: process.pid, startedAt: new Date(now()).toISOString(), perimeter: ownPerimeter() };
  let registeredBy = null;                 // session du Studio qui a inscrit ce service
  let persisted = readState(stateFile, readFile);
  let persistError = null, closing = false, watchdog = null, controlAddress = null;
  let verified = false;                    // identité relue et inscrite par le Studio

  // Porte du proxy : bail valide ET porte du Studio ouverte ET non arrêté ET inscrit. Toute autre situation = fermée, avec la raison.
  const gate = () => {
    const reasons = [];
    if (persisted.halted) reasons.push('proxy_halted');
    if (!verified) reasons.push('proxy_unverified');
    const g = lease.gate();
    if (!g.open) reasons.push(...g.reasons.map((r) => `studio:${r}`));
    return reasons.length ? { open: false, reasons: reasons.slice(0, 12) } : { open: true, reasons: [] };
  };
  const proxy = createEgressProxy({
    policy, gate, resolver, ipv6: false, limits: prof.limits, now, ...(dial ? { dial } : {}),
    registrar: async () => (verified ? { ok: true } : { ok: false, reason: 'le Studio n’a pas encore vérifié ce service' })
  });
  const emit = (evt, extra = {}) => { try { log({ t: new Date(now()).toISOString(), evt, ...extra }); } catch { /* journal défaillant : sans effet sur la sécurité */ } };

  // Arrêt PERSISTANT : mémoire d'abord (synchrone), disque ensuite. Un échec d'écriture n'annule jamais l'arrêt en mémoire.
  function haltPersistent(reason) {
    const report = proxy.halt(reason);
    lease.clear();
    const haltId = randomBytes(8).toString('hex');
    persisted = { halted: true, haltId, reason: TEXT(reason), at: new Date(now()).toISOString(), unreadable: false };
    try { write(stateFile, { halted: true, haltId, reason: persisted.reason, at: persisted.at }); persistError = null; } catch (error) { persistError = TEXT(error?.message, 160); }
    emit('halt', { reason: persisted.reason, haltId, ...report, persistError });
    return { ...report, haltId };
  }

  // Si le bail expire, le service se ferme tout seul : c'est la garantie « perte du Studio = sortie fermée ». Surveillé toutes les 250 ms.
  function watch() {
    if (watchdog) return;
    watchdog = setInterval(() => {
      if (persisted.halted || !verified) return;
      if (!lease.valid() && lease.session() !== null) haltPersistent('bail du Studio expiré');
    }, 250); watchdog.unref?.();
  }

  const requireVerified = () => { if (!verified) throw refuse(409, 'not_registered', 'Service non inscrit par le Studio.'); };
  const routes = {
    // 1. Identité du service (sans secret). Le Studio la vérifie et l'inscrit durablement AVANT d'appeler /v1/registered.
    '/v1/hello': async () => ({ ok: true, service: 'egress-proxy', instanceId: instance.id, pid: instance.pid, startedAt: instance.startedAt, perimeter: instance.perimeter, profile: prof.name, listening: Boolean(proxy.address()), halted: persisted.halted, haltId: persisted.haltId }),
    // 2. Le Studio confirme que l'identité est inscrite ET relue : seulement alors le proxy écoute.
    '/v1/registered': async ({ instanceId, session }) => {
      if (instanceId !== instance.id) throw refuse(409, 'wrong_instance', 'Identité inconnue.');
      if (typeof session !== 'string' || !SAFE.test(session)) throw refuse(400, 'bad_session');
      // Un Studio qui s'inscrit à nouveau avec une AUTRE session (redémarrage) ne rouvre rien : arrêt persistant, reprise confirmée requise.
      if (verified && registeredBy !== null && registeredBy !== session && !persisted.halted) haltPersistent('nouvelle session du Studio');
      verified = true; registeredBy = session;
      try { if (!proxy.address()) await proxy.start({ host: proxyBind.host, port: proxyBind.port }); } catch (error) { verified = false; throw refuse(409, 'start_refused', TEXT(error?.message, 160)); }
      watch();
      emit('registered', { instanceId });
      return { ok: true, listening: true, address: proxy.address()?.port ?? null };
    },
    // 3. Bail : renouvelé par le Studio. Une NOUVELLE session du Studio (redémarrage) provoque un arrêt persistant : un Studio relancé ne rouvre jamais la sortie seul.
    '/v1/lease': async ({ session, seq, ttlMs, gate: studioGate, instanceId }) => {
      requireVerified();
      if (instanceId !== instance.id) throw refuse(409, 'wrong_instance', 'Identité inconnue.');
      if (persisted.halted) { return { ok: true, halted: true, haltId: persisted.haltId, ...snapshot() }; }
      const r = lease.renew({ session, seq, ttlMs, gate: studioGate });
      if (!r.ok) throw refuse(409, r.reason);
      if (r.newSession) { haltPersistent('nouvelle session du Studio'); return { ok: true, halted: true, haltId: persisted.haltId, ...snapshot() }; }
      if (studioGate?.open === true) proxy.open();
      return { ok: true, halted: false, ...snapshot() };
    },
    '/v1/halt': async ({ reason }) => { requireVerified(); return { ok: true, ...haltPersistent(TEXT(reason) || 'arrêt demandé par le Studio') }; },
    // Reprise : confirmation explicite ET identifiant de l'arrêt courant. Aucune ancienne autorisation n'est restaurée (elles ont été révoquées).
    '/v1/resume': async ({ confirm, haltId, session }) => {
      requireVerified();
      if (confirm !== true) throw refuse(403, 'confirmation_required', 'Confirmation explicite du propriétaire requise.');
      if (!persisted.halted) return { ok: true, resumed: false, ...snapshot() };
      if (haltId !== persisted.haltId) throw refuse(409, 'stale_halt', 'Identifiant d’arrêt périmé.');
      if (persisted.unreadable) { /* l'état illisible est remplacé par une reprise confirmée */ }
      try { write(stateFile, { halted: false }); persistError = null; } catch (error) { persistError = TEXT(error?.message, 160); throw refuse(500, 'state_not_written'); }
      persisted = { halted: false, haltId: null, reason: null, at: null, unreadable: false };
      registeredBy = typeof session === 'string' && SAFE.test(session) ? session : registeredBy;
      lease.reset(); // un bail neuf du Studio est exigé : la reprise elle-même n'ouvre rien
      proxy.open();
      emit('resume');
      return { ok: true, resumed: true, ...snapshot() };
    },
    '/v1/grant': async (body) => { requireVerified(); try { return { ok: true, grant: proxy.grant(body) }; } catch (error) { throw refuse(409, 'grant_refused', TEXT(error?.message, 160)); } },
    '/v1/revoke': async ({ id, runId, sessionId }) => { requireVerified(); return { ok: true, revoked: id ? proxy.revoke(id) : runId ? proxy.revokeRun(runId) : sessionId ? proxy.revokeSession(sessionId) : 0 }; },
    '/v1/status': async () => snapshot()
  };
  function resources() {
    const m = process.memoryUsage(), c = process.cpuUsage();
    return { rssMb: Math.round(m.rss / 1048576), heapUsedMb: Math.round(m.heapUsed / 1048576), cpuUserMs: Math.round(c.user / 1000), cpuSystemMs: Math.round(c.system / 1000), uptimeSec: Math.round(process.uptime()) };
  }
  function snapshot() {
    const s = proxy.status();
    return { service: { instanceId: instance.id, verified, registeredBy: registeredBy ? `${registeredBy.slice(0, 4)}…` : null, halted: persisted.halted, haltId: persisted.haltId, haltReason: persisted.reason, haltedAt: persisted.at, stateUnreadable: persisted.unreadable, persistError, lease: lease.snapshot(), resources: resources(), dns: resolver.status?.() ?? null, profile: prof.name },
      proxy: { ...s, journal: undefined }, gate: gate() };
  }
  const control = createControlServer({ secret, routes, now });

  return {
    instance, gate, proxy, control,
    async start() { const a = await control.listen({ host: controlBind.host, port: controlBind.port }); controlAddress = a; emit('control_listening', { port: a.port }); return a; },
    async stop() {
      if (closing) return; closing = true; clearInterval(watchdog); watchdog = null;
      try { await proxy.stop(); } catch { /* arrêt déjà fait */ }
      await control.close();
    },
    controlAddress: () => controlAddress, proxyAddress: () => proxy.address(), snapshot, haltPersistent,
    state: () => ({ ...persisted })
  };
}
