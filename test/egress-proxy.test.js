// Phase 14.2 — niveau L2 du protocole docs/PROTOCOLE-EVASION-RESEAU.md : le proxy de sortie face à de FAUX serveurs locaux et à un FAUX serveur DNS local (UDP).
// Aucun accès Internet : la seule couche réseau réelle est la boucle locale. Le transport sortant est injecté (`dial`) APRÈS la décision, pour joindre le faux serveur
// d'origine au lieu de l'adresse publique épinglée ; il ne peut contourner aucune protection (les tests le prouvent : une adresse privée n'atteint jamais `dial`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import dgram from 'node:dgram';
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEgressPolicy, egressGate } from '../src/egress-policy.js';
import { createEgressProxy } from '../src/egress-proxy.js';
import { createEgressResolver } from '../src/egress-resolver.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, label, ms = 3000) => { const end = Date.now() + ms; while (!cond()) { if (Date.now() > end) throw new Error(`délai dépassé : ${label}`); await sleep(10); } };
const rec = (address) => ({ address, family: address.includes(':') ? 6 : 4 });
const PUB = '93.184.216.34';
const BASE = { 'example.com': [rec(PUB)], 'cdn.example.org': [rec('93.184.216.35')], 'other.example.net': [rec('93.184.216.36')] };
const ALLOW = ['example.com', 'cdn.example.org', 'other.example.net'];
const open = { open: true, reasons: [] };
const live = new Set(); // tout ce qui est ouvert est fermé à la fin de chaque test
const track = (x) => { live.add(x); return x; };

// Faux serveur d'origine : écho, ou « firehose » (envoie sans fin) ; enregistre ce qu'il reçoit et le nombre de connexions.
async function fakeOrigin({ firehose = false } = {}) {
  const o = { received: Buffer.alloc(0), connections: 0, closed: 0, sockets: new Set() };
  o.server = net.createServer((s) => {
    o.connections += 1; o.sockets.add(s); track(s);
    s.on('error', () => {}); s.on('close', () => { o.closed += 1; o.sockets.delete(s); });
    s.on('data', (d) => { o.received = Buffer.concat([o.received, d]); if (!firehose) s.write(d); });
    if (firehose) { const block = Buffer.alloc(16 * 1024, 0x61); const pump = () => { while (!s.destroyed && s.write(block)) { /* continue */ } if (!s.destroyed) s.once('drain', pump); }; pump(); }
  });
  await new Promise((r) => o.server.listen(0, '127.0.0.1', r));
  o.port = o.server.address().port;
  track({ destroy: () => { for (const s of o.sockets) s.destroy(); o.server.close(); } });
  return o;
}

function lookupOf(table) {
  const calls = [];
  const fn = async (host) => { calls.push(host); const r = table[host]; if (r instanceof Error) throw r; return typeof r === 'function' ? r(calls.length) : (r ?? []); };
  fn.calls = calls;
  return fn;
}

async function rig({ table = BASE, limits = {}, gate = () => open, dial, ipv6 = false, policy: popts = {}, registrar = async () => ({ ok: true }), origin = null, resolver = null, lookup = null } = {}) {
  const clock = { t: 1_000_000 };
  const lk = lookup ?? lookupOf(table);
  const policy = createEgressPolicy({ allowlist: ALLOW, lookup: lk, now: () => clock.t, ipv6, ...popts });
  const org = origin ?? await fakeOrigin();
  const dials = [];
  const transport = dial ?? (async () => net.connect(org.port, '127.0.0.1'));
  const proxy = createEgressProxy({ policy, gate, registrar, resolver, ipv6, limits, now: () => clock.t, dial: async (target) => { dials.push(target); return transport(target); } });
  await proxy.start(); proxy.open();
  track({ destroy: () => { proxy.stop().catch(() => {}); } });
  return { proxy, policy, clock, origin: org, dials, lookup: lk, port: proxy.address().port };
}
const ids = (n = 1) => ({ agent: `agent-${n}`, missionId: `mission-${n}`, runId: `run-${n}`, sessionId: `session-${n}` });
const basic = (g) => 'Basic ' + Buffer.from(`${g.username}:${g.password}`).toString('base64');

// Client CONNECT brut. Résultat : { status, headers, reason, socket, rest } ; status null si la connexion est fermée sans réponse.
function connectVia(port, authority, { auth, headers = {}, raw = null, wait = 2000 } = {}) {
  return new Promise((resolve) => {
    const socket = track(net.connect(port, '127.0.0.1'));
    let buf = Buffer.alloc(0), settled = false;
    const finish = (extra = {}) => {
      if (settled) return; settled = true; clearTimeout(timer);
      const text = buf.toString('latin1'), end = text.indexOf('\r\n\r\n');
      if (end < 0) return resolve({ status: null, headers: {}, reason: null, socket, rest: buf, ...extra });
      const [line, ...hl] = text.slice(0, end).split('\r\n'), hs = Object.fromEntries(hl.map((l) => [l.slice(0, l.indexOf(':')).toLowerCase(), l.slice(l.indexOf(':') + 1).trim()]));
      resolve({ status: Number(/^HTTP\/1\.1 (\d{3})/.exec(line)?.[1] ?? 0), headers: hs, reason: hs['x-archipel-egress-reason'] ?? null, socket, rest: buf.subarray(end + 4), ...extra });
    };
    const timer = setTimeout(() => finish({ timedOut: true }), wait);
    socket.on('error', () => finish());
    socket.on('close', () => finish());
    socket.on('data', (d) => { buf = Buffer.concat([buf, d]); if (buf.includes('\r\n\r\n')) finish(); });
    const head = raw ?? `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${auth ? `Proxy-Authorization: ${auth}\r\n` : ''}${Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`;
    socket.write(head);
  });
}
const readFor = (socket, ms) => new Promise((resolve) => { let n = 0; const on = (d) => { n += d.length; }; socket.on('data', on); setTimeout(() => { socket.off('data', on); resolve(n); }, ms); });
const closedWithin = (socket, ms) => new Promise((resolve) => { if (socket.destroyed) return resolve(true); const t = setTimeout(() => resolve(false), ms); socket.once('close', () => { clearTimeout(t); resolve(true); }); });
const echo = async (socket, text) => new Promise((resolve) => { socket.once('data', (d) => resolve(d.toString())); socket.write(text); });
const dump = (o) => JSON.stringify(o);

test.afterEach(async () => { for (const x of [...live]) { try { x.destroy?.(); } catch { /* déjà fermé */ } live.delete(x); } await sleep(20); });

// ---- 1. refus par défaut, démarrage, enregistrement ------------------------------------------------------------------------------------------------
test('L2-1 — fermé au départ : rien ne passe avant open(), aucune autorisation ne peut être émise', async () => {
  const policy = createEgressPolicy({ allowlist: ALLOW, lookup: lookupOf(BASE) });
  const dials = [];
  const proxy = createEgressProxy({ policy, gate: () => open, registrar: async () => ({ ok: true }), dial: async (t) => { dials.push(t); throw new Error('ne doit pas être appelé'); } });
  await proxy.start(); track({ destroy: () => proxy.stop().catch(() => {}) });
  assert.equal(proxy.status().state, 'closed');
  assert.throws(() => proxy.grant(ids()), /fermée/);
  const r = await connectVia(proxy.address().port, 'example.com:443', { auth: 'Basic AAAA' });
  assert.equal(r.status, 503);
  assert.equal(r.reason, 'egress_closed');
  assert.deepEqual(dials, []);
  // tel qu'il est créé par server.js : jamais démarré. Même « ouvert » par l'orchestrateur, il n'émet aucune autorisation et n'écoute pas.
  const idle = createEgressProxy({ policy, gate: () => open, dial: async () => null });
  idle.open();
  assert.equal(idle.address(), null);
  assert.throws(() => idle.grant(ids()), /pas démarré/);
  await assert.rejects(() => idle.start(), /refus/, 'sans inscripteur, il ne démarre pas');
});

test('L2-2 — le proxy n\'écoute pas sans inscription vérifiée au registre durable, ni sans liste blanche', async () => {
  const mk = (over = {}) => createEgressProxy({ policy: createEgressPolicy({ allowlist: ALLOW, lookup: lookupOf(BASE) }), gate: () => open, dial: async () => null, ...over });
  const refused = [
    ['aucun inscripteur', mk({ registrar: undefined })],
    ['inscription refusée', mk({ registrar: async () => ({ ok: false, reason: 'écriture impossible' }) })],
    ['inscription qui plante', mk({ registrar: async () => { throw new Error('disque plein'); } })],
    ['résultat ambigu', mk({ registrar: async () => ({ ok: 'true' }) })],
    ['liste blanche vide', createEgressProxy({ policy: createEgressPolicy({ allowlist: [], lookup: lookupOf(BASE) }), registrar: async () => ({ ok: true }), dial: async () => null })]
  ];
  for (const [label, p] of refused) {
    await assert.rejects(() => p.start(), /refus/, label);
    assert.equal(p.address(), null, `${label} : aucune écoute`);
    assert.equal(p.status().registered, false, label);
  }
  // pendant l'inscription (lente), le port n'est pas encore ouvert : aucune connexion ne peut arriver avant la vérification d'identité
  let release; const gateOpen = new Promise((r) => { release = r; });
  const slow = mk({ registrar: async () => { await gateOpen; return { ok: true }; } });
  const starting = slow.start();
  await sleep(60);
  assert.equal(slow.address(), null);
  release(); await starting;
  assert.ok(slow.address()?.port > 0);
  await slow.stop();
});

// ---- 2. authentification : l'identité est prouvée, jamais déclarée ---------------------------------------------------------------------------------
test('L2-3 — authentification obligatoire : sans jeton, mauvais jeton, jeton mal formé → 407, aucune connexion sortante', async () => {
  const r = await rig();
  const g = r.proxy.grant(ids());
  const bad = [
    undefined, 'Basic', 'Basic !!!', 'Bearer ' + g.password, 'Basic ' + Buffer.from(`${g.username}:wrong`).toString('base64'),
    'Basic ' + Buffer.from(`000000000000000000:${g.password}`).toString('base64'), 'Basic ' + Buffer.from(g.username).toString('base64'),
    'Basic ' + Buffer.from(`:${g.password}`).toString('base64'), 'Basic ' + 'A'.repeat(500), `Basic ${Buffer.from(`${g.username}:${g.password}`).toString('base64')} extra`
  ];
  for (const auth of bad) {
    const x = await connectVia(r.port, 'example.com:443', { auth });
    assert.equal(x.status, 407, String(auth));
    assert.equal(x.reason, 'proxy_auth_required');
  }
  assert.equal(r.dials.length, 0);
  assert.equal(r.lookup.calls.length, 0, 'aucune résolution pour un client non authentifié');
  const ok = await connectVia(r.port, 'example.com:443', { auth: basic(g) });
  assert.equal(ok.status, 200);
});

test('L2-4 — l\'identité déclarée par le client est ignorée : en-têtes de session/exécution factices sans effet', async () => {
  const r = await rig();
  const a = r.proxy.grant(ids(1)), b = r.proxy.grant(ids(2));
  const lies = { 'X-Archipel-Session': 'session-2', 'X-Archipel-Run': 'run-2', 'X-Archipel-Agent': 'agent-2', 'X-Forwarded-For': '10.0.0.1' };
  const x = await connectVia(r.port, 'example.com:443', { auth: basic(a), headers: lies });
  assert.equal(x.status, 200);
  assert.equal(r.lookup.calls.length, 1);
  // la session de A est épinglée : une 2e connexion de A ne résout pas à nouveau ; B (session différente) résout de son côté
  const y = await connectVia(r.port, 'example.com:443', { auth: basic(a) });
  assert.equal(y.status, 200);
  assert.equal(r.lookup.calls.length, 1, 'même autorisation : épingle réutilisée, aucune résolution supplémentaire');
  const z = await connectVia(r.port, 'example.com:443', { auth: basic(b), headers: { 'X-Archipel-Session': 'session-1' } });
  assert.equal(z.status, 200);
  assert.equal(r.lookup.calls.length, 2, 'autre session : résolution séparée (aucune épingle partagée)');
});

// ---- 3. tunnel, jeton jamais relayé, adresse épinglée ------------------------------------------------------------------------------------------------
test('L2-5 — tunnel autorisé : octets relayés tels quels, jeton et en-têtes jamais transmis à la destination, connexion vers l\'adresse épinglée', async () => {
  const r = await rig();
  const g = r.proxy.grant(ids());
  const x = await connectVia(r.port, 'example.com:443', { auth: basic(g), headers: { 'User-Agent': 'canari-ua', Cookie: 'canari=1' } });
  assert.equal(x.status, 200);
  assert.equal(await echo(x.socket, 'bonjour-destination'), 'bonjour-destination');
  assert.equal(r.origin.received.toString(), 'bonjour-destination', 'la destination ne reçoit QUE le flux du client');
  const seen = r.origin.received.toString('latin1');
  for (const secret of [g.password, g.username, 'Proxy-Authorization', 'CONNECT', 'canari-ua', 'Cookie', 'Basic']) assert.ok(!seen.includes(secret), `non transmis : ${secret}`);
  assert.deepEqual(r.dials, [{ address: PUB, family: 4, port: 443 }], 'une seule connexion sortante, vers l\'IP validée, port 443, sans nom d\'hôte');
  assert.equal(r.lookup.calls.length, 1);
  x.socket.destroy();
});

test('L2-6 — octets envoyés dans la même salve que la requête CONNECT : relayés et comptés', async () => {
  const r = await rig();
  const g = r.proxy.grant(ids());
  const head = `CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\nProxy-Authorization: ${basic(g)}\r\n\r\nSALVE`;
  const x = await connectVia(r.port, null, { raw: head });
  assert.equal(x.status, 200);
  await until(() => r.origin.received.length >= 5, 'salve relayée');
  assert.equal(r.origin.received.toString(), 'SALVE');
  assert.ok(r.proxy.status().totals.bytesUp >= 5);
});

// ---- 4. port, méthode, autorités mal formées ------------------------------------------------------------------------------------------------------------
test('L2-7 — HTTPS CONNECT uniquement, port 443 uniquement ; autres méthodes → 405', async () => {
  const r = await rig();
  const g = r.proxy.grant(ids());
  for (const p of [80, 8443, 444, 0, 22, 25, 65535, 65536, 4430]) {
    const x = await connectVia(r.port, `example.com:${p}`, { auth: basic(g) });
    assert.ok(x.status === null || (x.status >= 400 && x.status < 500), `port ${p} → ${x.status}`);
  }
  for (const method of ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'HEAD', 'TRACE']) {
    const x = await connectVia(r.port, null, { raw: `${method} http://example.com/ HTTP/1.1\r\nHost: example.com\r\nProxy-Authorization: ${basic(g)}\r\n\r\n` });
    assert.equal(x.status, 405, method);
    assert.equal(x.headers.allow, 'CONNECT');
  }
  assert.deepEqual(r.dials, []);
  assert.equal(r.lookup.calls.length <= 9, true);
  const ok = await connectVia(r.port, 'example.com:443', { auth: basic(g) });
  assert.equal(ok.status, 200);
});

test('L2-8 — autorités CONNECT mal formées ou hostiles : jamais de connexion sortante', async () => {
  const r = await rig();
  const g = r.proxy.grant(ids());
  const authorities = [
    'example.com:443@evil.example.org', 'evil.example.org:443', 'localhost:443', '127.0.0.1:443', '[::1]:443', '[::ffff:127.0.0.1]:443', '2130706433:443', '0x7f.1:443', '10.0.0.1:443',
    '169.254.169.254:443', 'example.com:443/chemin', 'example.com%2f:443', 'exa mple.com:443', 'example.com:+443', 'example.com:4 43', ':443', 'example.com', 'example.com:', '*.example.com:443',
    'example.com:443:443', 'user@example.com:443', 'http://example.com:443', 'https://example.com', '/example.com:443', 'example.com\\@evil.example.org:443', 'a'.repeat(300) + '.com:443',
    'example.com:443\u0000', 'ex\tample.com:443', 'example.com:0x1bb', 'example.com:44３'
  ];
  for (const a of authorities) {
    const x = await connectVia(r.port, a, { auth: basic(g), wait: 600 });
    assert.notEqual(x.status, 200, `refusé : ${JSON.stringify(a)} -> ${x.status}`);
  }
  assert.deepEqual(r.dials, [], 'aucune connexion sortante pour aucune autorité hostile');
  // contrebande de requête : une 2e requête CONNECT collée à la première (même salve) n'est JAMAIS analysée comme requête ; ce sont des octets de tunnel pour la seule destination autorisée
  const second = `CONNECT evil.example.org:443 HTTP/1.1\r\nProxy-Authorization: ${basic(g)}\r\n\r\n`;
  const smuggle = await connectVia(r.port, null, { raw: `CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\nProxy-Authorization: ${basic(g)}\r\n\r\n${second}`, wait: 600 });
  assert.equal(smuggle.status, 200);
  await until(() => r.origin.received.length >= second.length, 'octets relayés');
  assert.equal(r.origin.received.toString('latin1'), second.replace(basic(g), basic(g)), 'relayés tels quels à example.com, sans décision pour evil.example.org');
  assert.equal(r.dials.length, 1, 'une seule connexion sortante');
  assert.equal(r.lookup.calls.filter((h) => h !== 'example.com').length, 0, 'aucune résolution pour un autre nom');
  smuggle.socket.destroy();
});

// ---- 5. destinations privées, DNS rebinding, aucune résolution en trop ---------------------------------------------------------------------------
test('L2-9 — destinations privées ou réservées après résolution : refusées avant toute connexion (aucune exception pour les tests)', async () => {
  const blocked = ['10.0.0.5', '127.0.0.1', '169.254.169.254', '192.168.1.1', '172.16.0.9', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', 'fe80::1', 'fc00::1', '::ffff:10.0.0.1'];
  for (const address of blocked) {
    const r = await rig({ table: { ...BASE, 'example.com': [rec(address)] }, ipv6: true, policy: { ipv6: true } });
    const g = r.proxy.grant(ids());
    const x = await connectVia(r.port, 'example.com:443', { auth: basic(g) });
    assert.equal(x.status, 403, address);
    assert.equal(x.reason, 'resolved_non_public', address);
    assert.deepEqual(r.dials, [], address);
  }
  // réponse mixte : une seule adresse privée suffit à tout refuser
  const mixed = await rig({ table: { ...BASE, 'example.com': [rec(PUB), rec('10.1.1.1')] } });
  const gm = mixed.proxy.grant(ids());
  assert.equal((await connectVia(mixed.port, 'example.com:443', { auth: basic(gm) })).status, 403);
  assert.deepEqual(mixed.dials, []);
});

test('L2-10 — DNS rebinding : l\'adresse validée est épinglée ; une nouvelle réponse privée est refusée ; aucune résolution au moment de la connexion', async () => {
  const r = await rig({ table: { ...BASE, 'example.com': (n) => (n === 1 ? [rec(PUB)] : [rec('127.0.0.1')]) } });
  const g = r.proxy.grant(ids());
  const first = await connectVia(r.port, 'example.com:443', { auth: basic(g) });
  assert.equal(first.status, 200);
  const second = await connectVia(r.port, 'example.com:443', { auth: basic(g) });
  assert.equal(second.status, 200, 'épingle encore valable : même adresse validée');
  assert.equal(r.lookup.calls.length, 1, 'aucune résolution supplémentaire entre la validation et la connexion');
  assert.deepEqual(r.dials.map((d) => d.address), [PUB, PUB]);
  r.clock.t += 31_000; // l'épingle expire : une nouvelle résolution est nécessaire, et elle renvoie une adresse privée
  const third = await connectVia(r.port, 'example.com:443', { auth: basic(g) });
  assert.equal(third.status, 403);
  assert.equal(third.reason, 'resolved_non_public');
  assert.equal(r.dials.length, 2);
  // une autre session ne profite d'aucune épingle ni d'aucune fenêtre : elle résout elle-même et est refusée
  const g2 = r.proxy.grant(ids(2));
  assert.equal((await connectVia(r.port, 'example.com:443', { auth: basic(g2) })).status, 403);
});

test('L2-11 — défense en profondeur : même si la politique se trompait, le proxy revérifie l\'adresse, le port et la famille avant de se connecter', async () => {
  const wrong = (answer) => ({ decideAuthority: async () => ({ allow: true, reason: 'allowed', host: 'example.com', port: 443, address: PUB, family: 4, ...answer }), allowlist: () => ['example.com'], reset() {}, journal: () => [] });
  const cases = [{ address: '10.0.0.1' }, { address: '127.0.0.1' }, { address: '::1', family: 6 }, { port: 8443 }, { port: 80 }, { family: 6 }, { address: 'pas-une-adresse' }, { address: PUB, family: 6 }, { address: '2606:2800:220:1:248:1893:25c8:1946', family: 4 }, { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 }];
  for (const answer of cases) {
    const dials = [];
    const proxy = createEgressProxy({ policy: wrong(answer), gate: () => open, registrar: async () => ({ ok: true }), dial: async (t) => { dials.push(t); return net.connect(1, '127.0.0.1'); } });
    await proxy.start(); proxy.open(); track({ destroy: () => proxy.stop().catch(() => {}) });
    const g = proxy.grant(ids());
    const x = await connectVia(proxy.address().port, 'example.com:443', { auth: basic(g) });
    assert.equal(x.status, 403, dump(answer));
    assert.deepEqual(dials, [], dump(answer));
    await proxy.stop();
  }
});

test('L2-11b — le journal n\'enregistre jamais un nom d\'hôte de forme douteuse, même fourni par la politique', async () => {
  const hostile = ['<script>alert(1)</script>', 'exemple.com\r\nX-Forgé: 1', 'a'.repeat(300), 'HÔTE.example', 'a b', '', null, 42];
  for (const host of hostile) {
    const policy = { decideAuthority: async () => ({ allow: false, reason: 'not_allowlisted', host, port: 443 }), allowlist: () => ['example.com'], reset() {}, journal: () => [] };
    const proxy = createEgressProxy({ policy, gate: () => open, registrar: async () => ({ ok: true }), dial: async () => null });
    await proxy.start(); proxy.open(); track({ destroy: () => proxy.stop().catch(() => {}) });
    const g = proxy.grant(ids());
    assert.equal((await connectVia(proxy.address().port, 'example.com:443', { auth: basic(g) })).status, 403);
    const entry = proxy.journal().find((e) => e.outcome === 'denied' && e.reason === 'not_allowlisted');
    assert.equal(entry.host, null, dump(host));
    await proxy.stop();
  }
});

test('L2-12 — IPv6 désactivé par défaut : une destination IPv6 publique est refusée', async () => {
  const r = await rig({ table: { ...BASE, 'example.com': [rec('2606:2800:220:1:248:1893:25c8:1946')] } });
  const g = r.proxy.grant(ids());
  const x = await connectVia(r.port, 'example.com:443', { auth: basic(g) });
  assert.equal(x.status, 403);
  assert.deepEqual(r.dials, []);
});

// ---- 6. isolation, portée, expiration, révocation ------------------------------------------------------------------------------------------------------
test('L2-13 — isolation des sessions : portée limitée à un sous-ensemble de la liste blanche ; révocation d\'une exécution sans effet sur une autre', async () => {
  const r = await rig();
  const a = r.proxy.grant({ ...ids(1) }), b = r.proxy.grant({ ...ids(2), hosts: ['cdn.example.org'] });
  assert.throws(() => r.proxy.grant({ ...ids(3), hosts: ['evil.example.org'] }), /liste blanche/);
  assert.throws(() => r.proxy.grant({ ...ids(3), hosts: [] }), /invalide/);
  for (const bad of [{ agent: '' }, { agent: 'a b' }, { runId: 'x\nrun' }, { missionId: 'm'.repeat(80) }, { sessionId: 5 }, { agent: undefined }]) assert.throws(() => r.proxy.grant({ ...ids(3), ...bad }), /invalide/, dump(bad));
  const denied = await connectVia(r.port, 'example.com:443', { auth: basic(b) });
  assert.equal(denied.status, 403);
  assert.equal(denied.reason, 'not_granted');
  const ta = await connectVia(r.port, 'example.com:443', { auth: basic(a) });
  const tb = await connectVia(r.port, 'cdn.example.org:443', { auth: basic(b) });
  assert.equal(ta.status, 200); assert.equal(tb.status, 200);
  assert.equal(r.proxy.revokeRun('run-1'), 1);
  assert.ok(await closedWithin(ta.socket, 500), 'le tunnel de l\'exécution révoquée est fermé aussitôt');
  assert.equal(await echo(tb.socket, 'toujours-là'), 'toujours-là', 'l\'autre exécution n\'est pas touchée');
  assert.equal((await connectVia(r.port, 'example.com:443', { auth: basic(a) })).status, 407, 'jeton révoqué refusé');
  assert.equal(r.proxy.revokeSession('session-2'), 1);
  assert.ok(await closedWithin(tb.socket, 500));
});

test('L2-14 — jeton expiré refusé ; tunnel ouvert coupé à l\'expiration ; révocation immédiate', async () => {
  const r = await rig();
  const g = r.proxy.grant({ ...ids(), ttlMs: 5000 });
  const t = await connectVia(r.port, 'example.com:443', { auth: basic(g) });
  assert.equal(t.status, 200);
  r.clock.t += 6000;
  assert.equal((await connectVia(r.port, 'example.com:443', { auth: basic(g) })).status, 407, 'expiré');
  assert.ok(await closedWithin(t.socket, 1500), 'tunnel ouvert coupé par le balayage d\'expiration');
  assert.ok(r.proxy.status().closedByReason.expired >= 1);
  const g2 = r.proxy.grant(ids(2));
  const t2 = await connectVia(r.port, 'example.com:443', { auth: basic(g2) });
  assert.equal(r.proxy.revoke(g2.id), 1);
  assert.equal(r.proxy.status().connections.active, 0, 'révocation synchrone');
  assert.ok(await closedWithin(t2.socket, 500));
  assert.equal((await connectVia(r.port, 'example.com:443', { auth: basic(g2) })).status, 407);
  assert.throws(() => r.proxy.grant({ ...ids(), ttlMs: -1 }), /durée/);
  const long = r.proxy.grant({ ...ids(5), ttlMs: 10 ** 12 });
  assert.ok(long.expiresAt - r.clock.t <= 30 * 60_000, 'durée plafonnée');
});

// ---- 7. connexions incomplètes ou excessives, plafonds ---------------------------------------------------------------------------------------------------
test('L2-15 — connexions incomplètes, trop nombreuses ou démesurées : coupées sans bloquer le service', async () => {
  const r = await rig({ limits: { handshakeMs: 250, maxPending: 4 } });
  const g = r.proxy.grant(ids());
  const idle = Array.from({ length: 4 }, () => track(net.connect(r.port, '127.0.0.1')));
  await sleep(60);
  const extra = Array.from({ length: 4 }, () => track(net.connect(r.port, '127.0.0.1')));
  extra.forEach((s) => s.on('error', () => {}));
  await sleep(150);
  assert.ok(extra.filter((s) => s.destroyed).length >= 3, 'les connexions au-delà du plafond sont refusées aussitôt');
  for (const s of idle) assert.ok(await closedWithin(s, 800), 'connexion muette coupée par le délai');
  // requête lente : jamais terminée
  const slow = track(net.connect(r.port, '127.0.0.1')); slow.on('error', () => {});
  slow.write('CONNECT example.com:443 HTTP/1.1\r\nProxy-Auth');
  assert.ok(await closedWithin(slow, 1000));
  // en-têtes démesurés
  const big = track(net.connect(r.port, '127.0.0.1')); big.on('error', () => {});
  big.write('CONNECT example.com:443 HTTP/1.1\r\n' + 'X-Junk: ' + 'a'.repeat(40_000) + '\r\n\r\n');
  assert.ok(await closedWithin(big, 1000));
  const mid = track(net.connect(r.port, '127.0.0.1')); mid.on('error', () => {});
  mid.write('CONNECT example.com:443 HTTP/1.1\r\nProxy-Authorization: ' + basic(g) + '\r\nX-Junk: ' + 'a'.repeat(12_000) + '\r\n\r\n');
  assert.ok(await closedWithin(mid, 1000), 'en-têtes de 12 Kio : au-delà de la limite du proxy (8 Kio)');
  await sleep(100);
  assert.equal(r.proxy.status().connections.pending, 0);
  const ok = await connectVia(r.port, 'example.com:443', { auth: basic(g) });
  assert.equal(ok.status, 200, 'le service reste disponible');
  assert.equal(r.dials.length, 1);
});

test('L2-16 — plafonds : octets exacts, tunnels par autorisation, connexions par autorisation, tunnels globaux, durée et inactivité', async () => {
  // octets : jamais un octet au-delà du plafond, tunnel fermé
  const fh = await fakeOrigin({ firehose: true });
  const r1 = await rig({ origin: fh });
  const g1 = r1.proxy.grant({ ...ids(), maxBytes: 5000 });
  const t1 = await connectVia(r1.port, 'example.com:443', { auth: basic(g1) });
  let got = t1.rest.length; t1.socket.on('data', (d) => { got += d.length; });
  assert.ok(await closedWithin(t1.socket, 2000));
  assert.ok(got <= 5000 && got > 0, `reçu ${got} ≤ 5000`);
  assert.ok(r1.proxy.status().closedByReason.byte_cap >= 1);
  assert.equal((await connectVia(r1.port, 'example.com:443', { auth: basic(g1) })).status, 429, 'plafond épuisé : plus de tunnel');
  // tunnels simultanés par autorisation, connexions totales par autorisation
  const r2 = await rig({ limits: { grantActive: 2, grantConnections: 3 } });
  const g2 = r2.proxy.grant(ids());
  const open1 = await connectVia(r2.port, 'example.com:443', { auth: basic(g2) }), open2 = await connectVia(r2.port, 'example.com:443', { auth: basic(g2) });
  assert.equal(open1.status, 200); assert.equal(open2.status, 200);
  const third = await connectVia(r2.port, 'example.com:443', { auth: basic(g2) });
  assert.equal(third.status, 429); assert.equal(third.reason, 'limit_exceeded');
  open1.socket.destroy(); await until(() => r2.proxy.status().connections.active === 1, 'tunnel fermé');
  assert.equal((await connectVia(r2.port, 'example.com:443', { auth: basic(g2) })).status, 200);
  open2.socket.destroy();
  await sleep(50);
  assert.equal((await connectVia(r2.port, 'example.com:443', { auth: basic(g2) })).status, 429, '3 connexions déjà ouvertes pour cette autorisation (plafond total)');
  // tunnels simultanés globaux
  const r3 = await rig({ limits: { maxActive: 2, grantActive: 2 } });
  const ga = r3.proxy.grant(ids(1)), gb = r3.proxy.grant(ids(2));
  const s1 = await connectVia(r3.port, 'example.com:443', { auth: basic(ga) }), s2 = await connectVia(r3.port, 'example.com:443', { auth: basic(ga) });
  assert.equal(s1.status, 200); assert.equal(s2.status, 200);
  assert.equal((await connectVia(r3.port, 'example.com:443', { auth: basic(gb) })).status, 429);
  // durée et inactivité
  const r4 = await rig({ limits: { tunnelMs: 300, idleMs: 5000 } });
  const g4 = r4.proxy.grant(ids());
  const d = await connectVia(r4.port, 'example.com:443', { auth: basic(g4) });
  const keep = setInterval(() => d.socket.write('x'), 50);
  assert.ok(await closedWithin(d.socket, 1500)); clearInterval(keep);
  assert.ok(r4.proxy.status().closedByReason.duration >= 1);
  const r5 = await rig({ limits: { idleMs: 200 } });
  const g5 = r5.proxy.grant(ids());
  const idle = await connectVia(r5.port, 'example.com:443', { auth: basic(g5) });
  assert.ok(await closedWithin(idle.socket, 1500));
  assert.ok(r5.proxy.status().closedByReason.idle >= 1);
});

// ---- 8. arrêt d'urgence (P3) --------------------------------------------------------------------------------------------------------------------------------
test('L2-17 — arrêt d\'urgence pendant un VRAI transfert : tout est coupé aussitôt, plus rien ne passe, la reprise ne restaure aucune autorisation', async () => {
  const fh = await fakeOrigin({ firehose: true });
  const r = await rig({ origin: fh });
  const g = r.proxy.grant(ids());
  const x = await connectVia(r.port, 'example.com:443', { auth: basic(g) });
  assert.equal(x.status, 200);
  let bytes = x.rest.length; x.socket.on('data', (d) => { bytes += d.length; });
  await until(() => bytes > 100_000, 'transfert en cours');
  const report = r.proxy.halt('test d\'arrêt');
  assert.equal(report.tunnels, 1);
  assert.equal(r.proxy.status().connections.active, 0, 'synchrone : aucun tunnel à la sortie de halt()');
  assert.ok(await closedWithin(x.socket, 500), 'le client est coupé');
  await until(() => fh.sockets.size === 0, 'la connexion vers la destination est fermée aussi', 1000);
  const frozen = bytes; await sleep(100); assert.ok(bytes - frozen < 1_000_000, 'plus de flux');
  const st = r.proxy.status();
  assert.equal(st.halted, true); assert.equal(st.state, 'closed'); assert.ok(st.haltedAt); assert.ok(st.closedByReason.emergency_stop >= 1);
  assert.equal((await connectVia(r.port, 'example.com:443', { auth: basic(g) })).status, 503, 'nouvelle connexion refusée');
  assert.throws(() => r.proxy.grant(ids(2)), /fermée/);
  const conns = fh.connections;
  // reprise : la sortie se rouvre, MAIS l'ancien jeton reste invalide et rien n'est restauré
  r.proxy.resume();
  assert.equal(r.proxy.status().halted, false);
  assert.equal((await connectVia(r.port, 'example.com:443', { auth: basic(g) })).status, 407, 'ancien jeton refusé après la reprise');
  assert.equal(fh.connections, conns, 'aucune nouvelle connexion vers la destination');
  const g2 = r.proxy.grant(ids(2));
  assert.equal((await connectVia(r.port, 'example.com:443', { auth: basic(g2) })).status, 200, 'une NOUVELLE autorisation fonctionne');
});

test('L2-18 — une connexion autorisée juste avant l\'arrêt ne s\'établit jamais après (connexion sortante lente, arrêt, reprise immédiate)', async () => {
  const org = await fakeOrigin();
  const r = await rig({ origin: org, dial: async () => { await sleep(300); return net.connect(org.port, '127.0.0.1'); } });
  const g = r.proxy.grant(ids());
  const pendingConnect = connectVia(r.port, 'example.com:443', { auth: basic(g), wait: 3000 });
  await sleep(100);
  r.proxy.halt('arrêt pendant la connexion sortante');
  r.proxy.resume(); // reprise immédiate : l'époque a changé, la connexion en vol ne doit PAS aboutir
  const x = await pendingConnect;
  assert.ok(x.status === null || x.status === 503, `coupé ou refusé, jamais accepté (${x.status})`);
  assert.notEqual(x.status, 200);
  await sleep(450);
  await until(() => org.sockets.size === 0, 'la connexion sortante tardive est détruite', 1500);
  assert.equal(org.received.length, 0);
});

test('L2-19 — arrêt pendant une résolution DNS en cours : refus rapide, annulation de la résolution, épingles oubliées', async () => {
  let hang = true; const cancels = [];
  const table = { ...BASE, 'example.com': () => new Promise(() => {}) };
  const lk = lookupOf(table);
  const r = await rig({ lookup: lk, resolver: { cancel: () => cancels.push(1) }, policy: { timeoutMs: 10_000 } });
  const g = r.proxy.grant(ids());
  const started = Date.now();
  const p = connectVia(r.port, 'example.com:443', { auth: basic(g), wait: 4000 });
  await until(() => lk.calls.length === 1, 'résolution lancée');
  const report = r.proxy.halt('arrêt pendant la résolution');
  assert.equal(report.pending, 1);
  const x = await p;
  assert.ok(x.status === null || x.status === 503, `coupé ou refusé (${x.status})`);
  assert.ok(Date.now() - started < 1500, 'refus immédiat, sans attendre le délai de résolution');
  assert.equal(cancels.length, 1, 'résolutions en cours annulées');
  await until(() => r.proxy.status().connections.pending === 0, 'la décision en cours est abandonnée (aucun travail laissé en suspens)', 600);
  assert.equal(r.dials.length, 0);
  void hang;
  // épingles : une réponse validée avant l'arrêt n'est pas réutilisée après la reprise
  const r2 = await rig();
  const ga = r2.proxy.grant(ids(1));
  assert.equal((await connectVia(r2.port, 'example.com:443', { auth: basic(ga) })).status, 200);
  assert.equal(r2.lookup.calls.length, 1);
  const keyA = `${ids(1).agent}|${ids(1).missionId}|${ids(1).runId}|${ids(1).sessionId}|${ga.id}`;
  assert.notEqual(r2.policy.pinned(keyA, 'example.com'), null, 'épinglée avant l\'arrêt');
  r2.proxy.halt('x');
  assert.equal(r2.policy.pinned(keyA, 'example.com'), null, 'épingles oubliées par l\'arrêt');
  r2.proxy.resume();
  const gb = r2.proxy.grant(ids(1));
  assert.equal((await connectVia(r2.port, 'example.com:443', { auth: basic(gb) })).status, 200);
  assert.equal(r2.lookup.calls.length, 2, 'nouvelle résolution après la reprise : aucune épingle d\'avant l\'arrêt');
});

test('L2-20 — après un plantage du Studio : un nouveau proxy démarre FERMÉ, sans autorisation, et ne reconnaît pas les anciens jetons', async () => {
  const policy = () => createEgressPolicy({ allowlist: ALLOW, lookup: lookupOf(BASE) });
  const org = await fakeOrigin();
  const mk = () => createEgressProxy({ policy: policy(), gate: () => open, registrar: async () => ({ ok: true }), dial: async () => net.connect(org.port, '127.0.0.1') });
  const before = mk(); await before.start(); before.open();
  const old = before.grant(ids());
  const t = await connectVia(before.address().port, 'example.com:443', { auth: basic(old) });
  assert.equal(t.status, 200);
  await before.stop(); // le processus Studio disparaît
  assert.ok(await closedWithin(t.socket, 500));
  const after = mk(); await after.start(); track({ destroy: () => after.stop().catch(() => {}) });
  assert.equal(after.status().state, 'closed', 'jamais rouvert tout seul');
  assert.equal((await connectVia(after.address().port, 'example.com:443', { auth: basic(old) })).status, 503);
  after.open();
  assert.equal((await connectVia(after.address().port, 'example.com:443', { auth: basic(old) })).status, 407, 'ancien jeton inconnu du nouveau proxy');
});

// ---- 9. porte de sécurité (C3) ------------------------------------------------------------------------------------------------------------------------------
test('L2-21 — porte de sécurité : fermée → rien ne passe ; fermeture en cours de tunnel → tunnel coupé ; porte absente, en erreur ou ambiguë → fermée', async () => {
  const state = { g: { open: true, reasons: [] } };
  const r = await rig({ gate: () => state.g });
  const g = r.proxy.grant(ids());
  const t = await connectVia(r.port, 'example.com:443', { auth: basic(g) });
  assert.equal(t.status, 200);
  state.g = { open: false, reasons: ['residual_processes'] };
  assert.ok(await closedWithin(t.socket, 1500), 'tunnel ouvert coupé quand l\'état de sécurité devient incertain');
  assert.ok(r.proxy.status().closedByReason.gate_closed >= 1);
  assert.equal((await connectVia(r.port, 'example.com:443', { auth: basic(g) })).status, 503);
  assert.deepEqual(r.proxy.status().gate.reasons, ['residual_processes']);
  assert.throws(() => r.proxy.grant(ids(2)), /porte de sécurité fermée/);
  for (const bad of [() => { throw new Error('boum'); }, () => null, () => ({}), () => ({ open: 'yes' }), () => ({ open: 1 }), null]) {
    const x = await rig({ gate: bad });
    assert.equal(x.proxy.status().gate.open, false);
    assert.throws(() => x.proxy.grant(ids()), /fermée/);
  }
  // la porte ne se branche qu'une fois
  const late = await rig({ gate: null });
  assert.throws(() => late.proxy.grant(ids()), /fermée/);
  late.proxy.bindGate(() => open);
  assert.doesNotThrow(() => late.proxy.grant(ids()));
  assert.throws(() => late.proxy.bindGate(() => ({ open: false, reasons: [] })), /déjà branchée/);
  assert.throws(() => r.proxy.bindGate(() => open), /déjà branchée/);
});

// ---- 10. journal sans données sensibles ------------------------------------------------------------------------------------------------------------------
test('L2-22 — journal et état bornés, sans jeton, sans en-tête, sans adresse IP de destination, sans texte du client', async () => {
  const r = await rig({ limits: { journal: 20 } });
  const g = r.proxy.grant(ids());
  const t = await connectVia(r.port, 'example.com:443', { auth: basic(g), headers: { Cookie: 'canari-cookie=1', 'User-Agent': 'canari-ua' } });
  assert.equal(t.status, 200); await echo(t.socket, 'donnees'); t.socket.destroy();
  await connectVia(r.port, 'example.com:443', { auth: 'Basic ' + Buffer.from(`${g.username}:mauvais-secret-canari`).toString('base64') });
  await connectVia(r.port, 'canari-hote-hostile.example.org:443', { auth: basic(g) });
  await connectVia(r.port, 'example.com:80', { auth: basic(g) });
  for (let i = 0; i < 60; i++) await connectVia(r.port, `<script>${i}</script>.example.com:443`, { auth: basic(g), wait: 200 });
  const text = dump({ journal: r.proxy.journal(), status: r.proxy.status() });
  for (const secret of [g.password, Buffer.from(`${g.username}:${g.password}`).toString('base64'), 'mauvais-secret-canari', 'Proxy-Authorization', 'Authorization', 'Basic ', 'canari-cookie', 'canari-ua', PUB, '127.0.0.1', '<script>', 'donnees']) assert.ok(!text.includes(secret), `absent du journal : ${secret}`);
  assert.ok(r.proxy.journal().length <= 20, 'journal borné');
  for (const e of r.proxy.journal()) assert.ok(e.host === undefined || e.host === null || /^[a-z0-9.-]{1,253}$/.test(e.host), 'hôte de forme sûre');
  assert.ok(r.proxy.status().journal.length <= 50);
  assert.ok(r.proxy.status().deniedByReason.proxy_auth_required >= 1, 'les compteurs de refus par motif restent disponibles');
});

// ---- 11. séparation production / test -----------------------------------------------------------------------------------------------------------------------
test('L2-23 — aucun mode de test en production : pas de variable d\'environnement, pas d\'exception d\'adresse privée, pas de TLS, activation absente de server.js', () => {
  const src = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8');
  const proxy = src('../src/egress-proxy.js'), resolver = src('../src/egress-resolver.js');
  for (const [name, code] of [['egress-proxy.js', proxy], ['egress-resolver.js', resolver]]) {
    const body = code.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
    for (const forbidden of [/process\.env/, /NODE_ENV/, /ARCHIPEL_/, /allowPrivate/i, /allowLoopback/i, /insecure/i, /rejectUnauthorized/, /\btls\b/, /createSecureContext/, /servername/, /\bTEST\b/, /isTest/i, /bypass/i, /skipChecks?/i]) assert.ok(!forbidden.test(body), `${name} ne contient pas ${forbidden}`);
  }
  assert.deepEqual([...proxy.matchAll(/^import .* from '([^']+)'/gm)].map((m) => m[1]).sort(), ['./egress-policy.js', 'node:crypto', 'node:http', 'node:net'].sort());
  assert.ok(!/dns\.lookup|\.promises|lookupService|getaddrinfo|readFile|hosts/.test(resolver.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n')), 'le résolveur ne lit ni hosts ni le résolveur du système');
  // le seul point d'injection est le transport sortant, appelé APRÈS décision et revérification
  assert.match(proxy, /const dialing = Promise\.resolve\(\)\.then\(\(\) => dial\(/);
  const server = src('../src/server.js');
  assert.ok(!/egressProxy\.(start|open|resume|grant)\(/.test(server), 'server.js ne démarre ni n\'ouvre le proxy');
  assert.match(server, /allowlist: \[\]/, 'liste blanche vide par défaut');
  const app = src('../src/app.js'), comm = src('../src/comm-run.js');
  assert.ok(!/egressProxy\??\.start\(/.test(app + comm), 'aucun démarrage du proxy dans app.js ni comm-run.js');
});

// ---- 12. résolveur DNS fixe face à un faux serveur DNS UDP local -------------------------------------------------------------------------------------
function fakeDns(table, { silent = [] } = {}) {
  const sock = dgram.createSocket('udp4'), queries = [];
  sock.on('message', (msg, rinfo) => {
    let o = 12; const labels = [];
    while (msg[o] !== 0) { labels.push(msg.subarray(o + 1, o + 1 + msg[o]).toString()); o += msg[o] + 1; }
    const name = labels.join('.'), qtype = msg.readUInt16BE(o + 1), question = msg.subarray(12, o + 5);
    queries.push({ name, qtype });
    if (silent.includes(name)) return;
    const ips = qtype === 1 ? (table[name] ?? []) : [];
    const head = Buffer.alloc(12); msg.copy(head, 0, 0, 2); head.writeUInt16BE(ips.length || table[name] ? 0x8180 : 0x8183, 2); head.writeUInt16BE(1, 4); head.writeUInt16BE(ips.length, 6);
    const answers = ips.map((ip) => { const a = Buffer.alloc(16); a.writeUInt16BE(0xc00c, 0); a.writeUInt16BE(1, 2); a.writeUInt16BE(1, 4); a.writeUInt32BE(60, 6); a.writeUInt16BE(4, 10); ip.split('.').forEach((n, i) => { a[12 + i] = Number(n); }); return a; });
    sock.send(Buffer.concat([head, question, ...answers]), rinfo.port, rinfo.address);
  });
  return new Promise((resolve) => sock.bind(0, '127.0.0.1', () => { const dns = { port: sock.address().port, queries, close: () => sock.close() }; track({ destroy: () => { try { sock.close(); } catch { /* déjà fermé */ } } }); resolve(dns); }));
}

test('L2-24 — résolveur fixe : interroge UNIQUEMENT le serveur désigné, ne lit ni hosts ni le système, requêtes annulables', async () => {
  const dns = await fakeDns({ 'example.com': [PUB] }, { silent: ['lent.example.com'] });
  const resolver = createEgressResolver({ servers: [`127.0.0.1:${dns.port}`], timeoutMs: 3000 });
  assert.deepEqual(await resolver.lookup('example.com'), [{ address: PUB, family: 4 }]);
  assert.deepEqual(dns.queries.map((q) => q.qtype), [1], 'IPv6 désactivé : aucune requête AAAA');
  await assert.rejects(() => resolver.lookup('localhost'), 'localhost n\'est pas résolu par le fichier hosts : seul le serveur désigné répond');
  assert.ok(dns.queries.some((q) => q.name === 'localhost'), 'la question est bien posée au serveur désigné');
  // annulation d'une requête en cours
  const slow = resolver.lookup('lent.example.com'); const start = Date.now();
  await until(() => dns.queries.some((q) => q.name === 'lent.example.com'), 'requête partie');
  resolver.cancel();
  await assert.rejects(slow, (e) => e.code === 'ECANCELLED');
  assert.ok(Date.now() - start < 1500);
  assert.ok(resolver.status().cancelled >= 1);
  assert.deepEqual(await resolver.lookup('example.com'), [{ address: PUB, family: 4 }], 'utilisable après l\'annulation');
  // configuration invalide : aucun résolveur système par défaut
  for (const servers of [undefined, [], 'x', ['localhost'], ['example.com'], ['1.2.3.4:99999'], ['1.2.3.4:0'], ['999.1.1.1'], ['1.1.1.1', '1.0.0.1', '8.8.8.8', '8.8.4.4', '9.9.9.9'], [5]]) assert.throws(() => createEgressResolver({ servers }), /serveurs DNS/, dump(servers));
  assert.doesNotThrow(() => createEgressResolver({ servers: ['127.0.0.1', '[::1]:5353', '::1'] }));
});

test('L2-25 — chaîne complète DNS → politique → proxy → destination : une seule requête DNS par session, aucune au moment de la connexion', async () => {
  const dns = await fakeDns({ 'example.com': [PUB] });
  const resolver = createEgressResolver({ servers: [`127.0.0.1:${dns.port}`], timeoutMs: 3000 });
  const r = await rig({ lookup: (name) => resolver.lookup(name), resolver });
  const g = r.proxy.grant(ids());
  const a = await connectVia(r.port, 'example.com:443', { auth: basic(g) }), b = await connectVia(r.port, 'example.com:443', { auth: basic(g) });
  assert.equal(a.status, 200); assert.equal(b.status, 200);
  assert.equal(await echo(a.socket, 'ok'), 'ok');
  assert.equal(dns.queries.filter((q) => q.name === 'example.com').length, 1, 'une seule requête DNS pour deux connexions');
  assert.deepEqual(r.dials.map((d) => d.address), [PUB, PUB]);
  // un hôte hors liste blanche ne déclenche AUCUNE requête DNS
  const before = dns.queries.length;
  assert.equal((await connectVia(r.port, 'evil.example.org:443', { auth: basic(g) })).status, 403);
  assert.equal(dns.queries.length, before);
  // arrêt pendant une résolution réelle (serveur muet) : annulée par le proxy lui-même
  const mute = await fakeDns({}, { silent: ['example.com'] });
  const resolver2 = createEgressResolver({ servers: [`127.0.0.1:${mute.port}`], timeoutMs: 5000 });
  const r2 = await rig({ lookup: (name) => resolver2.lookup(name), resolver: resolver2, policy: { timeoutMs: 8000 } });
  const g2 = r2.proxy.grant(ids());
  const p = connectVia(r2.port, 'example.com:443', { auth: basic(g2), wait: 4000 });
  await until(() => mute.queries.length === 1, 'requête DNS réelle en vol');
  const t0 = Date.now(); r2.proxy.halt('arrêt');
  const cut = await p;
  assert.ok(cut.status === null || cut.status === 503);
  assert.ok(Date.now() - t0 < 1000);
  await until(() => resolver2.status().inflight === 0, 'résolution annulée', 1500);
  assert.ok(resolver2.status().cancelled >= 1);
});

// ---- 13. contrôles pendant les opérations lentes (résolution, connexion sortante) ----------------------------------------------------------------------
test('L2-26 — porte fermée : aucune résolution DNS, aucune connexion sortante ; porte ou autorisation qui change PENDANT une opération lente : jamais de tunnel', async () => {
  // porte fermée avant la requête : aucune résolution, même pour un jeton valable
  const state = { g: { open: true, reasons: [] } };
  const r = await rig({ gate: () => state.g });
  const g = r.proxy.grant(ids());
  state.g = { open: false, reasons: ['residual_processes'] };
  assert.equal((await connectVia(r.port, 'example.com:443', { auth: basic(g) })).status, 503);
  assert.equal(r.lookup.calls.length, 0, 'aucune résolution tant que la porte est fermée');
  assert.deepEqual(r.dials, []);

  // la porte se ferme pendant la RÉSOLUTION (le balayage de 250 ms n'a pas encore eu lieu)
  const slowLookup = (ms) => { const calls = []; const fn = async (h) => { calls.push(h); await sleep(ms); return BASE[h] ?? []; }; fn.calls = calls; return fn; };
  const s1 = { g: { open: true, reasons: [] } };
  const r1 = await rig({ gate: () => s1.g, lookup: slowLookup(150) });
  const g1 = r1.proxy.grant(ids());
  const p1 = connectVia(r1.port, 'example.com:443', { auth: basic(g1), wait: 3000 });
  await sleep(30); s1.g = { open: false, reasons: ['registry_write_errors'] };
  const x1 = await p1;
  assert.notEqual(x1.status, 200); assert.deepEqual(r1.dials, [], 'aucune connexion sortante après la fermeture de la porte');

  // la porte se ferme pendant la CONNEXION SORTANTE
  const org = await fakeOrigin();
  const s2 = { g: { open: true, reasons: [] } };
  const r2 = await rig({ origin: org, gate: () => s2.g, dial: async () => { await sleep(120); return net.connect(org.port, '127.0.0.1'); } });
  const g2 = r2.proxy.grant(ids());
  const p2 = connectVia(r2.port, 'example.com:443', { auth: basic(g2), wait: 3000 });
  await sleep(30); s2.g = { open: false, reasons: ['unregistered_processes'] };
  const x2 = await p2;
  assert.notEqual(x2.status, 200);
  await until(() => org.sockets.size === 0, 'connexion sortante détruite', 1500);

  // l'autorisation expire pendant la connexion sortante
  const org3 = await fakeOrigin();
  const r3 = await rig({ origin: org3, dial: async () => { await sleep(120); return net.connect(org3.port, '127.0.0.1'); } });
  const g3 = r3.proxy.grant({ ...ids(), ttlMs: 5000 });
  const p3 = connectVia(r3.port, 'example.com:443', { auth: basic(g3), wait: 3000 });
  await sleep(30); r3.clock.t += 10_000;
  const x3 = await p3;
  assert.notEqual(x3.status, 200);
  await until(() => org3.sockets.size === 0, 'connexion sortante détruite (expiration)', 1500);
});

test('L2-27 — révocation pendant une opération en cours : annulation immédiate, et le jeton retiré n\'est plus jamais accepté (même tant que l\'opération se termine)', async () => {
  const lk = async (h) => { await sleep(300); return BASE[h] ?? []; };
  const r = await rig({ lookup: lk });
  const g = r.proxy.grant(ids());
  const p = connectVia(r.port, 'example.com:443', { auth: basic(g), wait: 3000 });
  await sleep(40);
  const t0 = Date.now();
  assert.equal(r.proxy.revoke(g.id), 1);
  const again = await connectVia(r.port, 'example.com:443', { auth: basic(g) });
  assert.equal(again.status, 407, 'jeton révoqué refusé immédiatement, même pendant que la connexion précédente se termine');
  const x = await p;
  assert.notEqual(x.status, 200);
  assert.ok(Date.now() - t0 < 250, 'la connexion en cours est abandonnée sans attendre la fin de la résolution');
  assert.deepEqual(r.dials, []);

  // connexion sortante lente : la révocation l'annule aussi, et la connexion tardive est détruite
  const org = await fakeOrigin();
  const r2 = await rig({ origin: org, dial: async () => { await sleep(400); return net.connect(org.port, '127.0.0.1'); } });
  const g2 = r2.proxy.grant(ids(2));
  const p2 = connectVia(r2.port, 'example.com:443', { auth: basic(g2), wait: 3000 });
  await sleep(60); const t1 = Date.now();
  r2.proxy.revokeRun('run-2');
  const x2 = await p2;
  assert.notEqual(x2.status, 200); assert.ok(Date.now() - t1 < 300);
  await until(() => org.sockets.size === 0, 'connexion tardive détruite', 2000);
  assert.equal(org.received.length, 0);

  // le client raccroche pendant la connexion sortante lente : le travail en cours est abandonné tout de suite (aucune connexion « pending » ne reste jusqu'au délai)
  const org3 = await fakeOrigin();
  const r3 = await rig({ origin: org3, dial: async () => { await sleep(1500); return net.connect(org3.port, '127.0.0.1'); } });
  const g3 = r3.proxy.grant(ids(3));
  const c3 = track(net.connect(r3.port, '127.0.0.1')); c3.on('error', () => {});
  c3.write('CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\nProxy-Authorization: ' + basic(g3) + '\r\n\r\n');
  await until(() => r3.proxy.status().connections.pending === 1, 'connexion sortante en cours', 1000);
  c3.destroy();
  await until(() => r3.proxy.status().connections.pending === 0, 'le raccrochage du client abandonne la connexion sortante en cours', 600);
});

test('L2-28 — connexion sortante trop lente : 504 et connexion tardive détruite ; épingles propres à chaque autorisation et oubliées à leur retrait', async () => {
  const org = await fakeOrigin();
  let lateSocket = null;
  const r = await rig({ origin: org, limits: { dialMs: 150 }, dial: async () => { await sleep(400); lateSocket = net.connect(org.port, '127.0.0.1'); lateSocket.on('error', () => {}); return lateSocket; } });
  const g = r.proxy.grant(ids());
  const x = await connectVia(r.port, 'example.com:443', { auth: basic(g), wait: 3000 });
  assert.equal(x.status, 504); assert.equal(x.reason, 'dial_timeout');
  await until(() => lateSocket !== null, 'connexion sortante tardive créée', 2000);
  await until(() => lateSocket.destroyed, 'connexion tardive détruite', 1000);
  await sleep(100);
  assert.equal(org.sockets.size, 0); assert.equal(org.received.length, 0);

  // deux autorisations de la MÊME exécution ne partagent aucune épingle ; une autorisation retirée emporte les siennes
  const r2 = await rig();
  const a = r2.proxy.grant(ids(1)), b = r2.proxy.grant(ids(1));
  assert.equal((await connectVia(r2.port, 'example.com:443', { auth: basic(a) })).status, 200);
  assert.equal((await connectVia(r2.port, 'example.com:443', { auth: basic(b) })).status, 200);
  assert.equal(r2.lookup.calls.length, 2, 'une résolution par autorisation');
  const keyOf = (grantId) => `${ids(1).agent}|${ids(1).missionId}|${ids(1).runId}|${ids(1).sessionId}|${grantId}`;
  assert.equal(r2.policy.pinned(`${ids(1).agent}|${ids(1).missionId}|${ids(1).runId}|${ids(1).sessionId}`, 'example.com'), null, 'aucune épingle ne porte la session générique de l\'exécution');
  assert.notEqual(r2.policy.pinned(keyOf(a.id), 'example.com'), null);
  r2.proxy.revoke(a.id);
  assert.equal(r2.policy.pinned(keyOf(a.id), 'example.com'), null, 'épingles retirées avec l\'autorisation');
  assert.notEqual(r2.policy.pinned(keyOf(b.id), 'example.com'), null, 'celles des autres autorisations sont intactes');
  const c = r2.proxy.grant(ids(1));
  assert.equal((await connectVia(r2.port, 'example.com:443', { auth: basic(c) })).status, 200);
  assert.equal(r2.lookup.calls.length, 3, 'la nouvelle autorisation ne réutilise rien');
});

test('L2-29 — arrêt d\'urgence : toutes les protections qui se recouvrent sont nécessaires ensemble (reprise immédiate pendant une connexion sortante)', async () => {
  // plusieurs mécanismes se doublent volontairement (promesse d'abandon, drapeau, époque, révocation) : chacun, seul, est redondant ; ce test échoue dès que TOUS manquent
  const org = await fakeOrigin();
  const r = await rig({ origin: org, dial: async () => { await sleep(200); return net.connect(org.port, '127.0.0.1'); } });
  const g = r.proxy.grant(ids());
  const p = connectVia(r.port, 'example.com:443', { auth: basic(g), wait: 3000 });
  await sleep(40);
  r.proxy.halt('arrêt'); r.proxy.resume();
  const x = await p;
  assert.notEqual(x.status, 200);
  await sleep(300);
  assert.equal(org.received.length, 0);
  assert.equal(r.proxy.status().connections.active, 0);
});
