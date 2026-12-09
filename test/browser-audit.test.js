// Contre-audit 13.7 quinquies : défauts trouvés à la relecture indépendante de la phase 13.7 quater, chacun reproduit ici avant d'être corrigé.
// Aucun navigateur n'est lancé (faux Chromium). Les tests Chromium réels de cette phase sont dans browser-liveview.test.js.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createBrowserManager } from '../src/browser-engine.js';
import { normalizeSettings, DEFAULT_SETTINGS, admit } from '../src/browser-resources.js';

const PROFILES = ['noah', 'sophia', 'isabella', 'lucas', 'ryan'];

// Faux Chromium qui garde les options passées à newContext (c'est ce que le test inspecte).
function fakeLauncher() {
  const stats = { launches: 0, contexts: [] };
  const launcher = async () => {
    stats.launches++;
    const handlers = {};
    const browser = {
      once: (event, fn) => { handlers[event] = fn; },
      newContext: async options => {
        stats.contexts.push(options);
        const pageHandlers = [];
        return {
          on: (event, fn) => { if (event === 'page') pageHandlers.push(fn); },
          routeWebSocket: async () => {}, route: async () => {}, storageState: async () => ({ cookies: [{ name: 'ctx-state' }] }),
          newPage: async () => {
            const page = { on() {}, once() {}, url: () => 'about:blank', mainFrame: () => ({}), frames: () => [], close: async () => {}, goto: async () => ({ status: () => 200, ok: () => true }) };
            for (const fn of pageHandlers) fn(page);
            return page;
          },
          close: async () => {}
        };
      }
    };
    return { browser, kill: async () => { handlers.disconnected?.(); } };
  };
  return { launcher, stats };
}
async function until(check, ms = 3000) { const end = Date.now() + ms; while (Date.now() < end) { if (check()) return; await delay(10); } assert.fail('condition non atteinte'); }
const view = (engine, id) => engine.overview().sessions.find(session => session.id === id);

test('un état de navigation enregistré (compte) n’entre jamais dans le Chromium partagé et n’en ressort jamais', async t => {
  const stored = [], saved = [];
  const profileStore = { load: profile => { stored.push(profile); return { cookies: [{ name: 'cookie-de-compte-' + profile }] }; }, save: (profile, state) => saved.push({ profile, state }) };
  const fake = fakeLauncher();
  const engine = createBrowserManager({ profiles: PROFILES, launcher: fake.launcher, profileStore, idleMs: 60, pool: { mode: 'hybrid', hostIdleMs: 0, readMemory: () => 100_000 } });
  t.after(() => engine.close());
  const sensitive = engine.request({ profile: 'lucas', workflow: 'shopify' });
  const pooled = engine.request({ profile: 'noah', workflow: 'competitors' });
  await until(() => view(engine, sensitive.id)?.state === 'active' && view(engine, pooled.id)?.state === 'active');
  const [first, second] = fake.stats.contexts;
  const byProfile = { isolated: [first, second].find(options => options.storageState), pooled: [first, second].find(options => !options.storageState) };
  assert.ok(byProfile.isolated, 'la session indépendante garde son état enregistré (comportement existant)');
  assert.ok(byProfile.pooled, 'le contexte partagé démarre toujours vierge : aucun cookie de compte dans le Chromium partagé');
  assert.deepEqual(stored, ['lucas'], 'l’état du profil mutualisé n’est même pas lu');
  await until(() => !view(engine, pooled.id) && !view(engine, sensitive.id), 3000); // inactivité : les deux sessions s'arrêtent en enregistrant leur état
  assert.deepEqual(saved.map(item => item.profile), ['lucas'], 'une session mutualisée n’écrit jamais d’état de navigation');
});

test('plafond global : au plus 2 sessions navigateur à la fois, tous modes confondus, et ce plafond ne se relève pas par les réglages', async t => {
  assert.equal(DEFAULT_SETTINGS.maxSessions, 2);
  const fake = fakeLauncher();
  const engine = createBrowserManager({ profiles: PROFILES, launcher: fake.launcher, pool: { mode: 'hybrid', hostIdleMs: 0, readMemory: () => 100_000 } });
  t.after(() => engine.close());
  const a = engine.request({ profile: 'noah', workflow: 'competitors' }), b = engine.request({ profile: 'sophia', workflow: 'competitors' });
  const c = engine.request({ profile: 'lucas', workflow: 'shopify' }), d = engine.request({ profile: 'isabella', workflow: 'competitors' });
  await until(() => view(engine, a.id).state === 'active' && view(engine, b.id).state === 'active');
  await until(() => view(engine, c.id).waiting === 'sessions_full' && view(engine, d.id).waiting === 'sessions_full');
  assert.equal(engine.overview().engine.contexts + engine.overview().engine.isolated, 2, 'deux sessions actives, pas trois');
  assert.equal(view(engine, c.id).mode, 'isolated', 'la session sensible attend, elle n’est pas basculée dans le navigateur partagé');
  assert.throws(() => engine.configure({ maxSessions: 3 }), { status: 400 }, 'le plafond de 2 ne se relève pas depuis les réglages');
  assert.throws(() => engine.configure({ maxSessions: 0 }), { status: 400 });
  engine.configure({ maxSessions: 1 }); // on peut le réduire à un seul navigateur : les sessions en cours ne sont pas coupées
  assert.equal(engine.overview().engine.contexts, 2);
  await engine.command({ action: 'stop', id: a.id });
  await delay(100);
  assert.equal(view(engine, c.id).state, 'queued', 'avec un plafond de 1, la place libérée ne suffit pas : une session est encore ouverte');
  await engine.command({ action: 'stop', id: b.id });
  await until(() => engine.overview().sessions.filter(session => session.state === 'active').length === 1);
  assert.equal(admit('pooled', { contexts: 1, isolated: 0, hostRunning: true, staleHosts: 0 }, { ...DEFAULT_SETTINGS, maxSessions: 1 }, 8000).reason, 'sessions_full');
  assert.equal(normalizeSettings({ maxSessions: 1 }).maxSessions, 1);
});

test('la session mutualisée qui lit (observations seules) n’est pas évincée comme « inactive »', async t => {
  let skew = 0;
  const fake = fakeLauncher();
  const engine = createBrowserManager({ profiles: PROFILES, launcher: fake.launcher, now: () => Date.now() + skew,
    pool: { mode: 'pooled', maxContexts: 1, hardMaxSessions: 4, evictAfterMs: 5_000, hostIdleMs: 0, readMemory: () => 100_000 } });
  t.after(() => engine.close());
  const reader = engine.request({ profile: 'noah', workflow: 'competitors' });
  await until(() => view(engine, reader.id).state === 'active');
  skew = 70_000; // 70 s sans action…
  await engine.command({ action: 'tabs', id: reader.id }); // …mais l'agent vient de lire (lecture : tabs, observe, screenshot, metrics)
  const waiting = engine.request({ profile: 'sophia', workflow: 'competitors' });
  await delay(300);
  assert.equal(view(engine, reader.id)?.state, 'active', 'un agent qui lit est actif : pas d’éviction');
  assert.equal(view(engine, waiting.id).waiting, 'contexts_full');
  skew = 200_000; // plus aucune activité depuis longtemps : l'éviction reste possible
  await until(() => !view(engine, reader.id), 4000);
  await until(() => view(engine, waiting.id)?.state === 'active', 4000);
});
