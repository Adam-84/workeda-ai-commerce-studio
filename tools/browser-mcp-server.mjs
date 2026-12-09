#!/usr/bin/env node
// Serveur MCP (stdio) des outils navigateur d'Archipel. Aucune dépendance : JSON-RPC 2.0 délimité par des sauts de ligne.
// Ce processus ne contient AUCUNE logique de sécurité : il relaie vers le Studio local (boucle locale uniquement) avec le jeton
// d'exécution reçu par l'environnement. Pas de shell, pas de fichier, pas de Playwright, pas d'accès réseau autre que le Studio.
import { createInterface } from 'node:readline';
import { TOOLS, MCP_SERVER } from '../src/browser-bridge-tools.js';

const base = process.env.ARCHIPEL_BRIDGE_URL ?? '';
const token = process.env.ARCHIPEL_RUN_TOKEN ?? '';
const MAX_OUT = 24_000;
let target;
try { target = new URL(base); } catch { /* vérifié ci-dessous */ }
const loopback = target && target.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) && !target.username && !target.password;

const send = message => process.stdout.write(JSON.stringify(message) + '\n');
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const failure = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });
const content = (value, isError = false) => ({ content: [{ type: 'text', text: value.length > MAX_OUT ? value.slice(0, MAX_OUT) + '…[tronqué]' : value }], isError });

async function callTool(name, args) {
  if (!loopback || token.length !== 43) return content(JSON.stringify({ ok: false, error: { code: 'bridge_unavailable', message: 'Pont navigateur non configuré.' } }), true);
  try {
    const response = await fetch(new URL('/api/browser/agent/' + name, target), {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-archipel-run-token': token },
      body: JSON.stringify({ arguments: args ?? {} }), signal: AbortSignal.timeout(60_000), redirect: 'error'
    });
    const body = await response.json().catch(() => ({ ok: false, error: { code: 'bad_response', message: 'Réponse illisible.' } }));
    if (!response.ok) return content(JSON.stringify({ ok: false, error: { code: response.status === 401 ? 'run_ended' : 'bridge_error', message: String(body.error?.message ?? body.error ?? 'Refusé.').slice(0, 200) } }), true);
    return content(JSON.stringify(body), body.ok === false);
  } catch {
    return content(JSON.stringify({ ok: false, error: { code: 'bridge_unreachable', message: 'Studio injoignable.' } }), true);
  }
}

const handlers = {
  initialize: (id, params) => reply(id, { protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: MCP_SERVER, version: '1.0.0' } }),
  ping: id => reply(id, {}),
  'tools/list': id => reply(id, { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) }),
  async 'tools/call'(id, params) {
    if (!TOOLS.some(tool => tool.name === params?.name)) return failure(id, -32602, 'Outil inconnu.');
    reply(id, await callTool(params.name, params.arguments));
  }
};

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', line => {
  let message;
  try { message = JSON.parse(line); } catch { return failure(null, -32700, 'JSON invalide.'); }
  if (message.id === undefined) return; // notification (ex. notifications/initialized) : aucune réponse
  const handler = handlers[message.method];
  if (!handler) return failure(message.id, -32601, 'Méthode inconnue.');
  Promise.resolve(handler(message.id, message.params)).catch(() => failure(message.id, -32603, 'Erreur interne.'));
});
lines.on('close', () => process.exit(0));
