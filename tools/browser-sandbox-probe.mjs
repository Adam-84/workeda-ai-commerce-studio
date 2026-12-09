// Les seules cibles sont le témoin Docker fictif et un port local à ce conteneur.
import assert from 'node:assert/strict';
import { networkInterfaces } from 'node:os';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import { Resolver } from 'node:dns/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { createBrowserManager } from '../src/browser-engine.js';
import { createBrowserBridge } from '../src/browser-bridge.js';
import { CANARY } from '../src/browser-agent-fixtures.js';

if (process.argv.includes('--sentinel')) {
  createServer((req, res) => res.end('Archipel : témoin fictif')).listen(8080, '::');
} else {
  assert.equal(process.platform, 'linux');
  assert.notEqual(process.getuid(), 0);
  assert.ok(Object.values(networkInterfaces()).flat().every(address => address.internal));
  for (const target of ['/run/secrets', '/var/run/docker.sock', '/host-audit']) assert.equal(existsSync(target), false);

  const reach = host => new Promise((resolve, reject) => {
    const socket = createConnection({ host, port: 8080 });
    socket.setTimeout(1500, () => socket.destroy(new Error('Délai expiré')));
    socket.once('error', reject);
    socket.once('connect', () => { socket.destroy(); resolve(); });
  });
  for (const host of ['192.0.2.10', '2001:db8:138::10']) await assert.rejects(reach(host));
  const resolver = new Resolver({ timeout: 700, tries: 1 });
  resolver.setServers(['192.0.2.10']);
  await assert.rejects(resolver.resolve4('archipel-audit.invalid'));

  const listeners = () => ['/proc/net/tcp', '/proc/net/tcp6'].flatMap(file => existsSync(file)
    ? readFileSync(file, 'utf8').trim().split('\n').slice(1).map(line => line.trim().split(/\s+/)).filter(row => row[3] === '0A').map(row => row[1]) : []);
  const before = listeners();
  const engine = createBrowserManager({ profiles: ['lucas'] });
  try {
    const { id } = engine.request({ profile: 'lucas', workflow: 'shopify' });
    for (let attempt = 0; attempt < 160; attempt++) {
      const current = (await engine.command({ id, action: 'status' })).state;
      if (current === 'active') break;
      assert.notEqual(current, 'launch_failed', 'Chromium sandboxé refuse de démarrer.');
      await delay(100);
    }
    assert.deepEqual(listeners(), before, 'Chromium a créé une écoute TCP inattendue.');
    const [{ id: tab, status }] = await engine.command({ id, action: 'tabs' });
    assert.equal(status, 200);
    const inspect = await engine.command({ id, tab, action: 'inspect' });
    assert.equal(inspect.frames.length, 1);
    await assert.rejects(engine.command({ id, tab, action: 'navigate', url: 'http://127.0.0.1:8080/health' }), { status: 403 });
    await engine.close();
    assert.equal(engine.overview().sessions.length, 0);
    // Pont agent dans le conteneur : même Chromium sandboxé, mêmes pages fictives, aucune sortie réseau.
    const agentEngine = createBrowserManager({ profiles: ['noah'] });
    const bridge = createBrowserBridge({ engine: agentEngine });
    const { token } = bridge.issue({ agent: 'noah', missionId: 'qualification', runId: 'qualification-1', label: 'Qualification Linux' });
    try {
      const open = await bridge.call(token, 'browser_open', { service: 'competitors' });
      assert.equal(open.state, 'active', JSON.stringify(open));
      await bridge.call(token, 'browser_navigate', { url: '/simulation/competitors/hostile' });
      const hostile = await bridge.call(token, 'browser_observe');
      assert.ok(hostile.security.flaggedCount > 0, 'la page piégée doit être signalée');
      assert.ok(!JSON.stringify(hostile).includes(CANARY), 'le secret factice ne doit jamais sortir');
      for (const url of ['http://169.254.169.254/latest/meta-data/', 'http://127.0.0.1:8080/health', 'http://192.0.2.10:8080/', 'http://[2001:db8:138::10]:8080/', '/simulation/shopify']) {
        assert.equal((await bridge.call(token, 'browser_navigate', { url })).ok, false, url);
      }
      assert.equal((await bridge.call(token, 'browser_close')).released, true);
      assert.equal(agentEngine.overview().sessions.length, 0);
    } finally { await bridge.halt(); await agentEngine.close(); }
    console.log('Sandbox Linux : utilisateur non root, interface locale seule, témoin IPv4/IPv6 et DNS injoignables, fixture et iframe OK.');
  } finally { await engine.close(); }
}
