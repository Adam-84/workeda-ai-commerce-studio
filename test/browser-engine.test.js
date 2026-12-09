import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createBrowserManager } from '../src/browser-engine.js';
import { instrumentEngine } from './helpers/browser-diagnostics.js';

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

// L'instrumentation ne change aucune assertion : elle enregistre la chronologie et, seulement si le test échoue, écrit un rapport complet (voir helpers/browser-diagnostics.js).
// Cause établie de l'ancien échec intermittent (rapport 13.8 ter) : le moteur ferme une session seulement LUE (une lecture ne prolonge pas l'inactivité) ; avec une échéance de 5 s
// fixée dès le départ, la session « ryan » (qui n'agit qu'à l'ouverture) expirait quand le test arrivait à ses lectures après ~6 s. L'échéance par défaut s'applique donc au corps du test ;
// elle n'est raccourcie qu'au moment d'attendre l'inactivité de « lucas » (voir plus bas), et le contrat d'inactivité a son propre test.
test('Chromium fictif : capacité, isolation, DOM, reprise et métriques', { skip: !process.env.ARCHIPEL_BROWSER_E2E }, async t => {
  const diag = instrumentEngine(t, createBrowserManager({ profiles: ['lucas', 'ryan', 'harper'],
    browserChannel: process.env.ARCHIPEL_BROWSER_CHANNEL }), { name: 'chromium-fictif', idleMs: 300_000 });
  t.after(() => diag.engine.close());
  await diag.guard(() => scenario(t, diag.engine));
});

async function scenario(t, engine) {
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
  // Jusqu'ici aucune session ne pouvait expirer (échéance d'inactivité par défaut, 5 min) : la durée du test ne dépend plus de l'horloge. On ne raccourcit l'échéance qu'ici,
  // au minimum que le moteur accepte du propriétaire (10 s, comptées depuis la dernière action de « lucas »), pour exercer l'expiration réelle puis la reprise ci-dessous.
  engine.configure({ idleMs: 10_000 });
  await waitFor(first.id, 'idle');
  const ended = engine.overview().history.find(item => item.profile === 'lucas');
  assert.equal(ended.state, 'idle');
  assert.ok(ended.events.some(event => event.actor === 'owner' && event.action === 'scroll'));
  assert.doesNotMatch(JSON.stringify(ended.events), /Lampe|Interdit|base64/);
  const reopened = request('lucas');
  const restored = await open(reopened.id);
  assert.match((await command(reopened.id, 'inspect', { tab: restored })).dom, /fixture=1/);
}


// Contrat d'inactivité, établi par le diagnostic du test précédent (rapport 13.8 ter) : le moteur ferme une session qui n'est que LUE.
// Seule une commande qui agit remet le compteur à zéro (browser-engine.js : « touched »). Le test lit en boucle et exige la fermeture, sans dépendre de la vitesse de la machine
// (borne haute large, borne basse stricte : jamais fermée avant l'échéance).
test('le moteur ferme une session seulement observée : une lecture ne prolonge pas l’inactivité', { skip: !process.env.ARCHIPEL_BROWSER_E2E }, async t => {
  const idleMs = 1500;
  const engine = createBrowserManager({ profiles: ['ryan'], browserChannel: process.env.ARCHIPEL_BROWSER_CHANNEL, idleMs });
  t.after(() => engine.close());
  const { id } = engine.request({ profile: 'ryan' });
  for (let attempt = 0; attempt < 160 && (await engine.command({ id, action: 'status' })).state !== 'active'; attempt++) await delay(100);
  const [{ id: tab }] = await engine.command({ id, action: 'tabs' });
  await engine.command({ id, action: 'navigate', tab, url: 'https://archipel.test/' });
  const acted = Date.now();
  let closedAfter = null;
  while (Date.now() - acted < 10_000) {
    await delay(250);
    try { await engine.command({ id, action: 'metrics' }); } catch (error) { assert.ok([404, 409].includes(error.status), 'refus attendu : ' + error.message); closedAfter = Date.now() - acted; break; }
  }
  assert.notEqual(closedAfter, null, 'la session aurait dû être fermée malgré les lectures');
  assert.ok(closedAfter >= idleMs - 100, `fermée trop tôt : ${closedAfter} ms pour une échéance de ${idleMs} ms`);
  let ended;
  for (let attempt = 0; attempt < 60 && !(ended = engine.overview().history.find(item => item.profile === 'ryan')); attempt++) await delay(100);
  assert.equal(ended?.state, 'idle', 'la fin est enregistrée comme une inactivité');
});
