// Live View : aperçu binaire, clé d'image, qualité réglable, droits spectateur, révocation, réglages et mesures réservés au propriétaire.
import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../src/app.js';
import { createBrowserManager } from '../src/browser-engine.js';
import { hashPassword } from '../src/cloud-auth.js';
import { createStudio } from '../src/studio.js';

const password = 'Mot de passe fictif dédié à la recette du Live View';
const e2e = { skip: !process.env.ARCHIPEL_BROWSER_E2E };

async function platform(t, pool = {}, limits = {}) {
  const engine = createBrowserManager({ profiles: ['noah', 'sophia', 'lucas'], browserChannel: process.env.ARCHIPEL_BROWSER_CHANNEL, limits, pool: { mode: 'hybrid', hostIdleMs: 0, ...pool } });
  const studio = createStudio(':memory:', { scenario: 'fictive' });
  const server = createApp({ studio, browserManager: engine, browserAuth: { passwordHash: await hashPassword(password) }, publicDir: 'public' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { await engine.close(); await new Promise(resolve => server.close(resolve)); studio.close(); });
  const root = 'http://127.0.0.1:' + server.address().port;
  const call = (path, data, extra = {}) => fetch(root + '/api/browser/' + path, { method: 'POST', headers: { origin: root, 'content-type': 'application/json', ...extra }, body: JSON.stringify(data) });
  const login = await call('auth/login', { password });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const owner = (path, data) => call(path, data, { cookie });
  const viewer = (token, path, data) => call(path, data, { 'x-archipel-browser-access': token });
  async function open(profile, workflow) {
    const { id } = await (await owner('session', { profile, workflow })).json();
    for (let attempt = 0; attempt < 200; attempt++) {
      const status = await (await owner('command', { id, action: 'status' })).json();
      if (status.state === 'active') { const [{ id: tab }] = await (await owner('command', { id, action: 'tabs' })).json(); return { id, tab }; }
      assert.ok(!['launch_failed', 'disconnected'].includes(status.state), status.state);
      await delay(50);
    }
    assert.fail('démarrage trop long');
  }
  const go = (session, path) => owner('command', { id: session.id, tab: session.tab, action: 'navigate', url: 'https://archipel.test/simulation/' + path });
  return { call, owner, viewer, open, go, engine, root };
}

test('aperçu binaire : image JPEG brute, jamais mise en cache, clé d’image, 204 si identique, moins d’octets que le JSON Base64', e2e, async t => {
  const { owner, open, go } = await platform(t);
  const a = await open('noah', 'competitors');
  await go(a, 'competitors/offer-a');
  const first = await owner('frame', { id: a.id, tab: a.tab });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('content-type'), 'image/jpeg');
  assert.equal(first.headers.get('cache-control'), 'no-store');
  assert.equal(first.headers.get('x-content-type-options'), 'nosniff');
  const bytes = Buffer.from(await first.arrayBuffer());
  assert.deepEqual([...bytes.subarray(0, 3)], [0xff, 0xd8, 0xff], 'signature JPEG');
  const key = first.headers.get('x-archipel-frame-key');
  assert.match(key, /^[a-f0-9]{16}$/);
  // Même page, même clé : rien n'est retransmis.
  const same = await owner('frame', { id: a.id, tab: a.tab, since: key });
  assert.equal(same.status, 204);
  assert.equal(same.headers.get('x-archipel-frame-key'), key);
  assert.equal((await same.arrayBuffer()).byteLength, 0);
  // Page différente : nouvelle image, nouvelle clé.
  await go(a, 'competitors/offer-b');
  const changed = await owner('frame', { id: a.id, tab: a.tab, since: key });
  assert.equal(changed.status, 200);
  assert.notEqual(changed.headers.get('x-archipel-frame-key'), key);
  // Comparaison avec l'ancien transport (Base64 dans du JSON) : la même image coûte environ un tiers de plus.
  const legacy = await (await owner('command', { id: a.id, tab: a.tab, action: 'screenshot' })).text();
  const binary = Buffer.from(await changed.arrayBuffer()).length;
  assert.ok(legacy.length > binary * 1.3, 'JSON Base64 ' + legacy.length + ' o contre ' + binary + ' o en binaire');
  // Entrées refusées : clé mal formée, champ en trop, session inconnue.
  assert.equal((await owner('frame', { id: a.id, tab: a.tab, since: 'x' })).status, 400);
  assert.equal((await owner('frame', { id: a.id, tab: a.tab, since: key, path: '/etc/passwd' })).status, 200, 'les champs en trop sont ignorés : seuls id, onglet et clé sont transmis au moteur');
  assert.equal((await owner('frame', { id: '00000000-0000-0000-0000-000000000000', tab: a.tab })).status, 404);
});

test('aperçu binaire : mêmes protections que la capture JSON (page confidentielle, authentification, droits, révocation, budget)', e2e, async t => {
  const { call, owner, viewer, open, go } = await platform(t, {}, { frames: 4 });
  const a = await open('noah', 'competitors'), b = await open('sophia', 'competitors');
  assert.equal((await call('frame', { id: a.id, tab: a.tab })).status, 401, 'sans connexion');
  // Page à champ de mot de passe : l'aperçu est suspendu, pas capturé.
  await go(a, 'competitors/login');
  const blocked = await owner('frame', { id: a.id, tab: a.tab });
  assert.equal(blocked.status, 403);
  assert.match((await blocked.json()).error, /suspendu/);
  await go(a, 'competitors/offer-a');
  // Spectateur : « view » sur la session A seulement.
  const grant = await (await owner('grant', { session: a.id, permissions: ['view'], seconds: 60 })).json();
  assert.equal((await viewer(grant.token, 'frame', { id: a.id, tab: a.tab })).status, 200);
  assert.equal((await viewer(grant.token, 'frame', { id: b.id, tab: b.tab })).status, 403, 'pas le flux d’une autre session');
  const noView = await (await owner('grant', { session: a.id, permissions: ['stop'], seconds: 60 })).json();
  assert.equal((await viewer(noView.token, 'frame', { id: a.id, tab: a.tab })).status, 403, 'sans le droit de consultation');
  assert.equal((await viewer(grant.token, 'settings', { maxContexts: 3 })).status, 403, 'réglages réservés au propriétaire');
  assert.equal((await viewer(grant.token, 'resources', {})).status, 403, 'mesures réservées au propriétaire');
  // Révocation : le jeton ne donne plus rien.
  assert.equal((await owner('revoke', { id: grant.id })).status, 200);
  assert.equal((await viewer(grant.token, 'frame', { id: a.id, tab: a.tab })).status, 401);
  // Budget d'aperçu : 4 captures par minute et par session (comptées pour les deux transports).
  let refused = 0;
  for (let i = 0; i < 6; i++) if ((await owner('frame', { id: b.id, tab: b.tab, since: i === 0 ? undefined : 'aaaaaaaaaaaaaaaa' })).status === 429) refused++;
  assert.ok(refused >= 2, 'le budget s’applique aussi au flux binaire');
});

test('une image identique non retransmise ne contourne ni la révocation ni la suspension d’une page confidentielle', e2e, async t => {
  const { owner, viewer, open, go } = await platform(t);
  const a = await open('noah', 'competitors');
  await go(a, 'competitors/offer-a');
  const grant = await (await owner('grant', { session: a.id, permissions: ['view'], seconds: 60 })).json();
  const first = await viewer(grant.token, 'frame', { id: a.id, tab: a.tab });
  assert.equal(first.status, 200);
  const key = first.headers.get('x-archipel-frame-key');
  assert.equal((await viewer(grant.token, 'frame', { id: a.id, tab: a.tab, since: key })).status, 204, 'référence : image identique');
  await go(a, 'competitors/login'); // la page devient confidentielle : une clé connue ne doit pas faire répondre « inchangé »
  assert.equal((await viewer(grant.token, 'frame', { id: a.id, tab: a.tab, since: key })).status, 403);
  await go(a, 'competitors/offer-a');
  assert.equal((await owner('revoke', { id: grant.id })).status, 200);
  const after = await viewer(grant.token, 'frame', { id: a.id, tab: a.tab, since: key });
  assert.equal(after.status, 401, 'révoqué : ni image, ni 204');
  assert.equal(after.headers.get('x-archipel-frame-key'), null, 'la clé n’est pas rendue à un accès révoqué');
});

test('« metrics » d’une session partagée mesure tout le Chromium : réservé au propriétaire ; une session indépendante reste mesurable par son spectateur', e2e, async t => {
  const { owner, viewer, open } = await platform(t);
  const shared = await open('noah', 'competitors'), isolated = await open('lucas', 'shopify');
  const overview = await (await owner('overview', {})).json();
  assert.deepEqual(overview.sessions.map(session => [session.profile, session.mode]).sort(), [['lucas', 'isolated'], ['noah', 'pooled']]);
  const sharedGrant = await (await owner('grant', { session: shared.id, permissions: ['view'], seconds: 60 })).json();
  const isolatedGrant = await (await owner('grant', { session: isolated.id, permissions: ['view'], seconds: 60 })).json();
  assert.equal((await viewer(sharedGrant.token, 'command', { id: shared.id, action: 'metrics' })).status, 403);
  assert.equal((await viewer(isolatedGrant.token, 'command', { id: isolated.id, action: 'metrics' })).status, 200);
  const mine = await (await owner('command', { id: shared.id, action: 'metrics' })).json();
  assert.equal(mine.shared, true, 'le propriétaire voit la mesure, marquée comme partagée');
});

test('réglages et mesures du propriétaire : bornes strictes, qualité d’aperçu, aucune fuite d’identifiant de processus', e2e, async t => {
  const { owner, open, go } = await platform(t);
  const a = await open('noah', 'competitors');
  await go(a, 'competitors/offer-a');
  const high = Buffer.from(await (await owner('frame', { id: a.id, tab: a.tab })).arrayBuffer()).length;
  const changed = await owner('settings', { previewQuality: 35, maxContexts: 3 });
  assert.equal(changed.status, 200);
  const settings = await changed.json();
  assert.equal(settings.previewQuality, 35); assert.equal(settings.maxContexts, 3);
  const low = Buffer.from(await (await owner('frame', { id: a.id, tab: a.tab })).arrayBuffer()).length;
  assert.ok(low < high, 'qualité 35 : ' + low + ' o contre ' + high + ' o à 65');
  for (const bad of [{ maxContexts: 0 }, { previewQuality: 99 }, { mode: 'admin' }, { inconnu: 1 }, { memoryBudgetMb: 'beaucoup' }]) assert.equal((await owner('settings', bad)).status, 400, JSON.stringify(bad));
  const overview = await (await owner('overview', {})).json();
  assert.equal(overview.engine.settings.maxContexts, 3, 'les réglages refusés ne changent rien');
  assert.equal(overview.engine.contexts, 1);
  assert.equal(overview.sessions[0].mode, 'pooled');
  const resources = await (await owner('resources', {})).json();
  assert.equal(resources.length, 1);
  assert.equal(resources[0].kind, 'shared');
  assert.ok(resources[0].processes > 1 && resources[0].rssBytes > 0);
  assert.ok(!JSON.stringify(resources).includes('pids'), 'aucun identifiant de processus n’est exposé');
});
