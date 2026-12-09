// Mode mutualisé / isolé / hybride du Browser Engine : politique, plafonds, mémoire, priorités, panne, isolation des contextes.
// Les tests « fictifs » n'ont besoin d'aucun navigateur ; les tests « Chromium réel » exigent ARCHIPEL_BROWSER_E2E=1.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createBrowserManager, launchSandbox } from '../src/browser-engine.js';
import { chooseMode, sensitivityOf } from '../src/browser-isolation-policy.js';
import { admit, normalizeSettings, DEFAULT_SETTINGS } from '../src/browser-resources.js';
import { browserWorkflows } from '../src/browser-workflows.js';

const PROFILES = ['noah', 'sophia', 'isabella', 'chloe', 'harper', 'lucas', 'ryan', 'benjamin', 'maxime'];
const e2e = { skip: !process.env.ARCHIPEL_BROWSER_E2E };

// Faux Chromium : assez de surface pour le moteur, avec compteurs. Aucun processus n'est lancé.
function fakeLauncher({ failClose = false, launchDelay = 0 } = {}) {
  const stats = { launches: 0, kills: 0, contextsOpened: 0, contextsClosed: 0, browsers: [] };
  const launcher = async () => {
    stats.launches++;
    if (launchDelay) await delay(launchDelay);
    const handlers = {};
    const browser = {
      once: (event, fn) => { handlers[event] = fn; },
      newContext: async () => {
        stats.contextsOpened++;
        const pageHandlers = [];
        return {
          on: (event, fn) => { if (event === 'page') pageHandlers.push(fn); },
          routeWebSocket: async () => {}, route: async () => {}, storageState: async () => ({}),
          newPage: async () => {
            const page = { on() {}, once() {}, url: () => 'about:blank', mainFrame: () => ({}), frames: () => [], close: async () => {}, goto: async () => ({ status: () => 200, ok: () => true }) };
            for (const fn of pageHandlers) fn(page);
            return page;
          },
          close: async () => { if (failClose) throw new Error('fermeture impossible'); stats.contextsClosed++; }
        };
      },
      crash: () => handlers.disconnected?.()
    };
    stats.browsers.push(browser);
    return { browser, kill: async () => { stats.kills++; handlers.disconnected?.(); } };
  };
  return { launcher, stats };
}
const manager = (options = {}, fake = fakeLauncher()) => ({ engine: createBrowserManager({ profiles: PROFILES, launcher: fake.launcher, pool: { mode: 'hybrid', hostIdleMs: 0, readMemory: () => 100_000, hardMaxSessions: 16, maxSessions: 16, maxContexts: 6, ...options.pool }, ...options.engine }), ...fake });
async function until(check, ms = 3000) { const end = Date.now() + ms; while (Date.now() < end) { if (check()) return; await delay(10); } assert.fail('condition non atteinte'); }
const state = (engine, id) => engine.overview().sessions.find(session => session.id === id)?.state;
const active = (engine, id) => until(() => state(engine, id) === 'active');
const open = async (engine, profile, workflow = 'competitors', extra = {}) => { const ticket = engine.request({ profile, workflow, ...extra }); await until(() => ['active', 'queued'].includes(state(engine, ticket.id)) && (state(engine, ticket.id) === 'active' || engine.overview().sessions.find(s => s.id === ticket.id).waiting)); return ticket; };

// ---- Politique ----------------------------------------------------------------------------------------------------------------------------------
test('politique : chaque service est classé explicitement ; ce qui n’est pas établi n’est jamais mutualisé', () => {
  const levels = Object.fromEntries(browserWorkflows().map(service => [service.id, sensitivityOf(service.id)]));
  assert.deepEqual(levels, { workeda: 'public', shopify: 'sensitive', 'shopify-app-store': 'public', dsers: 'sensitive', '17track': 'sensitive', 'search-console': 'sensitive', analytics: 'sensitive', 'merchant-center': 'sensitive', competitors: 'public', suppliers: 'uncertain', 'shopify-docs': 'public' });
  assert.equal(sensitivityOf('nouveau-service'), 'uncertain');
  assert.equal(sensitivityOf(undefined), 'uncertain');
  assert.equal(chooseMode({ engineMode: 'isolated', workflow: { id: 'competitors' } }).mode, 'isolated');
  assert.equal(chooseMode({ engineMode: 'pooled', workflow: { id: 'competitors' } }).mode, 'pooled');
  assert.equal(chooseMode({ engineMode: 'hybrid', workflow: { id: 'competitors' } }).mode, 'pooled');
  assert.equal(chooseMode({ engineMode: 'hybrid', workflow: { id: 'dsers' } }).mode, 'isolated');
  assert.equal(chooseMode({ engineMode: 'hybrid', workflow: { id: 'suppliers' } }).mode, 'isolated');
  assert.equal(chooseMode({ engineMode: 'hybrid', workflow: undefined }).mode, 'isolated');
  assert.equal(chooseMode({ engineMode: 'hybrid', workflow: { id: 'competitors' }, sensitive: true }).mode, 'isolated', 'une mission à données privées n’entre jamais dans le navigateur partagé');
  for (const workflow of [{ id: 'dsers' }, { id: 'suppliers' }, undefined]) assert.throws(() => chooseMode({ engineMode: 'pooled', workflow }), { status: 403, code: 'pool_refused' });
  assert.throws(() => chooseMode({ engineMode: 'pooled', workflow: { id: 'competitors' }, sensitive: true }), { code: 'pool_refused' });
  assert.throws(() => chooseMode({ engineMode: 'inconnu', workflow: { id: 'competitors' } }), { code: 'pool_refused' });
});

test('réglages : bornes strictes, clés inconnues refusées', () => {
  assert.equal(normalizeSettings({ maxContexts: 8 }).maxContexts, 8);
  assert.equal(DEFAULT_SETTINGS.mode, 'isolated', 'le mode par défaut reste un Chromium par session');
  for (const bad of [{ maxContexts: 0 }, { maxSessions: 3 }, { maxSessions: 0 }, { maxIsolated: 0 }, { maxContexts: 99 }, { maxContexts: 2.5 }, { maxIsolated: -1 }, { memoryBudgetMb: 10 }, { mode: 'x' }, { surprise: 1 }, { maxTabs: 50 }, { estimates: { host: 1 } }, { estimates: { autre: 100 } }, null, []]) {
    assert.throws(() => normalizeSettings(bad), { status: 400 }, JSON.stringify(bad));
  }
  const wide = { ...DEFAULT_SETTINGS, maxSessions: 16, maxContexts: 6, maxIsolated: 2 };
  assert.equal(admit('pooled', { contexts: 0, isolated: 0, hostRunning: false, staleHosts: 0 }, DEFAULT_SETTINGS, 8000).ok, true);
  assert.equal(admit('pooled', { contexts: 6, isolated: 0, hostRunning: true, staleHosts: 0 }, wide, 8000).reason, 'contexts_full');
  assert.equal(admit('isolated', { contexts: 0, isolated: 2, hostRunning: false, staleHosts: 0 }, wide, 8000).reason, 'isolated_full');
  assert.equal(admit('isolated', { contexts: 1, isolated: 1, hostRunning: true, staleHosts: 0 }, DEFAULT_SETTINGS, 8000).reason, 'sessions_full', 'deux sessions au plus, tous modes confondus');
  assert.equal(admit('pooled', { contexts: 0, isolated: 0, hostRunning: false, staleHosts: 0 }, DEFAULT_SETTINGS, 600).reason, 'memory_low');
  assert.equal(admit('pooled', { contexts: 0, isolated: 0, hostRunning: false, staleHosts: 1 }, DEFAULT_SETTINGS, 8000).reason, 'host_recovering');
});

// ---- Moteur (faux Chromium) ---------------------------------------------------------------------------------------------------------------------
test('mode par défaut inchangé : un Chromium par session, jamais de processus partagé', async t => {
  const fake = fakeLauncher();
  const engine = createBrowserManager({ profiles: PROFILES, launcher: fake.launcher });
  t.after(() => engine.close());
  const a = engine.request({ profile: 'noah', workflow: 'competitors' }), b = engine.request({ profile: 'sophia', workflow: 'competitors' });
  await active(engine, a.id); await active(engine, b.id);
  assert.equal(fake.stats.launches, 2);
  assert.deepEqual(engine.overview().sessions.map(session => session.mode), ['isolated', 'isolated']);
  assert.equal(engine.overview().engine.hosts, 0);
});

test('hybride : trois consultations publiques partagent UN Chromium, trois contextes', async t => {
  const { engine, stats } = manager();
  t.after(() => engine.close());
  const tickets = ['noah', 'sophia', 'isabella'].map(profile => engine.request({ profile, workflow: 'competitors' }));
  for (const ticket of tickets) await active(engine, ticket.id);
  assert.equal(stats.launches, 1, 'un seul processus principal');
  assert.equal(stats.contextsOpened, 3, 'un contexte par agent');
  const view = engine.overview();
  assert.deepEqual([view.engine.hosts, view.engine.contexts, view.engine.isolated], [1, 3, 0]);
  assert.ok(view.sessions.every(session => session.mode === 'pooled'));
});

test('hybride : une session sensible va dans un Chromium indépendant et ne passe JAMAIS dans le partagé, même plafond isolé atteint', async t => {
  const { engine, stats } = manager({ pool: { maxIsolated: 1 } });
  t.after(() => engine.close());
  const first = engine.request({ profile: 'lucas', workflow: 'shopify' });
  const second = engine.request({ profile: 'ryan', workflow: 'shopify' }); // deuxième session sensible : plafond isolé = 1
  const pooled = engine.request({ profile: 'noah', workflow: 'competitors' });
  await active(engine, first.id); await active(engine, pooled.id);
  await until(() => engine.overview().sessions.find(session => session.id === second.id)?.waiting === 'isolated_full');
  const sessions = engine.overview().sessions;
  assert.equal(sessions.find(s => s.id === first.id).mode, 'isolated');
  assert.equal(sessions.find(s => s.id === second.id).state, 'queued', 'la demande sensible attend : elle n’est pas déplacée dans le navigateur partagé pour économiser de la mémoire');
  assert.equal(sessions.find(s => s.id === second.id).mode, 'isolated');
  assert.equal(stats.launches, 2, 'un Chromium isolé + un Chromium partagé');
  assert.equal(engine.overview().engine.contexts, 1, 'le contexte du navigateur partagé n’héberge que la session publique');
  await engine.command({ action: 'stop', id: first.id });
  await active(engine, second.id);
});

test('mode mutualisé strict : service sensible, incertain ou session sans parcours refusés ; aucune session créée', async t => {
  const { engine } = manager({ pool: { mode: 'pooled' } });
  t.after(() => engine.close());
  assert.throws(() => engine.request({ profile: 'lucas', workflow: 'shopify' }), { status: 403, code: 'pool_refused' });
  assert.throws(() => engine.request({ profile: 'noah', workflow: 'suppliers' }), { status: 403, code: 'pool_refused' });
  assert.throws(() => engine.request({ profile: 'noah' }), { status: 403, code: 'pool_refused' });
  assert.throws(() => engine.request({ profile: 'noah', workflow: 'competitors', sensitive: true }), { code: 'pool_refused' });
  assert.equal(engine.overview().sessions.length, 0);
});

test('le mode ne vient jamais de l’appelant', () => {
  const { engine } = manager();
  assert.throws(() => engine.request({ profile: 'noah', workflow: 'competitors', mode: 'pooled' }), { status: 400 });
  assert.throws(() => engine.request({ profile: 'noah', workflow: 'competitors', priority: 'divine' }), { status: 400 });
  assert.throws(() => engine.request({ profile: 'noah', workflow: 'competitors', sensitive: 'oui' }), { status: 400 });
  return engine.close();
});

test('plafond de contextes : la demande attend, puis démarre quand une place se libère ; le Chromium partagé reste un seul', async t => {
  const { engine, stats } = manager({ pool: { maxContexts: 2 } });
  t.after(() => engine.close());
  const [a, b, c] = ['noah', 'sophia', 'isabella'].map(profile => engine.request({ profile, workflow: 'competitors' }));
  await active(engine, a.id); await active(engine, b.id);
  await until(() => engine.overview().sessions.find(session => session.id === c.id)?.waiting === 'contexts_full');
  assert.equal(engine.overview().engine.queued, 1);
  assert.equal(engine.overview().engine.waiting.contexts_full, 1);
  await engine.command({ action: 'stop', id: a.id });
  await active(engine, c.id);
  assert.equal(stats.launches, 1);
});

test('mémoire : sous la réserve, la demande attend avec sa raison ; elle démarre quand la mémoire revient', async t => {
  let available = 300;
  const { engine } = manager({ pool: { reserveMb: 512, readMemory: () => available } });
  t.after(() => engine.close());
  const ticket = engine.request({ profile: 'noah', workflow: 'competitors' });
  await until(() => engine.overview().sessions[0]?.waiting === 'memory_low');
  assert.equal(engine.overview().sessions[0].state, 'queued');
  available = 4000;
  engine.configure({}); // la relecture périodique (2 s) ferait pareil ; on la provoque
  await active(engine, ticket.id);
});

test('budget mémoire applicatif : les estimations bornent le nombre de sessions, indépendamment de la mémoire libre', async t => {
  const { engine } = manager({ pool: { memoryBudgetMb: 600, estimates: { host: 330, context: 110, isolated: 430 } } }); // estimations fixées ici : hôte 330 + 2 contextes 110 = 550 ; un troisième dépasse
  t.after(() => engine.close());
  const [a, b, c] = ['noah', 'sophia', 'isabella'].map(profile => engine.request({ profile, workflow: 'competitors' }));
  await active(engine, a.id); await active(engine, b.id);
  await until(() => engine.overview().sessions.find(session => session.id === c.id)?.waiting === 'memory_budget');
});

test('priorité : à la libération d’une place, la demande urgente passe avant la basse, même arrivée après', async t => {
  const { engine } = manager({ pool: { maxContexts: 1 } });
  t.after(() => engine.close());
  const first = engine.request({ profile: 'noah', workflow: 'competitors' });
  await active(engine, first.id);
  const low = engine.request({ profile: 'sophia', workflow: 'competitors', priority: 'low' });
  const urgent = engine.request({ profile: 'isabella', workflow: 'competitors', priority: 'urgent' });
  await engine.command({ action: 'stop', id: first.id });
  await active(engine, urgent.id);
  assert.equal(state(engine, low.id), 'queued');
});

test('un agent ne monopolise rien : un seul navigateur par profil et onglets plafonnés', async t => {
  const { engine } = manager({ pool: { maxTabs: 2 } });
  t.after(() => engine.close());
  const ticket = engine.request({ profile: 'noah', workflow: 'competitors' });
  assert.throws(() => engine.request({ profile: 'noah', workflow: 'competitors' }), { status: 409 });
  await active(engine, ticket.id);
  assert.equal(engine.settings().maxTabs, 2);
});

test('inactivité : la session mutualisée inactive cède sa place à une demande en attente (éviction), avec trace', async t => {
  let offset = 0;
  const { engine } = manager({ pool: { maxContexts: 1, evictAfterMs: 5_000 }, engine: { now: () => Date.now() + offset } });
  t.after(() => engine.close());
  const idle = engine.request({ profile: 'noah', workflow: 'competitors' });
  await active(engine, idle.id);
  const waiting = engine.request({ profile: 'sophia', workflow: 'competitors' });
  await until(() => engine.overview().sessions.find(session => session.id === waiting.id)?.waiting === 'contexts_full');
  assert.equal(state(engine, idle.id), 'active', 'pas d’éviction avant le délai');
  offset = 6_000;
  engine.configure({}); // relance l’admission
  await active(engine, waiting.id);
  assert.equal(engine.overview().history[0].state, 'evicted');
});

test('fin de session : le contexte est fermé ; le Chromium partagé est fermé après la période sans contexte', async t => {
  const { engine, stats } = manager({ pool: { hostIdleMs: 40 } });
  t.after(() => engine.close());
  const a = engine.request({ profile: 'noah', workflow: 'competitors' }), b = engine.request({ profile: 'sophia', workflow: 'competitors' });
  await active(engine, a.id); await active(engine, b.id);
  await engine.command({ action: 'stop', id: a.id });
  assert.equal(stats.contextsClosed, 1);
  await delay(120);
  assert.equal(stats.kills, 0, 'tant qu’un contexte reste, le processus reste');
  await engine.command({ action: 'stop', id: b.id });
  await until(() => stats.kills === 1);
  assert.equal(engine.overview().engine.hosts, 0);
  const again = engine.request({ profile: 'noah', workflow: 'competitors' });
  await active(engine, again.id);
  assert.equal(stats.launches, 2, 'recréé à la demande');
});

test('panne du processus partagé : toutes ses sessions se terminent « disconnected », rien n’est repris ; la demande suivante relance un Chromium', async t => {
  const { engine, stats } = manager();
  t.after(() => engine.close());
  const ids = ['noah', 'sophia', 'isabella'].map(profile => engine.request({ profile, workflow: 'competitors' }).id);
  for (const id of ids) await active(engine, id);
  const isolated = engine.request({ profile: 'lucas', workflow: 'shopify' });
  await active(engine, isolated.id);
  stats.browsers[0].crash();
  await until(() => engine.overview().sessions.length === 1);
  assert.deepEqual(engine.overview().history.slice(0, 3).map(item => item.state), ['disconnected', 'disconnected', 'disconnected']);
  assert.equal(engine.overview().sessions[0].id, isolated.id, 'la session isolée n’est pas touchée par la panne du partagé');
  assert.equal(engine.overview().engine.contexts, 0);
  const recovered = engine.request({ profile: 'noah', workflow: 'competitors' });
  await active(engine, recovered.id);
  assert.equal(stats.launches, 3);
});

test('fermeture de contexte impossible : le Chromium partagé est tué (échec fermé), les autres sessions se terminent', async t => {
  const { engine, stats } = manager({}, fakeLauncher({ failClose: true }));
  t.after(() => engine.close().catch(() => {}));
  const a = engine.request({ profile: 'noah', workflow: 'competitors' }), b = engine.request({ profile: 'sophia', workflow: 'competitors' });
  await active(engine, a.id); await active(engine, b.id);
  await engine.command({ action: 'stop', id: a.id });
  await until(() => engine.overview().sessions.length === 0);
  assert.equal(stats.kills, 1);
  assert.equal(engine.overview().engine.hosts, 0);
});

test('arrêt global : contextes et Chromium partagé fermés, compteurs à zéro', async () => {
  const { engine, stats } = manager();
  const ids = ['noah', 'sophia'].map(profile => engine.request({ profile, workflow: 'competitors' }).id);
  for (const id of ids) await active(engine, id);
  await engine.close();
  assert.equal(stats.kills, 1);
  assert.deepEqual([engine.overview().engine.hosts, engine.overview().engine.contexts, engine.overview().sessions.length], [0, 0, 0]);
  assert.throws(() => engine.request({ profile: 'noah', workflow: 'competitors' }), { status: 503 });
});

test('lancement du Chromium partagé en échec : les sessions en attente de ce lancement échouent proprement', async t => {
  const failing = { launcher: async () => { await delay(20); throw new Error('lancement impossible'); } };
  const engine = createBrowserManager({ profiles: PROFILES, launcher: failing.launcher, pool: { mode: 'pooled', readMemory: () => 100_000 } });
  t.after(() => engine.close());
  const a = engine.request({ profile: 'noah', workflow: 'competitors' }), b = engine.request({ profile: 'sophia', workflow: 'competitors' });
  await until(() => engine.overview().sessions.length === 0);
  assert.deepEqual(engine.overview().history.slice(0, 2).map(item => item.state), ['launch_failed', 'launch_failed']);
  assert.deepEqual([engine.overview().engine.hosts, engine.overview().engine.contexts], [0, 0]);
  assert.ok(a.id && b.id);
});

// ---- Chromium réel ------------------------------------------------------------------------------------------------------------------------------
async function realEngine(t, pool = {}) {
  const browsers = [];
  const launcher = async channel => { const server = await launchSandbox(channel); browsers.push(server.browser); return server; };
  const engine = createBrowserManager({ profiles: PROFILES, browserChannel: process.env.ARCHIPEL_BROWSER_CHANNEL, launcher, pool: { mode: 'pooled', hostIdleMs: 0, ...pool } });
  t.after(() => engine.close().catch(() => {}));
  return { engine, browsers };
}
const ready = async (engine, id) => { for (let i = 0; i < 200; i++) { if (state(engine, id) === 'active') return; assert.ok(!['launch_failed', 'disconnected'].includes(state(engine, id) ?? 'gone'), 'démarrage échoué'); await delay(100); } assert.fail('démarrage trop long'); };

test('Chromium réel, contextes séparés : cookies, stockage local, onglets, captures et arrêts individuels', e2e, async t => {
  const { engine, browsers } = await realEngine(t);
  const a = engine.request({ profile: 'noah', workflow: 'competitors' }), b = engine.request({ profile: 'sophia', workflow: 'competitors' });
  await ready(engine, a.id); await ready(engine, b.id);
  assert.equal(browsers.length, 1, 'un seul Chromium');
  const contexts = browsers[0].contexts();
  assert.equal(contexts.length, 2);
  const [pageA, pageB] = contexts.map(context => context.pages()[0]);
  await pageA.evaluate(() => { document.cookie = 'secret=A; path=/'; localStorage.setItem('k', 'valeur-A'); sessionStorage.setItem('s', 'A'); });
  assert.equal(await pageB.evaluate(() => document.cookie), '', 'le cookie de A est invisible pour B');
  assert.equal(await pageB.evaluate(() => localStorage.getItem('k')), null);
  assert.equal(await pageB.evaluate(() => sessionStorage.getItem('s')), null);
  assert.deepEqual((await contexts[1].cookies()).map(cookie => cookie.name), []);
  assert.equal((await contexts[0].cookies()).length, 1);
  // Onglets : l'identifiant d'onglet d'une session ne désigne rien dans l'autre.
  const tabsA = await engine.command({ action: 'tabs', id: a.id }), tabsB = await engine.command({ action: 'tabs', id: b.id });
  await assert.rejects(engine.command({ action: 'navigate', id: b.id, tab: tabsA[0].id, url: 'https://archipel.test/simulation/competitors/offer-a' }), { status: 404 });
  await assert.rejects(engine.command({ action: 'screenshot', id: b.id, tab: tabsA[0].id }), { status: 404 });
  // Flux d'aperçu séparés : deux pages différentes, deux images différentes.
  await engine.command({ action: 'navigate', id: a.id, tab: tabsA[0].id, url: 'https://archipel.test/simulation/competitors/offer-a' });
  await engine.command({ action: 'navigate', id: b.id, tab: tabsB[0].id, url: 'https://archipel.test/simulation/competitors/offer-b' });
  const shotA = await engine.command({ action: 'screenshot', id: a.id, tab: tabsA[0].id }), shotB = await engine.command({ action: 'screenshot', id: b.id, tab: tabsB[0].id });
  assert.notEqual(shotA.base64, shotB.base64);
  // Arrêt individuel : B continue.
  await engine.command({ action: 'stop', id: a.id });
  assert.equal(state(engine, b.id), 'active');
  assert.equal(contexts[1].pages().length, 1);
  assert.equal(await pageB.evaluate(() => 1 + 1), 2);
  await engine.command({ action: 'stop', id: b.id });
  await until(() => !browsers[0].isConnected(), 8000);
});

test('Chromium réel : un agent ne peut pas commander la session d’un autre (jeton lié à la session)', e2e, async t => {
  const { engine } = await realEngine(t);
  engine.setRunAuthority(() => true);
  const a = engine.request({ profile: 'noah', workflow: 'competitors' }), b = engine.request({ profile: 'sophia', workflow: 'competitors' });
  await ready(engine, a.id); await ready(engine, b.id);
  const tokenA = engine.authorizeAgent({ id: a.id, profile: 'noah', workflow: 'competitors', missionId: 'm1', runId: 'r1' });
  const tabsB = await engine.command({ action: 'tabs', id: b.id });
  await assert.rejects(engine.agentCommand(tokenA, { action: 'observe', id: b.id, tab: tabsB[0].id }), { status: 403 });
  await assert.rejects(engine.agentCommand(tokenA, { action: 'stop', id: b.id }), { status: 403 });
  const own = await engine.command({ action: 'tabs', id: a.id });
  assert.equal((await engine.agentCommand(tokenA, { action: 'observe', id: a.id, tab: own[0].id })).unchanged === undefined, true);
  engine.revokeAgentGrants(a.id);
  await assert.rejects(engine.agentCommand(tokenA, { action: 'observe', id: a.id, tab: own[0].id }), { status: 403 });
});

test('Chromium réel : panne brutale du processus partagé, puis récupération', e2e, async t => {
  const { engine, browsers } = await realEngine(t);
  const a = engine.request({ profile: 'noah', workflow: 'competitors' }), b = engine.request({ profile: 'sophia', workflow: 'competitors' });
  await ready(engine, a.id); await ready(engine, b.id);
  const cdp = await browsers[0].newBrowserCDPSession();
  await cdp.send('Browser.crash').catch(() => {});
  await until(() => engine.overview().sessions.length === 0, 10_000);
  assert.deepEqual(engine.overview().history.slice(0, 2).map(item => item.state), ['disconnected', 'disconnected']);
  assert.equal(engine.overview().engine.hosts, 0);
  const next = engine.request({ profile: 'noah', workflow: 'competitors' });
  await ready(engine, next.id);
  assert.equal(browsers.length, 2, 'un Chromium neuf a été lancé');
  assert.equal((await engine.command({ action: 'tabs', id: next.id })).length, 1);
});

test('Chromium réel : les protections de session restent actives dans un contexte partagé (WebSocket, redirection, hors parcours, cadres)', e2e, async t => {
  const { engine, browsers } = await realEngine(t);
  const a = engine.request({ profile: 'noah', workflow: 'competitors' });
  await ready(engine, a.id);
  const page = browsers[0].contexts()[0].pages()[0];
  const probe = await page.evaluate(async () => {
    const out = {};
    out.ws = await new Promise(resolve => { try { const ws = new WebSocket('wss://archipel.test/socket'); ws.onerror = () => resolve('erreur'); ws.onclose = () => resolve('fermé'); ws.onopen = () => resolve('OUVERT'); setTimeout(() => resolve('délai'), 2000); } catch { resolve('refusé'); } });
    out.fetchOut = await fetch('https://evil.example/x').then(() => 'ACCEPTÉ', () => 'bloqué');
    out.fetchPost = await fetch('/simulation/competitors/offer-a', { method: 'POST', body: 'x' }).then(() => 'ACCEPTÉ', () => 'bloqué');
    out.fetchOtherService = await fetch('/simulation/shopify').then(() => 'ACCEPTÉ', () => 'bloqué');
    return out;
  });
  assert.notEqual(probe.ws, 'OUVERT');
  assert.equal(probe.fetchOut, 'bloqué');
  assert.equal(probe.fetchPost, 'bloqué');
  assert.equal(probe.fetchOtherService, 'bloqué', 'le parcours d’un autre service reste hors périmètre');
  const tabs = await engine.command({ action: 'tabs', id: a.id });
  await assert.rejects(engine.command({ action: 'navigate', id: a.id, tab: tabs[0].id, url: 'https://archipel.test/simulation/shopify' }), { status: 403 });
});
