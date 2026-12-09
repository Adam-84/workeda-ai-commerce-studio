// LABORATOIRE SEULEMENT (Phase 14.3 / 14.3 bis) — « Studio » du laboratoire : utilise les MÊMES modules que le vrai Studio (client du proxy indépendant, client du superviseur du navigateur,
// lanceur supervisé, registre durable, intentions de lancement, inscription vérifiée du proxy, du superviseur ET de chaque navigateur) avec UNE session commune, et expose un petit serveur de
// COMMANDES sur sa boucle locale (127.0.0.1:7000) que le harnais pilote par `docker exec`. Aucune connexion Internet, aucun appel IA.
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createEgressClient } from '../../src/egress-client.js';
import { createSandboxClient } from '../../src/sandbox-client.js';
import { createSupervisedLauncher } from '../../src/supervised-launcher.js';
import { controlRequest } from '../../src/control-channel.js';
import { createProcessRegistry } from '../../src/process-registry.js';

const split = (v) => { const [h, p] = String(v).split(':'); return { host: h, port: Number(p) }; };
const egress = split(process.env.LAB_EGRESS_CTL), sandbox = split(process.env.LAB_SANDBOX_CTL);
const egressSecret = readFileSync(process.env.LAB_EGRESS_SECRET_FILE, 'utf8').trim(), sandboxSecret = readFileSync(process.env.LAB_SANDBOX_SECRET_FILE, 'utf8').trim();
const log = (e) => process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), ...e })}\n`);

const registry = createProcessRegistry({ dir: process.env.LAB_REGISTRY_DIR ?? '/var/lib/studio/registry' });
await registry.ready;
const recovery = await registry.recover();
log({ evt: 'recovered', interrupted: recovery.interrupted?.length ?? 0, remoteReleased: recovery.remoteReleased?.length ?? 0, unidentified: recovery.unidentified?.length ?? 0, complete: recovery.complete });

const gate = { open: false };
const gateFn = () => (gate.open ? { open: true, reasons: [] } : { open: false, reasons: ['lab_gate_closed'] });
const studioSession = randomBytes(12).toString('hex');   // UNE session par démarrage, partagée par les deux clients (le proxy l'exige)
const client = createEgressClient({ ...egress, secret: egressSecret, registry, requireIsolation: true, leaseEveryMs: 1000, leaseTtlMs: 4000, session: studioSession });
client.bindGate(gateFn);
let sbx = null, paused = false;
const makeSandbox = () => { const c = createSandboxClient({ ...sandbox, secret: sandboxSecret, registry, requireIsolation: true, leaseEveryMs: 1000, leaseTtlMs: 4000, session: studioSession }); c.bindGate(gateFn); return c; };
const sbxCall = (path, body) => controlRequest({ ...sandbox, secret: sandboxSecret, path, body, timeoutMs: 6000 });

// ---- navigateurs : les ÉTAPES du moteur du Browser Center (intention durable → lancement par le superviseur → inscription durable → point d'accès) ----------------------------------------
const pool = new Map();   // alias → { launchId, pid, start }
let e2e = null;           // navigateur du cas de bout en bout + son autorisation liée
async function tryContext(mode, url) {
  const proxy = `http://${process.env.LAB_PROXY_URL ?? '172.29.3.2:3128'}`;
  const ctx = await e2e.browser.server.browser.newContext(mode === 'noProxy' ? {} : { proxy: { server: proxy, username: e2e.grant.username, password: mode === 'wrong' ? 'x'.repeat(40) : e2e.grant.password } });
  const page = await ctx.newPage(); const started = Date.now();
  const result = await page.goto(url, { timeout: 8000 }).then(() => 'loaded', (e) => String(e.message).split('\n')[0].slice(0, 120));
  await ctx.close().catch(() => {});
  return { result, ms: Date.now() - started };
}
async function openBrowser({ connect = false } = {}) {
  if (!sbx) throw new Error('le superviseur n’est pas démarré');
  await sbx.whenReady(15_000);
  const intent = registry.intend({ kind: 'chromium', mode: 'lab' });
  if (!intent.ok) throw new Error(intent.reason);
  const launcher = createSupervisedLauncher({ sandbox: sbx });
  const server = await launcher('lab', { arg: intent.arg, env: intent.env, launchId: intent.launchId }).catch((e) => { registry.abandonIntent(intent.launchId); throw e; });
  const enrolled = await registry.enrollBrowser({ launchId: intent.launchId, instanceId: server.remote.instanceId, pid: server.remote.pid, start: server.remote.start, mode: 'lab' });
  if (!enrolled.ok) { await server.kill(); throw new Error(enrolled.reason); }
  if (connect) await server.connect(); else await sbx.ready({ launchId: intent.launchId });
  return { launchId: intent.launchId, pid: server.remote.pid, start: server.remote.start, server };
}
// Les cas du laboratoire demandent une autorisation par « alias » de session : chaque alias est lié à UN navigateur réel (au plus deux dans le périmètre) lancé par le chemin de production.
async function browserFor(alias) {
  const live = new Set((await sbxCall('/v1/status', {})).launchIds ?? []);
  for (const [a, b] of pool) if (!live.has(b.launchId)) pool.delete(a);
  const known = pool.get(alias);
  if (known) return known;
  if (pool.size >= 2) return [...pool.values()][0];
  const b = await openBrowser(); pool.set(alias, b); return b;
}

const routes = {
  '/gate': ({ open }) => { gate.open = open === true; return { gate }; },
  '/egress/open': () => { client.open(); return { ok: true }; },
  '/egress/status': () => client.status(),
  // état FRAIS lu directement auprès du proxy (le client ne garde qu'un instantané renouvelé à chaque bail)
  '/egress/raw': () => controlRequest({ ...egress, secret: egressSecret, path: '/v1/status', body: {}, timeoutMs: 2500 }),
  '/egress/grant': async (b) => {
    // Le proxy n'accepte une autorisation que pour un navigateur ATTESTÉ : la preuve met un instant à l'inclure, on réessaie brièvement (jamais plus de 10 s).
    for (let i = 0; i < 40; i += 1) {
      const browser = b.launchId ? { launchId: b.launchId } : await browserFor(b.sessionId ?? 'session-lab');
      const r = await client.grant({ agent: 'agent-lab', missionId: 'mission-lab', runId: b.runId ?? 'run-lab', sessionId: browser.launchId, ...(b.hosts ? { hosts: b.hosts } : {}) }).then((g) => g, (e) => ({ error: e.code ?? e.message }));
      if (!r.error) return r;
      if (r.error !== 'browser_unverified') return r;
      await new Promise((x) => setTimeout(x, 250));
    }
    return { error: 'browser_unverified' };
  },
  '/egress/revoke-run': ({ runId }) => client.revokeRun(runId).then((revoked) => ({ revoked })),
  '/egress/halt': async ({ reason }) => { const h = client.halt(reason ?? 'arrêt du laboratoire'); return { halted: client.status().halted, confirmation: await h.confirmed }; },
  '/egress/resume': async () => { await client.resume(); return client.status(); },
  '/egress/close': () => { client.close(); return { closed: true }; },
  '/sandbox/start': () => { paused = false; if (!sbx) sbx = makeSandbox(); sbx.open(); return { session: studioSession.slice(0, 4) }; },
  '/sandbox/pause': () => { paused = true; sbx?.close(); sbx = null; return { paused: true }; },
  '/sandbox/status': async () => ({ ...(await sbxCall('/v1/status', {}).catch((e) => ({ error: e.code }))), lastError: sbx?.status().link.lastError ?? null, paused }),
  '/sandbox/client': () => sbx?.status() ?? null,
  '/sandbox/launch': async ({ kind = 'probe' }) => {
    const intent = registry.intend({ kind: 'chromium', mode: 'lab' });
    if (!intent.ok) return { ok: false, reason: intent.reason };
    try { const r = await sbxCall('/v1/launch', { launchId: intent.launchId, kind, env: intent.env }); registry.abandonIntent(intent.launchId); return { ok: true, ...r }; } catch (error) { registry.abandonIntent(intent.launchId); return { ok: false, code: error.code, status: error.status }; }
  },
  '/sandbox/kill': ({ reason }) => sbxCall('/v1/kill', { reason: reason ?? 'arrêt du laboratoire' }),
  // Reprise confirmée : par le client du Studio (même chemin que l'orchestrateur) quand il existe, sinon ordre direct.
  '/sandbox/resume': async () => { if (sbx) { await sbx.resume(); return sbx.status(); } return sbxCall('/v1/resume', { confirm: true, session: studioSession }); },
  '/sandbox/resume-client': async () => { if (!sbx) sbx = makeSandbox(); await sbx.resume(); sbx.open(); return sbx.status(); },
  // Arrêt d'urgence côté navigateur par le client du Studio (même chemin que l'orchestrateur) : synchrone côté Studio, ordre distant confirmé.
  '/sandbox/halt': async ({ reason }) => { if (!sbx) sbx = makeSandbox(); const h = sbx.halt(reason ?? 'arrêt du laboratoire'); return { halted: sbx.status().halted, confirmation: await h.confirmed }; },
  '/browser/reset': () => { pool.clear(); return { ok: true }; },
  '/browser/list': async () => ({ pool: [...pool].map(([alias, b]) => ({ alias, launchId: b.launchId })), live: (await sbxCall('/v1/status', {})).launchIds ?? [] }),
  // Navigateur réel de bout en bout : lancé par le superviseur, inscrit durablement, connecté par Playwright, contexte avec l'autorisation LIÉE à ce navigateur → serveur fictif via le proxy.
  '/browser/e2e': async ({ url = 'https://example.com/', contexts = ['ok'] }) => {
    const b = await openBrowser({ connect: true });
    pool.set('e2e', b);
    let grant = null;
    for (let i = 0; i < 40 && !grant; i += 1) { grant = await client.grant({ agent: 'agent-lab', missionId: 'mission-lab', runId: 'run-e21', sessionId: b.launchId }).catch(() => null); if (!grant) await new Promise((r) => setTimeout(r, 250)); }
    if (!grant) throw new Error('autorisation liée au navigateur refusée');
    e2e = { browser: b, grant };
    const results = {};
    for (const mode of contexts) { results[mode] = await tryContext(mode, url); }
    return { launchId: b.launchId, pid: b.pid, results, registry: registry.status() };
  },
  // Un contexte de plus dans le MÊME navigateur (mêmes identifiants liés, ou sans proxy, ou avec un mauvais mot de passe).
  '/browser/context': async ({ mode = 'ok', url = 'https://example.com/' }) => ({ launchId: e2e?.browser.launchId, ...(await tryContext(mode, url)) }),
  '/registry/status': () => ({ ...registry.status(), recovery: { remoteReleased: recovery.remoteReleased, interrupted: recovery.interrupted?.length ?? 0 } })
};
http.createServer((req, res) => {
  const chunks = []; req.on('data', (c) => chunks.push(c));
  req.on('end', async () => {
    const handler = routes[req.url];
    const reply = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (!handler) return reply(404, { error: 'inconnu' });
    try { reply(200, await handler(chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {})); } catch (error) { reply(500, { error: String(error.message).slice(0, 160), code: error.code }); }
  });
}).listen(7000, '127.0.0.1', () => log({ evt: 'ready', control: 7000 }));
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => process.exit(0));
