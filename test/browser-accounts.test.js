import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBrowserAccounts } from '../src/browser-accounts.js';
import { createBrowserManager } from '../src/browser-engine.js';
import { aesProtector } from '../src/secret-store.js';

const ownerKey = 'cle-fictive-avec-longueur-adequate-archipel';
const password = 'Atelier-fictif-13.5';
const code = '135246';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'archipel-accounts-'));
  const filename = join(dir, 'accounts.sqlite');
  let at = Date.now();
  const protector = aesProtector('clef-AES-de-test-unique-a-ce-processus-13-5');
  const open = () => createBrowserAccounts({ filename, profiles: ['lucas', 'harper'], ownerKey, protector, now: () => at });
  let current = open();
  t.after(async () => { current.close(); await rm(dir, { recursive: true, force: true }); });
  const call = (action, extra, browser, key = ownerKey) => current.command({ action, service: 'boutique', ...extra }, key, browser);
  const connect = async () => {
    await call('begin', { password });
    await call('factor', { code });
  };
  return { call, connect, filename, advance: ms => { at += ms; },
    reopen: () => { current.close(); current = open(); }, manager: () => current };
}

test('propriétaire, deux étapes, permissions par domaine, révocation et expiration', async t => {
  const { call, connect, advance, reopen } = await fixture(t);
  await assert.rejects(call('overview', {}, null, 'fausse-cle'), { status: 403 });
  await assert.rejects(call('factor', { code }), { status: 409 });
  await call('begin', { password });
  await assert.rejects(call('factor', { code: '000000' }), { status: 403 });
  await assert.rejects(call('factor', { code }), { status: 409 });
  advance(3001);
  await connect();
  await call('grant', { agent: 'lucas', minutes: 60 });
  reopen();
  assert.ok((await call('overview')).services[0].expires);
  await assert.rejects(call('verify', { agent: 'harper' }), { status: 403 });
  await assert.rejects(call('verify', { agent: 'lucas', service: 'analytics' }), { status: 403 });
  await assert.rejects(call('verify', { agent: 'lucas' }), { status: 503 });
  advance(16 * 60_000);
  await assert.rejects(call('verify', { agent: 'lucas' }), { status: 409 });
  assert.equal((await call('overview')).services[0].grants.length, 1);
  await call('revoke');
  assert.equal((await call('overview')).services[0].grants.length, 0);
  await connect();
  await call('grant', { agent: 'lucas', minutes: 15 });
  advance(16 * 60_000);
  const view = await call('overview');
  assert.equal(view.services[0].grants.length, 0);
  assert.ok(view.history.some(event => event.action === 'permission_expired'));
});

test('la révocation annule une vérification privée en cours', async t => {
  const { call, connect } = await fixture(t);
  await connect();
  await call('grant', { agent: 'lucas', minutes: 15 });
  const aborted = new Promise(resolve => {
    const verifyPrivate = ({ signal }) => new Promise(end => {
      signal.addEventListener('abort', () => { resolve(); end(true); }, { once: true });
    });
    const check = call('verify', { agent: 'lucas' }, { verifyPrivate });
    void check.catch(() => {});
    t.after(() => assert.rejects(check, { status: 409 }));
  });
  await call('revokeGrant', { agent: 'lucas' });
  await aborted;
  assert.ok(!(await call('overview')).history.some(event => event.action === 'access_verified'));
});

test('Chromium privé envoie son cookie au seul service fictif, sans apparaître dans les sessions agent',
  { skip: !process.env.ARCHIPEL_BROWSER_E2E }, async t => {
    const { call, connect, filename, manager, reopen } = await fixture(t);
    const browser = createBrowserManager({ profiles: ['lucas'], browserChannel: process.env.ARCHIPEL_BROWSER_CHANNEL,
      profileStore: { load: agent => manager().navigation.load(agent), save: (agent, state) => manager().navigation.save(agent, state) } });
    t.after(() => browser.close());
    await connect();
    await call('grant', { agent: 'lucas', minutes: 15 });
    reopen();
    const privateState = [];
    const capture = { verifyPrivate: ({ cookies }) => { privateState.push(cookies); return true; } };
    await call('verify', { agent: 'lucas' }, capture);
    const token = privateState[0].find(cookie => cookie.name === '__Host-archipel-demo').value;
    assert.equal((await readFile(filename)).includes(token), false);
    assert.equal(JSON.stringify(await call('overview')).includes(token), false);
    const verification = call('verify', { agent: 'lucas' }, browser);
    assert.deepEqual(browser.overview().sessions, []);
    assert.deepEqual(await verification, { verified: true });
    await call('clearCookie', { cookie: 'preference' });
    await call('verify', { agent: 'lucas' }, capture);
    assert.deepEqual(privateState[1].map(cookie => cookie.name), ['__Host-archipel-demo']);
    assert.deepEqual(await call('verify', { agent: 'lucas' }, browser), { verified: true });
    await call('clearCookie', { cookie: 'session' });
    await assert.rejects(call('verify', { agent: 'lucas' }, browser), { status: 409 });
    const recorded = JSON.stringify(await call('overview'));
    for (const secret of [password, code, '__Host-archipel-demo', '__Host-archipel-locale']) {
      assert.equal(recorded.includes(secret), false);
      assert.equal((await readFile(filename)).includes(secret), false);
    }
    assert.equal(manager().navigation.load('lucas'), undefined);
  });

test('l’état automatique restaure seulement la préférence chiffrée du profil concerné', async t => {
  const { call, manager, reopen } = await fixture(t);
  const preference = { name: 'fixture', value: '1', domain: 'archipel.test', path: '/', httpOnly: false,
    secure: true, expires: -1, sameSite: 'Lax' };
  const secret = { ...preference, name: '__Host-archipel-demo', value: 'valeur-secrete' };
  manager().navigation.save('lucas', { cookies: [preference, secret], origins: [{ origin: 'https://archipel.test', localStorage: [{ name: 'private', value: 'valeur-secrete' }] }] });
  reopen();
  assert.deepEqual(manager().navigation.load('lucas'), { cookies: [preference], origins: [] });
  assert.equal(manager().navigation.load('harper'), undefined);
  await call('clearProfile', { agent: 'lucas' });
  assert.equal(manager().navigation.load('lucas'), undefined);
});

test('essais ratés de la clé propriétaire : verrouillage d’une minute, même pour la bonne clé, puis reprise', async t => {
  const { call, advance } = await fixture(t);
  for (let attempt = 0; attempt < 8; attempt++) await assert.rejects(call('overview', {}, null, 'fausse-cle-numero-' + attempt), { status: 403 });
  await assert.rejects(call('overview'), { status: 429 }, 'la bonne clé est refusée pendant le verrouillage');
  advance(61_000);
  assert.ok((await call('overview')).services.length > 0, 'le verrouillage expire');
  // Un succès remet le compteur à zéro : sept échecs espacés d'un succès ne verrouillent rien.
  for (let attempt = 0; attempt < 7; attempt++) await assert.rejects(call('overview', {}, null, 'autre-fausse-cle-' + attempt), { status: 403 });
  await call('overview');
  for (let attempt = 0; attempt < 7; attempt++) await assert.rejects(call('overview', {}, null, 'encore-fausse-' + attempt), { status: 403 });
  await call('overview');
});
