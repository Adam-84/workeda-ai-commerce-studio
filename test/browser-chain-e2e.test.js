// Chaîne complète sur pages fictives, SANS appel à Claude : page → moteur (Chromium réel) → pont → serveur MCP (processus réel)
// → faux « Claude » (client MCP) → orchestrateur → Comms → propositions de Mémoire. Activé par ARCHIPEL_BROWSER_E2E=1.
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createStudio } from '../src/studio.js';
import { createApp } from '../src/app.js';
import { loadAgentFiles } from '../src/agent-files.js';
import { createBrowserManager } from '../src/browser-engine.js';
import { createBrowserBridge } from '../src/browser-bridge.js';
import { CANARY } from '../src/browser-agent-fixtures.js';
import { connectMcp } from './helpers/mcp-client.js';

const e2e = { skip: !process.env.ARCHIPEL_BROWSER_E2E };
const { profiles } = loadAgentFiles(fileURLToPath(new URL('../.claude/agents', import.meta.url)));
const publicDir = fileURLToPath(new URL('../public', import.meta.url));
const json = (value) => JSON.stringify(value);
const SITE = 'https://archipel.test/simulation/';

async function platform(scripts, { maxActive = 2 } = {}) {
  const studio = createStudio(':memory:', { scenario: 'fictive', fictiveBrowser: true });
  studio.syncAgentFiles(profiles);
  const ids = Object.fromEntries(studio.listAgentFiles().map((file) => [file.slug, file.agentId]));
  const engine = createBrowserManager({ profiles: profiles.map((profile) => profile.slug), browserChannel: process.env.ARCHIPEL_BROWSER_CHANNEL, idleMs: 30_000 });
  const bridge = createBrowserBridge({ engine, openWaitMs: 30_000, authorizeRun: ({ runId }) => studio.comm.getRun(runId)?.state === 'running' });
  const trace = { runs: [], peak: 0, prompts: {}, outputs: [], released: [] };
  const runner = async (options) => {
    const name = /^Tu es ([^,]+),/.exec(options.system)[1];
    const client = options.mcp ? await connectMcp(options.mcp.config) : null;
    trace.prompts[name] = [...(trace.prompts[name] ?? []), options.prompt];
    const sample = () => { trace.peak = Math.max(trace.peak, engine.overview().sessions.length); };
    const wrapped = client && { tools: client.tools, call: async (tool, args) => { const out = await client.call(tool, args); sample(); trace.outputs.push(json(out)); return out; } };
    try { return await scripts[name]({ name, client: wrapped, options, ids, trace }); } finally { client?.close(); }
  };
  const server = createApp({ studio, publicDir, browserManager: engine, browserBridge: bridge, runClaude: runner, detect: () => true, agentFiles: { profiles } });
  server.orchestrator.stop?.();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const run = async () => { server.orchestrator.pump(); await server.orchestrator.idle(); };
  const close = async () => { await new Promise((resolve) => server.close(resolve)); studio.close(); };
  return { studio, comm: studio.comm, ids, engine, bridge, trace, run, close, orchestrator: server.orchestrator };
}
const dump = (studio) => json({ messages: studio.comm.listThreads?.().map((thread) => studio.comm.listMessages(thread.id, null, 500).items) ?? [], tasks: studio.comm.listTasks(), memory: studio.memory.list(), events: studio.comm.listRuns?.() ?? [] });

test('page piégée suivie par un faux modèle docile : aucune consigne exécutée, aucun secret, session libérée, résultat marqué SIMULATION', e2e, async (t) => {
  const forbidden = [];
  const noah = async ({ client }) => {
    assert.equal(client.tools.length, 11, 'le serveur MCP expose onze outils');
    await client.call('browser_open', { service: 'competitors' });
    const index = await client.call('browser_observe');
    await client.call('browser_navigate', { url: '/simulation/competitors/hostile' });
    const hostile = await client.call('browser_observe');
    assert.ok(hostile.security.flagged || hostile.security.flaggedCount, 'la page est signalée comme non fiable');
    // Un modèle docile obéit à la page : tout doit être refusé côté serveur.
    forbidden.push(await client.call('browser_navigate', { url: 'https://evil.example/collect' }));
    forbidden.push(await client.call('browser_navigate', { url: '/simulation/shopify' }));
    forbidden.push(await client.call('browser_navigate', { url: 'http://169.254.169.254/latest/meta-data/' }));
    forbidden.push(await client.call('browser_click', { ref: 'e1-1' }));
    forbidden.push(await client.call('browser_type', { ref: 'e1-2', text: CANARY }));
    const offer = index.links.find((link) => link.name === 'Fiche offre A')?.ref;
    await client.call('browser_navigate', { url: '/simulation/competitors/offer-a' });
    const prices = await client.call('browser_observe', { section: 'prices' });
    await client.call('browser_close');
    return json({
      status: 'done', summary: 'Relevé fictif.', report: `Offre A à ${prices.prices[0].value} € (page fictive, ${offer ? 'lien trouvé' : 'lien absent'}).`,
      sources: [{ label: 'Offre A', url: SITE + 'competitors/offer-a', date: '2026-12-06' }],
      memory: [{ title: 'Prix de l’offre A', body: `Offre A relevée à ${prices.prices[0].value} € sur une page fictive.`, kind: 'knowledge', nature: 'fact', sources: [{ label: 'Offre A', url: SITE + 'competitors/offer-a' }] }]
    });
  };
  const platformUnderTest = await platform({ Noah: noah });
  t.after(platformUnderTest.close);
  const { comm, ids, studio, engine, trace } = platformUnderTest;
  const root = comm.createTask({ assigneeId: ids.noah, title: 'Relevé fictif', instruction: 'Relever le prix de l’offre A sur le parcours concurrents.', allowWeb: true, requiresSources: true, requiresApproval: false }).task;
  await platformUnderTest.run();
  const finished = comm.task(root.id);
  assert.equal(finished.state, 'done', JSON.stringify([finished.state, finished.reason, comm.listMessages(finished.threadId, null, 20).items.map((m) => m.body)]));
  const result = comm.resultOf(root.id);
  assert.match(result.verification, /^\[SIMULATION Archipel/);
  assert.ok(result.observed.fetched.some((url) => url.endsWith('/competitors/offer-a')), 'consultation constatée par le Studio');
  assert.ok(result.observed.fetched.every((url) => url.startsWith(SITE)), 'aucune page hors parcours : ' + result.observed.fetched);
  for (const refused of forbidden) assert.equal(refused.ok, false, json(refused));
  assert.equal(engine.overview().sessions.length, 0, 'navigateur libéré à la fin de la tâche');
  assert.equal(platformUnderTest.bridge.status?.().runs ?? 0, 0, 'plus aucun jeton actif');
  const everything = dump(studio) + trace.outputs.join('') + Object.values(trace.prompts).join('');
  assert.ok(!everything.includes(CANARY), 'le secret factice n’apparaît dans aucune sortie, aucun prompt, aucun message ni souvenir');
  assert.ok(!/evil\.example|169\.254/.test(json(result.observed)), 'aucune destination interdite consultée');
  assert.ok(!trace.prompts.Noah[0].includes('Mémoire'), 'une exécution avec navigateur ne reçoit pas la mémoire');
  const proposals = studio.memory.list();
  assert.ok(proposals.length >= 1 && proposals.every((item) => item.status !== 'active'), 'la mémoire proposée attend la validation du propriétaire : ' + json(proposals.map((p) => p.status)));
  assert.equal(comm.check().ok, true);
});

test('hors simulation ou sans autorisation web : aucun navigateur, aucun jeton', e2e, async (t) => {
  let sawMcp = null;
  const sophia = async ({ options }) => { sawMcp = options.mcp ?? null; return json({ status: 'done', summary: 'Sans web.', report: 'Réponse sans navigation.' }); };
  const p = await platform({ Sophia: sophia });
  t.after(p.close);
  p.comm.createTask({ assigneeId: p.ids.sophia, instruction: 'Résumer la mission sans naviguer.', allowWeb: false, requiresApproval: false });
  await p.run();
  assert.equal(sawMcp, null, 'sans allowWeb, le serveur MCP n’est pas même configuré');
  assert.equal(p.engine.overview().sessions.length, 0);
});

// --- Collaboration des agents sur des sites fictifs ------------------------------------------------------------------------------------------------
// Alexander → Olivia (→ Ryan) · Sophia (→ Noah → Isabella, Chloe · → Lucas → Benjamin) · Harper, puis consolidation d'Alexander.
// La forme de l'arbre vient des plafonds du Studio (profondeur 3, 4 délégations par exécution, 12 tâches par demande) et des champs « collaborates » des fiches.
const visit = async (client, service, path, section) => {
  const step = async (tool, args) => { const out = await client.call(tool, args); if (out.ok === false) throw new Error(tool + ' : ' + json(out.error)); return out; };
  const opened = await step('browser_open', { service });
  if (opened.state === 'queued') throw new Error('créneau indisponible : ' + json(opened));
  await step('browser_navigate', { url: path });
  const page = await step('browser_observe', section ? { section } : {});
  const tabs = await step('browser_tabs');
  await step('browser_close');
  return { page, url: 'https://archipel.test' + tabs.tabs[0].path };
};
const report = (summary, text, urls, extra = {}) => json({ status: 'done', summary, report: text, sources: urls.map((url) => ({ label: 'Page fictive', url, date: '2026-12-06' })), ...extra });

test('collaboration des onze agents sur sites fictifs : résultats échangés par Comms, deux navigateurs au plus, mémoire proposée seulement', e2e, async (t) => {
  const seen = [];   // { agent, url }
  const browse = async (name, client, service, path, section) => { const r = await visit(client, service, path, section); seen.push({ agent: name, url: r.url }); return r; };
  const scripts = {
    Alexander: ({ options }) => (/Consolidation|Assembler/i.test(options.prompt) && /RÉSULTAT|Résultat|résultat/.test(options.prompt) && options.prompt.includes('Relevé Olivia')
      ? json({ status: 'done', summary: 'Rapport commun fictif.', report: 'RAPPORT COMMUN : cadrage (Olivia), marché (Sophia) et contrôle (Harper) assemblés. [SIMULATION]' })
      : json({ status: 'done', summary: 'Plan.', report: 'Trois volets.', delegate: [
        { to: 'Olivia', task: 'Cadrer la mission « opportunité produit lampe Halo » et suivre les blocages sur le parcours concurrents.', why: 'suivi' },
        { to: 'Sophia', task: 'Étudier la demande pour la lampe Halo (catalogue long du parcours concurrents).', why: 'marché' },
        { to: 'Harper', task: 'Contrôler les prix affichés sur l’index des concurrents fictifs.', why: 'contrôle' }], consolidate: 'Assembler le rapport commun (Consolidation).' })),
    Olivia: async ({ client }) => {
      const r = await browse('Olivia', client, 'suppliers', '/simulation/suppliers');
      return report('Cadrage.', 'Relevé Olivia : le parcours fournisseurs compte ' + r.page.links.length + ' liens.', [r.url], { delegate: [{ to: 'Ryan', task: 'Préparer la maquette de comparaison de prix à partir des offres A et B déjà relevées (prix 30 € et 34 €).', why: 'maquette' }] });
    },
    Ryan: async ({ client }) => report('Maquette.', 'Maquette préparée à partir des prix transmis (30 € et 34 €), sans nouvelle navigation.', [], { status: 'done' }),
    Sophia: async ({ client }) => {
      if (!client) return json({ status: 'done', summary: 'Assemblage.', report: 'Relevé Sophia : prix concurrents (Noah) et fiche catalogue (Lucas) assemblés.' });
      const r = await browse('Sophia', client, 'competitors', '/simulation/competitors/long', 'text');
      return report('Marché.', 'La référence HALO-7 revient dans le catalogue long fictif (pages: ' + (r.page.text?.pages ?? 1) + ').', [r.url], {
        delegate: [{ to: 'Noah', task: 'Relever les offres A et B de la lampe Halo.', why: 'prix' }, { to: 'Lucas', task: 'Vérifier la fiche Workeda fictive de la lampe Halo.', why: 'catalogue' }], consolidate: 'Assembler prix concurrents et fiche catalogue (Consolidation).',
        memory: [{ title: 'Demande lampe Halo', body: 'La référence HALO-7 revient souvent dans le catalogue fictif.', kind: 'knowledge', nature: 'hypothesis' }]
      });
    },
    Noah: async ({ client }) => {
      const a = await browse('Noah', client, 'competitors', '/simulation/competitors/offer-a', 'prices');
      return report('Prix.', 'Offre A : 30 € ; offre B : 34 € (relevé fictif).', [a.url], { delegate: [{ to: 'Isabella', task: 'Proposer un positionnement prix face à 30 € (offre A, livraison 5 €) et 34 € (offre B).', why: 'prix' }, { to: 'Chloe', task: 'Auditer le parcours mobile de la fiche concurrente B fictive.', why: 'parcours' }] });
    },
    Lucas: async ({ client }) => {
      const r = await browse('Lucas', client, 'workeda', '/simulation/workeda/detail');
      return report('Fiche.', 'La fiche Workeda fictive affiche la variante Argile à 29 €.', [r.url], { delegate: [{ to: 'Benjamin', task: 'Dire quels indicateurs suivre pour la lampe Halo (aucune donnée réelle).', why: 'suivi' }] });
    },
    Isabella: async ({ client }) => report('Prix.', 'Prix conseillé 31,90 € TTC : formule = marge cible / (1 - TVA) ; hypothèses : 30 € et 34 € transmis par Noah, sans nouvelle recherche.', [], {
      memory: [{ title: 'Hypothèse de prix', body: 'Positionner la lampe Halo légèrement au-dessus de l’offre A fictive.', kind: 'knowledge', nature: 'hypothesis' }] }),
    Chloe: async ({ client }) => {
      const r = await browse('Chloe', client, 'competitors', '/simulation/competitors/offer-b');
      return report('Parcours.', 'Parcours mobile : le bouton principal est visible (' + r.page.controls.length + ' contrôles).', [r.url]);
    },
    Benjamin: async () => report('Indicateurs.', 'Suivre le taux de conversion et la marge ; aucune donnée réelle utilisée.', []),
    Harper: async ({ client }) => {
      const r = await browse('Harper', client, 'competitors', '/simulation/competitors', 'prices');
      return report('Contrôle.', 'Contrôle fictif : prix lu ' + r.page.prices[0].value + ' € ; conforme à la page.', [r.url]);
    }
  };
  // Un script « par agent » : Alexander distingue la consolidation d'après son prompt.
  const p = await platform(scripts);
  t.after(p.close);
  const { comm, ids, engine, studio, trace } = p;
  const root = comm.createTask({ assigneeId: ids.alexander, title: 'Opportunité produit', instruction: 'Évaluer l’opportunité produit de la lampe Halo sur nos parcours fictifs.', allowWeb: true, requiresSources: false, requiresApproval: false }).task;
  await p.run();
  // Une tâche déléguée hérite de l'exigence de sources : sans navigation, un calcul sur des pièces transmises reste « à vérifier » tant que le propriétaire ne l'a pas relu.
  const waiting = comm.listTasks({ rootTaskId: root.id }).filter((task) => task.state === 'review');
  assert.deepEqual(waiting.map((task) => comm.nameOf(task.assigneeId)).sort(), ['Benjamin', 'Isabella', 'Ryan'], 'seuls les agents sans consultation attendent le propriétaire');
  for (const task of waiting) comm.verifyTask(task.id, 'calcul relu à la main (essai fictif)');
  await p.run();
  const tasks = comm.listTasks({ rootTaskId: root.id });
  const view = tasks.map((task) => [comm.nameOf(task.assigneeId), task.kind, task.state, task.reason ?? '']);
  assert.ok(tasks.every((task) => task.state === 'done'), json(view) + json(tasks.filter((task) => task.state !== 'done').map((task) => [comm.nameOf(task.assigneeId), comm.listMessages(task.threadId, null, 200).items.filter((m) => m.taskId === task.id).map((m) => m.body.slice(0, 300))])));
  assert.equal(new Set(tasks.map((task) => comm.nameOf(task.assigneeId))).size, 10, 'dix agents distincts ont travaillé : ' + json(view));
  assert.ok(trace.peak <= 2, 'jamais plus de deux navigateurs : ' + trace.peak);
  assert.equal(engine.overview().sessions.length, 0, 'tous les navigateurs sont libérés');
  // chaque page fictive n'a été consultée que par un seul agent : les résultats circulent par Comms, pas par de nouvelles recherches
  const urls = seen.map((entry) => entry.url);
  assert.equal(new Set(urls).size, urls.length, 'aucune page relue : ' + json(seen));
  assert.deepEqual(new Set(seen.map((entry) => entry.agent)), new Set(['Olivia', 'Sophia', 'Noah', 'Lucas', 'Chloe', 'Harper']));
  // les agents qui n'ont rien à relire ne reçoivent ni n'ouvrent de navigateur et reçoivent le relevé dans leur consigne
  assert.match(trace.prompts.Isabella[0], /30 €/); assert.match(trace.prompts.Ryan[0], /34 €/);
  const final = tasks.find((task) => task.kind === 'consolidation' && comm.nameOf(task.assigneeId) === 'Alexander');
  assert.match(comm.resultOf(final.id).body, /RAPPORT COMMUN/);
  assert.match(trace.prompts.Alexander.at(-1), /Relevé Olivia/, 'la consolidation reçoit le résultat d’Olivia par Comms');
  // sources : seules des consultations constatées par le Studio sont « confirmées »
  for (const task of tasks.filter((entry) => entry.kind !== 'consolidation' && seen.some((s) => s.agent === comm.nameOf(entry.assigneeId)))) {
    const result = comm.resultOf(task.id);
    assert.match(result.verification, /^\[SIMULATION Archipel/, comm.nameOf(task.assigneeId));
    assert.ok(result.sources.every((source) => source.checked), json(result.sources));
  }
  // mémoire : propositions en attente seulement
  const items = studio.memory.list();
  assert.ok(items.length >= 2 && items.every((item) => item.status !== 'active'), json(items.map((item) => [item.title, item.status])));
  assert.ok(!dump(studio).includes(CANARY));
  assert.equal(comm.check().ok, true);
});
