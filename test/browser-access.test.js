import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../src/app.js';
import { createBrowserManager } from '../src/browser-engine.js';
import { hashPassword } from '../src/cloud-auth.js';
import { createStudio } from '../src/studio.js';

const password = 'Mot de passe fictif dédié à la recette';

test('Live View contrôle identité, session, droits, révocation, expiration et arrêt global',
  { skip: !process.env.ARCHIPEL_BROWSER_E2E }, async t => {
    let at = Date.now(), runAllowed = false;
    const engine = createBrowserManager({ profiles: ['lucas', 'harper'], browserChannel: process.env.ARCHIPEL_BROWSER_CHANNEL,
      limits: { frames: 1 }, authorizeRun: binding => runAllowed && binding.missionId === 'mission-fixture' && binding.runId === 'run-fixture' });
    const studio = createStudio(':memory:', { scenario: 'fictive' });
    const server = createApp({ studio, browserManager: engine, browserAuth: { passwordHash: await hashPassword(password), now: () => at },
      publicDir: 'public' });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => { await engine.close(); await new Promise(resolve => server.close(resolve)); studio.close(); });
    const root = 'http://127.0.0.1:' + server.address().port;
    const call = (path, data, extra = {}) => fetch(root + '/api/browser/' + path, { method: 'POST',
      headers: { origin: root, 'content-type': 'application/json', ...extra }, body: JSON.stringify(data) });
    const login = await call('auth/login', { password });
    assert.equal(login.status, 200);
    const cookie = (await login.headers.get('set-cookie')).split(';')[0];
    const owner = (path, data) => call(path, data, { cookie });
    const issue = async (session, permissions, seconds = 90) => {
      const response = await owner('grant', { session, permissions, seconds });
      assert.equal(response.status, 200);
      return response.json();
    };
    const viewer = (token, path, data, lease) => call(path, data,
      { 'x-archipel-browser-access': token, ...(lease && { 'x-archipel-browser-lease': lease }) });
    async function open(profile) {
      const response = await owner('session', { profile, workflow: 'shopify' });
      assert.equal(response.status, 200);
      const { id } = await response.json();
      for (let attempt = 0; attempt < 160; attempt++) {
        const status = await (await owner('command', { id, action: 'status' })).json();
        if (status.state === 'active') {
          const [{ id: tab }] = await (await owner('command', { id, action: 'tabs' })).json();
          return { id, tab };
        }
        assert.notEqual(status.state, 'launch_failed');
        await delay(50);
      }
      assert.fail('Démarrage Chromium incomplet.');
    }

    const a = await open('lucas'), b = await open('harper');
    assert.equal((await call('command', { ...a, action: 'screenshot' })).status, 401);
    assert.equal((await call('overview', {}, { cookie, origin: 'https://other.invalid' })).status, 403);
    const read = await issue(a.id, ['view']);
    const overview = await (await viewer(read.token, 'overview', {})).json();
    assert.deepEqual(overview.sessions.map(item => item.id), [a.id]);
    assert.equal((await viewer(read.token, 'command', { ...b, action: 'screenshot' })).status, 403);
    assert.equal((await viewer(read.token, 'command', { id: a.id, action: 'stop' })).status, 403);
    const screenshot = await viewer(read.token, 'command', { ...a, action: 'screenshot' });
    assert.equal(screenshot.status, 200);
    assert.equal(screenshot.headers.get('cache-control'), 'no-store');
    assert.match((await screenshot.json()).base64, /^\/9j\//);
    assert.equal((await viewer(read.token, 'command', { ...a, action: 'screenshot' })).status, 429);
    assert.equal((await owner('revoke', { id: read.id })).status, 200);
    assert.equal((await viewer(read.token, 'command', { ...a, action: 'screenshot' })).status, 401);

    const controller = await issue(a.id, ['control']);
    assert.equal((await viewer(controller.token, 'command', { id: a.id, action: 'take' })).status, 200);
    assert.equal((await owner('revoke', { id: controller.id })).status, 200);
    assert.equal(engine.overview().sessions.find(item => item.id === a.id).control, 'paused');
    const short = await issue(b.id, ['stop'], 1);
    assert.equal((await viewer(short.token, 'command', { ...b, action: 'screenshot' })).status, 403);
    at += 1001;
    assert.equal((await viewer(short.token, 'command', { id: b.id, action: 'stop' })).status, 401);
    const stop = await issue(b.id, ['stop']);
    assert.equal((await viewer(stop.token, 'command', { id: b.id, action: 'stop' })).status, 200);

    await owner('command', { id: a.id, action: 'resume' });
    const binding = { id: a.id, profile: 'lucas', workflow: 'shopify', missionId: 'mission-fixture', runId: 'run-fixture' };
    assert.throws(() => engine.authorizeAgent(binding), { status: 403 });
    runAllowed = true;
    const agent = engine.authorizeAgent(binding);
    assert.deepEqual(await engine.agentCommand(agent, { ...a, action: 'inspect' }),
      { service: 'shopify', status: 200, source: 'https://archipel.test/simulation/shopify' });
    await assert.rejects(engine.agentCommand(agent, { ...a, action: 'screenshot' }), { status: 403 });
    runAllowed = false;
    await assert.rejects(engine.agentCommand(agent, { ...a, action: 'inspect' }), { status: 403 });
    const halted = await owner('halt', {});
    assert.deepEqual(await halted.json(), { halted: true });
    assert.equal(engine.overview().sessions.length, 0);
    assert.equal((await owner('session', { profile: 'lucas' })).status, 503);
  });

test('retirer un accès ferme une réponse d’image déjà en attente', async t => {
  let entered, finish;
  const started = new Promise(resolve => { entered = resolve; });
  const image = new Promise(resolve => { finish = resolve; });
  const engine = { overview: () => ({ sessions: [{ id: 'fixture', profile: 'lucas', state: 'active' }] }),
    async ownerCommand() { entered(); return image; }, revokePrincipal() {}, async close() {} };
  const studio = createStudio(':memory:', { scenario: 'fictive' });
  const server = createApp({ studio, browserManager: engine, browserAuth: { passwordHash: await hashPassword(password) }, publicDir: 'public' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { finish({ base64: 'preuve-fictive' }); await new Promise(resolve => server.close(resolve)); studio.close(); });
  const root = 'http://127.0.0.1:' + server.address().port;
  const post = (path, data, headers = {}) => fetch(root + '/api/browser/' + path,
    { method: 'POST', headers: { origin: root, 'content-type': 'application/json', ...headers }, body: JSON.stringify(data) });
  const login = await post('auth/login', { password });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const grant = await (await post('grant', { session: 'fixture', permissions: ['view'], seconds: 60 }, { cookie })).json();
  const result = post('command', { id: 'fixture', action: 'screenshot' }, { 'x-archipel-browser-access': grant.token });
  const failed = assert.rejects(result);
  await started;
  assert.equal((await post('revoke', { id: grant.id }, { cookie })).status, 200);
  await failed;
  finish({ base64: 'preuve-fictive' });
});

