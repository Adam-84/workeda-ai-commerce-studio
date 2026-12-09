// tools/browser-bench.mjs — banc de mesure reproductible du Browser Engine (pages fictives UNIQUEMENT, aucun accès externe, aucun modèle).
//   node tools/browser-bench.mjs --config=pooled-4 --seconds=20 [--watch=one|all|none] [--think=1500] [--out=fichier.json]
//   node tools/browser-bench.mjs --all --seconds=20 --out=resultats.json     (une configuration par processus, arrêt si les ressources approchent des limites)
// Configurations : none · pooled-1/2/4/6/8 (un Chromium, N contextes, via le moteur) · raw-11 (un Chromium, 11 contextes, hors moteur : seuls 8 profils
// ont un parcours public) · isolated-2/4 (un Chromium par session) · hybrid-8 (2 isolés sensibles + 6 contextes publics).
// Mémoire : Windows = jeu de travail (surestime : les pages partagées sont comptées par processus) ET mémoire privée allouée ; Linux = PSS (partage réparti) et RSS,
// plus la mémoire du conteneur (cgroup). Ne jamais lire ces chiffres comme la consommation de vrais sites.
import { execFile, spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { freemem, totalmem, cpus, platform } from 'node:os';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { createBrowserManager, launchSandbox } from '../src/browser-engine.js';
import { browserFixtures } from '../src/browser-fixtures.js';

const run = promisify(execFile);
const args = Object.fromEntries(process.argv.slice(2).map(item => { const [key, value] = item.replace(/^--/, '').split('='); return [key, value ?? true]; }));
const seconds = Number(args.seconds ?? 20), think = Number(args.think ?? 1500), watch = args.watch ?? 'one';
const channel = process.env.ARCHIPEL_BROWSER_CHANNEL || undefined;
const MB = 1048576;
const ALL = ['noah', 'sophia', 'isabella', 'chloe', 'harper', 'lucas', 'ryan', 'maxime', 'benjamin', 'olivia', 'alexander'];
// Les huit profils qui ont un parcours public dans le catalogue de services (les trois autres : aucun).
const PUBLIC8 = [['noah', 'competitors'], ['sophia', 'competitors'], ['isabella', 'competitors'], ['chloe', 'workeda'], ['harper', 'competitors'], ['lucas', 'workeda'], ['ryan', 'workeda'], ['maxime', 'shopify-docs']];
const PAGES = { competitors: ['competitors/offer-a', 'competitors/offer-b'], workeda: ['workeda', 'workeda/seo'], 'shopify-docs': ['shopify-docs', 'shopify-docs'], shopify: ['shopify', 'shopify'] };
const take = n => PUBLIC8.slice(0, n).map(([profile, service]) => ({ profile, service }));
const CONFIGS = {
  none: { sessions: [] },
  'pooled-1': { mode: 'pooled', sessions: take(1) }, 'pooled-2': { mode: 'pooled', sessions: take(2) }, 'pooled-4': { mode: 'pooled', sessions: take(4) },
  'pooled-6': { mode: 'pooled', sessions: take(6) }, 'pooled-8': { mode: 'pooled', sessions: take(8) },
  'raw-11': { raw: 11 },
  'isolated-2': { mode: 'isolated', sessions: take(2) }, 'isolated-4': { mode: 'isolated', sessions: take(4) },
  'hybrid-8': { mode: 'hybrid', sessions: [{ profile: 'lucas', service: 'shopify' }, { profile: 'ryan', service: 'shopify' }, ...take(8).filter(item => !['lucas', 'ryan'].includes(item.profile))] }
};

const stats = values => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b), mean = sorted.reduce((a, b) => a + b, 0) / sorted.length;
  const at = q => sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * q) - 1)];
  return { n: sorted.length, mean: +mean.toFixed(1), p50: +at(.5).toFixed(1), p95: +at(.95).toFixed(1), max: +sorted.at(-1).toFixed(1) };
};
const slope = (points) => { // pente des moindres carrés, unité par minute
  if (points.length < 4) return null;
  const n = points.length, sx = points.reduce((a, p) => a + p[0], 0), sy = points.reduce((a, p) => a + p[1], 0);
  const sxy = points.reduce((a, p) => a + p[0] * p[1], 0), sxx = points.reduce((a, p) => a + p[0] * p[0], 0);
  const denominator = n * sxx - sx * sx;
  return denominator ? +(((n * sxy - sx * sy) / denominator) * 60_000).toFixed(2) : null;
};

// ---- Mesure de processus ------------------------------------------------------------------------------------------------------------------------
async function processStats(pids) {
  const ids = [...new Set(pids)].filter(Number.isSafeInteger);
  if (!ids.length) return { count: 0, wsMb: 0, privMb: 0, rssMb: 0, pssMb: 0, threads: 0 };
  if (platform() === 'win32') {
    const script = '$p = Get-Process -Id ' + ids.join(',') + ' -ErrorAction SilentlyContinue; $p | ForEach-Object { "{0},{1},{2}" -f $_.WorkingSet64, $_.PrivateMemorySize64, $_.Threads.Count }';
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 15_000, windowsHide: true });
    const rows = stdout.trim().split(/\r?\n/).filter(Boolean).map(line => line.split(',').map(Number));
    return { count: rows.length, wsMb: rows.reduce((a, r) => a + r[0], 0) / MB, privMb: rows.reduce((a, r) => a + r[1], 0) / MB, threads: rows.reduce((a, r) => a + r[2], 0) };
  }
  let rss = 0, pss = 0, threads = 0, count = 0;
  for (const pid of ids) {
    try {
      const status = await readFile('/proc/' + pid + '/status', 'utf8');
      rss += Number(/^VmRSS:\s+(\d+)/m.exec(status)?.[1] ?? 0) / 1024; threads += Number(/^Threads:\s+(\d+)/m.exec(status)?.[1] ?? 0); count++;
      const rollup = await readFile('/proc/' + pid + '/smaps_rollup', 'utf8').catch(() => '');
      pss += Number(/^Pss:\s+(\d+)/m.exec(rollup)?.[1] ?? 0) / 1024;
    } catch { /* processus terminé entre-temps */ }
  }
  return { count, rssMb: rss, pssMb: pss, threads };
}
const cgroup = async () => {
  // currentMb = « working set » comme « docker stats » (memory.current moins le cache de fichiers inactif) ; rawMb garde la valeur brute du noyau.
  try {
    const num = async (name, fallback = '0') => Number((await readFile('/sys/fs/cgroup/' + name, 'utf8').catch(() => fallback)).trim());
    const raw = await num('memory.current'); const stat = await readFile('/sys/fs/cgroup/memory.stat', 'utf8').catch(() => '');
    const field = name => Number(new RegExp('^' + name + ' (\\d+)', 'm').exec(stat)?.[1] ?? 0);
    return { currentMb: Math.max(0, raw - field('inactive_file')) / MB, rawMb: raw / MB, anonMb: field('anon') / MB, fileMb: field('file') / MB, shmemMb: field('shmem') / MB, peakMb: (await num('memory.peak')) / MB, pids: await num('pids.current'), pidsPeak: await num('pids.peak') };
  } catch { return null; }
};
async function browserProcs(browser) {
  const cdp = await browser.newBrowserCDPSession();
  try {
    const { processInfo } = await cdp.send('SystemInfo.getProcessInfo');
    return { pids: processInfo.map(info => info.id), cpu: processInfo.reduce((a, info) => a + info.cpuTime, 0), types: processInfo.reduce((m, info) => (m[info.type] = (m[info.type] ?? 0) + 1, m), {}) };
  } finally { await cdp.detach().catch(() => {}); }
}

// ---- Charge identique pour toutes les configurations ---------------------------------------------------------------------------------------------
const origin = 'https://archipel.test/simulation/';
async function serveFixtures(context) {
  await context.routeWebSocket('**/*', socket => socket.close());
  await context.route('**/*', route => {
    const url = new URL(route.request().url()), fixture = browserFixtures[url.pathname];
    if (url.origin !== 'https://archipel.test' || !fixture) return route.abort('blockedbyclient');
    return route.fulfill({ status: fixture.status ?? 200, contentType: 'text/html; charset=utf-8', body: fixture.body ?? fixture });
  });
}

async function measure({ sample, label, startedAt }) { const value = await sample(); return { label, t: Math.round((performance.now() - startedAt) / 1000), ...value }; }

async function runConfig(name) {
  const cfg = CONFIGS[name];
  if (!cfg) throw new Error('Configuration inconnue : ' + name);
  const nodeBaseMb = process.memoryUsage().rss / MB;
  const result = { name, platform: platform(), channel: channel ?? 'chromium (Playwright)', cpus: cpus().length, totalMemMb: Math.round(totalmem() / MB), freeMemAtStartMb: Math.round(freemem() / MB),
    seconds, thinkMs: think, watch, nodeBaseMb: +nodeBaseMb.toFixed(1), failures: [], startup: [], marginal: [], samples: [], actionMs: [], frameMs: [], frameBytes: [], jsonBytes: [] };
  if (name === 'none') {
    // Archipel réel sans navigateur : Studio fictif en mémoire + application HTTP + orchestrateur, au repos.
    const { createStudio } = await import('../src/studio.js');
    const { createApp } = await import('../src/app.js');
    const { loadAgentFiles } = await import('../src/agent-files.js');
    const { fileURLToPath } = await import('node:url');
    const { profiles } = loadAgentFiles(fileURLToPath(new URL('../.claude/agents', import.meta.url)));
    const studio = createStudio(':memory:', { scenario: 'fictive' });
    studio.syncAgentFiles(profiles);
    const app = createApp({ studio, publicDir: fileURLToPath(new URL('../public', import.meta.url)), agentFiles: { profiles }, detect: () => true });
    await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
    await delay(3000);
    const nodeMb = +(process.memoryUsage().rss / MB).toFixed(1);
    result.samples.push({ t: 0, nodeMb, totalMb: nodeMb, procs: 0, threads: 0, availableMb: Math.round(freemem() / MB) });
    result.peak = { nodeMb, totalMb: nodeMb, minAvailableMb: result.samples[0].availableMb };
    await new Promise(resolve => app.close(resolve)); studio.close();
    return result;
  }

  // Adaptateurs : moteur réel ou Chromium brut.
  let engine = null, rawBrowser = null, handles = [];
  const startedAt = performance.now();
  if (cfg.raw) {
    const t0 = performance.now();
    rawBrowser = (await launchSandbox(channel)).browser;
    result.startup.push({ what: 'chromium', ms: Math.round(performance.now() - t0) });
    for (let i = 0; i < cfg.raw; i++) {
      const t = performance.now(), context = await rawBrowser.newContext({ viewport: { width: 1280, height: 720 }, serviceWorkers: 'block', acceptDownloads: false });
      await serveFixtures(context);
      const page = await context.newPage();
      await page.goto(origin + 'competitors/offer-a', { waitUntil: 'domcontentloaded' });
      handles.push({ profile: 'raw' + i, pages: PAGES.competitors, page, context });
      result.startup.push({ what: 'context ' + (i + 1), ms: Math.round(performance.now() - t) });
      if ([0, 1, 3, 5, 7, 10].includes(i)) { await delay(800); result.marginal.push({ sessions: i + 1, ...(await snapshot()) }); }
    }
  } else {
    engine = createBrowserManager({ profiles: ALL, browserChannel: channel, idleMs: 3_600_000, lifetimeMs: 7_200_000, queueMs: 600_000,
      pool: { mode: cfg.mode, hardMaxSessions: 16, maxSessions: 16, maxContexts: 16, maxIsolated: 4, memoryBudgetMb: 16384, reserveMb: 256, hostIdleMs: 0, evictAfterMs: 1_800_000, previewMs: 1000 } });
    for (let i = 0; i < cfg.sessions.length; i++) {
      const { profile, service } = cfg.sessions[i], t = performance.now();
      const ticket = engine.request({ profile, workflow: service });
      for (;;) { const state = (await engine.command({ action: 'status', id: ticket.id })).state; if (state === 'active') break; if (!['queued', 'starting'].includes(state)) throw new Error('démarrage : ' + state); await delay(20); }
      const [tab] = await engine.command({ action: 'tabs', id: ticket.id });
      result.startup.push({ what: profile + ' (' + service + ', ' + engine.overview().sessions.find(s => s.id === ticket.id).mode + ')', ms: Math.round(performance.now() - t) });
      handles.push({ profile, pages: PAGES[service], id: ticket.id, tab: tab.id });
      if ([0, 1, 3, 5, 7].includes(i)) { await delay(800); result.marginal.push({ sessions: i + 1, ...(await snapshot()) }); }
    }
  }

  // Un relevé complet : processus de tous les Chromium vivants + Node + cgroup.
  async function snapshot() {
    const pids = [];
    let cpu = 0, types = {}, browsers = 0;
    if (rawBrowser) { const info = await browserProcs(rawBrowser); pids.push(...info.pids); cpu += info.cpu; types = info.types; browsers = 1; }
    else {
      for (const entry of await engine.resources()) { if (entry.error) continue; pids.push(...entry.pids); cpu += entry.cpuSeconds; browsers++; }
    }
    const proc = await processStats(pids), group = await cgroup();
    // Avec « node --expose-gc », un ramasse-miettes complet précède la lecture : heapMb = ce que Node retient vraiment (fuite) ; sans lui, rss ne montre que le tas non encore collecté.
    const collected = typeof globalThis.gc === 'function'; if (collected) globalThis.gc();
    const usage = process.memoryUsage(), nodeMb = usage.rss / MB, memoryMb = platform() === 'win32' ? proc.privMb : proc.pssMb;
    return { heapMb: +(usage.heapUsed / MB).toFixed(1), heapAfterGc: collected, browsers, procs: proc.count, threads: proc.threads, cpuSeconds: cpu, nodeCpu: process.cpuUsage(), browserWsOrRssMb: +(proc.wsMb ?? proc.rssMb).toFixed(1), browserPrivOrPssMb: +memoryMb.toFixed(1), nodeMb: +nodeMb.toFixed(1), totalMb: +(nodeMb + memoryMb).toFixed(1), containerMb: group ? +group.currentMb.toFixed(1) : null, containerRawMb: group ? +group.rawMb.toFixed(1) : null, containerAnonMb: group ? +group.anonMb.toFixed(1) : null, containerShmemMb: group ? +group.shmemMb.toFixed(1) : null, containerPeakMb: group ? +group.peakMb.toFixed(1) : null, containerPids: group?.pids ?? null, containerPidsPeak: group?.pidsPeak ?? null, availableMb: Math.round(freemem() / MB), types };
  }

  // Charge : chaque session agit en parallèle toutes les « think » ms (navigation + observation) ; l'aperçu est demandé selon « watch ».
  const stopAt = performance.now() + seconds * 1000;
  let previous = await snapshot(), previousAt = performance.now();
  const act = async (handle, tick, watched) => {
    const page = handle.pages[tick % 2];
    try {
      if (engine) {
        let t = performance.now();
        await engine.command({ action: 'navigate', id: handle.id, tab: handle.tab, url: origin + page });
        await engine.command({ action: 'observe', id: handle.id, tab: handle.tab, section: 'overview' });
        result.actionMs.push(performance.now() - t);
        if (watched) { t = performance.now(); const shot = await engine.command({ action: 'screenshot', id: handle.id, tab: handle.tab }); result.frameMs.push(performance.now() - t); const bytes = Buffer.from(shot.base64, 'base64').length; result.frameBytes.push(bytes); result.jsonBytes.push(Buffer.byteLength(JSON.stringify(shot))); }
      } else {
        let t = performance.now();
        await handle.page.goto(origin + page, { waitUntil: 'domcontentloaded' });
        await handle.page.evaluate(() => document.body.innerText.length);
        result.actionMs.push(performance.now() - t);
        if (watched) { t = performance.now(); const image = await handle.page.screenshot({ type: 'jpeg', quality: 65 }); result.frameMs.push(performance.now() - t); result.frameBytes.push(image.length); result.jsonBytes.push(Buffer.byteLength(JSON.stringify({ mime: 'image/jpeg', base64: image.toString('base64') }))); }
      }
    } catch (error) { result.failures.push(handle.profile + ' : ' + String(error.message).slice(0, 120)); }
  };
  let tick = 0, nextSample = performance.now();
  while (performance.now() < stopAt) {
    const began = performance.now();
    await Promise.all(handles.map((handle, i) => act(handle, tick, watch === 'all' || (watch === 'one' && i === 0))));
    tick++;
    if (performance.now() >= nextSample) {
      const now = await snapshot(), dt = (performance.now() - previousAt) / 1000;
      const browserCores = Math.max(0, now.cpuSeconds - previous.cpuSeconds) / dt, node = process.cpuUsage(previous.nodeCpu);
      result.samples.push({ ...now, t: Math.round((performance.now() - startedAt) / 1000), cpuCores: +(browserCores + (node.user + node.system) / 1e6 / dt).toFixed(3) });
      previous = now; previousAt = performance.now(); nextSample = performance.now() + Math.max(3000, seconds * 40);
    }
    await delay(Math.max(0, think - (performance.now() - began)));
  }
  const last = await snapshot();
  result.samples.push({ ...last, t: Math.round((performance.now() - startedAt) / 1000), cpuCores: null });
  result.peak = { totalMb: Math.max(...result.samples.map(s => s.totalMb)), nodeMb: Math.max(...result.samples.map(s => s.nodeMb)), containerMb: Math.max(0, ...result.samples.map(s => s.containerMb ?? 0)) || null, procs: Math.max(...result.samples.map(s => s.procs)), threads: Math.max(...result.samples.map(s => s.threads)), cpuCores: Math.max(0, ...result.samples.map(s => s.cpuCores ?? 0)), minAvailableMb: Math.min(...result.samples.map(s => s.availableMb)) };
  result.mean = { totalMb: +(result.samples.reduce((a, s) => a + s.totalMb, 0) / result.samples.length).toFixed(1), cpuCores: +(result.samples.filter(s => s.cpuCores != null).reduce((a, s) => a + s.cpuCores, 0) / Math.max(1, result.samples.filter(s => s.cpuCores != null).length)).toFixed(3) };
  const warm = result.samples.filter(s => s.t > 60);
  result.growth = { totalMbPerMin: slope(warm.map(s => [s.t * 1000, s.totalMb])), nodeMbPerMin: slope(warm.map(s => [s.t * 1000, s.nodeMb])), samplesUsed: warm.length };
  result.actionMs = stats(result.actionMs); result.frameMs = stats(result.frameMs); result.frameBytes = stats(result.frameBytes); result.jsonBytes = stats(result.jsonBytes);
  result.frameOverheadPct = result.frameBytes && result.jsonBytes ? +(((result.jsonBytes.mean / result.frameBytes.mean) - 1) * 100).toFixed(1) : null;

  // Libération : fermer tout sauf une session, mesurer ; puis tout fermer, mesurer le temps et la mémoire restante.
  const beforeClose = last;
  let release = {};
  if (handles.length > 1) {
    const t = performance.now();
    if (engine) await Promise.all(handles.slice(1).map(handle => engine.command({ action: 'stop', id: handle.id })));
    else await Promise.all(handles.slice(1).map(handle => handle.context.close()));
    release.closeAllButOneMs = Math.round(performance.now() - t);
    await delay(3000);
    const partial = await snapshot();
    release.afterAllButOne = { totalMb: partial.totalMb, browserMb: partial.browserPrivOrPssMb, procs: partial.procs, freedPct: +((1 - partial.browserPrivOrPssMb / beforeClose.browserPrivOrPssMb) * 100).toFixed(1) };
  }
  const tClose = performance.now();
  if (engine) { await engine.close(); } else { await rawBrowser.close(); }
  release.closeAllMs = Math.round(performance.now() - tClose);
  await delay(2500);
  const after = await processStats(handles.length ? (last.types ? [] : []) : []);
  release.nodeMbAfter = +(process.memoryUsage().rss / MB).toFixed(1);
  release.nodeMbBefore = beforeClose.nodeMb;
  if (typeof globalThis.gc === 'function') { globalThis.gc(); release.heapMbBefore = beforeClose.heapMb; release.heapMbAfter = +(process.memoryUsage().heapUsed / MB).toFixed(1); } // le tas retenu par le client Playwright doit retomber à la fermeture
  release.containerMbAfter = (await cgroup())?.currentMb?.toFixed(1) ?? null;
  result.release = release;
  void after;
  return result;
}

// Panne : tuer le Chromium partagé (ou un des Chromium isolés) pendant l'activité. Mesure le délai de détection et de reprise.
async function crashTest(mode) {
  const out = { mode, platform: platform() };
  const launched = [];
  const launcher = async ch => { const server = await launchSandbox(ch); launched.push(server.browser); return server; };
  const engine = createBrowserManager({ profiles: ALL, browserChannel: channel, launcher, pool: { mode, hardMaxSessions: 16, maxSessions: 16, maxContexts: 8, maxIsolated: 4, memoryBudgetMb: 16384, reserveMb: 256, hostIdleMs: 0 } });
  const ids = [];
  try {
    for (const { profile, service } of take(3)) {
      const ticket = engine.request({ profile, workflow: service }); ids.push(ticket.id);
      for (;;) { const state = (await engine.command({ action: 'status', id: ticket.id })).state; if (state === 'active') break; await delay(20); }
    }
    const before = engine.overview().sessions.length, t0 = performance.now();
    const cdp = await launched[0].newBrowserCDPSession();
    await cdp.send('Browser.crash').catch(() => {});
    while (engine.overview().sessions.length === before && performance.now() - t0 < 20_000) await delay(20);
    out.detectMs = Math.round(performance.now() - t0);
    await delay(300);
    out.sessionsAfterCrash = engine.overview().sessions.length;
    out.sessionsLost = before - out.sessionsAfterCrash;
    const t1 = performance.now();
    const ticket = engine.request({ profile: 'noah', workflow: 'competitors' });
    for (;;) { const state = (await engine.command({ action: 'status', id: ticket.id }).catch(() => ({ state: 'gone' }))).state; if (state === 'active') break; if (performance.now() - t1 > 20_000) { out.recovered = false; break; } await delay(20); }
    out.recovered = out.recovered !== false; out.recoveryMs = Math.round(performance.now() - t1);
  } finally { await engine.close().catch(() => {}); }
  return out;
}

if (args.crash) { const crashed = JSON.stringify(await crashTest(args.crash === true ? 'pooled' : args.crash), null, 2); await new Promise(resolve => process.stdout.write(crashed + '\n', resolve)); process.exit(0); }

if (args.all) {
  const skip = String(args.skip ?? '').split(',').filter(Boolean); // ex. --skip=none dans le conteneur (Studio n’y est pas copié)
  const order = ['none', 'pooled-1', 'pooled-2', 'pooled-4', 'pooled-6', 'pooled-8', 'raw-11', 'isolated-2', 'isolated-4', 'hybrid-8'].filter(name => !skip.includes(name));
  const results = [];
  let stopped = null;
  const budgetMb = Math.round(freemem() / MB * 0.6);
  for (const name of order) {
    if (stopped) { results.push({ name, skipped: stopped }); continue; }
    process.stderr.write('→ ' + name + '\n');
    const child = spawn(process.execPath, [process.argv[1], '--config=' + name, '--seconds=' + seconds, '--think=' + think, '--watch=' + watch], { stdio: ['ignore', 'pipe', 'inherit'], env: process.env });
    let text = ''; child.stdout.on('data', chunk => { text += chunk; });
    await new Promise(resolve => child.on('close', resolve));
    try { const item = JSON.parse(text); results.push(item);
      if (item.failures?.length > 10) stopped = 'arrêt après ' + name + ' : trop d’échecs d’actions';
      if (item.peak?.totalMb > budgetMb) stopped = 'arrêt après ' + name + ' : ' + Math.round(item.peak.totalMb) + ' Mo > 60 % de la mémoire libre au départ';
      if (item.peak?.minAvailableMb < 800) stopped = 'arrêt après ' + name + ' : mémoire disponible sous 800 Mo';
    } catch { results.push({ name, error: 'sortie illisible', text: text.slice(0, 300) }); stopped = 'arrêt : ' + name + ' a échoué'; }
  }
  const body = JSON.stringify({ when: new Date().toISOString(), results }, null, 2);
  if (args.out) await writeFile(args.out, body); else await new Promise(resolve => process.stdout.write(body + '\n', resolve)); // process.exit() tronque un tube : on attend le vidage
  process.exit(0);
}

const single = await runConfig(args.config ?? 'pooled-2');
const body = JSON.stringify(single, null, 2);
if (args.out) await writeFile(args.out, body); else await new Promise(resolve => process.stdout.write(body + '\n', resolve));
process.exit(0);
