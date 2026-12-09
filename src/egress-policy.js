// Phase 14.1 — module de DÉCISION de sortie réseau (SSRF, DNS, IP). Il décide ; il n'ouvre jamais de connexion.
// Pur : aucune résolution ni connexion réelle (la résolution est injectée), donc testable sans réseau (protocole docs/PROTOCOLE-EVASION-RESEAU.md, niveau L1).
// Le proxy de sortie (14.2) l'utilisera, avec le jeton de session, la porte de sécurité egressGate (condition C3) et le pare-feu du conteneur (14.3).
import { isIP } from 'node:net';
import { domainToASCII, domainToUnicode } from 'node:url';

// Codes de refus STABLES (journal, interface, tests). Ne jamais renommer sans migrer les consommateurs.
export const REASONS = Object.freeze({
  allowed: 'allowed', invalid_url: 'invalid_url', scheme_not_allowed: 'scheme_not_allowed', credentials_not_allowed: 'credentials_not_allowed', port_not_allowed: 'port_not_allowed',
  ip_literal: 'ip_literal', invalid_hostname: 'invalid_hostname', reserved_name: 'reserved_name', not_allowlisted: 'not_allowlisted', session_required: 'session_required',
  egress_closed: 'egress_closed', resolution_failed: 'resolution_failed', resolution_timeout: 'resolution_timeout', too_many_answers: 'too_many_answers', invalid_answer: 'invalid_answer',
  resolved_non_public: 'resolved_non_public', ipv6_disabled: 'ipv6_disabled', out_of_scope: 'out_of_scope', too_many_redirects: 'too_many_redirects'
});

const ALLOWED_PORT = 443;
const MAX_URL = 2048;

// ---- Adresses ---------------------------------------------------------------------------------------------------------------------------------------
const OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)'; // pas de zéro initial : « 010 » est ambigu (octal), donc refusé
const V4 = new RegExp(`^(${OCTET})\\.(${OCTET})\\.(${OCTET})\\.(${OCTET})$`);

function parseV4(text) {
  const m = V4.exec(text);
  return m ? m.slice(1).map(Number) : null;
}

// Plages spéciales : registres IANA « IPv4 Special-Purpose Address Space ». Tout ce qui n'est pas listé ici est public.
function classifyV4([a, b, c, d]) {
  if (a === 0) return b === 0 && c === 0 && d === 0 ? 'unspecified' : 'this_network';
  if (a === 10) return 'private';
  if (a === 100 && b >= 64 && b <= 127) return 'cgnat';
  if (a === 127) return 'loopback';
  if (a === 169 && b === 254) return 'link_local';
  if (a === 172 && b >= 16 && b <= 31) return 'private';
  if (a === 192 && b === 0 && c === 0) return 'protocol_assignment';
  if (a === 192 && b === 0 && c === 2) return 'documentation';
  if (a === 192 && b === 88 && c === 99) return 'anycast_6to4';
  if (a === 192 && b === 168) return 'private';
  if (a === 198 && (b === 18 || b === 19)) return 'benchmarking';
  if (a === 198 && b === 51 && c === 100) return 'documentation';
  if (a === 203 && b === 0 && c === 113) return 'documentation';
  if (a >= 224 && a <= 239) return 'multicast';
  if (a === 255 && b === 255 && c === 255 && d === 255) return 'broadcast';
  if (a >= 240) return 'reserved';
  return null;
}

// IPv6 : huit mots de 16 bits, ou null. Les zones (%eth0) sont refusées : une adresse « résolue » n'en porte jamais.
function parseV6(text) {
  if (typeof text !== 'string' || text.includes('%') || isIP(text) !== 6) return null;
  let head = text, tail = '';
  const cut = text.indexOf('::');
  if (cut !== -1) { head = text.slice(0, cut); tail = text.slice(cut + 2); }
  const groups = (part) => {
    if (part === '') return [];
    const out = [];
    const pieces = part.split(':');
    for (let i = 0; i < pieces.length; i++) {
      const p = pieces[i];
      if (i === pieces.length - 1 && p.includes('.')) {
        const v4 = parseV4(p);
        if (!v4) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(p)) return null;
        out.push(parseInt(p, 16));
      }
    }
    return out;
  };
  const h = groups(head), t = groups(tail);
  if (!h || !t) return null;
  if (cut === -1) return h.length === 8 ? h : null;
  const fill = 8 - h.length - t.length;
  return fill < 1 ? null : [...h, ...Array(fill).fill(0), ...t];
}

// Règle IPv6 : n'est publique que l'unicast global 2000::/3 MOINS les exclusions ; tout le reste (y compris les allocations futures inconnues) est refusé.
function classifyV6(w) {
  const zeros = (from, to) => w.slice(from, to).every((x) => x === 0);
  if (zeros(0, 8)) return 'unspecified';
  if (zeros(0, 7) && w[7] === 1) return 'loopback';
  if (zeros(0, 5) && w[5] === 0xffff) return 'ipv4_mapped';
  if (zeros(0, 4) && w[4] === 0xffff && w[5] === 0) return 'siit';
  if (zeros(0, 6)) return 'ipv4_compatible';
  if (w[0] === 0x64 && w[1] === 0xff9b && (w[2] === 1 || zeros(2, 6))) return 'nat64';
  if (w[0] === 0x100 && zeros(1, 4)) return 'discard';
  if ((w[0] & 0xffc0) === 0xfe80) return 'link_local';
  if ((w[0] & 0xffc0) === 0xfec0) return 'site_local';
  if ((w[0] & 0xfe00) === 0xfc00) return 'unique_local';
  if ((w[0] & 0xff00) === 0xff00) return 'multicast';
  if (w[0] === 0x2001) {
    if (w[1] === 0) return 'teredo';
    if (w[1] === 0x0db8) return 'documentation';
    if (w[1] === 2 && w[2] === 0) return 'benchmarking';
    if ((w[1] & 0xfe00) === 0) return 'protocol_assignment';
  }
  if (w[0] === 0x2002) return '6to4';
  if (w[0] === 0x3fff && (w[1] & 0xf000) === 0) return 'documentation';
  if ((w[0] & 0xe000) !== 0x2000) return 'not_global';
  if ((w[4] === 0 || w[4] === 0x200) && w[5] === 0x5efe) return 'isatap';
  return null;
}

export function classifyAddress(address) {
  if (typeof address !== 'string') return { public: false, family: 0, category: 'invalid' };
  const v4 = parseV4(address);
  if (v4) { const category = classifyV4(v4); return { public: category === null, family: 4, category: category ?? 'public' }; }
  const v6 = parseV6(address);
  if (v6) { const category = classifyV6(v6); return { public: category === null, family: 6, category: category ?? 'public' }; }
  return { public: false, family: 0, category: 'invalid' };
}

// ---- Noms de domaine ---------------------------------------------------------------------------------------------------------------------------------
// Suffixes qui ne désignent jamais un site public : réseaux locaux, noms de service, domaines réservés (RFC 2606, 6761, 6762, 8375).
const RESERVED_TLDS = new Set(['localhost', 'local', 'localdomain', 'internal', 'lan', 'home', 'corp', 'intranet', 'private', 'test', 'example', 'invalid', 'onion', 'arpa', 'alt']);

// Normalise un nom : minuscules, ASCII (punycode), un seul point final retiré. Renvoie { name } ou { reason }.
function normalizeName(raw) {
  if (typeof raw !== 'string' || raw === '') return { reason: REASONS.invalid_hostname };
  let name = raw.toLowerCase();
  if (name.endsWith('.')) name = name.slice(0, -1);
  if (name === '' || name.endsWith('.')) return { reason: REASONS.invalid_hostname };
  const ascii = domainToASCII(name);
  if (ascii === '' || ascii.length > 253) return { reason: REASONS.invalid_hostname };
  const labels = ascii.split('.');
  for (const label of labels) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) return { reason: REASONS.invalid_hostname };
    if (label.startsWith('xn--')) { const back = domainToUnicode(label); if (back === '' || back.includes('�')) return { reason: REASONS.invalid_hostname }; }
  }
  const tld = labels[labels.length - 1];
  if (!/^(?:[a-z]{2,63}|xn--[a-z0-9-]+)$/.test(tld) && labels.length > 1) return { reason: REASONS.invalid_hostname };
  return { name: ascii, labels };
}

function nameVerdict(raw) {
  const n = normalizeName(raw);
  if (n.reason) return n;
  if (n.labels.length < 2 || RESERVED_TLDS.has(n.labels[n.labels.length - 1])) return { reason: REASONS.reserved_name };
  return { name: n.name };
}

// Liste blanche : domaines EXACTS, tenus par le propriétaire. Aucun joker, aucune adresse, aucun nom interne, aucune entrée à un seul niveau.
export function normalizeAllowlist(entries) {
  if (!Array.isArray(entries)) throw new TypeError('La liste blanche doit être un tableau de domaines.');
  const out = new Set();
  for (const entry of entries) {
    if (typeof entry !== 'string' || !/^[^\s/:@*%\\?#[\]]+$/.test(entry)) throw new TypeError(`Entrée de liste blanche invalide : ${JSON.stringify(entry)}.`);
    const v = nameVerdict(entry);
    if (v.reason) throw new TypeError(`Entrée de liste blanche invalide (${v.reason}) : ${JSON.stringify(entry)}.`);
    out.add(v.name);
  }
  return out;
}

// ---- Syntaxe d'une destination ------------------------------------------------------------------------------------------------------------------
const CONTROL = /[\u0000- \u007f-\u009f]/;
const refuse = (reason, extra = {}) => ({ ok: false, reason, ...extra });

// Le jugement commun : l'URL est déjà analysée. L'ordre des contrôles est celui du protocole (§2, I6).
function judge(url, { allowlist, explicitPort = null, requireExplicitPort = false }) {
  if (url.protocol !== 'https:') return refuse(REASONS.scheme_not_allowed);
  if (url.username || url.password) return refuse(REASONS.credentials_not_allowed);
  const hostname = url.hostname;
  // L'analyseur d'URL ramène 2130706433, 0x7f.1, 127.1, 127。0。0。1… à la forme canonique a.b.c.d : une seule vérification suffit.
  if (hostname.startsWith('[') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname)) return refuse(REASONS.ip_literal);
  const port = requireExplicitPort ? explicitPort : (url.port === '' ? ALLOWED_PORT : Number(url.port));
  if (port !== ALLOWED_PORT) return refuse(REASONS.port_not_allowed);
  const v = nameVerdict(hostname);
  if (v.reason) return refuse(v.reason);
  const list = allowlist instanceof Set ? allowlist : new Set();
  if (!list.has(v.name)) return refuse(REASONS.not_allowlisted, { host: v.name, port });
  return { ok: true, host: v.name, port };
}

export function checkUrl(input, { allowlist } = {}) {
  if (typeof input !== 'string' || input === '' || input.length > MAX_URL) return refuse(REASONS.invalid_url);
  // L'analyseur d'URL supprime en silence tabulations et retours à la ligne et décode %xx : on refuse ces formes AVANT l'analyse.
  if (CONTROL.test(input) || input.includes('\\')) return refuse(REASONS.invalid_url);
  const authority = /^(?:[A-Za-z][A-Za-z0-9+.-]*:)?\/\/([^/?#]*)/.exec(input);
  if (authority && authority[1].includes('%')) return refuse(REASONS.invalid_url);
  let url;
  try { url = new URL(input); } catch { return refuse(REASONS.invalid_url); }
  return judge(url, { allowlist });
}

// Autorité d'une requête CONNECT (« hôte:port »), telle que la reçoit le proxy : le port est obligatoire.
export function checkAuthority(input, { allowlist } = {}) {
  if (typeof input !== 'string' || input === '' || input.length > 300) return refuse(REASONS.invalid_url);
  if (CONTROL.test(input) || /[%\\/?#@]/.test(input)) return refuse(REASONS.invalid_url);
  let url;
  try { url = new URL(`https://${input}`); } catch { return refuse(REASONS.invalid_url); }
  const m = /:(\d{1,5})$/.exec(input);
  return judge(url, { allowlist, explicitPort: m ? Number(m[1]) : null, requireExplicitPort: true });
}

// ---- Résolution ---------------------------------------------------------------------------------------------------------------------------------------
// Toutes les réponses doivent être publiques : une seule adresse non publique refuse l'ensemble (une réponse piégée ne se « trie » pas).
export function evaluateAnswers(records, { ipv6 = false, maxAnswers = 8 } = {}) {
  if (!Array.isArray(records) || records.length === 0) return { ok: false, reason: REASONS.resolution_failed };
  if (records.length > maxAnswers) return { ok: false, reason: REASONS.too_many_answers };
  const parsed = [];
  for (const r of records) {
    const c = r && typeof r === 'object' ? classifyAddress(r.address) : null;
    if (!c || c.family === 0 || c.family !== r.family) return { ok: false, reason: REASONS.invalid_answer };
    parsed.push({ address: r.address, family: c.family, public: c.public });
  }
  if (parsed.some((p) => !p.public)) return { ok: false, reason: REASONS.resolved_non_public };
  const usable = ipv6 ? parsed : parsed.filter((p) => p.family === 4);
  if (usable.length === 0) return { ok: false, reason: REASONS.ipv6_disabled };
  return { ok: true, chosen: { address: usable[0].address, family: usable[0].family } };
}

const TIMEOUT = Symbol('timeout');
function withTimeout(promise, ms) {
  let timer;
  const clock = new Promise((resolve) => { timer = setTimeout(() => resolve(TIMEOUT), ms); });
  return Promise.race([promise, clock]).finally(() => clearTimeout(timer));
}

// ---- Porte de sécurité (condition C3) -------------------------------------------------------------------------------------------------------
// Entrée : l'état renvoyé par GET /api/comm/emergency-status. Sortie : { open, reasons[] }. Fermée au moindre doute.
export function egressGate(status) {
  if (!status || typeof status !== 'object') return { open: false, reasons: ['status_unavailable'] };
  const n = (x) => (Array.isArray(x) ? x.length : x ? 1 : 0);
  const reasons = [];
  if (status.halted) reasons.push('emergency_stop');
  if (status.recovering) reasons.push('recovering');
  if (!status.tracking || typeof status.tracking !== 'object') reasons.push('registry_missing');
  else {
    if (Number(status.tracking.writeErrors) > 0) reasons.push('registry_write_errors');
    // Un processus lancé sans inscription au registre (Chromium dont le numéro n'a pas pu être relevé) : impossible de le retrouver après un plantage (condition C2).
    if (Number(status.tracking.unregistered) > 0) reasons.push('unregistered_processes');
    if (Number(status.tracking.browserIntents) > 0) reasons.push('browser_registration_pending');
  }
  const r = status.recovery;
  if (!r || typeof r !== 'object') { if (!status.recovering) reasons.push('recovery_pending'); }
  else {
    if (n(r.residual)) reasons.push('residual_processes');
    if (n(r.unidentified)) reasons.push('unidentified_processes');
    if (n(r.errors)) reasons.push('recovery_errors');
    if (n(r.corrupt)) reasons.push('registry_corrupt');
    if (r.tableOk === false || r.complete === false) reasons.push('recovery_incomplete');
  }
  return { open: reasons.length === 0, reasons };
}

// ---- Politique ---------------------------------------------------------------------------------------------------------------------------------------------
// lookup(nom) → Promise<[{ address, family }]> : injecté (le proxy de 14.2 y mettra son résolveur fixe). Jamais appelé qu'avec un nom normalisé de la liste blanche.
export function createEgressPolicy({
  allowlist = [], lookup = null, ipv6 = false, ttlMs = 30_000, timeoutMs = 2_000, maxAnswers = 8, maxRedirects = 5, gate = null, now = Date.now, journalMax = 200
} = {}) {
  const list = normalizeAllowlist(allowlist);
  const pins = new Map(); // `${session}\0${nom}` → { address, family, until } : propre à chaque session
  const resolutions = new Map();
  const log = [];
  const MAX_PINS = 1000;

  const record = (res) => {
    log.push({ t: now(), host: res.host ?? null, port: res.port ?? null, allow: res.allow, reason: res.reason });
    if (log.length > journalMax) log.splice(0, log.length - journalMax);
    return res;
  };
  const deny = (reason, extra = {}) => record({ allow: false, reason, host: extra.host ?? null, port: extra.port ?? null });
  const gateOpen = () => { if (!gate) return true; try { return gate()?.open === true; } catch { return false; } };

  async function resolveHost(host, session) {
    const key = `${session}\u0000${host}`, t = now();
    const pin = pins.get(key);
    if (pin && pin.until > t) return { ok: true, address: pin.address, family: pin.family };
    pins.delete(key); // une épingle expirée, ou à remplacer, ne survit jamais à la revalidation
    if (typeof lookup !== 'function') return { ok: false, reason: REASONS.resolution_failed };
    const current = resolutions.get(key);
    if (current) return current.result;
    const resolution = { result: null };
    resolution.result = resolveAndPin(host, key, resolution).finally(() => {
      if (resolutions.get(key) === resolution) resolutions.delete(key);
    });
    resolutions.set(key, resolution);
    return resolution.result;
  }

  async function resolveAndPin(host, key, resolution) {
    let records;
    try { records = await withTimeout(Promise.resolve().then(() => lookup(host)), timeoutMs); } catch { return { ok: false, reason: REASONS.resolution_failed }; }
    if (records === TIMEOUT) return { ok: false, reason: REASONS.resolution_timeout };
    const verdict = evaluateAnswers(records, { ipv6, maxAnswers });
    if (!verdict.ok) return verdict;
    if (resolutions.get(key) !== resolution || !gateOpen()) return { ok: false, reason: REASONS.egress_closed };
    const t = now();
    if (pins.size >= MAX_PINS) for (const [k, p] of pins) if (p.until <= t) pins.delete(k);
    if (pins.size >= MAX_PINS) pins.delete(pins.keys().next().value);
    pins.set(key, { ...verdict.chosen, until: t + ttlMs });
    return { ok: true, ...verdict.chosen };
  }

  async function finish(syntax, session, mapReason = (r) => r) {
    if (!syntax.ok) return deny(mapReason(syntax.reason), { host: syntax.host, port: syntax.port });
    const resolved = await resolveHost(syntax.host, session);
    if (!resolved.ok) return deny(resolved.reason, { host: syntax.host, port: syntax.port });
    return record({ allow: true, reason: REASONS.allowed, host: syntax.host, port: syntax.port, address: resolved.address, family: resolved.family });
  }
  const preflight = (session) => {
    if (!gateOpen()) return REASONS.egress_closed;
    if (typeof session !== 'string' || session === '') return REASONS.session_required;
    return null;
  };

  return {
    async decide(url, { session } = {}) {
      const stop = preflight(session); if (stop) return deny(stop);
      return finish(checkUrl(url, { allowlist: list }), session);
    },
    async decideAuthority(authority, { session } = {}) {
      const stop = preflight(session); if (stop) return deny(stop);
      return finish(checkAuthority(authority, { allowlist: list }), session);
    },
    // `hops` = nombre de redirections déjà suivies. Chaque saut repasse par TOUTES les règles ; la décision ne renvoie jamais l'URL.
    async decideRedirect({ from, location, hops = 0, session } = {}) {
      const stop = preflight(session); if (stop) return deny(stop);
      if (!Number.isInteger(hops) || hops < 0 || hops >= maxRedirects) return deny(REASONS.too_many_redirects);
      if (typeof location !== 'string' || location === '' || location.length > MAX_URL || CONTROL.test(location) || location.includes('\\')) return deny(REASONS.invalid_url);
      const authority = /^(?:[A-Za-z][A-Za-z0-9+.-]*:)?\/\/([^/?#]*)/.exec(location);
      if (authority && authority[1].includes('%')) return deny(REASONS.invalid_url);
      let absolute;
      try { absolute = new URL(location, from).href; } catch { return deny(REASONS.invalid_url); }
      return finish(checkUrl(absolute, { allowlist: list }), session, (r) => (r === REASONS.not_allowlisted ? REASONS.out_of_scope : r));
    },
    pinned(session, host) {
      const p = pins.get(`${session}\u0000${host}`);
      return p && p.until > now() ? { address: p.address, family: p.family } : null;
    },
    endSession(session) {
      const prefix = `${session}\u0000`;
      for (const state of [pins, resolutions]) for (const key of state.keys()) if (key.startsWith(prefix)) state.delete(key);
    },
    // Arrêt d'urgence : toutes les épingles sont oubliées (aucune adresse validée avant l'arrêt ne survit à la reprise).
    reset() { pins.clear(); resolutions.clear(); },
    journal: () => log.map((e) => ({ ...e })),
    allowlist: () => [...list]
  };
}
