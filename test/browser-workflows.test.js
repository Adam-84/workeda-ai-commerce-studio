import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createBrowserManager } from '../src/browser-engine.js';
import { browserWorkflows } from '../src/browser-workflows.js';
import { browserFixtures } from '../src/browser-fixtures.js';

test('le registre relie chaque service à une simulation sans autoriser son domaine réel', async () => {
  const engine = createBrowserManager({ profiles: ['lucas', 'harper'] });
  const matrix = engine.overview().workflows;
  assert.equal(matrix.length, 11);
  assert.equal(new Set(matrix.map(row => row.id)).size, 11);
  for (const service of matrix) {
    const entry = new URL(service.entry);
    assert.equal(entry.origin, 'https://archipel.test');
    assert.ok(browserFixtures[entry.pathname], service.id);
    assert.equal(service.automated, 'external_blocked', service.id);
    if (service.referenceHost) {
      await assert.rejects(engine.command({ action: 'navigate', id: '00000000-0000-0000-0000-000000000000',
        tab: 'x', url: 'https://' + service.referenceHost }), { status: 403 });
    }
  }
  assert.throws(() => engine.request({ profile: 'lucas', workflow: 'analytics' }), { status: 403 });
  assert.throws(() => engine.request({ profile: 'harper', workflow: 'https://admin.shopify.com/' }), { status: 403 });
  assert.ok(browserWorkflows().find(item => item.id === 'shopify').agents.includes('lucas'));
  await engine.close();
});

test('parcours Chromium bornés : formulaire, iframe et réponses réelles 401, 403 et 429',
  { skip: !process.env.ARCHIPEL_BROWSER_E2E }, async t => {
    const manager = createBrowserManager({ profiles: ['lucas', 'harper'], browserChannel: process.env.ARCHIPEL_BROWSER_CHANNEL });
    t.after(() => manager.close());
    async function open(profile, workflow) {
      const { id } = manager.request({ profile, workflow });
      const action = (action, data = {}) => manager.command({ id, action, ...data });
      for (let attempt = 0; attempt < 160; attempt++) {
        const { state } = await action('status');
        if (state === 'active') {
          const [{ id: tab, url }] = await action('tabs');
          assert.equal(url, 'https://archipel.test/simulation/' + workflow);
          return { action, act: (name, data) => action(name, { tab, ...data }) };
        }
        assert.notEqual(state, 'launch_failed');
        await delay(100);
      }
      assert.fail('Le parcours ne démarre pas.');
    }
    const workeda = await open('lucas', 'workeda');
    const shop = await open('harper', 'shopify');
    // Le relevé se réserve en premier. Le clic doit attendre puis s'exécuter une seule fois.
    await Promise.all([workeda.action('metrics'), workeda.act('click', { target: 'preview-cart' })]);
    assert.match((await workeda.act('inspect')).dom, /total 34,00 €/);
    const { frames } = await shop.act('inspect');
    assert.equal(frames.length, 1);
    assert.match((await shop.act('inspect', { frame: frames[0].id })).dom, /Argile.*12 unités/s);
    await assert.rejects(workeda.act('navigate', { url: 'https://archipel.test/simulation/shopify' }), { status: 403 });
    await assert.rejects(shop.act('navigate', { url: 'https://admin.shopify.com/' }), { status: 403 });
    assert.deepEqual(await shop.act('navigate', { url: 'https://archipel.test/simulation/shopify/session-expired' }),
      { url: 'https://archipel.test/simulation/shopify/session-expired', status: 401, ok: false });
    const refused = await shop.act('navigate', { url: 'https://archipel.test/simulation/shopify/boundary-redirect' });
    assert.equal(refused.status, 403);
    await shop.act('navigate', { url: 'https://archipel.test/simulation/shopify/boundary' });
    let content;
    for (let attempt = 0; attempt < 30; attempt++) {
      content = await shop.act('inspect');
      if (content.dom.includes('Sous-requête refusée') && content.dom.includes('WebSocket refusé')) break;
      await delay(50);
    }
    assert.deepEqual(content.frames, []);
    assert.match(content.dom, /Sous-requête refusée/);
    assert.match(content.dom, /WebSocket refusé/);
    await workeda.action('stop');
    await shop.action('stop');
    for (const [service, profile, path, status] of [['dsers', 'lucas', 'plan', 403], ['17track', 'harper', 'quota', 429]]) {
      const view = await open(profile, service);
      await view.act('click', { target: 'scenario-error' });
      for (let attempt = 0; attempt < 30 && (await view.action('tabs'))[0]?.status !== status; attempt++) await delay(50);
      assert.equal((await view.action('tabs'))[0].status, status, path);
      await view.action('stop');
    }
  });
