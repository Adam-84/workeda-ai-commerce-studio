// PWA : un échec d'enregistrement est dit (jamais avalé), HEAD des fichiers publics, version du cache liée à son contenu.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import vm from 'node:vm';
import { createStudio } from '../src/studio.js';
import { createApp } from '../src/app.js';

const read = (path) => readFileSync(new URL(`../public/${path}`, import.meta.url));

// pwa.js dans un navigateur simulé : le document ne garde que les bandeaux créés.
function page({ register, hasWorker = true, seen = false }) {
  const banners = new Map(), listeners = {}, store = new Map(seen ? [['archipel-install-seen', '1']] : []);
  const element = (id) => { const el = { id, children: [], className: '', text: '', setAttribute() {}, append(...n) { this.children.push(...n); }, remove() { banners.delete(this.id); }, set textContent(v) { this.text = v; }, get textContent() { return this.text; } }; return el; };
  const document = {
    getElementById: (id) => banners.get(id) ?? null,
    createElement: () => { const el = element(''); el.addEventListener = (type, fn) => { el.click = fn; }; return el; },
    body: { append: (el) => banners.set(el.id, el) }
  };
  const navigator = { onLine: true, ...(hasWorker ? { serviceWorker: { controller: null, addEventListener() {}, register } } : {}) };
  const context = { document, navigator, location: { reload() {} }, sessionStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) }, Event: class {}, addEventListener: (t, fn) => { listeners[t] = fn; }, dispatchEvent() {}, Date };
  vm.runInNewContext(read('pwa.js').toString(), context);
  return { banners, store, settle: () => new Promise((r) => setImmediate(r)) };
}
const buttonOf = (banner) => banner.children.find((c) => typeof c !== 'string');

test('a failed Service Worker registration is shown to the owner, once, with the reason', async () => {
  const p = page({ register: () => Promise.reject(new TypeError("Failed to register a ServiceWorker for scope ('http://127.0.0.1:4400/') with script ('http://127.0.0.1:4400/sw.js'): An unknown error occurred when fetching the script.")) });
  await p.settle();
  const banner = p.banners.get('net-install');
  assert.ok(banner, 'bandeau affiché');
  assert.match(banner.text, /indisponibles ici/);
  assert.match(banner.text, /An unknown error occurred when fetching the script/);
  assert.doesNotMatch(banner.text, /127\.0\.0\.1/, 'aucune adresse ni scope dans le message');
  assert.match(banner.text, /reste utilisable en ligne/);
  buttonOf(banner).click();
  assert.equal(p.banners.has('net-install'), false, 'refermable');
  assert.equal(p.store.get('archipel-install-seen'), '1', 'mémorisé pour la session');
});

test('the failure notice is not repeated after it was dismissed, and a success shows nothing', async () => {
  const dismissed = page({ register: () => Promise.reject(new Error('refus')), seen: true });
  await dismissed.settle();
  assert.equal(dismissed.banners.has('net-install'), false);
  const ok = page({ register: () => Promise.resolve({ waiting: null, addEventListener() {} }) });
  await ok.settle();
  assert.equal(ok.banners.has('net-install'), false);
});

test('a browser without Service Worker support says so instead of staying silent', async () => {
  const p = page({ hasWorker: false });
  await p.settle();
  assert.match(p.banners.get('net-install')?.text ?? '', /ce navigateur ou cette connexion ne le permet pas/);
});

test('HEAD on a public file answers like GET without a body; private routes and unknown files stay refused', async (t) => {
  const studio = createStudio(':memory:');
  const server = createApp({ studio, publicDir: join(import.meta.dirname, '..', 'public'), detect: () => false });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(() => { studio.close(); r(); })));
  const base = `http://127.0.0.1:${server.address().port}`;
  const head = await fetch(`${base}/sw.js`, { method: 'HEAD' }), get = await fetch(`${base}/sw.js`);
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-type'), get.headers.get('content-type'));
  assert.equal((await head.text()), '');
  assert.match(get.headers.get('cache-control') ?? '', /no-cache/, 'le script du Service Worker est toujours revalidé');
  assert.equal((await fetch(`${base}/absent.js`, { method: 'HEAD' })).status, 404);
  assert.equal((await fetch(`${base}/../package.json`, { method: 'HEAD' })).status, 404);
  assert.equal((await fetch(`${base}/api/agents`, { method: 'HEAD' })).status, 404, 'HEAD ne contourne aucune route d’API');
});

test('the cache name changes whenever a cached public file changes', () => {
  const sw = read('sw.js').toString();
  const files = JSON.parse(/const FILES = (\[.*?\]);/.exec(sw)[1].replace(/'/g, '"'));
  const text = (b) => b.toString('utf8').replace(/\r\n/g, '\n');
  const digest = createHash('sha256').update(files.map((f) => { const b = read(f.slice(1)); return `${f}\n${f.endsWith('.png') ? b.toString('base64') : text(b)}`; }).join('\n--\n')).digest('hex').slice(0, 10);
  const version = /const VERSION = '([^']+)'/.exec(sw)[1];
  assert.match(version, /^archipel-public-/);
  assert.ok(version.endsWith(`-${digest}`), `VERSION doit se terminer par -${digest} (un fichier public mis en cache a changé : mettez à jour VERSION dans public/sw.js).`);
});
