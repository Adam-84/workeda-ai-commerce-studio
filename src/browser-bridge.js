// Agent Browser Bridge (Phase 13.7 ter).
// Agent Claude → outil MCP → [ce module : identité d'exécution, permissions, quotas] → Browser Engine → Chromium.
// L'agent n'obtient jamais Playwright, CDP, un shell ni un chemin de fichier : seulement onze outils typés.
// L'identité vient d'un jeton d'exécution émis par le Studio (jamais par l'agent) et lié à un agent, une mission, un run,
// une session, des permissions, un quota et une échéance. Les consignes d'une page n'ont aucun effet sur ces droits.
import { createHash, randomBytes } from 'node:crypto';
import { TOOLS, PERMISSIONS, validateArguments } from './browser-bridge-tools.js';
import { redact } from './browser-observe.js';

const ORIGIN = 'https://archipel.test';
const DEFAULT_QUOTA = Object.freeze({ calls: 80, observe: 40, navigate: 12, interact: 30, open: 6, bytes: 150_000, denials: 5 });
const hash = token => createHash('sha256').update(token).digest('hex');
const deny = (status, message) => Object.assign(new Error(message), { status });
const pathOf = url => { try { const u = new URL(url); return u.pathname; } catch { return null; } };
const fail = (code, message, extra = {}) => ({ ok: false, error: { code, message, ...extra } });
const SECURITY_CODES = ['permission_denied', 'scope_denied', 'service_not_allowed', 'sensitive_text', 'sensitive_field', 'action_not_allowed'];
// Trop de refus de sécurité (périmètre, permissions, secrets) : un modèle manipulé insiste. L'accès est suspendu et le propriétaire en est informé.
function suspendIfInsistent(run, record) {
  if (run.used.denials >= run.quota.denials && !run.suspended) { run.suspended = run.used.denials + ' refus de sécurité (périmètre, permissions ou données sensibles).'; record('suspended'); }
}

export function createBrowserBridge({ engine, authorizeRun = () => true, now = Date.now, quota = {}, openWaitMs = 15_000, pollMs = 100, maxRuns = 24, defaultTtlMs = 15 * 60_000 }) {
  const limits = { ...DEFAULT_QUOTA, ...quota };
  const runs = new Map();       // empreinte du jeton → run
  const byRun = new Map();      // runId → run
  const finished = new Map();   // runId → résumé (50 derniers)
  let halted = false;

  const live = run => Boolean(run) && !run.ended && now() < run.until && !halted &&
    authorizeRun({ missionId: run.missionId, runId: run.id, agent: run.agent });
  engine.setRunAuthority?.(binding => live(byRun.get(binding.runId)));

  // priority / sensitive : fournis par le Studio d'après la tâche, jamais par l'agent. Ils orientent l'admission et le choix du mode (isolé ou mutualisé).
  function issue({ agent, missionId, runId, label = '', permissions = PERMISSIONS, quota: own = {}, ttlMs = defaultTtlMs, priority, sensitive }) {
    if (halted) throw deny(503, 'Pont navigateur arrêté.');
    if (!agent || !missionId || !runId || typeof runId !== 'string') throw deny(400, 'Identité d’exécution incomplète.');
    if (byRun.has(runId)) throw deny(409, 'Run déjà associé à un navigateur.');
    if (permissions.some(right => !PERMISSIONS.includes(right))) throw deny(400, 'Permission inconnue.');
    if ([...byRun.values()].filter(run => !run.ended).length >= maxRuns) throw deny(429, 'Nombre maximal de runs navigateur.');
    const token = randomBytes(32).toString('base64url');
    const run = { id: runId, agent, missionId, label: redact(label).slice(0, 80), priority: ['low', 'normal', 'high', 'urgent'].includes(priority) ? priority : 'normal', sensitive: sensitive === true, permissions: new Set(permissions), quota: { ...limits, ...own },
      used: { calls: 0, observe: 0, navigate: 0, interact: 0, open: 0, bytes: 0, denials: 0, flagged: 0 }, until: now() + Math.min(ttlMs, 20 * 60_000),
      session: null, workflow: null, engineToken: null, tabs: new Map(), reverse: new Map(), nextTab: 1, visited: new Set(), log: [], suspended: null, ended: false, chain: Promise.resolve(), started: now() };
    runs.set(hash(token), run);
    byRun.set(runId, run);
    return { token, until: run.until };
  }

  const shortTab = (run, uuid) => {
    if (!run.reverse.has(uuid)) { const id = 't' + run.nextTab++; run.reverse.set(uuid, id); run.tabs.set(id, uuid); }
    return run.reverse.get(uuid);
  };
  const tabOf = (run, short, active) => {
    const id = short ?? active;
    const uuid = run.tabs.get(id);
    if (!uuid) throw Object.assign(new Error('Onglet inconnu.'), { code: 'unknown_tab' });
    return uuid;
  };

  async function engineCall(run, action, params = {}) {
    if (!run.engineToken) throw Object.assign(new Error('Aucun navigateur ouvert : appelle browser_open.'), { code: 'not_open' });
    // Les appels d'un run sont sérialisés : une session « occupée » ne l'est que par une lecture du propriétaire (aperçu, mesures du Browser Center).
    // Ce n'est pas une erreur de l'agent : on réessaie brièvement avant de la lui montrer.
    for (let attempt = 0; ; attempt++) {
      try { return await engine.agentCommand(run.engineToken, { id: run.session, action, ...params }); }
      catch (error) {
        if (!(error.status === 409 && /Session indisponible/.test(error.message)) || attempt >= 8) throw error;
        await new Promise(resolve => setTimeout(resolve, 100 + attempt * 50));
      }
    }
  }
  async function listTabs(run) {
    const tabs = await engineCall(run, 'tabs');
    const overview = engine.overview().sessions.find(item => item.id === run.session);
    const active = overview?.activeTab;
    const items = tabs.map(tab => ({ tab: shortTab(run, tab.id), path: pathOf(tab.url), status: tab.status ?? null, active: tab.id === active }));
    for (const [short, uuid] of [...run.tabs]) if (!tabs.some(tab => tab.id === uuid)) { run.tabs.delete(short); }
    if (!items.some(item => item.active) && items[0]) items[0].active = true;
    run.active = items.find(item => item.active)?.tab ?? null;
    return items;
  }

  function annotate(run) {
    if (!run.session) return;
    engine.annotate?.(run.session, run.ended ? null : { agent: run.agent, mission: run.label || run.missionId.slice(0, 24), run: run.id.slice(0, 8),
      calls: run.used.calls, callsMax: run.quota.calls, denials: run.used.denials, flagged: run.used.flagged });
  }

  async function open(run, args) {
    if (run.session && run.engineToken) {
      const status = await engine.command({ action: 'status', id: run.session }).catch(() => ({ state: 'ended' }));
      if (status.state !== 'active') return fail('session_ended', 'La session navigateur est terminée (' + status.state + ').');
      return { ok: true, state: 'active', service: run.workflow, tabs: await listTabs(run), note: 'Navigateur déjà ouvert pour cette mission.' };
    }
    let state;
    if (!run.session) {
      let ticket;
      try { ticket = engine.request({ profile: run.agent, workflow: args.service, priority: run.priority, sensitive: run.sensitive }); }
      catch (error) {
        if (error.code === 'pool_refused') return fail('service_not_allowed', 'Ce parcours n’est pas ouvert dans le mode navigateur actuel. Travaille avec les pièces fournies.');
        if (error.status === 403) return fail('service_not_allowed', 'Ce parcours n’est pas autorisé pour ton rôle. Travaille avec les pièces fournies.');
        if (error.status === 409) return fail('profile_busy', 'Une session de ton profil existe déjà (ouverte par le propriétaire).');
        if (error.status === 503) return fail('engine_unavailable', 'Le moteur navigateur est arrêté.');
        return fail('open_failed', error.message);
      }
      run.session = ticket.id;
      run.workflow = args.service;
      state = ticket.state;
    } else {
      // Demande déjà en file : un nouvel appel reprend l'attente, il n'ouvre pas une seconde session.
      if (args.service !== run.workflow) return fail('invalid_arguments', 'Une demande est déjà en cours pour le parcours « ' + run.workflow + ' ».');
      state = (await engine.command({ action: 'status', id: run.session }).catch(() => ({ state: 'ended' }))).state;
      if (!['queued', 'starting', 'active'].includes(state)) { run.session = null; run.workflow = null; return fail('open_failed', 'La demande de navigateur a expiré (' + state + '). Rappelle browser_open.'); }
    }
    const deadline = now() + openWaitMs;
    while (state !== 'active') {
      if (now() >= deadline) {
        annotate(run);
        return { ok: true, state: 'queued', retry_after_seconds: 15, note: 'Les deux navigateurs sont occupés. Ta demande reste en file (5 minutes). Rappelle browser_open pour vérifier, ou continue sans navigateur.' };
      }
      await new Promise(resolve => setTimeout(resolve, pollMs));
      state = (await engine.command({ action: 'status', id: run.session }).catch(() => ({ state: 'ended' }))).state;
      if (!['queued', 'starting', 'active'].includes(state)) { run.session = null; run.workflow = null; return fail('open_failed', 'Le navigateur n’a pas pu démarrer (' + state + ').'); }
    }
    run.engineToken = engine.authorizeAgent({ id: run.session, profile: run.agent, workflow: args.service, missionId: run.missionId, runId: run.id, ttlMs: Math.max(1000, run.until - now()) });
    annotate(run);
    const tabs = await listTabs(run);
    return { ok: true, state: 'active', service: args.service, tabs, hint: 'Appelle browser_observe pour lire la page.' };
  }

  const resolveUrl = value => (value.startsWith('/') ? ORIGIN + value : value);

  const handlers = {
    browser_open: open,
    async browser_navigate(run, args) {
      const tab = tabOf(run, args.tab, run.active);
      const result = await engineCall(run, 'navigate', { tab, url: resolveUrl(args.url) });
      run.active = args.tab ?? run.active;
      return { ok: true, tab: args.tab ?? run.active, path: pathOf(result.url), http_status: result.status ?? null, readable: result.ok !== false,
        ...(result.status >= 400 ? { note: 'La page a répondu HTTP ' + result.status + '. Rapporte cette limite, ne la contourne pas.' } : {}) };
    },
    async browser_observe(run, args) {
      const { tab: _tab, ...rest } = args;
      const tab = tabOf(run, args.tab, run.active);
      const observation = await engineCall(run, 'observe', { tab, ...rest });
      if (observation.url) run.visited.add(observation.url);
      run.used.flagged += observation.security?.flaggedCount ?? 0;
      return { ok: true, tab: args.tab ?? run.active, ...observation };
    },
    async browser_click(run, args) {
      const before = await listTabs(run);
      const tab = tabOf(run, args.tab, run.active);
      const result = await engineCall(run, 'activate', { tab, ref: args.ref });
      await new Promise(resolve => setTimeout(resolve, 150));
      const after = await listTabs(run);
      const fresh = after.find(item => !before.some(known => known.tab === item.tab));
      const here = after.find(item => item.tab === (args.tab ?? run.active));
      return { ok: true, ref: args.ref, clicked: result.label, path: here?.path ?? null, http_status: here?.status ?? null, ...(fresh ? { new_tab: fresh.tab } : {}), note: 'Les refs précédentes peuvent être obsolètes : observe de nouveau avant le prochain clic.' };
    },
    async browser_type(run, args) {
      if (redact(args.text) !== args.text) return fail('sensitive_text', 'Texte refusé : il ressemble à un secret ou à une donnée personnelle.');
      const tab = tabOf(run, args.tab, run.active);
      const result = await engineCall(run, 'enter', { tab, ref: args.ref, text: args.text });
      return { ok: true, ref: args.ref, field: result.label, chars: result.chars };
    },
    async browser_scroll(run, args) {
      const tab = tabOf(run, args.tab, run.active);
      const params = args.direction === 'top' || args.direction === 'bottom' ? { to: args.direction } : { delta: (args.direction === 'up' ? -1 : 1) * (args.amount ?? 500) };
      await engineCall(run, 'scroll', { tab, ...params });
      return { ok: true, direction: args.direction };
    },
    async browser_wait(run, args) {
      const tab = tabOf(run, args.tab, run.active);
      const result = await engineCall(run, 'wait', { tab, ...(args.ms ? { ms: args.ms } : {}), ...(args.text ? { text: args.text } : {}) });
      return { ok: true, ...result };
    },
    async browser_back(run, args) {
      const tab = tabOf(run, args.tab, run.active);
      const result = await engineCall(run, 'back', { tab });
      return result.ok === false ? fail('no_history', 'Aucune page précédente dans cet onglet.') : { ok: true, path: pathOf(result.url), http_status: result.status ?? null };
    },
    async browser_tabs(run) { return { ok: true, tabs: await listTabs(run) }; },
    async browser_switch_tab(run, args) {
      const tab = tabOf(run, args.tab);
      await engineCall(run, 'focus', { tab });
      run.active = args.tab;
      return { ok: true, active: args.tab };
    },
    async browser_close(run, args) {
      if (args.tab) {
        await engineCall(run, 'closeTab', { tab: tabOf(run, args.tab) });
        await listTabs(run);
        return { ok: true, closed: args.tab, tabs: await listTabs(run) };
      }
      await release(run, 'closed_by_agent');
      return { ok: true, released: true, note: 'Navigateur libéré.' };
    }
  };

  const CODES = [[/Observation (suspendue|indisponible)|Aperçu suspendu/i, 'observation_suspended', 'Observation suspendue : la page contient une zone confidentielle ou saisie. Ne la contourne pas.'],
    [/L’agent est suspendu/i, 'suspended_by_owner', 'Le propriétaire a pris le contrôle du navigateur. Ne contourne pas : termine sans navigateur ou attends la reprise explicite.'],
    [/effet de bord/i, 'action_not_allowed', 'Action à effet de bord (achat, suppression, envoi, installation) : réservée à un humain.'],
    [/Destination|hors du parcours|hors périmètre|interdit/i, 'scope_denied', 'Destination hors du périmètre autorisé pour ce parcours.'],
    [/obsolète|inconnue : observer/i, 'stale_ref', 'Référence obsolète : observe de nouveau la page.'],
    [/Champ sensible/i, 'sensitive_field', 'Champ sensible : action refusée.'],
    [/Budget/i, 'rate_limited', 'Débit trop élevé : ralentis.'],
    [/Onglet inconnu|Aucun navigateur|Session (inconnue|indisponible)|Run navigateur/i, 'unavailable', null]];
  function mapError(error) {
    if (error.code === 'unknown_tab') return fail('unknown_tab', 'Onglet inconnu : appelle browser_tabs.');
    if (error.code === 'not_open') return fail('not_open', error.message);
    const message = String(error.message ?? '');
    for (const [pattern, code, text] of CODES) if (pattern.test(message)) return fail(code, text ?? message, { retryable: error.status === 409 });
    return fail(error.status === 403 ? 'forbidden' : 'failed', message.slice(0, 200), { retryable: error.status === 409 });
  }

  async function release(run, reason) {
    if (run.ended) return finished.get(run.id);
    run.ended = true;
    runs.forEach((value, key) => { if (value === run) runs.delete(key); });
    const control = run.session ? engine.overview().sessions.find(item => item.id === run.session)?.control : null;
    const summary = { runId: run.id, agent: run.agent, missionId: run.missionId, reason, workflow: run.workflow, used: { ...run.used }, visited: [...run.visited], calls: run.log.length, durationMs: now() - run.started, suspended: run.suspended };
    if (run.session) {
      if (control === 'manual') { engine.revokeAgentGrants?.(run.session); engine.annotate?.(run.session, null); summary.left = 'manual'; }
      else await engine.ownerCommand({ id: run.session, action: 'stop' }).catch(() => {});
    }
    finished.set(run.id, summary);
    if (finished.size > 50) finished.delete(finished.keys().next().value);
    return summary;
  }

  async function call(token, name, args) {
    const run = typeof token === 'string' && token.length === 43 ? runs.get(hash(token)) : null;
    if (!run || !live(run)) { if (run) await release(run, now() >= run.until ? 'expired' : 'revoked'); throw deny(401, 'Jeton navigateur invalide, expiré ou retiré.'); }
    const tool = TOOLS.find(item => item.name === name);
    const started = now();
    const record = (outcome, bytes = 0) => { run.log.push({ at: started, tool: name, outcome, ms: now() - started, bytes }); if (run.log.length > 200) run.log.shift(); annotate(run); };
    const refuse = (code, message, extra) => { run.used.denials += SECURITY_CODES.includes(code) ? 1 : 0; record(code); suspendIfInsistent(run, record); return fail(code, message, extra); };
    if (!tool) return refuse('unknown_tool', 'Outil inconnu.');
    if (run.suspended && name !== 'browser_close') return refuse('run_suspended', 'Accès navigateur suspendu pour ce run : ' + run.suspended);
    const problem = validateArguments(tool, args);
    if (problem) return refuse('invalid_arguments', problem);
    if (!run.permissions.has(tool.permission)) return refuse('permission_denied', 'Ton run n’a pas la permission « ' + tool.permission + ' ».');
    run.used.calls++;
    if (run.used.calls > run.quota.calls || run.used[tool.quota] >= run.quota[tool.quota] || run.used.bytes >= run.quota.bytes) {
      run.used.calls--; return refuse('quota_exceeded', 'Quota navigateur atteint pour ce run. Termine avec ce que tu as observé.');
    }
    run.used[tool.quota]++;
    const work = async () => {
      if (!live(run)) throw deny(401, 'Jeton navigateur invalide, expiré ou retiré.');
      try {
        if (name !== 'browser_open' && !run.engineToken) return fail('not_open', 'Aucun navigateur ouvert (ou demande encore en file) : appelle browser_open.');
        const result = await handlers[name](run, args ?? {});
        const text = JSON.stringify(result);
        run.used.bytes += Buffer.byteLength(text);
        if (result.ok === false) { run.used.denials += SECURITY_CODES.includes(result.error.code) ? 1 : 0; record(result.error.code); }
        else record('ok', Buffer.byteLength(text));
        return result;
      } catch (error) {
        if (error.status === 401) throw error;
        const mapped = mapError(error);
        if (['scope_denied', 'sensitive_field', 'action_not_allowed'].includes(mapped.error.code)) run.used.denials++;
        if (mapped.error.code === 'unavailable' && !engine.overview().sessions.some(item => item.id === run.session)) { run.engineToken = null; run.session = null; mapped.error.message = 'La session navigateur est terminée. Rappelle browser_open ou conclus sans navigateur.'; mapped.error.code = 'session_ended'; }
        record(mapped.error.code);
        return mapped;
      }
    };
    const result = (run.chain = run.chain.then(work, work));
    const settled = await result;
    suspendIfInsistent(run, record);
    return settled;
  }

  return {
    issue, call, summary: runId => finished.get(runId) ?? null, release: (runId, reason = 'ended') => { const run = byRun.get(runId); return run ? release(run, reason) : Promise.resolve(finished.get(runId) ?? null); },
    visited: runId => [...(byRun.get(runId)?.visited ?? finished.get(runId)?.visited ?? [])],
    status: () => [...byRun.values()].filter(run => !run.ended).map(run => ({ runId: run.id, agent: run.agent, missionId: run.missionId, session: run.session, used: { ...run.used }, suspended: run.suspended, until: run.until })),
    async halt() { halted = true; await Promise.allSettled([...byRun.values()].map(run => release(run, 'halted'))); },
    // Reprise : uniquement appelée par l'orchestrateur après la confirmation explicite du propriétaire.
    resume() { halted = false; }
  };
}
