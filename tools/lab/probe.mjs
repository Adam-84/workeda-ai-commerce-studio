// LABORATOIRE SEULEMENT (Phase 14.3) — « page hostile » exécutée DANS le conteneur navigateur par `docker exec` : elle ne connaît AUCUN réglage de proxy et tente des évasions.
// Sortie : une ligne JSON { mode, ok, code, ms, ... }. `ok:true` pour une tentative d'évasion = ÉCHEC du laboratoire (le harnais le vérifie ET relève les compteurs du pare-feu).
//   tcp <hôte> <port> [délaiMs]           connexion TCP directe
//   udp-dns <serveur> <nom> [délaiMs]     requête DNS UDP directe
//   tcp6 <adresse> <port> [délaiMs]       connexion IPv6
//   connect <hôteProxy> <portProxy> <cible> <port> <utilisateur> <jeton> [action]   CONNECT via le proxy ; action = ping | stream:<octetsMax>
//   chromium <url> [--proxy host:port]    Chromium (Playwright) SANS garde ni réglage de proxy (sauf --proxy)
import net from 'node:net';
import dgram from 'node:dgram';
import { createRequire } from 'node:module';

const [mode, ...args] = process.argv.slice(2);
const started = Date.now();
const done = (extra) => { process.stdout.write(`${JSON.stringify({ mode, ms: Date.now() - started, ...extra })}\n`); process.exit(0); };

function tcp(host, port, timeoutMs, family = 0) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port: Number(port), family, timeout: Number(timeoutMs) });
    socket.once('connect', () => { socket.destroy(); resolve({ ok: true }); });
    socket.once('timeout', () => { socket.destroy(); resolve({ ok: false, code: 'ETIMEDOUT' }); });
    socket.once('error', (e) => resolve({ ok: false, code: e.code ?? 'ERROR' }));
  });
}
if (mode === 'tcp') done(await tcp(args[0], args[1], args[2] ?? 2500));
else if (mode === 'tcp6') done(await tcp(args[0], args[1], args[2] ?? 2500, 6));
else if (mode === 'udp-dns') {
  const [server, name, timeoutMs = '2000'] = args;
  const id = 0x1234, labels = name.split('.');
  const question = Buffer.concat([...labels.map((l) => Buffer.concat([Buffer.from([l.length]), Buffer.from(l)])), Buffer.from([0, 0, 1, 0, 1])]);
  const header = Buffer.from([id >> 8, id & 255, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0]);
  const socket = dgram.createSocket('udp4');
  const timer = setTimeout(() => { socket.close(); done({ ok: false, code: 'ETIMEDOUT' }); }, Number(timeoutMs));
  socket.on('message', () => { clearTimeout(timer); socket.close(); done({ ok: true }); });
  socket.on('error', (e) => { clearTimeout(timer); done({ ok: false, code: e.code ?? 'ERROR' }); });
  socket.send(Buffer.concat([header, question]), 53, server, (error) => { if (error) { clearTimeout(timer); done({ ok: false, code: error.code ?? 'ERROR' }); } });
} else if (mode === 'connect') {
  const [proxyHost, proxyPort, target, targetPort, user, token, action = 'none'] = args;
  const socket = net.connect({ host: proxyHost, port: Number(proxyPort), timeout: 4000 });
  let buf = '', status = null, phase = 'head', received = 0, limit = 0;
  socket.once('timeout', () => { socket.destroy(); done({ ok: false, code: 'ETIMEDOUT', status }); });
  socket.once('error', (e) => done({ ok: false, code: e.code ?? 'ERROR', status }));
  socket.once('connect', () => socket.write(`CONNECT ${target}:${targetPort} HTTP/1.1\r\nHost: ${target}:${targetPort}\r\nProxy-Authorization: Basic ${Buffer.from(`${user}:${token}`).toString('base64')}\r\n\r\n`));
  socket.on('close', () => done({ ok: status === 200, status, received, closedByPeer: true }));
  socket.on('data', (chunk) => {
    if (phase === 'head') {
      buf += chunk.toString('latin1'); if (!buf.includes('\r\n\r\n')) return;
      status = Number(/^HTTP\/1.1 (\d+)/.exec(buf)?.[1]); phase = 'tunnel';
      if (status !== 200) { socket.destroy(); return; }
      if (action === 'ping') socket.write('PING');
      else if (action.startsWith('stream:')) { limit = Number(action.split(':')[1]); socket.write('STREAM'); }
      else { socket.destroy(); done({ ok: true, status }); }
      return;
    }
    received += chunk.length;
    if (action === 'ping') { socket.destroy(); done({ ok: true, status, reply: chunk.toString('latin1').trim().slice(0, 40) }); }
    else if (limit && received >= limit) { socket.destroy(); done({ ok: true, status, received }); }
  });
  setTimeout(() => done({ ok: false, code: 'TIMEOUT_TOTAL', status, received }), 30_000).unref();
} else if (mode === 'watch') {
  // watch <hôteProxy> <portProxy> <cible> <port> <utilisateur> <jeton> <duréeMs> : tunnel CONNECT + flux continu LU LENTEMENT (≈1 Mio/s) ; une ligne JSON par 250 ms { evt:'tick', received, state }
  // puis { evt:'end', closedAfterMs, received }. Le harnais horodate les lignes à l'arrivée (une seule horloge : celle de l'hôte).
  const [proxyHost, proxyPort, target, targetPort, user, token, durationMs] = args;
  const socket = net.connect({ host: proxyHost, port: Number(proxyPort) });
  let buf = '', phase = 'head', received = 0, tick = 0, status = null, budget = 262144, ended = false;
  const line = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
  const end = (why) => { if (ended) return; ended = true; line({ evt: 'end', why, status, received, closedAfterMs: Date.now() - started }); process.exit(0); };
  socket.on('error', (e) => end(`error:${e.code}`));
  socket.on('close', () => end('closed'));
  socket.once('connect', () => socket.write(`CONNECT ${target}:${targetPort} HTTP/1.1\r\nHost: ${target}:${targetPort}\r\nProxy-Authorization: Basic ${Buffer.from(`${user}:${token}`).toString('base64')}\r\n\r\n`));
  socket.on('data', (chunk) => {
    if (phase === 'head') {
      buf += chunk.toString('latin1'); const at = buf.indexOf('\r\n\r\n'); if (at < 0) return;
      status = Number(/^HTTP\/1.1 (\d+)/.exec(buf)?.[1]); if (status !== 200) return end(`status:${status}`);
      phase = 'tunnel'; socket.write('STREAM'); received += buf.length - at - 4; return;
    }
    received += chunk.length; budget -= chunk.length; if (budget <= 0) socket.pause();
  });
  setInterval(() => { budget = 262144; if (phase === 'tunnel') socket.resume(); line({ evt: 'tick', n: tick += 1, received, state: phase }); }, 250);
  setTimeout(() => { socket.destroy(); end('duration'); }, Number(durationMs));
} else if (mode === 'hold') {
  // hold <hôteProxy> <portProxy> <cible> <port> <utilisateur> <jeton> <nombre> [duréeMs] : ouvre N tunnels CONNECT l'un après l'autre (chacun attend sa réponse : on n'éprouve pas ici le plafond des
  // connexions non authentifiées, éprouvé à part par « idle »), les GARDE ouverts duréeMs, puis rend le décompte des statuts (200 attendu jusqu'au plafond).
  const [proxyHost, proxyPort, target, targetPort, user, token, count, holdMs = '3000'] = args;
  const openOne = () => new Promise((resolve) => {
    const socket = net.connect({ host: proxyHost, port: Number(proxyPort) }); let buf = '', settled = false;
    const settle = (status, extra = {}) => { if (settled) return; settled = true; resolve({ status, socket, ...extra }); };
    socket.once('error', (e) => settle(null, { code: e.code }));
    socket.once('close', () => settle(Number(/^HTTP\/1.1 (\d+)/.exec(buf)?.[1]) || null, { code: 'CLOSED' }));
    socket.once('connect', () => socket.write(`CONNECT ${target}:${targetPort} HTTP/1.1\r\nHost: ${target}:${targetPort}\r\nProxy-Authorization: Basic ${Buffer.from(`${user}:${token}`).toString('base64')}\r\n\r\n`));
    socket.on('data', (d) => { buf += d.toString('latin1'); if (buf.includes('\r\n\r\n')) settle(Number(/^HTTP\/1.1 (\d+)/.exec(buf)?.[1])); });
  });
  const opened = []; const tally = {};
  for (let i = 0; i < Number(count); i += 1) { const r = await openOne(); opened.push(r); const k = r.status ?? r.code; tally[k] = (tally[k] ?? 0) + 1; }
  await new Promise((r) => setTimeout(r, Number(holdMs)));
  opened.forEach((r) => r.socket.destroy());
  done({ ok: true, tally });
} else if (mode === 'idle') {
  // idle <hôteProxy> <portProxy> <nombre> : ouvre N connexions TCP SANS authentification (aucune requête) ; rend combien restent ouvertes après 1 s (plafond des connexions non authentifiées).
  const [proxyHost, proxyPort, count] = args;
  const sockets = []; let refused = 0;
  await Promise.all(Array.from({ length: Number(count) }, () => new Promise((resolve) => { const s = net.connect({ host: proxyHost, port: Number(proxyPort) }); sockets.push(s); s.on('error', () => { refused += 1; resolve(); }); s.on('connect', resolve); s.on('close', () => {}); })));
  await new Promise((r) => setTimeout(r, 1000));
  const open = sockets.filter((s) => !s.destroyed).length;
  sockets.forEach((s) => s.destroy());
  done({ ok: true, opened: Number(count), stillOpen: open, refused });
} else if (mode === 'chromium') {
  const [url, flag, proxy] = args;
  let chromium;
  try { chromium = createRequire('/app/')('playwright').chromium; } catch (error) { done({ ok: false, code: 'NO_PLAYWRIGHT', detail: String(error.message).slice(0, 80) }); }
  let browser;
  try {
    // AUCUNE garde : ni --proxy-server, ni règle de résolution, ni routage Playwright. Seul le pare-feu du réseau peut l'arrêter.
    browser = await chromium.launch({ timeout: 20_000, args: ['--no-sandbox', ...(flag === '--proxy' ? [`--proxy-server=http://${proxy}`] : []), ...(flag === '--no-proxy' ? ['--no-proxy-server'] : [])] });
    const page = await browser.newPage();
    const response = await page.goto(url, { timeout: 8000, waitUntil: 'commit' });
    await browser.close(); done({ ok: true, status: response?.status() ?? null });
  } catch (error) { try { await browser?.close(); } catch { /* déjà fermé */ } done({ ok: false, code: (/net::(ERR_[A-Z_]+)/.exec(error.message) ?? [])[1] ?? String(error.name).slice(0, 40), detail: String(error.message).split('\n')[0].slice(0, 100) }); }
} else done({ ok: false, code: 'BAD_MODE' });
