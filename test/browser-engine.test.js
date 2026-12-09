import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createBrowserManager } from '../src/browser-engine.js';

test('le serveur refuse les profils et les commandes hors contrat', async () => {
  const engine = createBrowserManager({ profiles: ['lucas'] });
  assert.throws(() => engine.request({ profile: 'inconnu' }), { status: 400 });
  const id = '00000000-0000-0000-0000-000000000000';
  for (const url of ['file:///C:/Windows/win.ini', 'http://169.254.169.254/', 'http://127.0.0.1/',
    'https://archipel.test@127.0.0.1/', 'https://archipel.test/unknown']) {
    await assert.rejects(engine.command({ action: 'navigate', id, tab: 'x', url }), { status: 403 });
  }
  await assert.rejects(engine.command({ action: 'eval', id }), { status: 400 });
  await assert.rejects(engine.command({ action: 'screenshot', id, tab: 'x', path: 'image.png' }), { status: 400 });
  await engine.close();
});

test('Chromium fictif : capacité, isolation, DOM, reprise et métriques', { skip: !process.env.ARCHIPEL_BROWSER_E2E }, async t => {
  const engine = createBrowserManager({ profiles: ['lucas', 'ryan', 'harper'],
    browserChannel: process.env.ARCHIPEL_BROWSER_CHANNEL, idleMs: 5000 });
  t.after(() => engine.close());
  const request = profile => engine.request({ profile });
  const command = (id, action, args = {}) => engine.command({ id, action, ...args });
  async function waitFor(id, state) {
    for (let attempt = 0; attempt < 160; attempt++) {
      const current = (await command(id, 'status')).state;
      if (current === state) return;
      assert.ok(!['launch_failed', 'disconnected', 'expired'].includes(current), current);
      await delay(100);
    }
    assert.fail('État attendu : ' + state);
  }
  const first = request('lucas');
  const second = request('ryan');
  const third = request('harper');
  assert.equal(third.state, 'queued');
  assert.throws(() => request('lucas'), { status: 409 });

  async function open(id) {
    await waitFor(id, 'active');
    const [{ id: tab }] = await command(id, 'tabs');
    await command(id, 'navigate', { tab, url: 'https://archipel.test/' });
    return tab;
  }
  const [tab, other] = await Promise.all([open(first.id), open(second.id)]);
  const act = (action, args) => command(first.id, action, { tab, ...args });
  await act('click', { target: 'save' });
  await assert.rejects(command(first.id, 'take'), { status: 403 });
  const manual = await engine.ownerCommand({ id: first.id, action: 'take' });
  await assert.rejects(act('click', { target: 'save' }), { status: 409 });
  await assert.rejects(act('screenshot'), { status: 409 });
  await assert.rejects(engine.ownerCommand({ id: first.id, action: 'type', tab, text: 'Interdit' }, 'faux'), { status: 409 });
  await engine.ownerCommand({ id: first.id, action: 'scroll', tab, delta: 20 }, manual.lease);
  await engine.ownerCommand({ id: first.id, action: 'release' }, manual.lease);
  await assert.rejects(act('click', { target: 'save' }), { status: 409 });
  await assert.rejects(command(first.id, 'resume'), { status: 403 });
  await engine.ownerCommand({ id: first.id, action: 'resume' });
  const result = await act('inspect');
  assert.match(result.dom, /Boutique fictive/);
  assert.match(result.accessibility, /textbox "Recherche"/);
  assert.match((await act('inspect', { frame: result.frames[0].id })).dom, /Lampe fictive/);
  await act('scroll', { delta: 400 });
  await act('click', { target: 'popup' });
  for (let attempt = 0; attempt < 30 && (await command(first.id, 'tabs')).length < 2; attempt++) await delay(50);
  const tabs = await command(first.id, 'tabs');
  assert.equal(tabs.length, 2);
  await command(first.id, 'closeTab', { tab: tabs.find(item => item.id !== tab).id });
  assert.equal((await command(first.id, 'tabs')).length, 1);
  assert.match((await act('screenshot')).base64, /^\/9j\//);
  await act('fill', { target: 'search', text: 'Témoin confidentiel fictif' });
  await act('click', { target: 'save' });
  await assert.rejects(act('inspect'), { status: 403 });
  await assert.rejects(act('screenshot'), { status: 403 });
  assert.doesNotMatch((await command(second.id, 'inspect', { tab: other })).dom, /fixture=1/);
  const a = await command(first.id, 'metrics');
  await delay(200);
  const b = await command(first.id, 'metrics');
  assert.ok(a.processes > 0 && b.cpuCores >= 0);
  assert.ok(b.rssBytes > 0);
  const secondSample = await command(second.id, 'metrics');
  t.diagnostic(JSON.stringify({ first: b, second: secondSample, totalRssBytes: b.rssBytes + secondSample.rssBytes }));
  await command(second.id, 'stop');
  await waitFor(third.id, 'active');
  await waitFor(first.id, 'idle');
  const ended = engine.overview().history.find(item => item.profile === 'lucas');
  assert.equal(ended.state, 'idle');
  assert.ok(ended.events.some(event => event.actor === 'owner' && event.action === 'scroll'));
  assert.doesNotMatch(JSON.stringify(ended.events), /Lampe|Interdit|base64/);
  const reopened = request('lucas');
  const restored = await open(reopened.id);
  assert.match((await command(reopened.id, 'inspect', { tab: restored })).dom, /fixture=1/);
});

