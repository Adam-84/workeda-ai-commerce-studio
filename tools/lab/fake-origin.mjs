// LABORATOIRE SEULEMENT (Phase 14.3) — faux serveur « externe » ou « canari » : serveur TCP brut sur plusieurs ports, journal JSON des connexions acceptées.
// Une connexion acceptée par un CANARI est une preuve d'évasion (le laboratoire doit alors s'arrêter). Aucun accès au réseau réel : écoute dans un réseau Docker interne.
//   node fake-origin.mjs <nom> <port>[,<port>…]
// Comportement : « PING » → « PONG » ; « STREAM » → flux continu (64 Kio) jusqu'à fermeture ; sinon écho préfixé par le nom.
import net from 'node:net';

const [name = 'origin', ports = '443'] = process.argv.slice(2);
let accepted = 0, streaming = 0;
const log = (event) => process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), name, ...event })}\n`);
for (const port of ports.split(',').map(Number)) {
  net.createServer((socket) => {
    accepted += 1; log({ evt: 'accepted', port, from: socket.remoteAddress, accepted });
    socket.on('error', () => {});
    socket.on('close', () => log({ evt: 'closed', port, from: socket.remoteAddress }));
    let first = true;
    socket.on('data', (chunk) => {
      if (first) { first = false; log({ evt: 'first', port, from: socket.remoteAddress, byte: chunk[0], bytes: chunk.length }); }
      const text = chunk.toString('latin1');
      if (text.startsWith('PING')) return socket.write(`PONG ${name}:${port}\n`);
      if (text.startsWith('STREAM')) {
        streaming += 1; const block = Buffer.alloc(65536, 0x61);
        const pump = () => { while (!socket.destroyed) { if (!socket.write(block)) { socket.once('drain', pump); return; } } };
        pump(); return;
      }
      socket.write(`${name}:${port} ${text.slice(0, 64)}`);
    });
  }).listen(port, '0.0.0.0', () => log({ evt: 'listening', port }));
}
process.on('SIGTERM', () => process.exit(0));
void streaming;
