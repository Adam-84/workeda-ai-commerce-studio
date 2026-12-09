// Phase 14.3 (P3) — « plus aucun octet après l'arrêt » : une coupure décidée pour la SÉCURITÉ (arrêt d'urgence, révocation, expiration de l'autorisation) est ABORTIVE (RST) : les octets déjà en file
// dans le noyau (tampon d'envoi du proxy) sont jetés au lieu d'être vidés vers le navigateur ou vers l'origine après l'arrêt. Une fin normale de l'un des pairs reste gracieuse (FIN).
// Découvert par le laboratoire L3 (E16) : avec un simple close(), ~12 Mio ont encore été livrés pendant 12 s après la confirmation de l'arrêt. Aucun accès Internet : origine locale.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createEgressPolicy } from '../src/egress-policy.js';
import { createEgressProxy } from '../src/egress-proxy.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PUB = '93.184.216.34';
const cleanup = [];
test.afterEach(async () => { while (cleanup.length) { try { await cleanup.pop()(); } catch { /* déjà fermé */ } } });

// Origine qui écrit sans fin (tant que le noyau accepte) ou qui envoie un contenu fini puis ferme proprement.
async function origin({ finite = 0 } = {}) {
  const sockets = new Set();
  const server = net.createServer((s) => {
    sockets.add(s); s.on('error', () => {}); s.on('close', () => sockets.delete(s));
    s.once('data', () => {
      const block = Buffer.alloc(65536, 0x61);
      if (finite) { s.end(Buffer.alloc(finite, 0x62)); return; }
      const pump = () => { while (!s.destroyed) { if (!s.write(block)) { s.once('drain', pump); return; } } };
      pump();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  cleanup.push(() => { for (const s of sockets) s.destroy(); server.close(); });
  return { port: server.address().port };
}
function makeProxy(org) {
  const policy = createEgressPolicy({ allowlist: ['example.com'], lookup: async () => [{ address: PUB, family: 4 }] });
  const proxy = createEgressProxy({ policy, gate: () => ({ open: true, reasons: [] }), registrar: async () => ({ ok: true }), dial: async () => net.connect(org.port, '127.0.0.1') });
  cleanup.push(() => proxy.stop());
  return proxy;
}
async function tunnel(proxy, grant, { start = true } = {}) {
  const socket = net.connect(proxy.address().port, '127.0.0.1'); cleanup.push(() => socket.destroy());
  const seen = { bytes: 0, ended: false, errorCode: null, closed: false, head: '' };
  await new Promise((resolve) => {
    let buf = '', ready = false;
    socket.on('error', (e) => { seen.errorCode = e.code; });
    socket.on('end', () => { seen.ended = true; });
    socket.on('close', () => { seen.closed = true; resolve(); });
    socket.on('data', (d) => {
      if (!ready) { buf += d.toString('latin1'); const at = buf.indexOf('\r\n\r\n'); if (at < 0) return; ready = true; seen.head = buf.split('\r\n')[0]; seen.bytes += buf.length - at - 4; resolve(); return; }
      seen.bytes += d.length;
    });
    socket.write(`CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\nProxy-Authorization: Basic ${Buffer.from(`${grant.username}:${grant.password}`).toString('base64')}\r\n\r\n`);
  });
  if (start) socket.write('GO');
  return { socket, seen };
}
const gid = { agent: 'agent-1', missionId: 'mission-1', runId: 'run-1', sessionId: 'session-1' };

async function saturate(proxy, org) {
  proxy.open(); const g = proxy.grant(gid);
  const t = await tunnel(proxy, g);
  assert.match(t.seen.head, /200/);
  t.socket.pause();                       // le navigateur ne lit plus : tous les tampons se remplissent, y compris le tampon d'envoi du proxy
  await sleep(700);
  return t;
}
async function afterCut(t) {
  // Le navigateur reprend la lecture APRÈS la coupure : tout ce qui n'a pas été jeté par le noyau lui parvient.
  t.socket.resume();
  const t0 = Date.now(); while (!t.seen.closed && Date.now() - t0 < 5000) await sleep(20);
  return t.seen;
}

for (const [name, cut] of [
  ['arrêt d\'urgence (halt)', (p) => p.halt('essai')],
  ['révocation de l\'exécution (revokeRun)', (p) => p.revokeRun(gid.runId)]
]) {
  test(`A — ${name} pendant un transfert : coupure ABORTIVE (RST) — le client voit ECONNRESET, jamais une fin gracieuse qui vide les octets en file`, async () => {
    const org = await origin(); const proxy = makeProxy(org); await proxy.start({ host: '127.0.0.1', port: 0 });
    const t = await saturate(proxy, org);
    const before = t.seen.bytes;
    cut(proxy);
    const seen = await afterCut(t);
    assert.equal(seen.closed, true, 'la connexion est fermée');
    assert.equal(seen.ended, false, 'pas de fin gracieuse (FIN) : les octets en file ne sont pas livrés comme si de rien n\'était');
    assert.equal(seen.errorCode, 'ECONNRESET', 'le client voit une réinitialisation');
    assert.ok(seen.bytes >= before, 'les octets déjà reçus avant la coupure restent reçus');
  });
}

test('B — fin NORMALE d\'un pair : reste gracieuse (FIN), le contenu fini est reçu en entier, aucune réinitialisation', async () => {
  const org = await origin({ finite: 300_000 }); const proxy = makeProxy(org); await proxy.start({ host: '127.0.0.1', port: 0 });
  proxy.open(); const g = proxy.grant(gid);
  const t = await tunnel(proxy, g);
  const t0 = Date.now(); while (!t.seen.closed && Date.now() - t0 < 5000) await sleep(20);
  assert.equal(t.seen.errorCode, null);
  assert.equal(t.seen.ended, true);
  assert.equal(t.seen.bytes, 300_000, 'tout le contenu a été transmis avant la fermeture');
});

test('C — arrêt d\'urgence pendant une connexion sortante EN COURS (la demande attend l\'origine) : le client en attente est coupé de façon ABORTIVE, jamais par une fin gracieuse', async () => {
  const policy = createEgressPolicy({ allowlist: ['example.com'], lookup: async () => [{ address: PUB, family: 4 }] });
  const proxy = createEgressProxy({ policy, gate: () => ({ open: true, reasons: [] }), registrar: async () => ({ ok: true }), dial: () => new Promise(() => {}) /* l'origine ne répond jamais */ });
  cleanup.push(() => proxy.stop());
  await proxy.start({ host: '127.0.0.1', port: 0 });
  proxy.open(); const g = proxy.grant(gid);
  const socket = net.connect(proxy.address().port, '127.0.0.1'); cleanup.push(() => socket.destroy());
  const seen = { ended: false, errorCode: null, closed: false, bytes: 0 };
  socket.on('error', (e) => { seen.errorCode = e.code; }); socket.on('end', () => { seen.ended = true; }); socket.on('close', () => { seen.closed = true; }); socket.on('data', (d) => { seen.bytes += d.length; });
  socket.write(`CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\nProxy-Authorization: Basic ${Buffer.from(`${g.username}:${g.password}`).toString('base64')}\r\n\r\n`);
  const t0 = Date.now(); while (proxy.status().connections.pending < 1 && Date.now() - t0 < 3000) await sleep(10);
  assert.equal(proxy.status().connections.pending, 1, 'la demande est bien en attente de l\'origine');
  const report = proxy.halt('essai'); assert.equal(report.pending, 1);
  const t1 = Date.now(); while (!seen.closed && Date.now() - t1 < 4000) await sleep(10);
  assert.equal(seen.closed, true);
  assert.equal(seen.errorCode, 'ECONNRESET', 'réinitialisation (RST), pas de fin gracieuse');
  assert.equal(seen.ended, false); assert.equal(seen.bytes, 0, 'aucun octet de réponse');
});
