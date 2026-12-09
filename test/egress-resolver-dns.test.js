// Phase 14.3 (§8) — le résolveur du proxy face à un VRAI protocole DNS (UDP et TCP) servi par un faux serveur local : réponse tronquée, serveur indisponible, délai, annulation, aucun repli
// sur le résolveur du système. Aucun accès au réseau réel : le faux serveur écoute sur la boucle locale.
import { test as nodeTest } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { createEgressResolver } from '../src/egress-resolver.js';
import { createFakeDns } from '../tools/lab/fake-dns.mjs';

// Chaque épreuve a un délai : un blocage (port pris, machine saturée) devient un ÉCHEC lisible, jamais une suite qui ne finit pas.
const test = Object.assign((name, fn) => nodeTest(name, { timeout: 20_000 }, fn), { afterEach: nodeTest.afterEach });
const cleanup = [];
test.afterEach(async () => { while (cleanup.length) { try { await cleanup.pop()(); } catch { /* déjà fermé */ } } });
async function dnsServer(options = {}) {
  const queries = [];
  const dns = createFakeDns({ ...options, log: (e) => queries.push(e) });
  const a = await dns.listen({ host: '127.0.0.1', port: 0 }); cleanup.push(() => dns.close());
  return { port: a.port, queries };
}
const resolverFor = (port, opts = {}) => createEgressResolver({ servers: [`127.0.0.1:${port}`], timeoutMs: 400, tries: 1, ...opts });

test('D-1 — réponse normale : l\'adresse du faux serveur, rien d\'autre', async () => {
  const s = await dnsServer(); const r = resolverFor(s.port);
  assert.deepEqual(await r.lookup('example.com'), [{ address: '93.184.216.34', family: 4 }]);
  assert.ok(s.queries.every((q) => q.proto === 'udp' || q.proto === 'tcp') && s.queries.length >= 1);
});
test('D-2 — réponse TRONQUÉE en UDP : la requête est reprise en TCP et la réponse complète est utilisée', async () => {
  const s = await dnsServer(); const r = resolverFor(s.port);
  assert.deepEqual(await r.lookup('trunc.example.com'), [{ address: '93.184.216.34', family: 4 }]);
  const protos = s.queries.filter((q) => q.name === 'trunc.example.com').map((q) => q.proto);
  assert.ok(protos.includes('udp') && protos.includes('tcp'), `UDP puis TCP attendus, obtenu ${protos}`);
});
test('D-3 — serveur indisponible : erreur nette (jamais de repli sur le résolveur du système, jamais d\'adresse inventée)', async () => {
  const probe = dgram.createSocket('udp4'); await new Promise((r) => probe.bind(0, '127.0.0.1', r)); const port = probe.address().port; probe.close(); // port libre, personne n'écoute
  const r = resolverFor(port);
  await assert.rejects(r.lookup('example.com'), (e) => typeof e.code === 'string' && e.code.length > 0);
  assert.ok(r.status().failed >= 1);
});
test('D-4 — SERVFAIL et nom inconnu : erreurs ; « localhost » n\'est PAS résolu par le fichier hosts (le serveur désigné répond NXDOMAIN)', async () => {
  const s = await dnsServer(); const r = resolverFor(s.port);
  await assert.rejects(r.lookup('fail.example.com'), (e) => e.code === 'ESERVFAIL' || e.code === 'ETIMEOUT' || e.code === 'ECONNREFUSED');
  await assert.rejects(r.lookup('localhost'), (e) => ['ENOTFOUND', 'ENODATA'].includes(e.code));
  assert.ok(s.queries.some((q) => q.name === 'localhost'), 'la question est bien partie vers le serveur désigné, pas vers le système');
});
test('D-5 — délai dépassé : le serveur ne répond pas, la requête échoue dans le délai configuré', async () => {
  const s = await dnsServer(); const r = resolverFor(s.port, { timeoutMs: 250 });
  const t = Date.now();
  await assert.rejects(r.lookup('drop.example.com'), (e) => e.code === 'ETIMEOUT');
  assert.ok(Date.now() - t < 3000, 'échec borné');
});
test('D-6 — annulation PENDANT la résolution (arrêt d\'urgence) : la requête lente échoue aussitôt (ECANCELLED) et la réponse tardive du serveur n\'est jamais utilisée ; la suite reste possible', async () => {
  const s = await dnsServer({ slowMs: 1500 }); const r = resolverFor(s.port, { timeoutMs: 4000 });
  const pending = r.lookup('slow.example.com'); const start = Date.now();
  await new Promise((resolve) => setTimeout(resolve, 150));
  r.cancel();
  await assert.rejects(pending, (e) => e.code === 'ECANCELLED');
  assert.ok(Date.now() - start < 1000, 'annulée immédiatement, pas à l\'expiration du délai');
  assert.equal(r.status().cancelled, 1);
  assert.deepEqual(await r.lookup('example.com'), [{ address: '93.184.216.34', family: 4 }], 'le résolveur reste utilisable après la reprise');
});
test('D-7 — la configuration exige un serveur DNS désigné par son adresse IP (aucun nom, aucune liste vide)', () => {
  for (const bad of [undefined, [], ['dns.example.com'], ['999.1.1.1'], ['1.1.1.1:0'], ['1.1.1.1', '1.1.1.2', '1.1.1.3', '1.1.1.4', '1.1.1.5']]) assert.throws(() => createEgressResolver({ servers: bad }), /serveurs DNS/);
});
