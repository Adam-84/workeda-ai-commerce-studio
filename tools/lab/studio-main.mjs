// LABORATOIRE SEULEMENT (Phase 14.3) — « Studio » du laboratoire : utilise les MÊMES modules que le vrai Studio (client du proxy indépendant, registre durable, intentions de lancement,
// inscription vérifiée du proxy et du superviseur) et expose un petit serveur de COMMANDES sur sa boucle locale (127.0.0.1:7000) que le harnais pilote par `docker exec`.
// Aucune connexion Internet, aucun appel IA.
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { createEgressClient } from '../../src/egress-client.js';
import { controlRequest } from '../../src/control-channel.js';
import { createProcessRegistry } from '../../src/process-registry.js';
import { ownPerimeter } from '../../src/process-identity.js';
import { randomBytes } from 'node:crypto';

const split = (v) => { const [h, p] = String(v).split(':'); return { host: h, port: Number(p) }; };
const egress = split(process.env.LAB_EGRESS_CTL), sandbox = split(process.env.LAB_SANDBOX_CTL);
const egressSecret = readFileSync(process.env.LAB_EGRESS_SECRET_FILE, 'utf8').trim(), sandboxSecret = readFileSync(process.env.LAB_SANDBOX_SECRET_FILE, 'utf8').trim();
const log = (e) => process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), ...e })}\n`);

const registry = createProcessRegistry({ dir: process.env.LAB_REGISTRY_DIR ?? '/var/lib/studio/registry' });
await registry.ready;
const recovery = await registry.recover();
log({ evt: 'recovered', interrupted: recovery.interrupted?.length ?? 0, remoteReleased: recovery.remoteReleased?.length ?? 0, unidentified: recovery.unidentified?.length ?? 0, complete: recovery.complete });

const gate = { open: false };
const client = createEgressClient({ ...egress, secret: egressSecret, registry, requireIsolation: true, leaseEveryMs: 1000, leaseTtlMs: 4000 });
client.bindGate(() => (gate.open ? { open: true, reasons: [] } : { open: false, reasons: ['lab_gate_closed'] }));

// ---- superviseur du navigateur : inscription vérifiée + bail ----------------------------------------------------------------------------------------------------
const sbx = { session: randomBytes(12).toString('hex'), seq: 0, instanceId: null, timer: null, paused: false, error: null, lastReply: null };
const sbxCall = (path, body) => controlRequest({ ...sandbox, secret: sandboxSecret, path, body, timeoutMs: 2500 });
async function sbxTick() {
  if (sbx.paused) return;
  try {
    if (!sbx.instanceId) {
      const hello = await sbxCall('/v1/hello', {});
      const own = ownPerimeter();
      if (!hello.perimeter?.pidns || hello.perimeter.pidns === own.pidns) throw new Error('périmètre du superviseur non isolé');
      const enrolled = await registry.enrollRemote({ id: 'browser-sandbox', kind: 'sandbox', identity: { instanceId: hello.instanceId, pid: hello.pid, startedAt: hello.startedAt, perimeter: hello.perimeter, service: 'browser-sandbox' } });
      if (!enrolled.ok) throw new Error(enrolled.reason);
      await sbxCall('/v1/registered', { instanceId: hello.instanceId, session: sbx.session });
      sbx.instanceId = hello.instanceId;
    }
    sbx.lastReply = await sbxCall('/v1/lease', { session: sbx.session, seq: ++sbx.seq, ttlMs: 4000, gate: gate.open ? { open: true } : { open: false, reasons: ['lab_gate_closed'] }, instanceId: sbx.instanceId });
    sbx.error = null;
  } catch (error) { sbx.error = String(error.code ?? error.message).slice(0, 80); if (['wrong_instance', 'not_registered'].includes(error.code)) sbx.instanceId = null; }
}

// ---- commandes du harnais ----------------------------------------------------------------------------------------------------------------------------------------
const routes = {
  '/gate': ({ open }) => { gate.open = open === true; return { gate }; },
  '/egress/open': () => { client.open(); return { ok: true }; },
  '/egress/status': () => client.status(),
  // état FRAIS lu directement auprès du proxy (le client ne garde qu'un instantané renouvelé à chaque bail)
  '/egress/raw': () => controlRequest({ ...egress, secret: egressSecret, path: '/v1/status', body: {}, timeoutMs: 2500 }),
  '/egress/grant': (b) => client.grant({ agent: 'agent-lab', missionId: 'mission-lab', runId: b.runId ?? 'run-lab', sessionId: b.sessionId ?? 'session-lab', ...(b.hosts ? { hosts: b.hosts } : {}) }),
  '/egress/revoke-run': ({ runId }) => client.revokeRun(runId).then((revoked) => ({ revoked })),
  '/egress/halt': async ({ reason }) => { const h = client.halt(reason ?? 'arrêt du laboratoire'); return { halted: client.status().halted, confirmation: await h.confirmed }; },
  '/egress/resume': async () => { await client.resume(); return client.status(); },
  '/egress/close': () => { client.close(); return { closed: true }; },
  '/sandbox/start': () => { sbx.paused = false; if (!sbx.timer) { sbx.timer = setInterval(sbxTick, 1000); sbx.timer.unref?.(); } void sbxTick(); return { session: sbx.session.slice(0, 4) }; },
  '/sandbox/pause': () => { sbx.paused = true; return { paused: true }; },
  '/sandbox/status': async () => ({ ...(await sbxCall('/v1/status', {}).catch((e) => ({ error: e.code }))), lastError: sbx.error, paused: sbx.paused }),
  '/sandbox/launch': async ({ kind = 'probe' }) => {
    const intent = registry.intend({ kind: 'chromium', mode: 'lab' });
    if (!intent.ok) return { ok: false, reason: intent.reason };
    try { const r = await sbxCall('/v1/launch', { launchId: intent.launchId, kind, env: intent.env }); registry.abandonIntent(intent.launchId); return { ok: true, ...r }; } catch (error) { registry.abandonIntent(intent.launchId); return { ok: false, reason: error.code }; }
  },
  '/sandbox/kill': ({ reason }) => sbxCall('/v1/kill', { reason: reason ?? 'arrêt du laboratoire' }),
  '/sandbox/resume': () => sbxCall('/v1/resume', { confirm: true, session: sbx.session }),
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
