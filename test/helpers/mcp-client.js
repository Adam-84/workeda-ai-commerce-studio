// Client MCP minimal pour les tests : joue le rôle de Claude Code face au serveur MCP d'Archipel (processus réel, stdio, JSON-RPC).
// Il lit la configuration écrite par l'orchestrateur (--mcp-config) exactement comme le ferait Claude Code.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

export async function connectMcp(configFile, server = 'archipel-browser') {
  const spec = JSON.parse(readFileSync(configFile, 'utf8')).mcpServers[server];
  const child = spawn(spec.command, spec.args, { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...spec.env }, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  const pending = new Map();
  let next = 1;
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = next++;
    pending.set(id, (message) => (message.error ? reject(Object.assign(new Error(message.error.message), message.error)) : resolve(message.result)));
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake-claude', version: '0' } });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const tools = (await rpc('tools/list', {})).tools.map((tool) => tool.name);
  return {
    tools, spec,
    async call(tool, args = {}) {
      const result = await rpc('tools/call', { name: tool, arguments: args });
      return { isError: result.isError, ...JSON.parse(result.content[0].text) };
    },
    close() { child.stdin.end(); child.kill(); }
  };
}
