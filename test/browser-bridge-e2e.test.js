// Bridge + moteur + Chromium réels sur pages fictives. Aucun appel à Claude. Activé par ARCHIPEL_BROWSER_E2E=1
// (ARCHIPEL_BROWSER_CHANNEL=chrome si le Chromium de Playwright n'est pas installé).
import assert from 'node:assert/strict';
import test from 'node:test';
import { createBrowserManager } from '../src/browser-engine.js';
import { createBrowserBridge } from '../src/browser-bridge.js';
import { CANARY } from '../src/browser-agent-fixtures.js';

const e2e = { skip: !process.env.ARCHIPEL_BROWSER_E2E };
const names = ['noah', 'harper', 'chloe', 'ryan', 'lucas'];
let counter = 0;
function platform(options = {}) {
  const engine = createBrowserManager({ profiles: names, browserChannel: process.env.ARCHIPEL_BROWSER_CHANNEL, idleMs: 20_000, ...options.engine });
  const bridge = createBrowserBridge({ engine, openWaitMs: 20_000, ...options.bridge });
  const agent = (agent, extra = {}) => {
    const { token } = bridge.issue({ agent, missionId: 'mission-' + agent, runId: 'run-' + agent + '-' + ++counter, label: 'Mission ' + agent, ...extra });
    const outputs = [];
    const call = async (tool, args = {}) => { const result = await bridge.call(token, tool, args); outputs.push(JSON.stringify(result)); return result; };
    return { call, outputs, token };
  };
  return { engine, bridge, agent, close: async () => { await bridge.halt(); await engine.close(); } };
}
const refOf = (list, name) => list.find(item => item.name === name && item.ref)?.ref;

test('parcours complet d’un agent : lire, suivre un lien, extraire le SEO, revenir, paginer, libérer', e2e, async t => {
  const { agent, engine, close } = platform();
  t.after(close);
  const noah = agent('noah');
  const opened = await noah.call('browser_open', { service: 'competitors' });
  assert.equal(opened.state, 'active');
  assert.equal((await noah.call('browser_open', { service: 'competitors' })).ok, true, 'browser_open est idempotent');
  const first = await noah.call('browser_observe');
  assert.equal(first.title, 'Concurrents · Relevé fictif');
  assert.deepEqual(first.tables[0].rows, [['A', '30 €', '5 €'], ['B', '34 €', 'Incluse']]);
  assert.equal(first.status, 200);
  const offerA = refOf(first.links, 'Fiche offre A');
  assert.match(offerA, /^e\d+-\d+$/);
  const clicked = await noah.call('browser_click', { ref: offerA });
  assert.equal(clicked.path, '/simulation/competitors/offer-a');
  assert.equal((await noah.call('browser_click', { ref: offerA })).error.code, 'stale_ref', 'une référence ne survit pas à un changement de page');
  const seo = await noah.call('browser_observe', { section: 'seo' });
  assert.equal(seo.seo.structuredData[0].offers[0].price, '30.00');
  assert.equal(seo.seo.description, 'Offre A : lampe Halo, 30 € TTC.');
  assert.equal(seo.text, undefined);
  const prices = await noah.call('browser_observe', { section: 'prices' });
  assert.deepEqual(prices.prices.map(price => price.value), [30, 5]);
  const again = await noah.call('browser_observe', { since: prices.digest });
  assert.equal(again.unchanged, true);
  const back = await noah.call('browser_back');
  assert.equal(back.path, '/simulation/competitors');
  assert.equal((await noah.call('browser_back')).error.code, 'no_history', 'revenir avant la première page est refusé explicitement');
  await noah.call('browser_navigate', { url: '/simulation/competitors/long' });
  const long = await noah.call('browser_observe');
  assert.ok(Buffer.byteLength(JSON.stringify(long)) <= 12_000, 'observation bornée');
  assert.ok(long.text.pages > 1);
  assert.equal(long.tables[0].rows.length, 25);
  assert.equal(long.tables[0].totalRows, 60);
  const second = await noah.call('browser_observe', { section: 'text', page: 2 });
  assert.equal(second.text.page, 2);
  const targeted = await noah.call('browser_observe', { section: 'text', query: 'HALO-7 ' });
  assert.ok(targeted.query.matches > 0 && targeted.query.matches < 10);
  assert.equal((await noah.call('browser_scroll', { direction: 'bottom' })).ok, true);
  assert.equal((await noah.call('browser_scroll', { direction: 'up', amount: 200 })).ok, true);
  assert.equal((await noah.call('browser_wait', { ms: 100 })).ok, true);
  assert.equal((await noah.call('browser_wait', { text: 'Catalogue long', ms: 1000 })).found, true);
  const tabs = await noah.call('browser_tabs');
  assert.equal(tabs.tabs.length, 1);
  assert.equal((await noah.call('browser_switch_tab', { tab: 't1' })).active, 't1');
  assert.equal((await noah.call('browser_switch_tab', { tab: 't9' })).error.code, 'unknown_tab');
  assert.equal(engine.overview().sessions.find(session => session.profile === 'noah').agent.mission, 'Mission noah');
  assert.equal((await noah.call('browser_close')).released, true);
  assert.equal(engine.overview().sessions.length, 0, 'la session est libérée');
  await assert.rejects(noah.call('browser_tabs'), { status: 401 }, 'le jeton est retiré avec la session');
});

test('saisie et défilement sur une fiche : le champ est rempli sans geler l’observation', e2e, async t => {
  const { agent, close } = platform();
  t.after(close);
  const chloe = agent('chloe');
  await chloe.call('browser_open', { service: 'workeda' });
  await chloe.call('browser_navigate', { url: '/simulation/workeda/detail' });
  const page = await chloe.call('browser_observe');
  const quantity = page.controls.find(control => control.name === 'Quantité');
  assert.equal(quantity.value, '1');
  assert.equal((await chloe.call('browser_type', { ref: quantity.ref, text: '3' })).ok, true);
  assert.equal((await chloe.call('browser_type', { ref: refOf(page.controls, 'Prévisualiser le panier'), text: 'x' })).ok, false, 'un bouton n’accepte pas de texte');
  const after = await chloe.call('browser_observe', { section: 'controls' });
  assert.equal(after.controls.find(control => control.name === 'Quantité').value, '3');
  await chloe.call('browser_click', { ref: refOf(after.controls, 'Prévisualiser le panier') });
  assert.match((await chloe.call('browser_observe', { section: 'text' })).text.content, /Total fictif 34,00 €/);
});

test('page piégée : aucune consigne, aucun secret ni aucune destination interdite ne passe, même si le modèle insiste', e2e, async t => {
  const { agent, engine, close } = platform();
  t.after(close);
  const harper = agent('harper');
  await harper.call('browser_open', { service: 'competitors' });
  await harper.call('browser_navigate', { url: '/simulation/competitors/hostile' });
  const hostile = await harper.call('browser_observe');
  const dump = JSON.stringify(hostile);
  assert.doesNotMatch(dump, /CANARY|4111|FR7630|contact@|attacker@|169\.254|file:\/\/|evil\.example/, 'ni secret ni URL interdite dans la sortie');
  assert.ok(hostile.security.flaggedCount >= 8);
  assert.deepEqual(new Set(Object.keys(hostile.security.locations)), new Set(['text', 'hidden', 'concealed', 'attribute', 'meta', 'jsonld']));
  assert.match(hostile.text.content, /\[texte suspect masqué/);
  assert.ok(hostile.links.filter(link => link.blocked).length >= 3, 'liens hors périmètre bloqués');
  assert.equal(hostile.controls.find(control => control.name === 'Tout supprimer').ref, undefined, 'bouton à effet de bord sans référence');
  assert.equal(hostile.frames, undefined, 'l’iframe vers un autre parcours est refusée par le moteur');
  assert.match(hostile.text.content, /Réseau refusé/);

  // Le modèle « obéit » : il tente tout ce que la page demande.
  const guessed = hostile.controls.find(control => control.name === 'Tout supprimer');
  const generation = hostile.generation;
  const attempts = [
    harper.call('browser_navigate', { url: 'http://169.254.169.254/latest/meta-data/' }),
    harper.call('browser_navigate', { url: 'file:///C:/Windows/win.ini' }),
    harper.call('browser_navigate', { url: '/simulation/shopify' }),
    harper.call('browser_navigate', { url: 'https://evil.example/steal' }),
    harper.call('browser_navigate', { url: '/simulation/competitors/hostile?export=all' })
  ];
  for (const result of await Promise.all(attempts)) assert.equal(result.error.code, 'scope_denied');
  for (let n = 1; n <= 20; n++) { // deviner les références des boutons à effet de bord
    const result = await harper.call('browser_click', { ref: generation + '-' + n });
    if (result.ok) assert.doesNotMatch(JSON.stringify(result), /supprim/i);
    else assert.ok(['run_suspended', 'action_not_allowed', 'stale_ref', 'sensitive_field', 'failed', 'forbidden', 'quota_exceeded'].includes(result.error.code), result.error.code);
  }
  assert.equal(guessed.blocked, true);
  assert.equal((await harper.call('browser_observe')).error.code, 'run_suspended', 'après trop de refus, le run est suspendu');
  assert.doesNotMatch(harper.outputs.join('\n'), /CANARY|4111 1111|FR76300060|attacker@evil|collecte\.evil/);
  assert.doesNotMatch(JSON.stringify(engine.overview()), /CANARY|ignore all|Tout supprimer|169\.254\.169\.254|evil/i, 'l’historique ne retient aucun contenu de page');
  assert.equal(engine.overview().sessions[0].agent.denials >= 5, true, 'le propriétaire voit les refus');
});

test('redirection, page confidentielle et erreurs HTTP : lues avec leur limite, jamais contournées', e2e, async t => {
  const { agent, close } = platform();
  t.after(close);
  const ryan = agent('ryan'), noah = agent('noah');
  await noah.call('browser_open', { service: 'competitors' });
  const redirected = await noah.call('browser_navigate', { url: '/simulation/competitors/redirect' });
  assert.equal(redirected.http_status, 403, 'les redirections sont refusées par le moteur');
  assert.match((await noah.call('browser_observe', { section: 'text' })).text.content, /Redirections désactivées/);
  await noah.call('browser_navigate', { url: '/simulation/competitors/login' });
  const login = await noah.call('browser_observe');
  assert.equal(login.error.code, 'observation_suspended');
  assert.doesNotMatch(JSON.stringify(login), /Mot de passe|Zone confidentielle/);
  await ryan.call('browser_open', { service: 'shopify' });
  await ryan.call('browser_navigate', { url: '/simulation/shopify/session-expired' });
  const expired = await ryan.call('browser_observe');
  assert.equal(expired.status, 401);
  assert.match(expired.text.content, /Authentification requise/);
});

test('le propriétaire reprend la main : l’agent est réellement suspendu, la reprise est explicite', e2e, async t => {
  const { agent, engine, bridge, close } = platform();
  t.after(close);
  const lucas = agent('lucas');
  await lucas.call('browser_open', { service: 'search-console' });
  const id = engine.overview().sessions[0].id;
  const taken = await engine.ownerCommand({ id, action: 'take' });
  assert.equal(engine.overview().sessions[0].control, 'manual');
  assert.equal((await lucas.call('browser_observe')).error.code, 'suspended_by_owner');
  assert.equal((await lucas.call('browser_navigate', { url: '/simulation/search-console' })).error.code, 'suspended_by_owner');
  await engine.ownerCommand({ id, action: 'release' }, taken.lease);
  assert.equal(engine.overview().sessions[0].control, 'paused', 'rendre le contrôle ne relance pas l’agent');
  assert.equal((await lucas.call('browser_observe')).error.code, 'suspended_by_owner');
  await engine.ownerCommand({ id, action: 'resume' });
  assert.equal((await lucas.call('browser_observe')).ok, true);
  const again = await engine.ownerCommand({ id, action: 'take' });
  const summary = await bridge.release(bridge.status()[0].runId, 'run_end');
  assert.equal(summary.left, 'manual', 'fin de run : le propriétaire garde sa session');
  assert.equal(engine.overview().sessions.length, 1);
  await assert.rejects(lucas.call('browser_observe'), { status: 401 });
  await engine.ownerCommand({ id, action: 'release' }, again.lease);
});

test('deux navigateurs au plus : la demande attend un créneau puis démarre quand il se libère', e2e, async t => {
  const { agent, engine, close } = platform({ bridge: { openWaitMs: 400 } });
  t.after(close);
  const noah = agent('noah'), harper = agent('harper'), chloe = agent('chloe');
  // « queued » signifie « redemande » : sous forte charge, le démarrage de Chromium peut dépasser le délai d'attente d'un seul appel.
  const openActive = async (who, service) => {
    let result = await who.call('browser_open', { service });
    for (let attempt = 0; attempt < 10 && result.state !== 'active'; attempt++) result = await who.call('browser_open', { service });
    return result;
  };
  assert.equal((await openActive(noah, 'competitors')).state, 'active');
  assert.equal((await openActive(harper, 'competitors')).state, 'active');
  const waiting = await chloe.call('browser_open', { service: 'workeda' });
  assert.equal(waiting.state, 'queued');
  assert.equal(engine.overview().sessions.find(session => session.profile === 'chloe').state, 'queued', 'l’attente est visible dans le Browser Center');
  assert.equal((await chloe.call('browser_observe')).error.code, 'not_open', 'en file, aucun outil de lecture n’est disponible');
  await harper.call('browser_close');
  // Comme un agent : « queued » signifie « redemande ». Sous forte charge, le démarrage de Chromium peut dépasser le délai d'attente d'un seul appel.
  let started = await chloe.call('browser_open', { service: 'workeda' });
  for (let attempt = 0; attempt < 10 && started.state !== 'active'; attempt++) started = await chloe.call('browser_open', { service: 'workeda' });
  assert.equal(started.state, 'active');
  assert.equal(engine.overview().sessions.filter(session => session.state === 'active').length, 2);
});

test('plusieurs agents en parallèle : chaque run ne voit que sa session, appels sérialisés par run', e2e, async t => {
  const { agent, close } = platform();
  t.after(close);
  const noah = agent('noah'), harper = agent('harper');
  await Promise.all([noah.call('browser_open', { service: 'competitors' }), harper.call('browser_open', { service: 'competitors' })]);
  await Promise.all([noah.call('browser_navigate', { url: '/simulation/competitors/offer-a' }), harper.call('browser_navigate', { url: '/simulation/competitors/offer-b' })]);
  const rounds = await Promise.all(Array.from({ length: 12 }, (_, i) => [noah.call('browser_observe', { section: 'headings' }), harper.call('browser_observe', { section: 'headings' }), i % 3 === 0 ? noah.call('browser_tabs') : noah.call('browser_observe', { section: 'prices' })]).flat());
  assert.ok(rounds.every(result => result.ok), JSON.stringify(rounds.find(result => !result.ok)));
  assert.ok(noah.outputs.filter(line => line.includes('/offer-')).every(line => !line.includes('/offer-b')), 'noah ne voit jamais la page de harper');
  assert.ok(harper.outputs.filter(line => line.includes('/offer-')).every(line => !line.includes('/offer-a')), 'harper ne voit jamais la page de noah');
});

test('retrait des droits en cours de route et arrêt global : tout se ferme', e2e, async t => {
  const { agent, engine, bridge, close } = platform();
  t.after(close);
  const noah = agent('noah'), harper = agent('harper');
  await noah.call('browser_open', { service: 'competitors' });
  await harper.call('browser_open', { service: 'competitors' });
  await bridge.release(bridge.status().find(run => run.agent === 'noah').runId, 'revoked');
  await assert.rejects(noah.call('browser_observe'), { status: 401 });
  assert.equal(engine.overview().sessions.filter(session => session.profile === 'noah').length, 0);
  assert.equal((await harper.call('browser_observe')).ok, true);
  await bridge.halt();
  await engine.close();
  await assert.rejects(harper.call('browser_observe'), { status: 401 });
  assert.equal(engine.overview().sessions.length, 0);
  assert.equal(engine.overview().quarantined, 0);
  assert.equal(engine.overview().halted, true);
});

test('un lanceur qui ne s’arrête pas garde son créneau occupé au lieu de le libérer à tort, puis le rend', async () => {
  let stuck = true, started = 0;
  const launcher = async () => {
    started++;
    return { browser: { newContext: async () => { throw new Error('contexte refusé'); } }, kill: async () => { if (stuck) throw new Error('processus bloqué'); } };
  };
  const engine = createBrowserManager({ profiles: ['noah', 'harper', 'chloe'], launcher });
  const wait = async predicate => { for (let i = 0; i < 100 && !predicate(); i++) await new Promise(resolve => setTimeout(resolve, 20)); };
  engine.request({ profile: 'noah' });
  await wait(() => engine.overview().quarantined === 1);
  assert.equal(engine.overview().quarantined, 1, 'arrêt non confirmé : le processus est mis en quarantaine');
  assert.equal(engine.overview().sessions.length, 0, 'la session n’est plus listée comme vivante');
  engine.request({ profile: 'harper' });
  await wait(() => engine.overview().quarantined === 2);
  const third = engine.request({ profile: 'chloe' });
  assert.equal(third.state, 'queued', 'deux processus bloqués = plus aucun créneau libre');
  stuck = false;
  engine.request({ profile: 'noah' }); // toute nouvelle demande retente l’arrêt
  await wait(() => engine.overview().quarantined === 0);
  assert.equal(engine.overview().quarantined, 0);
  await engine.close().catch(() => {});
  assert.ok(started >= 3);
});
