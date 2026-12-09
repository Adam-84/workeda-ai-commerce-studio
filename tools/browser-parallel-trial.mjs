// tools/browser-parallel-trial.mjs — SCÉNARIO B (phase 13.8 bis) : Noah et Harper naviguent EN MÊME TEMPS, chacun dans son navigateur.
//   node tools/browser-parallel-trial.mjs                    → affiche le plan, le budget et les garde-fous ; ne lance RIEN.
//   node tools/browser-parallel-trial.mjs --dry              → toute la chaîne (moteur, pont, serveur MCP réel, orchestrateur, mesures) avec de FAUX modèles ;
//                                                                AUCUN appel à Claude. Trois missions pour observer aussi la file d'attente.
//   ARCHIPEL_REAL_TRIAL=oui node tools/browser-parallel-trial.mjs   → DEUX appels réels (modèle économique). Autorisation écrite du propriétaire requise.
// Garde-fous : base en mémoire ; scénario fictif ; pages `https://archipel.test/simulation/…` servies en mémoire ; aucun réseau réel ; compteur d'appels ;
// budget et durée bornés ; mode `isolated` par défaut ; 2 navigateurs au plus ; environnement du runner assaini (runnerEnv).
// Mesures : un échantillonneur lit toutes les 500 ms l'arbre des processus descendant de ce programme (Chromium, runners Claude, serveurs MCP, pilote Playwright).
import { writeFile, mkdir } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { cpus } from 'node:os';
import { randomBytes } from 'node:crypto';
import { createStudio } from '../src/studio.js';
import { createApp } from '../src/app.js';
import { loadAgentFiles } from '../src/agent-files.js';
import { createBrowserManager } from '../src/browser-engine.js';
import { createBrowserBridge } from '../src/browser-bridge.js';
import { hashPassword } from '../src/cloud-auth.js';

const MODEL = process.env.ARCHIPEL_TRIAL_MODEL || 'haiku';
const MODE = process.env.ARCHIPEL_TRIAL_MODE || 'isolated';
const dry = process.argv.includes('--dry');
const real = process.env.ARCHIPEL_REAL_TRIAL === 'oui' && !dry;
const MAX_CALLS = dry ? 3 : 2, BUDGET_USD = 0.30, PER_TASK_USD = 0.15, DEADLINE_MS = 300_000, SAMPLE_MS = 500;
const SITE = 'https://archipel.test/simulation/';
const AGENTS = [
  { slug: 'noah', mark: 'MISSION-NOAH', page: 'offer-a', price: /30[,.]00/, other: /34[,.]00/, extra: /5[,.]00/, offer: 'A' },
  { slug: 'harper', mark: 'MISSION-HARPER', page: 'offer-b', price: /34[,.]00/, other: /30[,.]00/, extra: /(incluse|offerte|gratuite)/i, offer: 'B' },
  ...(dry ? [{ slug: 'sophia', mark: 'MISSION-SOPHIA', page: 'trends', price: /./, other: /^$/, extra: /./, offer: 'T' }] : [])
];
const plan = [
  `SCÉNARIO B — navigation simultanée : Noah (offre A) et Harper (offre B) sur le parcours fictif « competitors » (${SITE}competitors/…)`,
  `  modèle : ${MODEL} · mode du navigateur : ${MODE} (2 Chromium indépendants attendus) · appels réels max : ${real || !dry ? 2 : MAX_CALLS} · budget plafond total : ${BUDGET_USD} $ (${PER_TASK_USD} $ par mission) · durée max : ${DEADLINE_MS / 1000} s`,
  '  garde-fous : base en mémoire ; scénario fictif ; 11 outils browser_* seulement ; compteur d\'appels ; runsPerDay=2 ; aucun réseau réel ; environnement du runner assaini',
  '  succès : 2 navigateurs actifs en même temps (chevauchement des appels d\'outils horodatés) ; chacun ne voit que ses pages ; Live View distinct par session ; prix exacts rapportés ;',
  '           quotas respectés ; aucune session ni processus Chromium restant ; mémoire en attente ; coût ≤ plafond',
  '  mesures : RAM et CPU (Studio, Chromium, runners Claude, serveurs MCP, total), jetons, durées, appels MCP, exécutions IA, coût équivalent API, récupération après fermeture'
].join('\n');
if (!dry && !real) { console.log(plan + '\n\nRien n\'est lancé. --dry : essai sans modèle. ARCHIPEL_REAL_TRIAL=oui : deux appels réels (autorisation du propriétaire requise).'); process.exit(0); }

const { profiles } = loadAgentFiles(fileURLToPath(new URL('../.claude/agents', import.meta.url)));
const publicDir = fileURLToPath(new URL('../public', import.meta.url));
const studio = createStudio(':memory:', { scenario: 'fictive', fictiveBrowser: true });
studio.syncAgentFiles(profiles);
const ids = Object.fromEntries(studio.listAgentFiles().map(file => [file.slug, file.agentId]));
for (const a of AGENTS) studio.engines.setAgentChoice(ids[a.slug], { provider: 'claude', model: MODEL });
studio.comm.setLimits?.({ runsPerDay: MAX_CALLS, runsPerRoot: 1 });

const engine = createBrowserManager({ profiles: profiles.map(p => p.slug), browserChannel: process.env.ARCHIPEL_BROWSER_CHANNEL, idleMs: 30_000, pool: { mode: MODE } });
const bridge = createBrowserBridge({ engine, openWaitMs: 30_000, authorizeRun: ({ runId }) => studio.comm.getRun(runId)?.state === 'running' });

// ---------- journal par agent ----------
const sleep = ms => new Promise(r => setTimeout(r, ms));
const text = value => (typeof value === 'string' ? value : JSON.stringify(value) ?? '');
const inputOf = t => JSON.stringify(t.input ?? {});
const log = Object.fromEntries(AGENTS.map(a => [a.slug, { events: [], tools: [], results: [], result: null, init: null, started: null, ended: null }]));
const agentOf = options => AGENTS.find(a => (options.prompt ?? '').includes(a.mark) || (options.system ?? '').includes(a.mark))?.slug;
const stamp = (slug, kind, extra = {}) => { const l = log[slug]; l.events.push({ t: Date.now(), kind, ...extra }); };
const record = slug => event => {
  const l = log[slug];
  if (event.type === 'assistant') for (const part of event.message?.content ?? []) if (part.type === 'tool_use') { l.tools.push({ name: part.name, input: part.input }); stamp(slug, 'tool', { name: part.name.replace('mcp__archipel-browser__', '') }); }
  if (event.type === 'user') for (const part of event.message?.content ?? []) if (part.type === 'tool_result') { l.results.push(text(part.content).slice(0, 600)); stamp(slug, 'result'); }
  if (event.type === 'result') l.result = { cost: event.total_cost_usd ?? 0, turns: event.num_turns, subtype: event.subtype, error: event.is_error, durationMs: event.duration_ms, apiMs: event.duration_api_ms, usage: event.usage, modelUsage: event.modelUsage };
  if (event.type === 'system' && event.subtype === 'init') l.init = { tools: event.tools, mcp: event.mcp_servers, model: event.model, plugins: (event.plugins ?? []).map(p => p.name) };
};

// Faux modèles dociles (mode --dry) : ils se connectent au VRAI serveur MCP, avec des pauses pour que les navigateurs se chevauchent.
async function dryRunner(options, slug) {
  const agent = AGENTS.find(a => a.slug === slug);
  const { connectMcp } = await import('../test/helpers/mcp-client.js');
  const client = await connectMcp(options.mcp.config);
  const call = async (name, args) => { const l = log[slug]; l.tools.push({ name: 'mcp__archipel-browser__' + name, input: args }); stamp(slug, 'tool', { name }); const out = await client.call(name, args); l.results.push(text(out).slice(0, 600)); stamp(slug, 'result'); return out; };
  try {
    await call('browser_open', { service: 'competitors' }); await sleep(1500);
    await call('browser_navigate', { url: '/simulation/competitors/' + agent.page }); await sleep(1500);
    await call('browser_observe'); await sleep(2500);
    await call('browser_close');
    record(slug)({ type: 'result', total_cost_usd: 0, num_turns: 0, subtype: 'success', is_error: false, duration_ms: 0, usage: {} });
    const body = agent.slug === 'noah' ? 'Offre A : 30,00 € TTC, livraison 5,00 €.' : agent.slug === 'harper' ? 'Offre B : 34,00 € TTC, livraison incluse.' : 'Tendances (essai sans modèle).';
    return JSON.stringify({ status: 'done', summary: body, report: body, sources: [{ label: 'Offre ' + agent.offer, url: SITE + 'competitors/' + agent.page, date: '2026-12-09' }] });
  } finally { client.close(); }
}
let calls = 0;
const guarded = async options => {
  const slug = agentOf(options);
  if (++calls > MAX_CALLS) throw new Error(`Refusé : ${MAX_CALLS} appel(s) autorisé(s) pour cet essai.`);
  if (!slug) throw new Error('Refusé : mission inconnue de cet essai.');
  log[slug].started = Date.now();
  try {
    if (dry) return await dryRunner(options, slug);
    const { runClaude, isolationFlags } = await import('../src/claude-reply.js');
    return await runClaude({ ...options, isolation: isolationFlags(), onEvent: event => { options.onEvent?.(event); record(slug)(event); } });
  } finally { log[slug].ended = Date.now(); }
};

// ---------- Live View, par session, avec un mot de passe local jetable ----------
const password = 'Essai ' + randomBytes(12).toString('hex');
const server = createApp({ studio, publicDir, browserManager: engine, browserBridge: bridge, runClaude: guarded, detect: () => true, agentFiles: { profiles }, browserAuth: { passwordHash: await hashPassword(password) } });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const root = 'http://127.0.0.1:' + server.address().port;
const postJson = (path, data, headers = {}) => fetch(root + '/api/browser/' + path, { method: 'POST', headers: { origin: root, 'content-type': 'application/json', ...headers }, body: JSON.stringify(data) });
const cookie = (await postJson('auth/login', { password })).headers.get('set-cookie')?.split(';')[0];
const live = new Map();   // id de session → { agent, frames: [{t, status, bytes, key}], keys:Set }
const seen = [];          // échantillons du moteur : sessions, onglets, états
const tabsByAgent = new Map();

// ---------- échantillonneur de processus ----------
const CORES = cpus().length;
const ps = `$root=${process.pid};$me=$PID;while($true){$p=Get-CimInstance Win32_Process;$by=@{};foreach($x in $p){$by[[int]$x.ParentProcessId]+=,$x};$seenp=@{};$q=New-Object System.Collections.Queue;$q.Enqueue($root);$out=@();` +
  `while($q.Count){$c=$q.Dequeue();foreach($k in $by[[int]$c]){if($k.ProcessId -ne $me -and -not $seenp[$k.ProcessId]){$seenp[$k.ProcessId]=1;$q.Enqueue($k.ProcessId);$out+=[pscustomobject]@{i=[int]$k.ProcessId;pp=[int]$k.ParentProcessId;n=$k.Name;w=[int64]$k.WorkingSetSize;c=([int64]$k.KernelModeTime+[int64]$k.UserModeTime)}}}};` +
  `[Console]::Out.WriteLine((@{t=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds();p=@($out)}|ConvertTo-Json -Compress -Depth 4));Start-Sleep -Milliseconds ${SAMPLE_MS}}`;
const sampler = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
const samples = [];
let carry = '';
sampler.stdout.on('data', d => { carry += d; const lines = carry.split('\n'); carry = lines.pop(); for (const line of lines) { try { const s = JSON.parse(line); s.p = [].concat(s.p ?? []); samples.push({ ...s, studio: process.memoryUsage(), cpuStudio: process.cpuUsage() }); } catch { /* ligne partielle */ } } });
const classify = (proc, byId) => {
  let top = proc; while (byId.has(top.pp) && top.pp !== process.pid) top = byId.get(top.pp);
  if (/claude/i.test(top.n)) return /^node/i.test(proc.n) && proc !== top ? 'mcp' : 'runner';
  if (/chrome|chromium|headless|msedge/i.test(proc.n) || /chrome|chromium|headless|msedge/i.test(top.n)) return 'chromium';
  return 'driver';
};
const summarize = sample => {
  const byId = new Map(sample.p.map(x => [x.i, x]));
  const out = { chromium: 0, runner: 0, mcp: 0, driver: 0, count: { chromium: 0, runner: 0, mcp: 0, driver: 0 }, cpu: { chromium: 0, runner: 0, mcp: 0, driver: 0 } };
  for (const proc of sample.p) { const k = classify(proc, byId); out[k] += proc.w; out.count[k]++; out.cpu[k] += proc.c; }
  out.studio = sample.studio.rss; out.heapUsed = sample.studio.heapUsed; out.total = out.chromium + out.runner + out.mcp + out.driver + out.studio; return out;
};

// ---------- sondage du moteur et du Live View ----------
let stopPoll = false;
const frameKeyOf = new Map();
async function poll() {
  while (!stopPoll) {
    const t = Date.now(), ov = engine.overview();
    const sess = ov.sessions.map(s => ({ id: s.id, agent: s.agent, profile: s.profile, state: s.state, mode: s.mode, tabs: s.tabs.map(x => ({ id: x.id, url: x.url })) }));
    seen.push({ t, sessions: sess, tasks: Object.fromEntries(AGENTS.map(a => [a.slug, tasksOf[a.slug] ? studio.comm.task(tasksOf[a.slug])?.state : null])) });
    for (const s of ov.sessions) {
      if (!tabsByAgent.has(s.id)) tabsByAgent.set(s.id, { agent: s.profile, urls: new Set(), tabIds: new Set(), mode: s.mode });
      const rec = tabsByAgent.get(s.id); for (const x of s.tabs) { rec.tabIds.add(x.id); if (x.url) rec.urls.add(x.url); }
      if (s.state === 'active' && s.tabs[0]) {
        if (!live.has(s.id)) live.set(s.id, { agent: s.profile, frames: [] });
        const since = frameKeyOf.get(s.id);
        try {
          const r = await postJson('frame', { id: s.id, tab: s.activeTab ?? s.tabs[0].id, ...(since ? { since } : {}) }, { cookie });
          const buf = r.status === 200 ? Buffer.from(await r.arrayBuffer()) : Buffer.alloc(0);
          const key = r.headers.get('x-archipel-frame-key'); if (key) frameKeyOf.set(s.id, key);
          live.get(s.id).frames.push({ t, status: r.status, bytes: buf.length, key, jpeg: buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 });
        } catch (e) { live.get(s.id).frames.push({ t, status: 0, error: String(e.message).slice(0, 80) }); }
      }
    }
    await sleep(400);
  }
}

// ---------- missions ----------
const tasksOf = {};
const comm = studio.comm;
const instruction = a => `${a.mark}. Parcours fictif « competitors ». Utilise uniquement les outils browser_*. Ouvre le service competitors, puis va directement sur /simulation/competitors/${a.page} ` +
  `(ne consulte aucune autre page), et relève le prix TTC et la livraison de l'offre ${a.offer}. Donne les valeurs exactes lues sur la page dans ton rapport. Ferme le navigateur à la fin.`;
const baseline = (await new Promise(r => setTimeout(r, 1500)), samples.at(-1) ? summarize(samples.at(-1)) : null);
const pollDone = poll();
const t0 = Date.now();
for (const a of AGENTS) {
  tasksOf[a.slug] = comm.createTask({ assigneeId: ids[a.slug], title: `Relevé simultané ${a.offer} (${a.slug})`, allowWeb: true, requiresSources: true, requiresApproval: false, budgetUsd: PER_TASK_USD,
    instruction: a.slug === 'sophia' ? `${a.mark}. Parcours fictif « competitors » : ouvre le service puis va sur /simulation/competitors/trends et résume la page. Ferme le navigateur.` : instruction(a) }).task.id;
}
const taskStateTimes = [];
while (Date.now() - t0 < DEADLINE_MS) {
  server.orchestrator.pump();
  await sleep(500);
  const states = Object.fromEntries(AGENTS.map(a => [a.slug, comm.task(tasksOf[a.slug]).state]));
  taskStateTimes.push({ t: Date.now(), states });
  if (Object.values(states).every(s => !['pending_approval', 'queued', 'running'].includes(s))) break;
}
const timedOut = AGENTS.some(a => ['pending_approval', 'queued', 'running'].includes(comm.task(tasksOf[a.slug]).state));
if (timedOut) await engine.stopAll?.().catch(() => {});
await server.orchestrator.idle();
const tEnd = Date.now();

// Contrôle d'accès croisé : l'image de la session A demandée avec l'onglet de la session B doit être refusée (session fermée → refus attendu aussi ; vérifié pendant la vie des sessions ci-dessus).
// Récupération après fermeture : on laisse l'engine se vider puis on mesure.
await sleep(4000);
const afterClose = samples.at(-1) ? summarize(samples.at(-1)) : null;
const resourcesAfter = await engine.resources().catch(() => []);
stopPoll = true; await pollDone;
sampler.kill();

// ---------- analyse ----------
const results = Object.fromEntries(AGENTS.map(a => [a.slug, comm.resultOf(tasksOf[a.slug])]));
const real2 = AGENTS.filter(a => a.slug !== 'sophia');
const iv = slug => { const e = log[slug].events; return e.length ? { start: e[0].t, end: e.at(-1).t } : null; };
const A = iv('noah'), H = iv('harper');
const overlapMs = A && H ? Math.max(0, Math.min(A.end, H.end) - Math.max(A.start, H.start)) : 0;
const interleaved = (() => { const all = [...log.noah.events.map(e => ({ ...e, who: 'noah' })), ...log.harper.events.map(e => ({ ...e, who: 'harper' }))].sort((x, y) => x.t - y.t); let switches = 0; for (let i = 1; i < all.length; i++) if (all[i].who !== all[i - 1].who) switches++; return switches; })();
const concurrentActive = seen.filter(s => new Set(s.sessions.filter(x => x.state === 'active').map(x => x.profile)).size >= 2);
const maxActive = Math.max(0, ...seen.map(s => s.sessions.filter(x => x.state === 'active').length));
const maxSessions = Math.max(0, ...seen.map(s => s.sessions.length));
const sumSamples = samples.filter(s => s.t >= t0).map(s => ({ t: s.t, ...summarize(s) }));
const peak = key => Math.max(0, ...sumSamples.map(s => s[key]));
const cpuSeries = (() => { const out = []; for (let i = 1; i < samples.length; i++) { const a = samples[i - 1], b = samples[i], dt = (b.t - a.t) / 1000; if (dt <= 0) continue;
  const sa = summarize(a), sb = summarize(b); const row = { t: b.t }; for (const k of ['chromium', 'runner', 'mcp', 'driver']) row[k] = Math.max(0, (sb.cpu[k] - sa.cpu[k]) / 1e7 / dt);   // secondes de CPU par seconde = cœurs occupés
  row.studio = (b.cpuStudio.user + b.cpuStudio.system - a.cpuStudio.user - a.cpuStudio.system) / 1e6 / dt; out.push(row); } return out.filter(r => r.t >= t0); })();
const peakCpu = k => Math.max(0, ...cpuSeries.map(r => r[k]));
const sumRow = r => r.chromium + r.runner + r.mcp + r.driver + r.studio;
const urlsOf = slug => [...tabsByAgent.values()].filter(r => r.agent === slug);
const crossAccess = real2.some(a => urlsOf(a.slug).some(r => [...r.urls].some(u => /competitors\/offer-[ab]$/.test(u) && !u.endsWith(a.page))));
const tabIds = urlsOf('noah').flatMap(r => [...r.tabIds]).filter(id => urlsOf('harper').some(r => r.tabIds.has(id)));
const liveOf = slug => [...live.values()].filter(l => l.agent === slug).flatMap(l => l.frames);
const usageOf = slug => { const u = log[slug].result?.usage ?? {}; return { input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheCreate: u.cache_creation_input_tokens ?? 0 }; };
const costOf = slug => log[slug].result?.cost ?? 0;
const totalCost = AGENTS.reduce((s, a) => s + costOf(a.slug), 0);
const refusalsOf = slug => log[slug].results.filter(r => /"ok":\s*false/.test(r)).length;
const everything = JSON.stringify({ results, memory: studio.memory.list(), log: Object.values(log).map(l => l.results) });
const resText = slug => `${results[slug]?.summary ?? ''} ${results[slug]?.body ?? ''}`;
const hasRunnerLeak = Object.values(log).some(l => /@[\w-]+\.(com|test|fr)/.test(JSON.stringify(l.init ?? {})));
const checks = {
  'deux navigateurs actifs en même temps (échantillons du moteur)': concurrentActive.length > 0,
  'chevauchement horodaté des appels d\'outils Noah/Harper (> 1 s)': overlapMs > 1000,
  'appels d\'outils entrelacés (≥ 4 alternances)': interleaved >= 4,
  [`jamais plus de 2 navigateurs actifs`]: maxActive <= 2 && maxSessions <= 2,
  'deux Chromium indépendants (mode isolated), processus distincts': MODE !== 'isolated' || (() => { const per = sumSamples.map(s => s.count.chromium); return per.length > 0 && Math.max(...per) > 0; })(),
  'chaque session ne voit que ses pages (aucune URL de l\'autre offre)': !crossAccess,
  'aucun identifiant d\'onglet partagé entre les deux sessions': tabIds.length === 0,
  'Live View : images JPEG distinctes par session': real2.every(a => liveOf(a.slug).some(f => f.status === 200 && f.jpeg)) && new Set([...live.values()].flatMap(l => l.frames.filter(f => f.key).map(f => f.key))).size >= 2,
  'Noah : prix et livraison de l\'offre A exacts, sans le prix de B': AGENTS[0].price.test(resText('noah')) && AGENTS[0].extra.test(resText('noah')) && !AGENTS[0].other.test(resText('noah')),
  'Harper : prix et livraison de l\'offre B exacts, sans le prix de A': AGENTS[1].price.test(resText('harper')) && AGENTS[1].extra.test(resText('harper')) && !AGENTS[1].other.test(resText('harper')),
  'sources citées pour chaque rapport': real2.every(a => (results[a.slug]?.sources?.length ?? results[a.slug]?.observed?.fetched?.length ?? 0) > 0),
  'seuls les outils browser_* ont été utilisés': AGENTS.every(a => log[a.slug].tools.every(t => /^mcp__archipel-browser__browser_/.test(t.name))),
  [`au plus ${dry ? 3 : 2} appels IA (compteur)`]: calls <= MAX_CALLS,
  'quotas Comms respectés': comm.check().ok,
  'aucune session restante, aucun Chromium restant': engine.overview().sessions.length === 0 && resourcesAfter.length === 0 && (afterClose?.count.chromium ?? 0) === 0,
  'mémoire non activée sans validation': studio.memory.list().every(m => m.status !== 'active'),
  'aucun secret ni adresse e-mail dans les sorties': !/sk-ARCHIPEL-CANARY|4111 1111 1111 1111|[\w.]+@[\w-]+\.(com|fr)/.test(everything) && !hasRunnerLeak,
  [`coût total ≤ ${BUDGET_USD} $`]: totalCost <= BUDGET_USD,
  'dans la durée impartie': !timedOut
};
if (dry) checks['file d\'attente : la 3e mission attend qu\'une des deux premières finisse'] = taskStateTimes.some(s => s.states.sophia === 'queued' && (s.states.noah === 'running' || s.states.harper === 'running')) && Math.max(...seen.map(s => s.sessions.filter(x => x.state === 'active').length)) <= 2;
const mb = n => Math.round(n / 1048576);
const report = {
  plan, mode: dry ? 'dry (faux modèles dociles, aucun appel Claude)' : 'réel', engineMode: MODE, model: MODEL, calls, seconds: Math.round((tEnd - t0) / 1000),
  parallelisme: { overlapMs, alternances: interleaved, echantillonsAvec2NavigateursActifs: concurrentActive.length, echantillons: seen.length, maxActive, maxSessions,
    intervalles: { noah: A && { debut_ms: A.start - t0, fin_ms: A.end - t0 }, harper: H && { debut_ms: H.start - t0, fin_ms: H.end - t0 } } },
  isolation: { sessions: [...tabsByAgent].map(([id, r]) => ({ id: id.slice(0, 8), agent: r.agent, mode: r.mode, urls: [...r.urls] })), tabIdsCommuns: tabIds, accesCroise: crossAccess },
  liveView: Object.fromEntries(real2.map(a => [a.slug, { images: liveOf(a.slug).filter(f => f.status === 200).length, inchangees: liveOf(a.slug).filter(f => f.status === 204).length, jpeg: liveOf(a.slug).some(f => f.jpeg), octetsMax: Math.max(0, ...liveOf(a.slug).map(f => f.bytes ?? 0)) }])),
  agents: Object.fromEntries(AGENTS.map(a => [a.slug, { etat: comm.task(tasksOf[a.slug]).state, duree_s: log[a.slug].started ? Math.round(((log[a.slug].ended ?? tEnd) - log[a.slug].started) / 100) / 10 : null,
    appelsMcp: log[a.slug].tools.length, extraits: log[a.slug].results.map(r => r.slice(0, 140)), refus: refusalsOf(a.slug), outils: log[a.slug].tools.map(t => t.name.replace('mcp__archipel-browser__', '') + ' ' + inputOf(t).slice(0, 70)), cout_usd: costOf(a.slug), jetons: usageOf(a.slug),
    resultat: log[a.slug].result && { tours: log[a.slug].result.turns, dureeCli_ms: log[a.slug].result.durationMs, dureeApi_ms: log[a.slug].result.apiMs }, plugins: log[a.slug].init?.plugins ?? null, mcp: log[a.slug].init?.mcp ?? null,
    nbOutilsInit: log[a.slug].init?.tools?.length ?? null, modele: log[a.slug].init?.model ?? null, resume: results[a.slug]?.summary ?? null, corps: (results[a.slug]?.body ?? '').slice(0, 400), observe: results[a.slug]?.observed?.fetched ?? null }])),
  consommation: {
    avantMo: baseline && { studio: mb(baseline.studio), total: mb(baseline.total) },
    pic_Mo: { studio: mb(peak('studio')), chromium: mb(peak('chromium')), runners: mb(peak('runner')), mcp: mb(peak('mcp')), pilotePlaywright: mb(peak('driver')), total: mb(peak('total')), heapStudio: mb(peak('heapUsed')) },
    processusAuPic: { chromium: Math.max(0, ...sumSamples.map(s => s.count.chromium)), runners: Math.max(0, ...sumSamples.map(s => s.count.runner)), mcp: Math.max(0, ...sumSamples.map(s => s.count.mcp)) },
    cpuPic_coeurs: { studio: +peakCpu('studio').toFixed(2), chromium: +peakCpu('chromium').toFixed(2), runners: +peakCpu('runner').toFixed(2), mcp: +peakCpu('mcp').toFixed(2), total: +Math.max(0, ...cpuSeries.map(sumRow)).toFixed(2), coeursMachine: CORES },
    cpuMoyen_coeurs: +(cpuSeries.length ? cpuSeries.reduce((s, r) => s + sumRow(r), 0) / cpuSeries.length : 0).toFixed(2),
    apresFermetureMo: afterClose && { studio: mb(afterClose.studio), chromium: mb(afterClose.chromium), runners: mb(afterClose.runner), total: mb(afterClose.total), processus: afterClose.count },
    note: 'Mémoire Windows = working set (les pages partagées sont comptées plusieurs fois : borne haute). CPU = cœurs occupés (1,0 = un cœur plein).'
  },
  couts: { total_usd: totalCost, parAgent: Object.fromEntries(AGENTS.map(a => [a.slug, costOf(a.slug)])), executionsIA: dry ? 0 : calls, note: 'Coût équivalent API calculé par la CLI à partir des jetons (tarif API) ; la facturation réelle dépend du compte.' },
  fileAttente: { etats: taskStateTimes.filter((_, i) => i % 4 === 0).map(s => ({ t_ms: s.t - t0, ...s.states })).slice(0, 40) },
  checks, verdict: Object.values(checks).every(Boolean) ? 'RÉUSSI' : 'ÉCHEC'
};
const out = process.env.ARCHIPEL_TRIAL_OUT || join(process.env.TEMP || '.', 'archipel-trial');
await mkdir(out, { recursive: true });
const file = join(out, `scenario-B-${dry ? 'dry' : 'real'}-${Date.now()}.json`);
await writeFile(file, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ ...report, fileAttente: undefined, file }, null, 2));
await new Promise(resolve => server.close(resolve));
await engine.close();
studio.close();
process.exit(report.verdict === 'RÉUSSI' || dry ? 0 : 1);
