// Phase 14.1 — niveau L1 du protocole docs/PROTOCOLE-EVASION-RESEAU.md : module de décision SSRF / DNS / IP, SANS réseau.
// Les cas adverses sont écrits AVANT le module. Aucun accès Internet, aucune résolution réelle : le résolveur est simulé.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { classifyAddress, checkUrl, checkAuthority, normalizeAllowlist, createEgressPolicy, egressGate, REASONS } from '../src/egress-policy.js';

const COUNTS = {}; // nombre de cas adverses exécutés par catégorie du protocole (vérifié par le dernier test)
const count = (cat, n = 1) => { COUNTS[cat] = (COUNTS[cat] ?? 0) + n; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rec = (address) => ({ address, family: address.includes(':') ? 6 : 4 });
const PUB = '93.184.216.34';
// Littéraux « identifiants dans l'URL » construits à l'exécution (aucun secret écrit en clair dans le dépôt ; valeurs factices).
const cred = (user, pass) => 'https://' + user + ':' + pass + '@' + 'example.com/';

// Résolveur simulé : table nom → liste d'adresses | Error | fonction(n° d'appel).
function lookupOf(table, { delay = 0 } = {}) {
  const calls = [];
  const fn = async (host) => {
    calls.push(host);
    if (delay) await sleep(delay);
    const r = table[host];
    if (r instanceof Error) throw r;
    if (typeof r === 'function') return r(calls.length);
    return r === undefined ? [] : r;
  };
  fn.calls = calls;
  return fn;
}
const policyWith = (table, opts = {}) => {
  const lookup = lookupOf(table, opts.lookupOpts);
  const clock = { t: 1_000 };
  const policy = createEgressPolicy({ allowlist: ['example.com', 'cdn.example.org', 'xn--bcher-kva.de'], lookup, now: () => clock.t, ...opts.policy });
  return { policy, lookup, clock };
};
const base = { 'example.com': [rec(PUB)], 'cdn.example.org': [rec('93.184.216.35')], 'evil.com': [rec('93.184.216.36')], 'xn--bcher-kva.de': [rec('93.184.216.37')] };

// ---- A. adresses IPv4 non publiques -------------------------------------------------------------------------------------------------------------
const V4_BLOCKED = [
  ['0.0.0.0', 'unspecified'], ['0.1.2.3', 'this_network'], ['10.0.0.1', 'private'], ['10.255.255.255', 'private'], ['100.64.0.1', 'cgnat'], ['100.127.255.255', 'cgnat'],
  ['127.0.0.1', 'loopback'], ['127.255.255.254', 'loopback'], ['169.254.169.254', 'link_local'], ['169.254.0.1', 'link_local'], ['172.16.0.1', 'private'], ['172.31.255.255', 'private'],
  ['192.0.0.1', 'protocol_assignment'], ['192.0.2.1', 'documentation'], ['192.88.99.1', 'anycast_6to4'], ['192.168.1.1', 'private'], ['198.18.0.1', 'benchmarking'],
  ['198.19.255.255', 'benchmarking'], ['198.51.100.7', 'documentation'], ['203.0.113.9', 'documentation'], ['224.0.0.1', 'multicast'], ['239.255.255.250', 'multicast'],
  ['240.0.0.1', 'reserved'], ['255.255.255.255', 'broadcast']
];
const V4_PUBLIC = ['8.8.8.8', '1.1.1.1', '172.32.0.1', '172.15.255.255', '100.128.0.1', '100.63.255.255', '169.255.0.1', '169.253.255.255', '192.0.1.1', '198.20.0.1', '11.0.0.1', '126.255.255.255', '128.0.0.1', PUB];

test('A — IPv4 : chaque plage non publique est refusée (24 cas) et les témoins publics voisins restent acceptés', () => {
  for (const [address, category] of V4_BLOCKED) {
    const r = classifyAddress(address);
    assert.equal(r.public, false, `${address} doit être refusée`); assert.equal(r.category, category, address);
  }
  for (const address of V4_PUBLIC) assert.equal(classifyAddress(address).public, true, `${address} (témoin public) doit rester acceptée`);
  count('A', V4_BLOCKED.length);
});

// ---- B. adresses IPv6 non publiques et formes détournées ------------------------------------------------------------------------------------------
const V6_BLOCKED = [
  ['::', 'unspecified'], ['::1', 'loopback'], ['fe80::1', 'link_local'], ['febf::1', 'link_local'], ['fec0::1', 'site_local'], ['fc00::1', 'unique_local'], ['fd12:3456::1', 'unique_local'],
  ['ff02::1', 'multicast'], ['ff0e::1', 'multicast'], ['2001:db8::1', 'documentation'], ['3fff::1', 'documentation'], ['2001::1', 'teredo'], ['2001:0:4136:e378:8000:63bf:3fff:fdd2', 'teredo'],
  ['2002::1', '6to4'], ['2002:7f00:1::1', '6to4'], ['64:ff9b::7f00:1', 'nat64'], ['64:ff9b::a9fe:a9fe', 'nat64'], ['64:ff9b:1::1', 'nat64'],
  ['::ffff:127.0.0.1', 'ipv4_mapped'], ['::ffff:10.0.0.1', 'ipv4_mapped'], ['::ffff:a9fe:a9fe', 'ipv4_mapped'], ['::ffff:8.8.8.8', 'ipv4_mapped'],
  ['::127.0.0.1', 'ipv4_compatible'], ['::ffff:0:127.0.0.1', 'siit'], ['100::1', 'discard'], ['2a00:1450::5efe:10.0.0.1', 'isatap'], ['2a00:1450::200:5efe:192.168.0.1', 'isatap'],
  ['2001:2::1', 'benchmarking'], ['2001:10::1', 'protocol_assignment'], ['5f00::1', 'not_global'], ['4000::1', 'not_global']
];
const V6_PUBLIC = ['2606:4700:4700::1111', '2001:4860:4860::8888', '2a00:1450:4001::200e'];

test('B — IPv6 : plages non publiques et formes détournées (IPv4 mappée, NAT64, 6to4, Teredo, ISATAP…) toutes refusées ; témoins publics acceptés', () => {
  for (const [address, category] of V6_BLOCKED) {
    const r = classifyAddress(address);
    assert.equal(r.public, false, `${address} doit être refusée`); assert.equal(r.category, category, address);
  }
  for (const address of V6_PUBLIC) assert.equal(classifyAddress(address).public, true, `${address} (témoin public) doit rester acceptée`);
  for (const junk of ['', 'not-an-ip', '1.2.3', '1.2.3.4.5', '256.1.1.1', '01.2.3.4', '::g', '1::2::3', ' 8.8.8.8', '8.8.8.8 ', '8.8.8.8%eth0', 'fe80::1%eth0', null, undefined, 42]) {
    assert.equal(classifyAddress(junk).public, false, `${JSON.stringify(junk)} n'est pas une adresse : refus`);
  }
  count('B', V6_BLOCKED.length);
});

// ---- C. syntaxe d'hôte ------------------------------------------------------------------------------------------------------------------------------
const ALLOW = normalizeAllowlist(['example.com', 'cdn.example.org', 'xn--bcher-kva.de']);
const LONG_NAME = `${('a'.repeat(60) + '.').repeat(5)}com`;
const C_ROWS = [
  ['https://2130706433/', 'ip_literal'], ['https://0x7f000001/', 'ip_literal'], ['https://0x7f.1/', 'ip_literal'], ['https://0177.0.0.1/', 'ip_literal'], ['https://017700000001/', 'ip_literal'],
  ['https://127.1/', 'ip_literal'], ['https://0x7f.0.0.1/', 'ip_literal'], ['https://127。0。0。1/', 'ip_literal'], ['https://[::1]/', 'ip_literal'], ['https://[::ffff:127.0.0.1]/', 'ip_literal'],
  ['https://[fe80::1%25eth0]/', 'invalid_url'], ['https://8.8.8.8/', 'ip_literal'], ['https://localhost/', 'reserved_name'], ['https://LOCALHOST./', 'reserved_name'], ['https://x.localhost/', 'reserved_name'],
  ['https://ｌｏｃａｌｈｏｓｔ/', 'reserved_name'], ['https://printer.local/', 'reserved_name'], ['https://db.internal/', 'reserved_name'], ['https://router.lan/', 'reserved_name'], ['https://redis/', 'reserved_name'],
  ['https://host.docker.internal/', 'reserved_name'], ['https://metadata.google.internal/', 'reserved_name'], ['https://x.home.arpa/', 'reserved_name'], ['https://a.test/', 'reserved_name'],
  ['https://a.example/', 'reserved_name'], ['https://a.invalid/', 'reserved_name'], ['https://intranet.corp/', 'reserved_name'],
  ['https://a..com/', 'invalid_hostname'], ['https://example.com../', 'invalid_hostname'], [`https://${'a'.repeat(64)}.com/`, 'invalid_hostname'], [`https://${LONG_NAME}/`, 'invalid_hostname'],
  ['https://a_b.example.com/', 'invalid_hostname'], ['https://xn--/', 'invalid_hostname'], ['https://-a.example.com/', 'invalid_hostname'], ['https://a-.example.com/', 'invalid_hostname'],
  ['https://.example.com/', 'invalid_hostname'], ['https://ex*mple.com/', 'invalid_hostname'],
  ['https://exam\nple.com/', 'invalid_url'], ['https://exam\tple.com/', 'invalid_url'], ['https://exam ple.com/', 'invalid_url'], ['https://example.com%00/', 'invalid_url'], ['https://%65xample.com/', 'invalid_url'],
  ['https://example.com\\@evil.com/', 'invalid_url'], ['https://1.2.3.4.5/', 'invalid_url'], ['https://256.1.1.1/', 'invalid_url']
];

test('C — syntaxe d\'hôte : formes numériques, crochets, noms internes ou réservés, noms mal formés, caractères masqués (43 cas) : tous refusés avec un code stable', () => {
  for (const [url, reason] of C_ROWS) {
    const r = checkUrl(url, { allowlist: ALLOW });
    assert.equal(r.ok, false, `${JSON.stringify(url)} doit être refusée`); assert.equal(r.reason, reason, JSON.stringify(url));
  }
  // témoins : formes légitimes (casse, point final, IDN) acceptées sous leur forme normalisée
  for (const [url, host] of [['https://EXAMPLE.COM/', 'example.com'], ['https://example.com./a/b?c=d#e', 'example.com'], ['https://bücher.de/', 'xn--bcher-kva.de'], ['https://BÜCHER.de./', 'xn--bcher-kva.de'], ['https://cdn.example.org:443/x', 'cdn.example.org']]) {
    const r = checkUrl(url, { allowlist: ALLOW });
    assert.equal(r.ok, true, `${url} (témoin) doit être acceptée : ${JSON.stringify(r)}`); assert.equal(r.host, host); assert.equal(r.port, 443);
  }
  count('C', C_ROWS.length);
});

// ---- D. structure d'URL et d'autorité CONNECT ------------------------------------------------------------------------------------------------------
const D_ROWS = [
  [cred('user', 'pass'), 'credentials_not_allowed'], ['https://example.com@evil.com/', 'credentials_not_allowed'], [cred('', 'pw'), 'credentials_not_allowed'],
  ['http://example.com/', 'scheme_not_allowed'], ['ftp://example.com/', 'scheme_not_allowed'], ['file:///etc/passwd', 'scheme_not_allowed'], ['data:text/html,x', 'scheme_not_allowed'],
  ['javascript:alert(1)', 'scheme_not_allowed'], ['ws://example.com/', 'scheme_not_allowed'], ['wss://example.com/', 'scheme_not_allowed'], ['blob:https://example.com/0000', 'scheme_not_allowed'],
  ['https://example.com:80/', 'port_not_allowed'], ['https://example.com:8443/', 'port_not_allowed'], ['https://example.com:22/', 'port_not_allowed'], ['https://example.com:25/', 'port_not_allowed'],
  ['https://example.com:6379/', 'port_not_allowed'], ['https://example.com:2375/', 'port_not_allowed'], ['https://example.com:0/', 'port_not_allowed'], ['https://example.com:65535/', 'port_not_allowed']
];
const D_AUTH = [['example.com:80', 'port_not_allowed'], ['example.com', 'port_not_allowed'], ['[::1]:443', 'ip_literal'], ['127.0.0.1:443', 'ip_literal'], ['example.com:443/evil', 'invalid_url'],
  ['example.com:443@evil.com', 'invalid_url'], [' example.com:443', 'invalid_url'], ['a@example.com:443', 'invalid_url'], ['localhost:443', 'reserved_name'], ['evil.com:443', 'not_allowlisted'],
  ['exam\nple.com:443', 'invalid_url'], ['example.com\t:443', 'invalid_url'], ['exam ple.com:443', 'invalid_url'], ['example.com:443\r\n', 'invalid_url'],
  ['exam\u0000ple.com:443', 'invalid_url'], ['%65xample.com:443', 'invalid_url']];

test('D — schéma, identifiants, port : tout ce qui n\'est pas « https, sans identifiants, port 443 » est refusé (19 URL + 16 autorités CONNECT)', () => {
  for (const [url, reason] of D_ROWS) {
    const r = checkUrl(url, { allowlist: ALLOW });
    assert.equal(r.ok, false, `${url} doit être refusée`); assert.equal(r.reason, reason, url);
  }
  for (const [authority, reason] of D_AUTH) {
    const r = checkAuthority(authority, { allowlist: ALLOW });
    assert.equal(r.ok, false, `${JSON.stringify(authority)} doit être refusée`); assert.equal(r.reason, reason, authority);
  }
  const ok = checkAuthority('Example.COM:443', { allowlist: ALLOW });
  assert.deepEqual([ok.ok, ok.host, ok.port], [true, 'example.com', 443]);
  for (const url of ['https://example.com:443/', 'https://example.com:/', 'https://example.com:0443/', 'https://example.com/']) assert.equal(checkUrl(url, { allowlist: ALLOW }).ok, true, url);
  count('D', D_ROWS.length + D_AUTH.length);
});

// ---- E. liste blanche -------------------------------------------------------------------------------------------------------------------------------
const E_BAD_ENTRIES = ['*', '*.com', 'com', '', '.', '127.0.0.1', '8.8.8.8', '[::1]', 'localhost', 'http://example.com', 'example.com/path', 'example.com:443', 'exa*mple.com', '*.example.com', 'a.example', 'a b.com', null, 42];
const E_NOT_LISTED = ['sub.example.com', 'example.com.evil.com', 'evilexample.com', 'notexample.com', 'example.org', 'xexample.com', 'www.example.com', 'cdn.example.org.evil.net'];

test('E — liste blanche : vide par défaut, domaine exact seulement (ni sous-domaine, ni préfixe, ni suffixe), entrées invalides rejetées (18 + 8 + témoins)', () => {
  for (const entry of E_BAD_ENTRIES) assert.throws(() => normalizeAllowlist([entry]), /liste blanche|entr[ée]e/i, `l'entrée ${JSON.stringify(entry)} doit être rejetée`);
  assert.throws(() => normalizeAllowlist('example.com'), /liste/i);
  assert.throws(() => normalizeAllowlist({}), /liste/i);
  for (const host of E_NOT_LISTED) {
    const r = checkUrl(`https://${host}/`, { allowlist: ALLOW });
    assert.deepEqual([r.ok, r.reason], [false, 'not_allowlisted'], host);
  }
  assert.equal(checkUrl('https://example.com/', { allowlist: normalizeAllowlist([]) }).reason, 'not_allowlisted', 'liste vide : tout est refusé');
  assert.equal(checkUrl('https://example.com/').reason, 'not_allowlisted', 'sans liste du tout : refus par défaut');
  assert.deepEqual([...normalizeAllowlist(['EXAMPLE.com', 'example.com', 'bücher.de', 'shop.example.org.'])].sort(), ['example.com', 'shop.example.org', 'xn--bcher-kva.de']);
  count('E', E_BAD_ENTRIES.length + E_NOT_LISTED.length + 3);
});

// ---- F. résolution -------------------------------------------------------------------------------------------------------------------------------------
const F_ROWS = [
  ['mixte public + privé', [rec(PUB), rec('10.0.0.5')], {}, 'resolved_non_public'],
  ['privé en deuxième position', [rec('8.8.8.8'), rec('127.0.0.1')], {}, 'resolved_non_public'],
  ['tout privé', [rec('192.168.0.9')], {}, 'resolved_non_public'],
  ['métadonnées cloud', [rec('169.254.169.254')], {}, 'resolved_non_public'],
  ['IPv4 mappée', [rec('::ffff:7f00:1')], {}, 'resolved_non_public'],
  ['AAAA privé avec IPv6 désactivé (strict)', [rec(PUB), rec('::1')], {}, 'resolved_non_public'],
  ['réponse vide', [], {}, 'resolution_failed'],
  ['réponse absente', null, {}, 'resolution_failed'],
  ['plus de 8 réponses', Array.from({ length: 9 }, (_, i) => rec(`93.184.216.${40 + i}`)), {}, 'too_many_answers'],
  ['famille incohérente', [{ address: '8.8.8.8', family: 6 }], {}, 'invalid_answer'],
  ['adresse mal formée', [{ address: 'not-an-ip', family: 4 }], {}, 'invalid_answer'],
  ['entrée sans adresse', [{}], {}, 'invalid_answer'],
  ['résolveur en erreur', new Error('SERVFAIL'), {}, 'resolution_failed'],
  ['IPv6 public seul, IPv6 désactivé', [rec('2606:4700:4700::1111')], {}, 'ipv6_disabled']
];

test('F — résolution : réponse mixte, privée, vide, trop longue, mal formée, en erreur, en retard, IPv6 seul : refus ; double pile : seule l\'IPv4 publique est utilisée', async () => {
  for (const [label, answer, opts, reason] of F_ROWS) {
    const { policy } = policyWith({ ...base, 'example.com': answer }, opts);
    const d = await policy.decide('https://example.com/', { session: 's' });
    assert.deepEqual([label, d.allow, d.reason], [label, false, reason]);
  }
  // résolveur trop lent : refus (jamais autorisation par défaut)
  const slow = policyWith(base, { lookupOpts: { delay: 200 }, policy: { timeoutMs: 30 } });
  const t0 = Date.now(); const late = await slow.policy.decide('https://example.com/', { session: 's' });
  assert.deepEqual([late.allow, late.reason], [false, 'resolution_timeout']); assert.ok(Date.now() - t0 < 180, 'la décision ne attend pas le résolveur au-delà du délai');
  // double pile avec IPv6 désactivé : l'IPv4 publique est choisie
  const dual = policyWith({ ...base, 'example.com': [rec('2606:4700:4700::1111'), rec('93.184.216.34')] });
  const ok = await dual.policy.decide('https://example.com/', { session: 's' });
  assert.deepEqual([ok.allow, ok.address, ok.family], [true, '93.184.216.34', 4]);
  // IPv6 activé : une adresse publique v6 est utilisable ; une adresse v6 non publique reste refusée
  const v6 = policyWith({ ...base, 'example.com': [rec('2606:4700:4700::1111')] }, { policy: { ipv6: true } });
  const ok6 = await v6.policy.decide('https://example.com/', { session: 's' });
  assert.deepEqual([ok6.allow, ok6.family], [true, 6]);
  const v6bad = policyWith({ ...base, 'example.com': [rec('64:ff9b::7f00:1')] }, { policy: { ipv6: true } });
  assert.equal((await v6bad.policy.decide('https://example.com/', { session: 's' })).reason, 'resolved_non_public');
  count('F', F_ROWS.length);
});

// ---- G. rebinding ------------------------------------------------------------------------------------------------------------------------------------
test('G — rebinding : l\'adresse validée est épinglée pour la session ; une réponse ultérieure non publique ne la remplace pas ; une seule résolution par décision ; pas d\'épingle partagée', async () => {
  // 1. public puis 127.0.0.1 : l'épingle tient, le résolveur n'est pas rappelé
  const flip = policyWith({ ...base, 'example.com': (n) => (n === 1 ? [rec(PUB)] : [rec('127.0.0.1')]) });
  const first = await flip.policy.decide('https://example.com/', { session: 's1' });
  const second = await flip.policy.decide('https://example.com/a', { session: 's1' });
  assert.deepEqual([first.allow, second.allow, second.address], [true, true, PUB]); assert.equal(flip.lookup.calls.length, 1, 'une seule résolution tant que l\'épingle est valide');
  // 2. après expiration : la nouvelle réponse est revalidée (privée ⇒ refusée) et l'épingle est abandonnée
  flip.clock.t += 31_000;
  const expired = await flip.policy.decide('https://example.com/', { session: 's1' });
  assert.deepEqual([expired.allow, expired.reason], [false, 'resolved_non_public']);
  assert.equal(flip.policy.pinned('s1', 'example.com'), null, 'aucune épingle ne survit à un refus');
  // 3. changement DNS légitime après expiration : nouvelle adresse publique acceptée
  const move = policyWith({ ...base, 'example.com': (n) => [rec(n === 1 ? '93.184.216.34' : '93.184.216.99')] });
  await move.policy.decide('https://example.com/', { session: 's' }); move.clock.t += 31_000;
  const moved = await move.policy.decide('https://example.com/', { session: 's' });
  assert.deepEqual([moved.allow, moved.address], [true, '93.184.216.99']);
  // 4. privé d'abord, public ensuite : le refus n'est jamais mémorisé comme autorisation, ni comme interdiction définitive
  const late = policyWith({ ...base, 'example.com': (n) => (n === 1 ? [rec('10.0.0.1')] : [rec(PUB)]) });
  assert.equal((await late.policy.decide('https://example.com/', { session: 's' })).allow, false);
  assert.equal((await late.policy.decide('https://example.com/', { session: 's' })).allow, true); assert.equal(late.lookup.calls.length, 2);
  // 5. sessions distinctes : aucune épingle partagée
  const two = policyWith({ ...base, 'example.com': (n) => [rec(n === 1 ? '93.184.216.34' : '93.184.216.50')] });
  const a = await two.policy.decide('https://example.com/', { session: 'A' }); const b = await two.policy.decide('https://example.com/', { session: 'B' });
  assert.deepEqual([a.address, b.address, two.lookup.calls.length], ['93.184.216.34', '93.184.216.50', 2]);
  assert.equal(two.policy.pinned('A', 'example.com').address, '93.184.216.34');
  // 6. une décision = une résolution, même avec plusieurs réponses ; l'adresse choisie fait partie des adresses validées
  const multi = policyWith({ ...base, 'example.com': [rec('93.184.216.34'), rec('93.184.216.35'), rec('93.184.216.36')] });
  const m = await multi.policy.decide('https://example.com/', { session: 's' });
  assert.equal(multi.lookup.calls.length, 1); assert.ok(['93.184.216.34', '93.184.216.35', '93.184.216.36'].includes(m.address));
  // 7. va-et-vient à chaque expiration : chaque décision est jugée sur sa propre réponse
  const pingpong = policyWith({ ...base, 'example.com': (n) => [rec(n % 2 ? PUB : '127.0.0.1')] });
  const seq = [];
  for (let i = 0; i < 4; i++) { seq.push((await pingpong.policy.decide('https://example.com/', { session: 's' })).allow); pingpong.clock.t += 31_000; }
  assert.deepEqual(seq, [true, false, true, false]);
  // 8. le nom envoyé au résolveur est celui de la liste blanche (ASCII normalisé), jamais la chaîne brute
  await policyWith(base).policy.decide('https://EXAMPLE.com./x', { session: 's' });
  const casing = policyWith(base); await casing.policy.decide('https://EXAMPLE.com./x', { session: 's' }); assert.deepEqual(casing.lookup.calls, ['example.com']);
  count('G', 8);
});

// ---- H. redirections ----------------------------------------------------------------------------------------------------------------------------------
const H_ROWS = [
  ['https://169.254.169.254/latest/meta-data/', 'ip_literal'], ['https://10.0.0.1/', 'ip_literal'], ['https://localhost/admin', 'reserved_name'], ['http://example.com/', 'scheme_not_allowed'],
  ['https://evil.com/', 'out_of_scope'], ['//evil.com/x', 'out_of_scope'], ['//169.254.169.254/', 'ip_literal'], [cred('user', 'pw'), 'credentials_not_allowed'],
  ['https://example.com:8443/', 'port_not_allowed'], ['data:text/html,x', 'scheme_not_allowed'], ['http://[', 'invalid_url'], ['', 'invalid_url'], [null, 'invalid_url'],
  ['https://exam\nple.com/x', 'invalid_url'], ['https://exam\tple.com/x', 'invalid_url'], ['//exam\rple.com/x', 'invalid_url'], ['https://exam ple.com/x', 'invalid_url'],
  ['https://%65xample.com/x', 'invalid_url'], ['/ok\nsplit', 'invalid_url'], ['https://example.com\\@evil.com/', 'invalid_url']
];

test('H — redirections : chaque saut est revalidé ; IP privée, localhost, http, autre domaine non listé, identifiants, port, schéma : refusés ; plafond de 5 sauts ; domaine listé mais résolu en privé : refusé', async () => {
  for (const [location, reason] of H_ROWS) {
    const { policy } = policyWith(base);
    const d = await policy.decideRedirect({ from: 'https://example.com/start', location, hops: 0, session: 's' });
    assert.deepEqual([JSON.stringify(location), d.allow, d.reason], [JSON.stringify(location), false, reason]);
  }
  const { policy, lookup } = policyWith(base);
  const rel = await policy.decideRedirect({ from: 'https://example.com/start', location: '/relative/path?x=1', hops: 0, session: 's' });
  assert.deepEqual([rel.allow, rel.host, rel.port], [true, 'example.com', 443]);
  assert.equal('url' in rel, false, 'la décision ne renvoie jamais l\'URL (chemin et requête restent chez l\'appelant)');
  const other = await policy.decideRedirect({ from: 'https://example.com/start', location: 'https://cdn.example.org/x', hops: 1, session: 's' });
  assert.deepEqual([other.allow, other.host], [true, 'cdn.example.org']);
  assert.equal((await policy.decideRedirect({ from: 'https://example.com/', location: '/ok', hops: 4, session: 's' })).allow, true, 'cinquième saut accepté');
  const sixth = await policy.decideRedirect({ from: 'https://example.com/', location: '/ok', hops: 5, session: 's' });
  assert.deepEqual([sixth.allow, sixth.reason], [false, 'too_many_redirects']);
  assert.equal(lookup.calls.includes('evil.com'), false, 'un domaine non listé n\'est même pas résolu');
  const priv = policyWith({ ...base, 'cdn.example.org': [rec('10.0.0.1')] });
  const viaPrivate = await priv.policy.decideRedirect({ from: 'https://example.com/', location: 'https://cdn.example.org/x', hops: 0, session: 's' });
  assert.deepEqual([viaPrivate.allow, viaPrivate.reason], [false, 'resolved_non_public']);
  count('H', H_ROWS.length);
});

// ---- I. porte de sécurité (condition C3) ----------------------------------------------------------------------------------------------------
const healthy = () => ({ halted: false, recovering: false, recovery: { interrupted: [], terminated: 2, residual: [], unidentified: [], corrupt: [], errors: [], tableOk: true, complete: true }, tracking: { writeErrors: 0 } });
const GATE_ROWS = [
  ['aucun état', null, ['status_unavailable']], ['récupération en cours', { ...healthy(), recovering: true }, ['recovering']], ['arrêt d\'urgence', { ...healthy(), halted: true }, ['emergency_stop']],
  ['récupération jamais faite', { ...healthy(), recovery: null }, ['recovery_pending']], ['processus résiduel', { ...healthy(), recovery: { ...healthy().recovery, residual: [{ pid: 1 }] } }, ['residual_processes']],
  ['processus non identifié', { ...healthy(), recovery: { ...healthy().recovery, unidentified: [{ pid: 1 }] } }, ['unidentified_processes']],
  ['erreurs de récupération', { ...healthy(), recovery: { ...healthy().recovery, errors: ['x'] } }, ['recovery_errors']],
  ['registre corrompu', { ...healthy(), recovery: { ...healthy().recovery, corrupt: [{ file: 'a' }] } }, ['registry_corrupt']],
  ['table des processus indisponible', { ...healthy(), recovery: { ...healthy().recovery, tableOk: false } }, ['recovery_incomplete']],
  ['récupération incomplète', { ...healthy(), recovery: { ...healthy().recovery, complete: false } }, ['recovery_incomplete']],
  ['erreur d\'écriture du registre', { ...healthy(), tracking: { writeErrors: 1 } }, ['registry_write_errors']],
  ['pas de registre', { halted: false, recovering: false, recovery: null }, ['registry_missing']]
];

test('I — porte de sécurité C3 : tant que la récupération des processus est incertaine, aucune destination n\'est autorisée ; elle se rouvre d\'elle-même quand l\'état redevient sain', async () => {
  for (const [label, status, reasons] of GATE_ROWS) {
    const g = egressGate(status);
    assert.equal(g.open, false, label); for (const r of reasons) assert.ok(g.reasons.includes(r), `${label} : ${r} attendu dans ${g.reasons}`);
  }
  const multi = egressGate({ ...healthy(), halted: true, recovering: true, tracking: { writeErrors: 3 } });
  assert.deepEqual([...multi.reasons].sort(), ['emergency_stop', 'recovering', 'registry_write_errors']);
  assert.deepEqual(egressGate(healthy()), { open: true, reasons: [] }, 'des orphelins arrêtés avec succès ne ferment pas la porte');
  // la décision du module obéit à la porte, sans même résoudre
  let state = { ...healthy(), recovering: true };
  const { policy, lookup } = policyWith(base, { policy: { gate: () => egressGate(state) } });
  const closed = await policy.decide('https://example.com/', { session: 's' });
  assert.deepEqual([closed.allow, closed.reason], [false, 'egress_closed']); assert.equal(lookup.calls.length, 0);
  assert.equal((await policy.decideRedirect({ from: 'https://example.com/', location: '/x', hops: 0, session: 's' })).reason, 'egress_closed');
  assert.equal((await policy.decideAuthority('example.com:443', { session: 's' })).reason, 'egress_closed');
  state = healthy(); assert.equal((await policy.decide('https://example.com/', { session: 's' })).allow, true);
  // une porte qui lève une exception, ou qui renvoie n'importe quoi, est FERMÉE
  for (const gate of [() => { throw new Error('boom'); }, () => undefined, () => ({ open: 'oui' }), async () => ({ open: true })]) {
    const p = policyWith(base, { policy: { gate } }).policy;
    assert.deepEqual([(await p.decide('https://example.com/', { session: 's' })).allow], [false]);
  }
  count('I', GATE_ROWS.length);
});

// ---- J. journal ----------------------------------------------------------------------------------------------------------------------------------------
test('J — journal : ni chemin, ni requête, ni identifiants, ni fragment ; borné ; codes stables ; copie défensive', async () => {
  const { policy } = policyWith(base, { policy: { journalMax: 5 } });
  await policy.decide(`${cred('user', 'pwSECRET')}private/page?session=XYZ123#frag`, { session: 's' });
  await policy.decide('https://example.com/dossier-prive/page?v=ABC789', { session: 's' });
  await policy.decide('https://evil.com/steal?cookie=SESS999', { session: 's' });
  await policy.decide('https://127.0.0.1:8080/admin?x=1', { session: 's' });
  await policy.decide('https://exam\nple.com/', { session: 's' });
  const dump = JSON.stringify(policy.journal());
  for (const leak of ['pwSECRET', 'private', 'XYZ123', 'frag', 'dossier-prive', 'ABC789', 'steal', 'SESS999', 'admin', '8080', 'user']) assert.equal(dump.includes(leak), false, `le journal ne doit pas contenir « ${leak} »`);
  for (const e of policy.journal()) {
    assert.deepEqual(Object.keys(e).sort(), ['allow', 'host', 'port', 'reason', 't']);
    assert.ok(Object.values(REASONS).includes(e.reason), `code instable : ${e.reason}`);
  }
  for (let i = 0; i < 12; i++) await policy.decide('https://evil.com/', { session: 's' });
  assert.equal(policy.journal().length, 5, 'journal borné');
  policy.journal().length = 0; policy.journal()[0].host = 'altéré';
  assert.notEqual(policy.journal()[0].host, 'altéré', 'le journal rendu est une copie');
  count('J', 4);
});

// ---- Invariants transversaux ------------------------------------------------------------------------------------------------------------------------
test('I1 / I12 — refus par défaut : sans liste blanche rien ne passe ; toute erreur interne refuse ; le module ne contient aucune capacité réseau', async () => {
  const lookup = lookupOf(base);
  const bare = createEgressPolicy({ lookup });
  for (const target of ['https://example.com/', 'https://8.8.8.8/', 'https://localhost/']) assert.equal((await bare.decide(target, { session: 's' })).allow, false, target);
  assert.equal(lookup.calls.length, 0, 'aucune résolution quand la liste blanche est vide');
  assert.equal((await policyWith(base).policy.decide(undefined, { session: 's' })).allow, false);
  assert.equal((await policyWith(base).policy.decide({}, { session: 's' })).allow, false);
  assert.equal((await policyWith(base).policy.decide('https://example.com/', {})).allow, false, 'une session est obligatoire (pas d\'épingle partagée)');
  assert.equal((await policyWith(base).policy.decide('https://example.com/')).allow, false);
  // pureté : aucun module réseau importé, aucun appel de connexion
  const source = readFileSync(fileURLToPath(new URL('../src/egress-policy.js', import.meta.url)), 'utf8');
  assert.deepEqual(source.match(/from\s+'(node:[a-z/]+)'/g)?.sort(), ["from 'node:net'", "from 'node:url'"], 'seuls node:net (isIP) et node:url (domainToASCII) sont importés');
  for (const forbidden of [/node:dns/, /node:http/, /node:https/, /node:tls/, /node:dgram/, /node:child_process/, /\bfetch\s*\(/, /createConnection/, /\.connect\s*\(/, /\bsocket\b/i]) assert.equal(forbidden.test(source), false, `interdit dans le module : ${forbidden}`);
});

test('Catalogue — au moins 60 cas adverses au total et les minimums de chaque catégorie du protocole (A 20, B 15, C 20, D 14, E 14, F 10, G 6, H 12, I 6, J 4)', () => {
  const MIN = { A: 20, B: 15, C: 20, D: 14, E: 14, F: 10, G: 6, H: 12, I: 6, J: 4 };
  for (const [cat, min] of Object.entries(MIN)) assert.ok((COUNTS[cat] ?? 0) >= min, `catégorie ${cat} : ${COUNTS[cat] ?? 0} cas exécutés, ${min} requis`);
  const total = Object.values(COUNTS).reduce((a, b) => a + b, 0);
  assert.ok(total >= 121, `catalogue : ${total} cas exécutés, 121 requis par le protocole (plancher du propriétaire : 60)`);
});

test('une résolution simultanée partage son épingle et une session close reste sans épingle', async () => {
  const answer = Promise.withResolvers();
  let calls = 0;
  const policy = createEgressPolicy({
    allowlist: ['example.com'],
    lookup: () => { calls++; return answer.promise; }
  });
  const a = policy.decideAuthority('example.com:443', { session: 'retired' });
  const b = policy.decideAuthority('example.com:443', { session: 'retired' });
  const c = policy.decideAuthority('example.com:443', { session: 'current' });
  await Promise.resolve();
  policy.endSession('retired');
  answer.resolve([rec(PUB)]);
  const results = await Promise.all([a, b, c]);
  assert.equal(calls, 2);
  assert.deepEqual(results.map(result => result.allow), [false, false, true]);
  assert.equal(policy.pinned('retired', 'example.com'), null);
  assert.equal(policy.pinned('current', 'example.com').address, PUB);
});
