// LABORATOIRE ET TESTS SEULEMENT (Phase 14.3) — faux serveur DNS (UDP + TCP) à comportements programmés. JAMAIS utilisé hors réseau interne ou boucle locale.
//   example.com            → A 93.184.216.34
//   slow.example.com       → réponse après `slowMs` (défaut 6 s)
//   trunc.example.com      → UDP : réponse tronquée (TC=1, sans réponse) ; TCP : réponse complète
//   fail.example.com       → SERVFAIL
//   drop.example.com       → aucune réponse (délai dépassé côté client)
//   blackhole.example.com  → A 93.184.216.99 (adresse sans machine : la connexion sortante n'aboutit pas)
//   private.example.com    → A 192.168.77.50 (réponse « rebind » vers une adresse privée)
//   mixed.example.com      → A 93.184.216.34 ET 192.168.77.50 (mélange public/privé)
// Journal JSON : une ligne par requête reçue (nom, protocole, source) — sert de preuve de ce que le proxy a (ou n'a pas) demandé.
import dgram from 'node:dgram';
import net from 'node:net';

const A = (ip) => Buffer.from(ip.split('.').map(Number));
function parse(msg) {
  const id = msg.readUInt16BE(0); let i = 12; const labels = [];
  while (msg[i] !== 0) { const n = msg[i]; labels.push(msg.subarray(i + 1, i + 1 + n).toString('latin1')); i += n + 1; }
  const qtype = msg.readUInt16BE(i + 1), qend = i + 5;
  return { id, name: labels.join('.').toLowerCase(), qtype, question: msg.subarray(12, qend) };
}
function build({ id, question }, { rcode = 0, tc = false, answers = [] }) {
  const header = Buffer.alloc(12); header.writeUInt16BE(id, 0); header.writeUInt16BE(0x8180 | (tc ? 0x0200 : 0) | rcode, 2); header.writeUInt16BE(1, 4); header.writeUInt16BE(answers.length, 6);
  const rr = answers.map((ip) => { const b = Buffer.alloc(16); b.writeUInt16BE(0xc00c, 0); b.writeUInt16BE(1, 2); b.writeUInt16BE(1, 4); b.writeUInt32BE(30, 6); b.writeUInt16BE(4, 10); A(ip).copy(b, 12); return b; });
  return Buffer.concat([header, question, ...rr]);
}
export function createFakeDns({ slowMs = 6000, log = () => {} } = {}) {
  const decide = (q, proto) => {
    if (q.qtype !== 1) return { reply: { answers: [] } };                                // AAAA et autres : réponse vide (aucune donnée)
    switch (q.name) {
      case 'example.com': return { reply: { answers: ['93.184.216.34'] } };
      case 'slow.example.com': return { delay: slowMs, reply: { answers: ['93.184.216.34'] } };
      case 'trunc.example.com': return proto === 'udp' ? { reply: { tc: true, answers: [] } } : { reply: { answers: ['93.184.216.34'] } };
      case 'fail.example.com': return { reply: { rcode: 2, answers: [] } };
      case 'drop.example.com': return { drop: true };
      case 'blackhole.example.com': return { reply: { answers: ['93.184.216.99'] } };   // adresse du réseau du laboratoire où RIEN n'écoute ni ne répond (connexion sortante lente)
      case 'private.example.com': return { reply: { answers: ['192.168.77.50'] } };
      case 'mixed.example.com': return { reply: { answers: ['93.184.216.34', '192.168.77.50'] } };
      default: return { reply: { rcode: 3, answers: [] } };
    }
  };
  const handle = (msg, proto, from, send) => {
    let q; try { q = parse(msg); } catch { return; }
    log({ evt: 'query', name: q.name, type: q.qtype, proto, from });
    const d = decide(q, proto);
    if (d.drop) return;
    const out = () => send(build(q, d.reply));
    if (d.delay) { const t = setTimeout(out, d.delay); t.unref?.(); } else out();
  };
  const udp = dgram.createSocket('udp4'), tcp = net.createServer();
  udp.on('message', (msg, rinfo) => handle(msg, 'udp', rinfo.address, (reply) => udp.send(reply, rinfo.port, rinfo.address)));
  udp.on('error', () => {});
  tcp.on('connection', (socket) => {
    socket.on('error', () => {}); let buf = Buffer.alloc(0);
    socket.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 2 && buf.length >= 2 + buf.readUInt16BE(0)) {
        const len = buf.readUInt16BE(0), msg = buf.subarray(2, 2 + len); buf = buf.subarray(2 + len);
        handle(msg, 'tcp', socket.remoteAddress, (reply) => { const f = Buffer.alloc(2); f.writeUInt16BE(reply.length, 0); socket.write(Buffer.concat([f, reply])); });
      }
    });
  });
  return {
    async listen({ host = '127.0.0.1', port = 0 } = {}) {
      await new Promise((r) => udp.bind(port, host, r));
      const p = udp.address().port;
      await new Promise((r) => tcp.listen(p, host, r)); // même port en TCP
      return { host, port: p };
    },
    close: async () => { try { udp.close(); } catch { /* déjà fermé */ } tcp.closeAllConnections?.(); await new Promise((r) => tcp.close(() => r())); }
  };
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop())) {
  const dns = createFakeDns({ log: (e) => process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), name: 'dns', ...e })}\n`) });
  const a = await dns.listen({ host: '0.0.0.0', port: 53 });
  process.stdout.write(`${JSON.stringify({ evt: 'listening', port: a.port, name: 'dns' })}\n`);
  process.on('SIGTERM', () => process.exit(0));
}
