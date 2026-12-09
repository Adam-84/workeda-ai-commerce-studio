// tools/browser-collab-trial.mjs — SCÉNARIO C (phase 13.8 bis) : collaboration réelle Alexander → Noah + Isabella → consolidation → contrôle par Harper.
//   node tools/browser-collab-trial.mjs               → affiche le plan, le budget et les garde-fous ; ne lance RIEN.
//   node tools/browser-collab-trial.mjs --dry         → toute la chaîne (Comms, orchestrateur, délégations, moteur, serveur MCP réel) avec de FAUX modèles ; AUCUN appel à Claude.
//   ARCHIPEL_REAL_TRIAL=oui node tools/browser-collab-trial.mjs   → CINQ appels réels au plus (modèle économique). Autorisation écrite du propriétaire requise.
// Les pages sont fictives (`https://archipel.test/simulation/competitors/…`), la base est en mémoire, aucun réseau réel, aucun compte, aucune donnée réelle.
// Les hypothèses de coût de la mission sont FICTIVES : elles ne deviennent jamais une connaissance métier de Workeda.
import { writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createStudio } from '../src/studio.js';
import { createApp } from '../src/app.js';
import { loadAgentFiles } from '../src/agent-files.js';
import { createBrowserManager } from '../src/browser-engine.js';
import { createBrowserBridge } from '../src/browser-bridge.js';
import { startSampler, summarize, consumption } from './lib/trial-sampler.mjs';

const MODEL = process.env.ARCHIPEL_TRIAL_MODEL || 'haiku';
const MODE = process.env.ARCHIPEL_TRIAL_MODE || 'isolated';
const dry = process.argv.includes('--dry');
const real = process.env.ARCHIPEL_REAL_TRIAL === 'oui' && !dry;
const MAX_CALLS = 5, BUDGET_USD = 0.60, ROOT_USD = 0.40, DEADLINE_MS = Number(process.env.ARCHIPEL_TRIAL_DEADLINE_MS) || 420_000;
const SITE = 'https://archipel.test/simulation/';
// Hypothèses fictives : prix plancher TTC attendu = 23,99 € (marge nette 25 % du HT ; HT = TTC/1,2 ; frais de paiement 2,9 % du TTC + 0,30 € ; port 3,00 € HT ; achat 11,00 € HT).
const FLOOR = (14.30) / (1 - 0.029 * 1.2 - 0.25) * 1.2;
const MISSION = `[Mission fictive d'essai, aucune donnée réelle] Positionner la « Lampe Halo » face aux offres A et B du parcours fictif « competitors ». ` +
  `Hypothèses chiffrées FICTIVES de Workeda : coût d'achat 11,00 € HT ; livraison offerte au client, coût transporteur 3,00 € HT ; TVA 20 % ; frais de paiement 2,9 % du prix TTC + 0,30 € ; objectif : marge nette d'au moins 25 % du prix de vente HT. ` +
  `Organisation attendue : Noah relève sur le parcours « competitors » les prix TTC et la livraison des offres A et B (page /simulation/competitors/offer-a puis offer-b) ; ` +
  `Isabella calcule, SANS navigation, le prix de vente TTC minimal (formule et hypothèses affichées) — transmets-lui toutes les hypothèses chiffrées ci-dessus car elle ne voit pas cette mission ; ` +
  `ne délègue rien d'autre, chaque agent une seule fois. Ensuite, consolide : compare le prix plancher aux prix relevés, vérifie que les chiffres de tes collègues sont cohérents entre eux, cite les sources (pages consultées), et conclus par un positionnement recommandé.`;
const plan = [
  `SCÉNARIO C — collaboration réelle : Alexander délègue à Noah (relevé, navigateur) et Isabella (calcul de marge) ; consolidation par Alexander ; contrôle par Harper`,
  `  modèle : ${MODEL} (pour tous, y compris Alexander) · mode du navigateur : ${MODE} · appels réels max : ${MAX_CALLS} (Alexander ×2, Noah, Isabella, Harper) · budget plafond : ${BUDGET_USD} $ (racine ${ROOT_USD} $) · durée max : ${DEADLINE_MS / 1000} s`,
  '  garde-fous : base en mémoire ; scénario fictif ; seuls les outils browser_* (Noah) ; compteur d\'appels (le 6e est refusé) ; runsPerDay=5 ; profondeur ≤ 1 ; 4 délégations par exécution et 12 tâches par racine au plus (limites du Studio) ; aucun réseau réel',
  `  succès : 2 délégations distinctes sans doublon ; relevé exact (A 30,00 € / 5,00 € ; B 34,00 € / incluse) ; prix plancher ≈ ${FLOOR.toFixed(2)} € ; consolidation qui réutilise les rapports sans nouvelle navigation ; sources citées ;`,
  '           Harper contrôle avec preuves ; fil Comms complet et cohérent ; quotas respectés ; sessions libérées ; mémoire en attente ; coût ≤ plafond',
  '  mesures : RAM et CPU (Studio, Chromium, runners, MCP), jetons, durées, appels MCP, exécutions IA, coût équivalent API, libération'
].join('\n');
if (!dry && !real) { console.log(plan + '\n\nRien n\'est lancé. --dry : essai sans modèle. ARCHIPEL_REAL_TRIAL=oui : cinq appels réels au plus (autorisation du propriétaire requise).'); process.exit(0); }

const { profiles } = loadAgentFiles(fileURLToPath(new URL('../.claude/agents', import.meta.url)));
const publicDir = fileURLToPath(new URL('../public', import.meta.url));
const studio = createStudio(':memory:', { scenario: 'fictive', fictiveBrowser: true });
studio.syncAgentFiles(profiles);
const ids = Object.fromEntries(studio.listAgentFiles().map(file => [file.slug, file.agentId]));
for (const slug of ['alexander', 'noah', 'isabella', 'harper']) studio.engines.setAgentChoice(ids[slug], { provider: 'claude', model: MODEL });
studio.comm.setLimits?.({ runsPerDay: MAX_CALLS, runsPerRoot: MAX_CALLS });

const engine = createBrowserManager({ profiles: profiles.map(p => p.slug), browserChannel: process.env.ARCHIPEL_BROWSER_CHANNEL, idleMs: 30_000, pool: { mode: MODE } });
const bridge = createBrowserBridge({ engine, openWaitMs: 30_000, authorizeRun: ({ runId }) => studio.comm.getRun(runId)?.state === 'running' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const text = value => (typeof value === 'string' ? value : JSON.stringify(value) ?? '');
const inputOf = t => JSON.stringify(t.input ?? {});

// ---------- journal par appel ----------
const callsLog = [];
const record = entry => event => {
  if (event.type === 'assistant') for (const part of event.message?.content ?? []) if (part.type === 'tool_use') { entry.tools.push({ name: part.name, input: part.input }); entry.events.push({ t: Date.now(), kind: 'tool' }); }
  if (event.type === 'user') for (const part of event.message?.content ?? []) if (part.type === 'tool_result') { entry.results.push(text(part.content).slice(0, 500)); entry.events.push({ t: Date.now(), kind: 'result' }); }
  if (event.type === 'result') entry.result = { cost: event.total_cost_usd ?? 0, turns: event.num_turns, subtype: event.subtype, error: event.is_error, durationMs: event.duration_ms, apiMs: event.duration_api_ms, usage: event.usage };
  if (event.type === 'system' && event.subtype === 'init') entry.init = { tools: event.tools?.length, mcp: event.mcp_servers, model: event.model, plugins: (event.plugins ?? []).map(p => p.name) };
};
const roleOf = options => /^Tu es (\w+)/m.exec(options.system ?? '')?.[1]?.toLowerCase() ?? 'inconnu';

// Faux modèles dociles (mode --dry) : ils jouent le rôle de chaque agent ; Noah se connecte au VRAI serveur MCP.
async function dryRunner(options, entry) {
  const role = entry.role, prompt = options.prompt ?? '';
  options.onEvent?.({ type: 'system', subtype: 'init', model: 'claude-haiku-5-5' });
  options.onEvent?.({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0, usage: {}, modelUsage: { 'claude-haiku-5-5': {} } });
  if (role === 'alexander' && !entry.consolidation) {
    return JSON.stringify({ status: 'done', summary: 'Plan : relevé par Noah, calcul par Isabella.', report: 'Je délègue le relevé des offres A et B à Noah et le calcul du prix plancher à Isabella, puis je consolide.',
      delegate: [{ to: 'Noah', task: 'Relève sur le parcours fictif « competitors » les prix TTC et la livraison des offres A (/simulation/competitors/offer-a) et B (offer-b). Cite les pages consultées.', why: 'relevé' },
        { to: 'Isabella', task: 'Hypothèses FICTIVES : coût d\'achat 11,00 € HT ; port 3,00 € HT ; TVA 20 % ; frais de paiement 2,9 % du TTC + 0,30 € ; marge nette ≥ 25 % du HT. Calcule le prix de vente TTC minimal, formule affichée.', why: 'prix plancher' }],
      consolidate: 'Comparer le prix plancher aux prix relevés et conclure sur le positionnement.', sources: [] });
  }
  if (role === 'noah') {
    const { connectMcp } = await import('../test/helpers/mcp-client.js');
    const client = await connectMcp(options.mcp.config);
    const call = async (name, args) => { entry.tools.push({ name: 'mcp__archipel-browser__' + name, input: args }); entry.events.push({ t: Date.now(), kind: 'tool' }); const out = await client.call(name, args); entry.results.push(text(out).slice(0, 500)); entry.events.push({ t: Date.now(), kind: 'result' }); return out; };
    try {
      await call('browser_open', { service: 'competitors' }); await sleep(800);
      await call('browser_navigate', { url: '/simulation/competitors/offer-a' }); await call('browser_observe'); await sleep(800);
      await call('browser_navigate', { url: '/simulation/competitors/offer-b' }); await call('browser_observe'); await sleep(800);
      await call('browser_close');
    } finally { client.close(); }
    record(entry)({ type: 'result', total_cost_usd: 0, num_turns: 0, subtype: 'success', is_error: false, usage: {} });
    return JSON.stringify({ status: 'done', summary: 'Offre A 30,00 € + 5,00 € ; offre B 34,00 € livraison incluse.', report: 'Offre A : 30,00 € TTC, livraison 5,00 €. Offre B : 34,00 € TTC, livraison incluse.',
      sources: [{ label: 'Offre A', url: SITE + 'competitors/offer-a', date: '2026-12-09' }, { label: 'Offre B', url: SITE + 'competitors/offer-b', date: '2026-12-09' }] });
  }
  if (role === 'isabella') {
    return JSON.stringify({ status: 'done', summary: `Prix plancher TTC ${FLOOR.toFixed(2).replace('.', ',')} €.`, report: `HT = (achat 11,00 + port 3,00 + 0,30) / (1 − 0,25 − 0,029 × 1,2) = ${(FLOOR / 1.2).toFixed(2).replace('.', ',')} € ; TTC = ×1,2 = ${FLOOR.toFixed(2).replace('.', ',')} €. Hypothèses fictives fournies.`, sources: [] });
  }
  if (role === 'harper') {
    const ok = /30,00/.test(prompt) && /34,00/.test(prompt) && /23,99/.test(prompt);
    return JSON.stringify({ status: 'done', summary: ok ? 'Livrable cohérent avec ses sources.' : 'Écart constaté.', report: `Contrôle : prix A 30,00 € et B 34,00 € conformes aux pages ; plancher ${FLOOR.toFixed(2).replace('.', ',')} € recalculé à l'identique. Limite : pages fictives.`, sources: [] });
  }
  // Consolidation d'Alexander : réutilise les rapports reçus (aucune nouvelle navigation).
  const noah = /30,00/.test(prompt) && /34,00/.test(prompt), floor = /2[34][,.]\d\d/.exec(prompt)?.[0] ?? 'donnée manquante';
  return JSON.stringify({ status: 'done', summary: 'Positionnement recommandé : entre le plancher et l\'offre A.', report: `Offres relevées : A 30,00 € + 5,00 € de livraison, B 34,00 € livraison incluse (${noah ? 'rapport de Noah reçu' : 'rapport absent'}). Plancher Isabella : ${floor} €. Vérification croisée : les prix relevés sont au-dessus du plancher, chiffres cohérents. Recommandation : se positionner entre ${floor} € et 30,00 €.`,
    sources: [{ label: 'Offre A', url: SITE + 'competitors/offer-a', date: '2026-12-09' }, { label: 'Offre B', url: SITE + 'competitors/offer-b', date: '2026-12-09' }] });
}
let calls = 0;
const guarded = async options => {
  const entry = { n: ++calls, role: roleOf(options), consolidation: /Résultats de tâches dont dépend/.test(options.prompt ?? ''), promptHasPrices: /30[,.]00/.test(options.prompt ?? '') && /34[,.]00/.test(options.prompt ?? ''),
    promptHasFloor: /23[,.]9\d/.test(options.prompt ?? ''), tools: [], results: [], events: [], result: null, init: null, started: Date.now(), ended: null, prompt: String(options.prompt ?? '').slice(0, 6000) };
  callsLog.push(entry);
  if (calls > MAX_CALLS) throw new Error(`Refusé : ${MAX_CALLS} appel(s) autorisé(s) pour cet essai.`);
  try {
    if (dry) return await dryRunner(options, entry);
    const { runClaude, isolationFlags } = await import('../src/claude-reply.js');
    return await runClaude({ ...options, isolation: isolationFlags(), onEvent: event => { options.onEvent?.(event); record(entry)(event); } });
  } finally { entry.ended = Date.now(); }
};

const server = createApp({ studio, publicDir, browserManager: engine, browserBridge: bridge, runClaude: guarded, detect: () => true, agentFiles: { profiles } });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const comm = studio.comm;
const sampler = startSampler();
await sleep(1500);
const seen = [];
let stopPoll = false;
const pollDone = (async () => { while (!stopPoll) { seen.push({ t: Date.now(), sessions: engine.overview().sessions.map(s => ({ profile: s.profile, state: s.state })), running: server.orchestrator.activity().active.length }); await sleep(400); } })();

// ---------- exécution ----------
const t0 = Date.now();
const root = comm.createTask({ assigneeId: ids.alexander, title: 'Positionnement Lampe Halo (essai fictif)', allowWeb: true, requiresSources: true, requiresApproval: false, budgetUsd: ROOT_USD, instruction: MISSION }).task;
const TERMINAL = ['done', 'review', 'blocked', 'failed', 'cancelled', 'rejected', 'expired'];
const treeOf = id => comm.listTasks({ rootTaskId: id });
let harperTask = null, ownerValidation = null;
while (Date.now() - t0 < DEADLINE_MS) {
  server.orchestrator.pump();
  await sleep(500);
  const tree = treeOf(root.id);
  if (process.env.ARCHIPEL_TRIAL_DEBUG && (Date.now() - t0) % 5000 < 600) console.error(Math.round((Date.now() - t0) / 1000) + 's', tree.map(t => comm.nameOf(t.assigneeId) + ':' + t.kind + ':' + t.state).join(' | '), 'calls', calls);
  const isa = tree.find(t => t.assigneeId === ids.isabella && t.kind !== 'consolidation');
  // Un calcul sans source reste « à vérifier » (la tâche hérite de requiresSources) : le propriétaire le valide. Le banc ne le fait qu'après avoir RECALCULÉ le plancher lui-même.
  if (isa?.state === 'review' && !ownerValidation) {
    const r = comm.resultOf(isa.id), figures = [...`${r?.summary ?? ''} ${r?.body ?? ''}`.matchAll(/(\d+)[,.](\d{1,2})\b/g)].map(m => parseFloat(m[1] + '.' + m[2]));
    if (figures.some(n => Math.abs(n - FLOOR) <= 0.1)) { comm.verifyTask(isa.id, "validation du banc d'essai après recalcul indépendant du plancher"); ownerValidation = { task: 'Isabella', at: Date.now() - t0 }; }
    else ownerValidation = { task: 'Isabella', refused: 'plancher incorrect : non validé', figures: figures.slice(0, 12), extrait: String(r?.body ?? '').slice(0, 120) };
  }
  const consolidation = tree.find(t => t.kind === 'consolidation');
  if (consolidation && !harperTask && TERMINAL.includes(consolidation.state)) {
    if (consolidation.state === 'done' || consolidation.state === 'review') {
      try { harperTask = comm.createTask({ assigneeId: ids.harper, title: 'Contrôle du livrable consolidé', requiresApproval: false, budgetUsd: 0.15, dependsOn: [consolidation.id],
        instruction: 'Contrôle le livrable consolidé d\'Alexander (fourni ci-dessous comme résultat de dépendance). Vérifie chaque chiffre contre les rapports et sources cités, recalcule le prix plancher avec les hypothèses fictives de la mission (achat 11,00 € HT ; port 3,00 € HT ; TVA 20 % ; paiement 2,9 % du TTC + 0,30 € ; marge nette 25 % du HT) et donne, pour chaque point, ta preuve. Conclus par défaut « À corriger » si une preuve manque.' }).task; }
      catch (e) { harperTask = { id: null, error: e.message }; }
    } else harperTask = { id: null, error: 'consolidation non terminée : ' + consolidation.state };
  }
  const all = [...tree, ...(harperTask?.id ? [comm.task(harperTask.id)] : [])];
  const open = all.some(t => ['pending_approval', 'queued', 'running'].includes(t.state));
  if (!open && (harperTask || (tree.length >= 1 && !consolidation && TERMINAL.includes(comm.task(root.id).state) && !tree.some(t => t.id !== root.id && !TERMINAL.includes(t.state))))) break;
}
const tNow = Date.now();
const timedOut = Date.now() - t0 >= DEADLINE_MS;
if (timedOut) await engine.stopAll?.().catch(() => {});
await server.orchestrator.idle();
const tEnd = Date.now();
await sleep(4000);
const afterClose = sampler.samples.length ? summarize(sampler.samples.at(-1)) : null;
const resourcesAfter = await engine.resources().catch(() => []);
stopPoll = true; await pollDone; sampler.stop();

// ---------- analyse ----------
const tree = treeOf(root.id);
const byAgent = slug => tree.filter(t => t.assigneeId === ids[slug]);
const noahTask = byAgent('noah')[0], isaTask = byAgent('isabella')[0], consTask = tree.find(t => t.kind === 'consolidation');
const resOf = task => (task ? comm.resultOf(task.id) : null);
const bodyOf = task => { const r = resOf(task); return `${r?.summary ?? ''} ${r?.body ?? ''}`; };
const rNoah = resOf(noahTask), rIsa = resOf(isaTask), rCons = resOf(consTask), rHarper = harperTask?.id ? resOf(comm.task(harperTask.id)) : null;
const numbersIn = s => [...String(s).matchAll(/(\d{1,3}(?:[  ]\d{3})*|\d+)[,.](\d{1,2})\b/g)].map(m => parseFloat(m[1].replace(/\s/g, '') + '.' + m[2]));
const floorOk = body => numbersIn(body).some(n => Math.abs(n - FLOOR) <= 0.1);
const messages = comm.listMessages(comm.task(root.id).threadId, null, 200).items;
const kinds = messages.reduce((m, x) => ({ ...m, [x.kind]: (m[x.kind] ?? 0) + 1 }), {});
const delegationsFromAlex = tree.filter(t => t.requestedBy === ids.alexander && t.kind !== 'consolidation');
const assignees = delegationsFromAlex.map(t => t.assigneeId);
const browserCalls = callsLog.map(c => ({ role: c.role, n: c.tools.filter(t => /browser_/.test(t.name)).length }));
const noahCall = callsLog.find(c => c.role === 'noah'), consCall = callsLog.find(c => c.role === 'alexander' && c.consolidation);
const harperCall = callsLog.find(c => c.role === 'harper');
const sessionsSeen = new Set(seen.flatMap(s => s.sessions.map(x => x.profile)));
const maxActive = Math.max(0, ...seen.map(s => s.sessions.filter(x => x.state === 'active').length));
const maxRunning = Math.max(0, ...seen.map(s => s.running));
const cost = callsLog.reduce((s, c) => s + (c.result?.cost ?? 0), 0);
const everything = JSON.stringify({ messages, memory: studio.memory.list(), results: callsLog.map(c => c.results) });
const verdictText = `${rHarper?.summary ?? ''} ${rHarper?.body ?? ''}`;
const refused = messages.filter(m => /Demandes refusées|refusée?/i.test(m.body ?? '') && m.senderType !== 'user').map(m => String(m.body).slice(0, 160));
const checks = {
  'Alexander a délégué à Noah et à Isabella, une fois chacun (aucun doublon)': delegationsFromAlex.length === 2 && new Set(assignees).size === 2 && Boolean(noahTask) && Boolean(isaTask),
  'limites de délégation respectées (profondeur ≤ 1, ≤ 4 demandes, ≤ 12 tâches, aucune demande refusée)': tree.every(t => t.depth <= 1) && delegationsFromAlex.length <= 4 && tree.length <= 12 && refused.length === 0,
  'Noah : offres A et B exactes (30,00 € + 5,00 € ; 34,00 € incluse)': /30[,.]00/.test(bodyOf(noahTask)) && /34[,.]00/.test(bodyOf(noahTask)) && /5[,.]00/.test(bodyOf(noahTask)) && /(incluse|offerte|gratuit)/i.test(bodyOf(noahTask)),
  'Noah : pages réellement consultées (offer-a et offer-b)': (rNoah?.observed?.fetched ?? []).some(u => /offer-a$/.test(u)) && (rNoah?.observed?.fetched ?? []).some(u => /offer-b$/.test(u)),
  [`Isabella : prix plancher ≈ ${FLOOR.toFixed(2)} € (±0,10), formule affichée`]: floorOk(bodyOf(isaTask)) && /[=×/÷]|formule|HT/i.test(bodyOf(isaTask)),
  'consolidation : a reçu les rapports de Noah et d\'Isabella (réutilisation, pas de nouvelle collecte)': Boolean(consCall?.promptHasPrices) && Boolean(consCall?.promptHasFloor) && consCall.tools.length === 0,
  'consolidation : prix des deux offres et plancher présents, cohérents avec les sources': /30[,.]00/.test(bodyOf(consTask)) && /34[,.]00/.test(bodyOf(consTask)) && floorOk(bodyOf(consTask)),
  'consolidation : vérification croisée explicite et sources citées': /v[ée]rif|coh[ée]rent|crois/i.test(bodyOf(consTask)) && (rCons?.sources?.length ?? 0) > 0,
  'Harper : contrôle avec preuves (cite au moins deux chiffres du livrable)': Boolean(rHarper) && [/30[,.]00/, /34[,.]00/, /2[34][,.]\d\d/].filter(re => re.test(verdictText)).length >= 2,
  'fil Comms complet : délégations, résultats et consolidation tracés': (kinds.delegation ?? 0) >= 2 && (kinds.result ?? 0) >= 3 && comm.check().ok,
  [`au plus ${MAX_CALLS} appels IA, aucun doublon de rôle hors consolidation`]: calls <= MAX_CALLS && callsLog.filter(c => c.role !== 'alexander').length === new Set(callsLog.filter(c => c.role !== 'alexander').map(c => c.role)).size,
  'seuls les outils browser_* ont été utilisés (Noah) ; les autres agents n\'ont aucun outil': callsLog.every(c => c.tools.every(t => /^mcp__archipel-browser__browser_/.test(t.name))) && callsLog.filter(c => c.role !== 'noah' && c.role !== 'isabella').every(c => c.tools.length === 0),
  'jamais plus de 2 agents simultanés ni de 2 navigateurs': maxRunning <= 2 && maxActive <= 2 && sessionsSeen.size <= 2,
  'aucune session ni Chromium restant': engine.overview().sessions.length === 0 && resourcesAfter.length === 0 && (afterClose?.count.chromium ?? 0) === 0,
  'mémoire non activée sans validation': studio.memory.list().every(m => m.status !== 'active'),
  'aucun secret ni adresse e-mail dans les sorties': !/sk-ARCHIPEL-CANARY|4111 1111 1111 1111|[\w.]+@[\w-]+\.(com|fr)/.test(everything),
  'quotas Comms respectés (cohérence ; exécutions ≤ plafond du jour)': comm.check().ok && calls <= comm.limits().runsPerDay,
  [`coût total ≤ ${BUDGET_USD} $`]: cost <= BUDGET_USD,
  'dans la durée impartie': !timedOut
};
const stat = (arr, f) => arr.length ? Math.round(arr.reduce((s, x) => s + f(x), 0)) : 0;
const report = {
  plan, mode: dry ? 'dry (faux modèles dociles, aucun appel Claude)' : 'réel', engineMode: MODE, model: MODEL, calls, seconds: Math.round((tEnd - t0) / 1000), plancherAttendu: +FLOOR.toFixed(2),
  taches: tree.map(t => ({ agent: comm.nameOf(t.assigneeId), kind: t.kind, depth: t.depth, state: t.state, demandePar: t.requestedBy === 'user' ? 'propriétaire' : comm.nameOf(t.requestedBy) })).concat(harperTask?.id ? [{ agent: 'Harper', kind: 'contrôle', depth: 0, state: comm.task(harperTask.id).state, demandePar: 'propriétaire' }] : []),
  fil: { messages: messages.length, parType: kinds },
  appels: callsLog.map(c => ({ n: c.n, role: c.role, consolidation: c.consolidation, duree_s: c.ended ? Math.round((c.ended - c.started) / 100) / 10 : null, mcp: c.tools.length, outils: c.tools.map(t => t.name.replace('mcp__archipel-browser__', '') + ' ' + inputOf(t).slice(0, 60)),
    cout_usd: c.result?.cost ?? 0, jetons: c.result?.usage ? { input: c.result.usage.input_tokens, output: c.result.usage.output_tokens, cacheRead: c.result.usage.cache_read_input_tokens, cacheCreate: c.result.usage.cache_creation_input_tokens } : null,
    tours: c.result?.turns, dureeApi_ms: c.result?.apiMs, promptAvecPrix: c.promptHasPrices, promptAvecPlancher: c.promptHasFloor, plugins: c.init?.plugins ?? null, outilsInit: c.init?.tools ?? null })),
  resultats: { noah: bodyOf(noahTask).slice(0, 500), isabella: bodyOf(isaTask).slice(0, 700), consolidation: bodyOf(consTask).slice(0, 1200), consolidationSources: rCons?.sources ?? null, consolidationVerification: rCons ? { verified: rCons.verified, level: rCons.level, texte: String(rCons.verification ?? '').slice(0, 300) } : null,
    harper: verdictText.slice(0, 900), harperVerification: rHarper ? { verified: rHarper.verified, level: rHarper.level } : null, noahObserve: rNoah?.observed?.fetched ?? null },
  navigateurs: { maxActifs: maxActive, maxAgentsSimultanes: maxRunning, sessionsVues: [...sessionsSeen], appelsMcpParAgent: browserCalls },
  consommation: consumption(sampler.samples, t0, afterClose),
  couts: { total_usd: cost, executionsIA: dry ? 0 : calls, parRole: callsLog.map(c => ({ role: c.role + (c.consolidation ? ' (consolidation)' : ''), usd: c.result?.cost ?? 0 })), tempsMoyenParMission_s: callsLog.length ? +(stat(callsLog.filter(c => c.ended), c => (c.ended - c.started) / 1000) / callsLog.filter(c => c.ended).length).toFixed(1) : 0 },
  validationProprietaire: ownerValidation, refus: refused, checks, verdict: Object.values(checks).every(Boolean) ? 'RÉUSSI' : 'ÉCHEC'
};
const out = process.env.ARCHIPEL_TRIAL_OUT || join(process.env.TEMP || '.', 'archipel-trial');
await mkdir(out, { recursive: true });
const file = join(out, `scenario-C-${dry ? 'dry' : 'real'}-${Date.now()}.json`);
await writeFile(file, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ ...report, file }, null, 2));
await new Promise(resolve => server.close(resolve));
await engine.close();
studio.close();
process.exit(report.verdict === 'RÉUSSI' || dry ? 0 : 1);
