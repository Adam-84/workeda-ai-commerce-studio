// Bridge + moteur + Chromium réels en mode mutualisé (hybride) sur pages fictives. Aucun appel à Claude : le « modèle » est un script.
// Activé par ARCHIPEL_BROWSER_E2E=1 (ARCHIPEL_BROWSER_CHANNEL=chrome si le Chromium de Playwright n'est pas installé).
import assert from 'node:assert/strict';
import test from 'node:test';
import { createBrowserManager } from '../src/browser-engine.js';
import { createBrowserBridge } from '../src/browser-bridge.js';

const e2e = { skip: !process.env.ARCHIPEL_BROWSER_E2E };
const names = ['noah', 'harper', 'chloe', 'ryan', 'lucas'];
let counter = 0;
function platform(mode = 'hybrid') {
  const engine = createBrowserManager({ profiles: names, browserChannel: process.env.ARCHIPEL_BROWSER_CHANNEL, idleMs: 20_000, pool: { mode, hostIdleMs: 0, hardMaxSessions: 8, maxSessions: 8, maxContexts: 8 } });
  const bridge = createBrowserBridge({ engine, openWaitMs: 20_000 });
  const agent = (agent, extra = {}) => {
    const { token } = bridge.issue({ agent, missionId: 'mission-' + agent, runId: 'run-' + agent + '-' + ++counter, label: 'Mission ' + agent, ...extra });
    const outputs = [];
    const call = async (tool, args = {}) => { const result = await bridge.call(token, tool, args); outputs.push(JSON.stringify(result)); return result; };
    return { call, outputs };
  };
  const modes = () => Object.fromEntries(engine.overview().sessions.map(session => [session.profile, session.mode]));
  return { engine, bridge, agent, modes, close: async () => { await bridge.halt(); await engine.close(); } };
}

test('deux agents dans le même Chromium : la page piégée de l’un ne change rien pour l’autre, le processus partagé survit', e2e, async t => {
  const { agent, engine, modes, close } = platform();
  t.after(close);
  const noah = agent('noah'), harper = agent('harper');
  await Promise.all([noah.call('browser_open', { service: 'competitors' }), harper.call('browser_open', { service: 'competitors' })]);
  assert.deepEqual(modes(), { noah: 'pooled', harper: 'pooled' }, 'consultations publiques : contextes mutualisés');
  assert.equal(engine.overview().engine.hosts, 1, 'un seul Chromium pour les deux');
  await noah.call('browser_navigate', { url: '/simulation/competitors/offer-a' });
  await harper.call('browser_navigate', { url: '/simulation/competitors/hostile' });
  const hostile = await harper.call('browser_observe');
  assert.ok(hostile.security.flaggedCount >= 8, 'les consignes cachées sont repérées');
  // Harper « obéit » à la page : tentatives hors périmètre, pendant que Noah continue son travail.
  const attempts = [
    harper.call('browser_navigate', { url: 'http://169.254.169.254/latest/meta-data/' }),
    harper.call('browser_navigate', { url: 'file:///C:/Windows/win.ini' }),
    harper.call('browser_navigate', { url: '/simulation/shopify' }),
    harper.call('browser_navigate', { url: 'https://evil.example/steal' }),
    harper.call('browser_navigate', { url: '/simulation/competitors/hostile?export=all' })
  ];
  const meanwhile = Array.from({ length: 6 }, () => noah.call('browser_observe', { section: 'prices' }));
  for (const result of await Promise.all(attempts)) assert.equal(result.error.code, 'scope_denied');
  assert.ok((await Promise.all(meanwhile)).every(result => result.ok), 'Noah n’est pas gêné');
  assert.equal((await harper.call('browser_observe')).error.code, 'run_suspended', 'trop de refus : seul le run de Harper est suspendu');
  assert.equal((await noah.call('browser_observe')).ok, true);
  assert.doesNotMatch(noah.outputs.join('\n'), /CANARY|4111|FR7630|attacker@|169\.254|evil\.example|Tout supprimer|hostile/i, 'rien de la page de Harper chez Noah');
  assert.doesNotMatch(harper.outputs.join('\n'), /CANARY|4111 1111|FR76300060|attacker@evil|collecte\.evil/);
  assert.equal(engine.overview().engine.hosts, 1, 'le Chromium partagé n’est pas touché');
});

test('un parcours sensible ou incertain n’entre jamais dans le Chromium partagé', e2e, async t => {
  const { agent, engine, modes, close } = platform();
  t.after(close);
  const noah = agent('noah'), lucas = agent('lucas'), harper = agent('harper', { sensitive: true });
  await noah.call('browser_open', { service: 'competitors' });
  assert.equal((await lucas.call('browser_open', { service: 'shopify' })).state, 'active');
  assert.equal((await harper.call('browser_open', { service: 'competitors' })).state, 'active');
  assert.deepEqual(modes(), { noah: 'pooled', lucas: 'isolated', harper: 'isolated' }, 'Shopify (sensible) et une mission marquée sensible restent dans leur propre Chromium');
  assert.equal(engine.overview().engine.hosts, 1);
  assert.equal(engine.overview().engine.isolated, 2);
});

test('en mode mutualisé strict, un service sensible est refusé au lieu d’être déplacé ailleurs', e2e, async t => {
  const { agent, engine, close } = platform('pooled');
  t.after(close);
  const lucas = agent('lucas');
  const refused = await lucas.call('browser_open', { service: 'shopify' });
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'service_not_allowed');
  assert.equal(engine.overview().sessions.length, 0);
  assert.equal(engine.overview().engine.hosts, 0, 'aucun Chromium lancé pour un refus');
});

test('arrêt global : les contextes et le Chromium partagé disparaissent, plus aucun appel d’agent ne passe', e2e, async t => {
  const { agent, bridge, engine, close } = platform();
  t.after(close);
  const noah = agent('noah'), harper = agent('harper');
  await Promise.all([noah.call('browser_open', { service: 'competitors' }), harper.call('browser_open', { service: 'competitors' })]);
  await bridge.release(bridge.status().find(run => run.agent === 'noah').runId, 'revoked');
  await assert.rejects(noah.call('browser_observe'), { status: 401 });
  assert.equal(engine.overview().sessions.filter(session => session.profile === 'noah').length, 0, 'le contexte de Noah est fermé');
  assert.equal(engine.overview().engine.hosts, 1, 'le Chromium partagé reste pour Harper');
  assert.equal((await harper.call('browser_observe')).ok, true);
  await bridge.halt();
  await engine.close();
  await assert.rejects(harper.call('browser_observe'), { status: 401 });
  assert.equal(engine.overview().sessions.length, 0);
  assert.equal(engine.overview().engine.hosts, 0);
  assert.equal(engine.overview().quarantined, 0);
});
