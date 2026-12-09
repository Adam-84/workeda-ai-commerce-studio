// Recette reproductible. Toutes les URLs sont interceptées par le Browser Engine.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { hashPassword } from '../src/cloud-auth.js';
import { createApp } from '../src/app.js';
import { createBrowserManager } from '../src/browser-engine.js';
import { createBrowserAccounts } from '../src/browser-accounts.js';
import { loadAgentFiles } from '../src/agent-files.js';
import { createOrchestrator } from '../src/comm-run.js';
import { aesProtector } from '../src/secret-store.js';
import { createStudio } from '../src/studio.js';

const stages = [
  ['sophia', 'Recherche de tendance', 'competitors', 'competitors/trends'],
  ['noah', 'Prix des concurrents', 'competitors', 'competitors'],
  ['lucas', 'Audit SEO de la fiche', 'workeda', 'workeda/seo'],
  ['chloe', 'Parcours client', 'workeda', 'workeda'],
  ['ryan', 'Audit technique', 'shopify', 'shopify'],
  ['harper', 'Contrôle des sources', 'competitors', 'competitors'],
  ['alexander', 'Synthèse de la mission', null, null]
];
const origin = 'https://archipel.test';
const plan = stages.map(([agent, task, service, path]) => ({ agent, task, service, url: path && origin + '/simulation/' + path,
  dependsOn: agent === 'harper' ? stages.slice(0, 5).map(stage => stage[0]) : agent === 'alexander' ? ['harper'] : [] }));
function stats(samples) {
  const ordered = [...samples].sort((a, b) => a - b);
  const mean = ordered.reduce((a, b) => a + b, 0) / ordered.length;
  return { n: ordered.length, mean, max: ordered.at(-1), p95: ordered[Math.ceil(ordered.length * .95) - 1] };
}

async function validate(duration) {
  const channel = process.env.ARCHIPEL_BROWSER_CHANNEL;
  const { profiles } = loadAgentFiles(fileURLToPath(new URL('../.claude/agents', import.meta.url)));
  const slugs = profiles.map(item => item.slug);
  const studio = createStudio(':memory:', { scenario: 'fictive' });
  studio.syncAgentFiles(profiles);
  const accounts = createBrowserAccounts({
    filename: ':memory:', profiles: slugs,
    ownerKey: 'clef-locale-fictive-validation-navigateur',
    protector: aesProtector('clef-AES-fictive-validation-navigateur')
  });
  const createEngine = options => createBrowserManager({ profiles: slugs, browserChannel: channel, ...options });
  const manager = createEngine({ idleMs: 120_000 });
  const password = 'Mot-de-passe-de-validation-archipel';
  const app = createApp({ studio, browserManager: manager, browserAuth: { passwordHash: await hashPassword(password) }, agentFiles: { profiles },
    publicDir: fileURLToPath(new URL('../public', import.meta.url)) });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  const root = 'http://127.0.0.1:' + app.address().port;
  const login = await fetch(root + '/api/browser/auth/login', { method: 'POST', headers: { origin: root, 'content-type': 'application/json' }, body: JSON.stringify({ password }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const wire = { requests: 0, requestBytes: 0, responseBytes: 0, frameJpegBytes: 0, frameJsonBytes: 0 };
  const ai = { realCalls: 0, billedTokens: 0, cost: 0, simulatedRuns: 0, inputBytes: 0, outputBytes: 0 };
  const startups = [];
  const facts = new Map();
  let activePeak = 0;
  let queued = 0;

  async function http(path, input) {
    const body = JSON.stringify(input);
    const response = await fetch(root + path, { method: 'POST', headers: { 'content-type': 'application/json', origin: root, cookie }, body });
    const text = await response.text();
    wire.requests++;
    wire.requestBytes += Buffer.byteLength(body);
    wire.responseBytes += Buffer.byteLength(text);
    assert.ok(response.ok, text);
    const result = JSON.parse(text);
    if (result.base64) {
      wire.frameJpegBytes += Buffer.from(result.base64, 'base64').length;
      wire.frameJsonBytes += Buffer.byteLength(text);
    }
    return result;
  }

  async function waitFor(engine, id, desired) {
    for (let attempt = 0; attempt < 1200; attempt++) {
      const current = (await engine.command({ id, action: 'status' })).state;
      if (current === desired) return;
      assert.ok(!['launch_failed','expired','queue_expired','disconnected'].includes(current), current);
      await delay(50);
    }
    assert.fail('État attendu : ' + desired);
  }

  async function start(engine, profile, workflow) {
    const started = performance.now();
    const ticket = engine.request(workflow ? { profile, workflow } : { profile });
    if (ticket.state === 'queued') queued++;
    await waitFor(engine, ticket.id, 'active');
    startups.push({ profile, queued: ticket.state === 'queued', ms: performance.now() - started });
    activePeak = Math.max(activePeak, engine.overview().sessions.filter(s => s.state === 'active').length);
    const ask = (action, data) => engine.command({ action, id: ticket.id, ...data });
    const [page] = await ask('tabs');
    return { id: ticket.id, tab: page.id, ask, view: (action, data) => ask(action, { tab: page.id, ...data }) };
  }

  function proof(slug, url, finding, limit) {
    return { slug, url, finding, limit, consulted: new Date().toISOString() };
  }

  async function collect(stage) {
    const live = await start(manager, stage.agent, stage.service);
    try {
      if ((await live.ask('tabs'))[0].url !== stage.url) await live.view('navigate', { url: stage.url });
      const result = await live.view('inspect');
      if (stage.agent === 'sophia') {
        assert.match(result.dom, /Octobre\s+50\s+Novembre\s+75/);
        return proof(stage.agent, stage.url, 'Indice 50 → 75 (+50 %)', 'Indice relatif fictif. Aucun volume de ventes.');
      }
      if (stage.agent === 'noah' || stage.agent === 'harper') {
        assert.match(result.dom, /A\s+30 €\s+5 €\s+B\s+34 €\s+Incluse/);
        return proof(stage.agent, stage.url, 'A 35 € livré, B 34 € livré', 'Même variante et même marché dans la fixture.');
      }
      if (stage.agent === 'lucas') {
        assert.equal(result.metadata.title, 'Lampe Halo · Workeda fictif');
        assert.equal(result.metadata.description, 'Lampe Halo, variante Argile.');
        assert.deepEqual(result.metadata.headings, ['Lampe Halo · Workeda fictif']);
        return proof(stage.agent, stage.url, 'Titre, description et H1 observés', 'Indexation et signaux hors projection non vérifiés.');
      }
      if (stage.agent === 'chloe') {
        await live.view('click', { target: 'preview-cart' });
        assert.match((await live.view('inspect')).dom, /total 34,00 €/);
        return proof(stage.agent, stage.url, 'Panier fictif : 34,00 € livré', 'Arrêt avant le paiement. Aucun effet de conversion mesuré.');
      }
      assert.equal(stage.agent, 'ryan');
      const embedded = await live.view('inspect', { frame: result.frames[0].id });
      assert.match(embedded.dom, /12 unités/);
      const failure = await live.view('navigate', { url: stage.url + '/session-expired' });
      assert.equal(failure.status, 401);
      assert.equal(failure.ok, false);
      return proof(stage.agent, failure.url, 'Iframe : 12 unités ; session expirée HTTP 401', 'Origine fictive identique. Aucun diagnostic sur Shopify réel.');
    } finally { await live.ask('stop'); }
  }

  function response(input, output) {
    ai.inputBytes += Buffer.byteLength(input.system) + Buffer.byteLength(input.prompt);
    const text = JSON.stringify(output);
    ai.outputBytes += Buffer.byteLength(text);
    return text;
  }

  async function collaboration() {
    const ids = new Map(studio.listAgentFiles().map(item => [item.slug, item.agentId]));
    const names = new Map(profiles.map(item => [item.displayName, item.slug]));
    const tasks = new Map();
    const comm = studio.comm;
    const orch = createOrchestrator({ studio, profiles: () => profiles, runner: async input => {
      ai.simulatedRuns++;
      assert.deepEqual(input.tools, []);
      const agent = names.get(/^Tu es ([^,]+),/.exec(input.system)?.[1]);
      const stage = plan.find(item => item.agent === agent);
      assert.ok(stage);
      if (agent === 'alexander') {
        if (!input.prompt.includes('Vérification simulée des cinq preuves')) {
          assert.match(input.prompt, /Préparer la mission fictive/);
          return response(input, { status: 'done', report: 'Organisation fictive des cinq analyses et du contrôle Harper.' });
        }
        const findings = plan.slice(0, 5).map(item => facts.get(item.agent).finding).join(' | ');
        return response(input, { status: 'done', report: 'Synthèse fictive : ' + findings + '. Limites et sources dans le contrôle de Harper.' });
      }
      if (agent === 'harper') {
        for (const [slug] of stages.slice(0, 5)) {
          const item = facts.get(slug);
          assert.ok(item?.url.startsWith(origin + '/simulation/'));
          assert.ok(item.consulted && item.limit);
          assert.ok(input.prompt.includes(item.finding), 'Harper reçoit la preuve de ' + slug);
        }
      }
      const item = await collect(stage);
      facts.set(agent, item);
      if (agent === 'harper') assert.equal(item.finding, facts.get('noah').finding);
      const report = (agent === 'harper' ? 'Vérification simulée des cinq preuves. Prix recoupé : ' : '') +
        [item.finding, item.limit, item.url, item.consulted].join(' · ');
      return response(input, { status: 'done', report,
        sources: [{ label: 'Fixture Archipel', url: item.url, date: item.consulted.slice(0, 10), note: item.limit }] });
    } });
    try {
      const rootTask = comm.createTask({ assigneeId: ids.get('alexander'), title: 'Plan de validation fictive',
        instruction: 'Préparer la mission fictive', requiresSources: false, requiresApproval: false }).task;
      orch.pump();
      await orch.idle();
      assert.equal(comm.task(rootTask.id).state, 'done');
      const parentRun = comm.resultOf(rootTask.id).runId;
      for (const stage of plan) {
        const input = {
          assigneeId: ids.get(stage.agent), title: stage.task, instruction: 'Simulation Browser System : ' + stage.task,
          parentTaskId: rootTask.id,
          dependsOn: stage.dependsOn.map(agent => tasks.get(agent).id),
          allowWeb: false, requiresSources: stage.agent !== 'alexander', requiresApproval: false,
          ...(stage.agent === 'alexander' ? { kind: 'consolidation' } : {})
        };
        const actor = stage.agent === 'alexander' ? { type: 'agent', agentId: ids.get('alexander'), runId: parentRun } : undefined;
        tasks.set(stage.agent, { id: comm.createTask(input, actor).task.id, input });
      }
      for (const group of [plan.slice(0, 5), [plan[5]], [plan[6]]]) {
        orch.pump();
        await orch.idle();
        for (const stage of group) {
          const id = tasks.get(stage.agent).id;
          if (stage.agent !== 'alexander') {
            assert.equal(comm.task(id).state, 'review', comm.task(id).stateNote);
            assert.equal(comm.resultOf(id).sources[0].checked, false);
            assert.ok(facts.has(stage.agent));
            // Le banc joue ici le propriétaire après avoir contrôlé les preuves des fixtures.
            comm.verifyTask(id, 'Recette déterministe sur preuve fictive, sans consultation externe.');
          } else {
            assert.equal(comm.task(id).state, 'done', comm.task(id).stateNote);
            assert.equal(comm.resultOf(id).level, 'derived');
          }
        }
      }
      const repeated = comm.createTask(tasks.get('noah').input);
      assert.equal(repeated.reused, 'result');
      assert.equal(ai.simulatedRuns, 8);
      assert.ok(comm.check().ok);
      return { tasks: [...tasks].map(([agent, value]) => ({ agent, state: comm.task(value.id).state })),
        evidence: plan.map(stage => facts.get(stage.agent)).filter(Boolean),
        synthesis: comm.resultOf(tasks.get('alexander').id).body, commCacheHits: 1 };
    } finally { orch.stop(); }
  }

  async function steady(views, seconds) {
    const began = performance.now();
    let nodeAt = began, nodeCpu = process.cpuUsage();
    const rss = [], cpu = [], frameMs = [];
    let last = [];
    for (const view of views) await view.ask('metrics');
    while (performance.now() - began < seconds * 1000) {
      const frameStart = performance.now();
      if (views.length) {
        for (const view of views) {
          const at = performance.now();
          await http('/api/browser/command', { id: view.id, tab: view.tab, action: 'screenshot' });
          frameMs.push(performance.now() - at);
        }
      }
      if (!last.length || frameMs.length % Math.max(1, views.length * 5) === 0) {
        last = [];
        for (const view of views) last.push(await view.ask('metrics'));
        const delta = process.cpuUsage(nodeCpu);
        const now = performance.now();
        nodeCpu = process.cpuUsage();
        const nodeCores = (delta.user + delta.system) / ((now - nodeAt) * 1000);
        if (now - nodeAt >= 500) cpu.push(nodeCores + last.reduce((sum, item) => sum + (item.cpuCores ?? 0), 0));
        nodeAt = now;
        // Cette somme suppose un Chromium PAR session. Dans un Chromium partagé, chaque session renverrait le total de l'hôte : le chiffre serait multiplié.
        // Les mesures du mode mutualisé passent par tools/browser-bench.mjs (engine.resources()), qui compte l'hôte une seule fois.
        assert.ok(last.every(item => item.rssBytes > 0 && !item.shared), 'mesure par session invalide en mode mutualisé');
        rss.push(process.memoryUsage.rss() + last.reduce((sum, item) => sum + item.rssBytes, 0));
      }
      await delay(Math.max(0, 1000 - (performance.now() - frameStart)));
    }
    return { browsers: views.length, seconds: (performance.now() - began) / 1000,
      rssBytes: stats(rss), cpuCores: stats(cpu), requestToJpegMs: frameMs.length ? stats(frameMs) : null };
  }

  async function display(view) {
    const viewer = await chromium.launch({ channel, chromiumSandbox: true });
    try {
      const context = await viewer.newContext({ viewport: { width: 1400, height: 900 }, serviceWorkers: 'block' });
      const [name, value] = cookie.split('=');
      await context.addCookies([{ name, value, url: root, httpOnly: true, sameSite: 'Strict' }]);
      await context.route('**/*', route => new URL(route.request().url()).origin === root ? route.continue() : route.abort());
      const page = await context.newPage();
      await page.goto(root);
      await page.getByRole('button', { name: 'Navigateurs', exact: true }).click();
      await page.locator('.browser-roster button').filter({ hasText: 'Chloe' }).click();
      const image = page.getByRole('img', { name: 'Aperçu du navigateur' });
      await image.waitFor();
      const ms = [];
      for (let index = 0; index < 5; index++) {
        const prior = await image.getAttribute('src');
        const at = performance.now();
        const edit = async () => index % 2 === 0
          ? view.view('click', { target: 'preview-cart' })
          : view.view('navigate', { url: origin + '/simulation/workeda' });
        try { await edit(); } catch (problem) {
          if (problem.status !== 409) throw problem;
          await delay(100);
          await edit();
        }
        await page.waitForFunction(previous => {
          const element = document.querySelector('.browser-stage img');
          return element && !element.hidden && element.complete && element.naturalWidth && element.getAttribute('src') !== previous;
        }, prior);
        ms.push(performance.now() - at);
      }
      return stats(ms);
    } finally { await viewer.close(); }
  }

  async function recovery() {
    let loads = 0, restored = 0, saved = 0;
    const profileStore = {
      load(agent) { loads++; const item = accounts.navigation.load(agent); if (item) restored++; return item; },
      save(agent, item) { saved++; accounts.navigation.save(agent, item); }
    };
    let engine = createEngine({ idleMs: 1600, profileStore });
    try {
      const first = await start(engine, 'lucas');
      await first.view('navigate', { url: origin + '/' });
      await first.view('click', { target: 'save' });
      const at = performance.now();
      await waitFor(engine, first.id, 'idle');
      const idleReleaseMs = performance.now() - at;
      await engine.close();
      engine = createEngine({ profileStore });
      await assert.rejects(engine.command({ action: 'status', id: first.id }), { status: 404 });
      assert.equal(engine.overview().sessions.length, 0);
      const next = await start(engine, 'lucas');
      await next.view('navigate', { url: origin + '/' });
      assert.match((await next.view('inspect')).dom, /fixture=1/);
      const a = await start(engine, 'harper', 'competitors');
      const queuedTicket = engine.request({ profile: 'noah', workflow: 'competitors' });
      assert.equal(queuedTicket.state, 'queued');
      queued++;
      const stopAt = performance.now();
      await next.ask('stop');
      const stopMs = performance.now() - stopAt;
      await waitFor(engine, queuedTicket.id, 'active');
      const promotionMs = performance.now() - stopAt;
      await assert.rejects(next.view('inspect'), { status: 404 });
      assert.equal((await a.ask('status')).state, 'active');
      await engine.close();
      assert.equal(engine.overview().sessions.length, 0);
      return { loads, restored, saved, idleReleaseMs, stopMs, promotionMs, oldTicketRejected: true, replayed: 0 };
    } finally { await engine.close(); }
  }

  try {
    const scenario = await collaboration();
    const zero = await steady([], 8);
    const one = await start(manager, 'chloe', 'workeda');
    const single = await steady([one], 10);
    const two = await start(manager, 'ryan', 'shopify');
    const latency = await display(one);
    // Keep both leases active during the endurance run without injecting any data.
    const endurance = [];
    let left = duration;
    while (left > 0) {
      const slice = Math.min(left, 60);
      await one.view('scroll', { delta: 0 });
      await two.view('scroll', { delta: 0 });
      endurance.push(await steady([one, two], slice));
      left -= slice;
    }
    await one.ask('stop');
    await two.ask('stop');
    const lifecycle = await recovery();
    assert.ok(queued > 0);
    assert.equal(activePeak, 2);
    return { scenario, loads: { zero, single, endurance, displayMs: latency }, wire, ai, lifecycle,
      scheduler: { activePeak, queued, startups }, cache: { httpEnabled: false, retainedPreferences: lifecycle.restored, commsReuse: scenario.commCacheHits } };
  } finally {
    await manager.close();
    await new Promise(resolve => app.close(resolve));
    accounts.close();
    studio.close();
  }
}

if (process.argv.includes('--plan')) console.log(JSON.stringify(plan, null, 2));
else {
  const duration = Number(process.argv.find(arg => arg.startsWith('--seconds='))?.split('=')[1] ?? 120);
  if (!Number.isInteger(duration) || duration < 10 || duration > 600) throw new Error('Choisir 10 à 600 secondes.');
  console.log(JSON.stringify(await validate(duration), null, 2));
}
