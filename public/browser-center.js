const states = {
  queued: 'En file', starting: 'Démarrage', active: 'Actif', stopping: 'Arrêt en cours',
  stopped: 'Arrêté', idle: 'Mis en veille', expired: 'Session expirée', queue_expired: 'Attente expirée',
  launch_failed: 'Chromium indisponible', disconnected: 'Déconnecté', evicted: 'Libéré (inactivité)'
};
const modes = { pooled: 'Chromium partagé · contexte séparé', isolated: 'Chromium indépendant' };
const waits = {
  sessions_full: 'plafond de navigateurs simultanés atteint', contexts_full: 'plafond de contextes atteint', isolated_full: 'plafond de navigateurs indépendants atteint', memory_budget: 'budget mémoire atteint',
  memory_low: 'mémoire disponible insuffisante', host_recovering: 'Chromium partagé en récupération', cpu_high: 'budget CPU dépassé'
};
const modeChoices = [['isolated', 'Isolé : un Chromium par agent'], ['pooled', 'Mutualisé : contextes dans un Chromium (public seulement)'], ['hybrid', 'Hybride : automatique selon la sensibilité']];
const gio = mb => (mb / 1024).toFixed(1).replace('.', ',') + ' Gio';
const actions = {
  queued: 'Demande de session', active: 'Chromium démarré', take: 'Prise de contrôle',
  release: 'Contrôle rendu · agent en pause', pause: 'Agent en pause', resume: 'Agent autorisé',
  lease_expired: 'Contrôle manuel expiré', navigate: 'Navigation', click: 'Clic', pointer: 'Clic',
  fill: 'Saisie', type: 'Saisie', scroll: 'Défilement', newTab: 'Nouvel onglet', closeTab: 'Onglet fermé',
  observe: 'Lecture de la page', activate: 'Activation d’un contrôle', enter: 'Validation (Entrée)', wait: 'Attente', back: 'Retour', focus: 'Sélection d’un champ'
};
const time = at => new Date(at).toLocaleTimeString('fr-FR');

async function post(path, data, lease, access) {
  const response = await fetch('/api/browser/' + path, {
    method: 'POST', cache: 'no-store', credentials: 'same-origin',
    headers: { 'content-type': 'application/json', ...(lease && { 'x-archipel-browser-lease': lease }), ...(access && { 'x-archipel-browser-access': access }) },
    body: JSON.stringify(data)
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error), { status: response.status });
  return result;
}

export function browserCenter({ h, profiles, profile, onLeave, openAccounts }) {
  const labels = new Map(profiles.map(item => [item.slug, item.displayName]));
  let selected = profile || profiles[0]?.slug;
  let accessToken = '', authority, locked = false;
  let workflowId = '', tab, pinned, session, lease, timer, destroyed = false, running = false, pending = false;
  let full = false, metricsAt = 0, signature = '', frameKey = '';
  // Aperçu : image binaire (pas de Base64 dans du JSON) et fréquence adaptative. Une image identique n'est pas retransmise (clé d'image),
  // l'intervalle s'allonge tant que la page ne change pas et revient au minimum à la moindre action ou prise de contrôle.
  let frameUrl = '', frameHash = '', idleStep = 0, lastEventAt = 0, previewMs = 700;
  const BACKOFF = [1, 1.5, 2.5, 4, 6];
  const error = h('p', { class: 'err', role: 'status' });
  const status = h('p', { class: 'note', role: 'status' }, 'Vérification du moteur…');
  const roster = h('div', { class: 'browser-roster', 'aria-label': 'Navigateurs des agents' });
  const tools = h('div', { class: 'browser-controls' });
  const metric = h('p', { class: 'note' });
  const gate = h('div', { class: 'browser-auth', hidden: true });
  const shares = h('div', { class: 'browser-history' });
  const issued = h('p', { class: 'note', role: 'status' });
  const history = h('div', { class: 'browser-history' });
  const location = h('p', { class: 'browser-location' });
  const image = h('img', { alt: 'Aperçu du navigateur', hidden: true, draggable: 'false' });
  const marker = h('span', { class: 'browser-marker', hidden: true, 'aria-hidden': 'true' });
  const placeholder = h('p', {}, 'Aucun aperçu disponible.');
  const stage = h('div', { class: 'browser-stage' }, image, marker, placeholder);
  const preview = h('div', { class: 'browser-preview' }, stage);
  const resourceLine = h('p', { class: 'note', role: 'status', 'data-resources': '' });
  const settingsPanel = h('details', { class: 'browser-settings', hidden: true });
  const egressPanel = h('details', { class: 'browser-settings browser-egress', hidden: true });
  let egressKey = '';
  let settingsKey = '', resourcesAt = 0, lastCpu = null, resourceText = '';

  // Mesure réelle des Chromium (propriétaire) toutes les 10 s : un Chromium partagé n'est compté qu'une fois.
  async function pollResources() {
    if (!authority?.owner || Date.now() < resourcesAt) return;
    resourcesAt = Date.now() + 10_000;
    const list = await send('resources', {}).catch(() => null);
    if (!list) return;
    const rss = list.reduce((sum, item) => sum + (item.rssBytes ?? 0), 0), cpu = list.reduce((sum, item) => sum + (item.cpuSeconds ?? 0), 0), at = performance.now();
    const load = lastCpu && at - lastCpu.at > 1000 ? ' · CPU ' + (Math.max(0, cpu - lastCpu.seconds) / ((at - lastCpu.at) / 1000)).toFixed(2).replace('.', ',') + ' cœur' : '';
    lastCpu = { at, seconds: cpu };
    resourceText = list.length ? 'Chromium : RAM ' + Math.round(rss / 1048576) + ' Mio (jeu de travail, hôte partagé compté une fois)' + load : 'aucun Chromium en cours';
  }

  // Sortie réseau (Phase 14.2) : état du proxy et de la porte de sécurité, connexions autorisées ou refusées, trafic, arrêt d'urgence. Propriétaire seulement ; aucun jeton ni adresse IP n'est reçu.
  const GATE = { gate_not_configured: 'porte non branchée', gate_error: 'porte en erreur', status_unavailable: 'état de sécurité indisponible', emergency_stop: 'arrêt d’urgence actif', recovering: 'récupération des processus en cours',
    registry_missing: 'registre durable absent', registry_write_errors: 'erreurs d’écriture du registre', recovery_pending: 'récupération pas encore faite', residual_processes: 'processus résiduels', unidentified_processes: 'processus non identifiés',
    recovery_errors: 'erreurs de récupération', registry_corrupt: 'registre corrompu', recovery_incomplete: 'récupération incomplète', unregistered_processes: 'processus lancé sans inscription au registre' };
  const DENY = { proxy_auth_required: 'jeton absent ou invalide', egress_closed: 'sortie fermée', not_allowlisted: 'hôte hors liste blanche', not_granted: 'hôte hors autorisation', port_not_allowed: 'port interdit', resolved_non_public: 'adresse privée ou réservée',
    ipv6_disabled: 'IPv6 désactivé', limit_exceeded: 'plafond atteint', method_not_allowed: 'méthode refusée', malformed_request: 'requête mal formée', handshake_timeout: 'requête incomplète', too_many_pending: 'trop de connexions en attente',
    resolution_failed: 'résolution impossible', resolution_timeout: 'résolution trop lente', dial_failed: 'destination injoignable', dial_timeout: 'destination trop lente', invalid_hostname: 'nom invalide', invalid_url: 'adresse invalide',
    ip_literal: 'adresse IP directe', credentials_not_allowed: 'identifiants dans l’adresse', internal_error: 'erreur interne', emergency_stop: 'arrêt d’urgence', gate_closed: 'porte fermée', byte_cap: 'plafond d’octets', expired: 'autorisation expirée',
    duration: 'durée maximale', idle: 'inactivité', revoked: 'autorisation retirée', peer_closed: 'fermeture normale', error: 'erreur', closed: 'fermeture' };
  const label = (map, code) => (map[code] ? map[code] + ' (' + code + ')' : String(code));
  const kio = n => (n / 1024).toFixed(n >= 10240 ? 0 : 1).replace('.', ',') + ' Kio';
  const counts = obj => Object.entries(obj ?? {}).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([code, n]) => label(DENY, code) + ' × ' + n).join(' · ') || 'aucun';
  function renderEgress(egress) {
    if (!authority?.owner || !egress) { egressPanel.hidden = true; return; }
    egressPanel.hidden = false;
    const key = JSON.stringify(egress);
    if (key === egressKey) return;
    egressKey = key;
    const reasons = egress.gate?.reasons ?? [];
    const line = (text, cls) => h('p', { class: cls ?? 'note' }, text);
    const rows = (egress.journal ?? []).slice().reverse().slice(0, 10).map(entry => h('li', {},
      new Date(entry.t).toLocaleTimeString('fr-FR') + ' · ' + (entry.outcome === 'allowed' ? 'autorisé' : entry.outcome === 'denied' ? 'refusé' : 'fermé') + ' · ' + label(DENY, entry.reason) + (entry.host ? ' · ' + entry.host : '')));
    egressPanel.replaceChildren(
      h('summary', {}, 'Sortie réseau · ' + (!egress.enabled ? 'désactivée' : egress.state === 'open' && egress.gate?.open ? 'ouverte' : 'fermée') + (egress.halted ? ' · arrêt d’urgence' : '')),
      line('Proxy : ' + (egress.enabled ? 'en écoute (inscrit au registre durable)' : 'non démarré — la navigation externe reste désactivée') + ' · IPv6 ' + (egress.ipv6 ? 'activé' : 'désactivé') + ' · autorisations actives : ' + (egress.grants?.active ?? 0)),
      line('Porte de sécurité : ' + (egress.gate?.open ? 'ouverte' : 'fermée' + (reasons.length ? ' — ' + reasons.map(code => label(GATE, code)).join(', ') : ''))),
      egress.halted ? line('Arrêt d’urgence depuis ' + (egress.haltedAt ? new Date(egress.haltedAt).toLocaleString('fr-FR') : '—') + ' : toutes les connexions ont été coupées et les autorisations révoquées. La reprise exige votre confirmation et ne restaure aucune ancienne autorisation.', 'note browser-egress-halt') : null,
      line('Connexions : ' + (egress.connections?.active ?? 0) + ' active(s) · ' + (egress.connections?.pending ?? 0) + ' en cours · ' + (egress.totals?.allowed ?? 0) + ' autorisée(s) · ' + (egress.totals?.denied ?? 0) + ' refusée(s) · trafic ↑ ' + kio(egress.totals?.bytesUp ?? 0) + ' ↓ ' + kio(egress.totals?.bytesDown ?? 0)),
      line('Refus par motif : ' + counts(egress.deniedByReason)),
      line('Fermetures par motif : ' + counts(egress.closedByReason)),
      rows.length ? h('ul', { class: 'browser-egress-log', 'aria-label': 'Journal récent de la sortie réseau' }, ...rows) : line('Aucune connexion enregistrée.'));
  }

  // Réglages du propriétaire. Ce sont des limites APPLICATIVES : elles retardent ou refusent un démarrage. Les limites système réelles
  // (mémoire, CPU et PID du conteneur) restent celles de Docker et ne sont ni remplacées ni assouplies ici.
  function renderSettings(settings, hardMax = 2) {
    settingsPanel.hidden = false;
    const key = JSON.stringify(settings);
    if (key === settingsKey || settingsPanel.contains(document.activeElement)) return;
    settingsKey = key;
    const field = (label, name, value, min, max, hint) => h('label', {}, label, h('input', { type: 'number', name, value: String(value), min: String(min), max: String(max), step: '1', required: true, title: hint ?? '' }));
    const select = h('select', { name: 'mode', 'aria-label': 'Mode du navigateur' }, modeChoices.map(([value, label]) => h('option', { value, selected: value === settings.mode }, label)));
    const form = h('form', { class: 'browser-settings-form', onsubmit: event => {
      event.preventDefault();
      const read = name => Number(form.elements[name].value);
      void act(async () => {
        await send('settings', { mode: select.value, maxSessions: read('maxSessions'), maxContexts: read('maxContexts'), maxIsolated: read('maxIsolated'), memoryBudgetMb: read('memoryBudgetMb'), cpuBudgetPct: read('cpuBudgetPct'), maxTabs: read('maxTabs'),
          idleMs: read('idleMinutes') * 60_000, previewMs: read('previewMs'), previewQuality: read('previewQuality') });
        settingsKey = '';
      });
    } },
      h('label', {}, 'Mode', select),
      field('Navigateurs simultanés au plus (tous modes)', 'maxSessions', settings.maxSessions, 1, hardMax, 'Plafond global : 1 ou ' + hardMax + '. Il ne peut pas être relevé depuis l’interface.'), field('Contextes actifs au plus', 'maxContexts', settings.maxContexts, 1, 16), field('Chromium indépendants au plus', 'maxIsolated', settings.maxIsolated, 0, 4),
      field('Budget mémoire (Mo)', 'memoryBudgetMb', settings.memoryBudgetMb, 256, 16384), field('Budget CPU (% d’un cœur, 0 = aucun)', 'cpuBudgetPct', settings.cpuBudgetPct, 0, 1600),
      field('Onglets par agent au plus', 'maxTabs', settings.maxTabs, 1, 6), field('Inactivité avant fermeture (min)', 'idleMinutes', Math.max(1, Math.round(settings.idleMs / 60_000)), 1, 30),
      field('Intervalle d’aperçu (ms)', 'previewMs', settings.previewMs, 500, 10_000), field('Qualité d’aperçu (30–85)', 'previewQuality', settings.previewQuality, 30, 85),
      h('button', { type: 'submit', class: 'primary' }, 'Appliquer'),
      h('p', { class: 'note' }, 'Limites applicatives : elles retardent ou refusent un démarrage, sans couper les sessions en cours. Les limites réelles du conteneur (mémoire, CPU, processus) et l’arrêt d’urgence ne changent pas. Un service sensible n’entre jamais dans le navigateur partagé.'));
    settingsPanel.replaceChildren(h('summary', {}, 'Réglages du moteur navigateur'), form);
  }
  const panel = h('section', { class: 'browser-center' },
    profile ? false : h('h2', {}, 'Browser Center'),
    openAccounts && h('div', {}, h('button', { type: 'button', onclick: openAccounts }, 'Comptes navigateur')), status, resourceLine, error, gate, roster, tools, issued, location, metric, preview, settingsPanel, egressPanel, shares, history);

  const button = (text, fn, attrs = {}, detail) => h('button', { type: 'button', onclick: fn, ...attrs }, text, detail);
  const send = (path, data, lease) => post(path, data, lease, accessToken);
  const command = (action, data = {}, id = session?.id, token = lease?.token) =>
    send('command', { id, action, ...data }, token);

  async function frameRequest(id, tabId) {
    const response = await fetch('/api/browser/frame', {
      method: 'POST', cache: 'no-store', credentials: 'same-origin',
      headers: { 'content-type': 'application/json', ...(lease?.token && { 'x-archipel-browser-lease': lease.token }), ...(accessToken && { 'x-archipel-browser-access': accessToken }) },
      body: JSON.stringify({ id, tab: tabId, ...(frameHash && { since: frameHash }) })
    });
    if (response.status === 204) return { unchanged: true };
    if (!response.ok) { const body = await response.json().catch(() => ({})); throw Object.assign(new Error(body.error ?? 'Aperçu indisponible.'), { status: response.status }); }
    return { blob: await response.blob(), key: response.headers.get('x-archipel-frame-key') };
  }

  function clearFrame(message = 'Aucun aperçu disponible.') {
    if (frameUrl) URL.revokeObjectURL(frameUrl);
    frameUrl = ''; frameHash = '';
    image.removeAttribute('src');
    image.hidden = true;
    marker.hidden = true;
    placeholder.hidden = false;
    placeholder.textContent = message;
  }

  function relinquish() {
    const current = lease;
    lease = undefined;
    if (current) void command('release', {}, current.id, current.token).catch(() => {});
  }

  function exitFull() {
    full = false;
    preview.classList.remove('browser-full');
  }

  const fullscreenExit = button('Quitter le plein écran', exitFull, { class: 'browser-full-exit' });
  preview.prepend(fullscreenExit);
  function escape(event) {
    if (event.key === 'Escape' && full) {
      event.stopImmediatePropagation();
      exitFull();
      tools.querySelector('[data-fullscreen]')?.focus();
    }
  }
  const visibility = () => { if (document.hidden) clearFrame(); else void refresh(); };
  document.addEventListener('visibilitychange', visibility);
  document.addEventListener('keydown', escape, true);
  onLeave(() => {
    destroyed = true;
    clearTimeout(timer);
    relinquish();
    clearFrame();
    exitFull();
    document.removeEventListener('keydown', escape, true);
    document.removeEventListener('visibilitychange', visibility);
  });

  async function act(fn) {
    if (pending || destroyed) return;
    pending = true;
    error.textContent = '';
    idleStep = 0; // une action du propriétaire : revenir à la fréquence d'aperçu normale
    try { await fn(); } catch (problem) { if (!destroyed) error.textContent = problem.message; }
    finally { pending = false; if (!destroyed) void refresh(); }
  }

  function choose(slug) {
    relinquish();
    selected = slug;
    workflowId = '';
    session = undefined;
    tab = undefined;
    signature = '';
    frameKey = '';
    clearFrame();
    void refresh();
  }

  function render(data) {
    authority = data.access;
    previewMs = data.engine?.settings?.previewMs ?? 700;
    gate.hidden = true;
    if (!authority.owner) selected = profile ?? data.profiles[0];
    session = data.sessions.find(item => item.profile === selected);
    if (lease && (lease.id !== session?.id || session.control !== 'manual')) lease = undefined;
    // L'aperçu suit l'onglet réellement actif (celui de l'agent) tant que le propriétaire n'a pas choisi lui-même un onglet de cette session.
    if (pinned?.session !== session?.id) pinned = undefined;
    tab = session?.tabs.find(item => item.id === pinned?.tab)?.id ?? session?.activeTab ?? session?.tabs[0]?.id;
    const currentTab = session?.tabs.find(item => item.id === tab);
    const url = currentTab?.url;
    const nextFrameKey = [session?.id, tab, url].join('|');
    if (nextFrameKey !== frameKey) {
      frameKey = nextFrameKey;
      clearFrame(session?.state === 'active' ? 'En attente de la première image…' : 'Aucun aperçu disponible.');
    }
    const queue = data.sessions.filter(item => item.state === 'queued');
    const active = data.sessions.filter(item => ['starting', 'active', 'stopping'].includes(item.state)).length;
    const engineInfo = data.engine;
    status.textContent = data.halted ? 'Navigateur arrêté · redémarrage du Studio requis.' : authority.owner
      ? (engineInfo
        ? active + ' agent(s) en navigation · ' + engineInfo.hosts + ' Chromium partagé (' + engineInfo.contexts + ' contexte(s)) · ' + (engineInfo.isolated + (data.privateActive ?? 0)) + ' Chromium indépendant(s) · ' + queue.length + ' en file'
        : (active + (data.privateActive ?? 0)) + ' navigateur(s) · ' + queue.length + ' en attente')
      : 'Accès limité à la session partagée';
    if (authority.owner && engineInfo) {
      const limits = engineInfo.settings;
      if (engineInfo.hosts + engineInfo.isolated + (data.privateActive ?? 0) === 0) resourceText = '';
      resourceLine.textContent = 'Mode ' + (modeChoices.find(item => item[0] === limits.mode)?.[1].split(' :')[0] ?? limits.mode).toLowerCase() + ' · au plus ' + limits.maxSessions + ' navigateur(s) simultané(s) · plafonds : ' + limits.maxContexts + ' contextes, ' + limits.maxIsolated + ' indépendants · RAM disponible ' + gio(engineInfo.availableMb) +
        ' (limite applicative : budget ' + gio(limits.memoryBudgetMb) + ', réserve ' + gio(limits.reserveMb) + ')' + (resourceText ? ' · ' + resourceText : '');
      renderSettings(engineInfo.settings, engineInfo.hardMaxSessions);
    } else { resourceLine.textContent = ''; settingsPanel.hidden = true; }
    renderEgress(data.egress);
    const sample = session?.metric;
    metric.textContent = session?.state === 'active' ? (sample
      ? (sample.shared ? 'Chromium partagé (toutes ses sessions) : ' : '') + 'CPU ' + (sample.cpuCores == null ? 'en mesure' : sample.cpuCores.toFixed(2) + ' cœur') +
        ' · RAM ' + (sample.rssBytes == null ? 'indisponible' : Math.round(sample.rssBytes / 1048576) + ' Mio')
      : 'CPU et RAM en mesure') : '';
    const next = JSON.stringify([selected, data.halted, data.grants, authority, session && { ...session, metric: undefined }, tab, lease?.id, data.sessions.map(s => [s.profile, s.state, s.mode]), data.history]);
    if (next === signature) return;
    signature = next;
    roster.replaceChildren(...(profile || !authority.owner ? [] : [...labels].map(([slug, name]) => {
      const current = data.sessions.find(item => item.profile === slug);
      return button(name, () => choose(slug), { 'aria-pressed': String(selected === slug), 'data-state': current?.state ?? 'sleep' },
        h('small', {}, (states[current?.state] ?? 'En veille') + (current?.mode && current.state !== 'queued' ? ' · ' + (current.mode === 'pooled' ? 'partagé' : 'indépendant') : '')));
    })));
    const list = data.history.filter(item => item.profile === selected);
    const previousFailure = list[0]?.state === 'launch_failed';
    location.textContent = url ? url + (currentTab.status >= 400 ? ' · HTTP ' + currentTab.status : '') : (session?.state === 'active' ? 'Onglet vide' : '');
    if (!session && (!authority.owner || data.halted)) {
      tools.replaceChildren();
    } else if (!session) {
      const available = (data.workflows ?? []).filter(item => item.agents.includes(selected));
      const picker = h('select', { 'aria-label': 'Parcours fictif' }, h('option', { value: '' }, 'Bac à sable général'),
        available.map(item => h('option', { value: item.id, selected: item.id === workflowId }, item.name)));
      const goal = h('p', { class: 'note browser-wide' }, available.find(item => item.id === workflowId)?.task || '');
      picker.addEventListener('change', () => {
        workflowId = picker.value;
        goal.textContent = available.find(item => item.id === workflowId)?.task || '';
      });
      tools.replaceChildren(picker,
        button('Démarrer', () => act(() => send('session', { profile: selected, ...(workflowId && { workflow: workflowId }) })),
          { class: 'primary', disabled: !selected }), goal);
      if (previousFailure) clearFrame('Démarrage échoué · vérifiez l’installation de Chromium.');
    } else {
      const workflow = data.workflows?.find(item => item.id === session.workflow);
      const canStop = authority.owner || authority.permissions.includes('stop');
      const canControl = authority.owner || authority.permissions.includes('control');
      const controls = [h('strong', {}, (labels.get(selected) ?? selected) + ' · ' + states[session.state] + (workflow ? ' · ' + workflow.name : '')),
        canStop && button(session.state === 'queued' ? 'Retirer de la file' : 'Arrêt immédiat', () => {
          error.textContent = '';
          clearFrame('Arrêt demandé…');
          void command('stop').catch(problem => { if (!destroyed) error.textContent = problem.message; }).finally(refresh);
        }, { class: 'browser-stop' })];
      // Rattachement réel à une exécution d'agent (mission, appels, refus) : rien n'est affiché si le navigateur n'est pas piloté par un agent.
      if (session.agent) {
        const agent = session.agent;
        controls.push(h('span', { class: 'chip', 'data-agent-run': agent.run },
          'Mission : ' + agent.mission + ' · ' + agent.calls + '/' + agent.callsMax + ' appels · ' + agent.denials + ' refus' + (agent.flagged ? ' · ' + agent.flagged + ' contenu(s) suspect(s)' : '')));
      }
      if (session.mode) controls.push(h('span', { class: 'chip', 'data-mode': session.mode, title: session.modeReason ?? '' }, 'Mode : ' + modes[session.mode] + (session.priority && session.priority !== 'normal' ? ' · priorité ' + session.priority : '')));
      if (session.state === 'queued') controls.push(h('span', { class: 'chip' }, 'En attente d’une place' + (session.waiting ? ' : ' + (waits[session.waiting] ?? session.waiting) : '') + ' · les tâches sans navigateur continuent'));
      if (session.state === 'active') {
        const manual = Boolean(lease);
        const remote = session.control === 'manual' && !manual;
        controls.push(h('span', { class: 'chip' }, manual ? 'Contrôle manuel' : remote ? 'Contrôle dans une autre vue' : session.control === 'paused' ? 'Agent en pause' : 'Agent autorisé'));
        if (manual) {
          controls.push(button('Rendre le contrôle', () => act(async () => { await command('release'); lease = undefined; })));
        } else if (!remote && canControl) {
          controls.push(button('Prendre le contrôle', () => act(async () => {
            const id = session.id;
            const result = await command('take');
            if (destroyed || session?.id !== id) void command('release', {}, id, result.lease).catch(() => {});
            else lease = { id, token: result.lease };
          }), { class: 'primary' }));
          const paused = session.control === 'paused';
          controls.push(button(paused ? 'Reprendre l’agent' : 'Mettre l’agent en pause', () => act(() => command(paused ? 'resume' : 'pause'))));
        }
        controls.push(button('Plein écran', () => { full = true; preview.classList.add('browser-full'); fullscreenExit.focus(); }, { 'data-fullscreen': '', disabled: !url }));
        controls.push(...session.tabs.map((item, index) => button('Onglet ' + (index + 1), () => { tab = item.id; pinned = { session: session.id, tab: item.id }; signature = ''; void refresh(); },
          { 'aria-pressed': String(item.id === tab), title: item.url ?? 'Onglet vide' })));
        if (manual) {
          controls.push(button('Nouvel onglet', () => act(async () => { tab = (await command('newTab')).id; })));
          controls.push(button('Fermer l’onglet', () => act(() => command('closeTab', { tab })), { disabled: !tab }));
          const address = h('input', { type: 'url', required: true, maxlength: 256, value: url || workflow?.entry || 'https://archipel.test/', 'aria-label': 'Adresse fictive' });
          const text = h('input', { type: 'text', maxlength: 1000, placeholder: 'Texte fictif à saisir', 'aria-label': 'Texte fictif à saisir', autocomplete: 'off' });
          controls.push(h('form', { class: 'browser-entry', onsubmit: event => { event.preventDefault(); void act(() => command('navigate', { tab, url: address.value })); } },
            address, h('button', { type: 'submit', disabled: !tab }, 'Ouvrir')),
          h('form', { class: 'browser-entry', onsubmit: event => { event.preventDefault(); void act(async () => { await command('type', { tab, text: text.value }); text.value = ''; }); } },
            text, h('button', { type: 'submit', disabled: !url }, 'Saisir')),
          button('Défiler ↑', () => act(() => command('scroll', { tab, delta: -450 })), { disabled: !url }),
          button('Défiler ↓', () => act(() => command('scroll', { tab, delta: 450 })), { disabled: !url }));
        }
      }
      tools.replaceChildren(...controls);
    }
    const grantMode = h('select', { 'aria-label': 'Droits de la session partagée' },
      h('option', { value: 'view' }, 'Consultation'),
      h('option', { value: 'view,control' }, 'Consultation et contrôle'),
      h('option', { value: 'stop' }, 'Arrêt uniquement'));
    shares.replaceChildren(...(authority.owner ? [
      button('Arrêt global', () => act(async () => { await send('halt', {}); clearFrame('Navigateur arrêté.'); }), { class: 'browser-stop', disabled: data.halted }),
      button('Déconnexion navigateur', () => act(async () => { await post('auth/logout', {}); lock('Connexion requise.'); })),
      ...(session && !data.halted ? [
        grantMode,
        button('Créer un accès partagé', () => act(async () => {
          const result = await send('grant', { session: session.id, permissions: grantMode.value.split(','), seconds: 900 });
          issued.replaceChildren(h('label', {}, 'Code à transmettre au spectateur (15 min)', h('input', { readonly: true, value: result.token })));
        })),
        ...(data.grants ?? []).filter(grant => grant.session === session.id).map(grant =>
          button('Retirer l’accès · ' + new Date(grant.until).toLocaleTimeString('fr-FR'), () => act(async () => {
            await send('revoke', { id: grant.id });
            issued.replaceChildren();
          })))
      ] : [])
    ] : [button('Fermer l’accès partagé', () => { relinquish(); accessToken = ''; lock('Accès partagé fermé.'); })]));
    const events = session?.events ?? list[0]?.events ?? [];
    const eventRows = records => records.map(item => h('li', {}, h('time', {}, time(item.at)),
      ' · ' + (actions[item.action] ?? item.action) + (item.status >= 400 ? ' · HTTP ' + item.status : '') + (item.actor === 'owner' ? ' · manuel' : item.actor === 'agent' ? ' · agent' : '')));
    history.replaceChildren(
      h('h3', {}, 'File d’attente'), h('p', {}, queue.map(item => labels.get(item.profile) ?? item.profile).join(' → ') || 'Aucune demande en attente.'),
      h('h3', {}, 'Dernières actions'), events.length ? h('ul', {}, eventRows(events.slice(0, 10))) : h('p', {}, 'Aucune action.'),
      h('h3', {}, 'Historique des sessions'), list.length
        ? h('ul', {}, list.slice(0, 8).map(item => h('li', {}, h('details', {},
          h('summary', {}, time(item.started) + ' – ' + time(item.ended) + ' · ' + states[item.state]),
          h('ul', {}, eventRows(item.events))))))
        : h('p', {}, 'Aucune session terminée.'));
  }

  image.addEventListener('click', event => {
    if (!lease || image.hidden || image.dataset.key !== frameKey) return;
    const rect = image.getBoundingClientRect();
    const x = Math.floor((event.clientX - rect.left) / rect.width * 1280);
    const y = Math.floor((event.clientY - rect.top) / rect.height * 720);
    void act(() => command('pointer', { tab, x, y }));
  });

  function lock(message) {
    locked = true;
    signature = '';
    clearFrame(message);
    tools.replaceChildren();
    roster.replaceChildren();
    history.replaceChildren();
    shares.replaceChildren();
    issued.replaceChildren();
    status.textContent = message;
    gate.hidden = false;
    const pass = h('input', { type: 'password', required: true, autocomplete: 'current-password', maxlength: 1024 });
    const ticket = h('input', { type: 'password', required: true, autocomplete: 'off', maxlength: 43 });
    const form = (label, field, submit, handler) => h('form', { onsubmit: event => {
      event.preventDefault();
      if (pending) return;
      const secret = field.value;
      field.value = '';
      void act(async () => {
        await handler(secret);
        locked = false;
        gate.hidden = true;
      });
    } }, h('label', {}, label, field), h('button', { type: 'submit' }, submit));
    gate.replaceChildren(
      form('Mot de passe propriétaire', pass, 'Se connecter', async password => { await post('auth/login', { password }); accessToken = ''; }),
      form('Code de session partagée', ticket, 'Voir la session', async token => { await post('overview', {}, undefined, token); accessToken = token; }));
  }

  async function refresh() {
    if (destroyed || running || pending || locked) return;
    clearTimeout(timer);
    if (document.hidden) {
      clearFrame();
      timer = setTimeout(refresh, 1000);
      return;
    }
    running = true;
    try {
      const data = await send('overview', {});
      if (destroyed || pending) return;
      render(data);
      const current = session;
      const watchedTab = tab;
      if (current?.state !== 'active') return;
      const latest = current.events[0]?.at ?? 0;
      if (latest !== lastEventAt) { lastEventAt = latest; idleStep = 0; } // l'agent ou le propriétaire vient d'agir : fréquence normale
      const url = current.tabs.find(item => item.id === watchedTab)?.url;
      const key = frameKey;
      if (url && (authority.owner || authority.permissions.includes('view'))) {
        try {
          const frame = await frameRequest(current.id, watchedTab);
          if (!destroyed && !document.hidden && !pending && key === frameKey && selected === current.profile && tab === watchedTab) {
            if (frame.blob) {
              const next = URL.createObjectURL(frame.blob), old = frameUrl;
              frameUrl = next; frameHash = frame.key ?? '';
              image.src = next;
              if (old) URL.revokeObjectURL(old);
              idleStep = 0;
            } else idleStep = Math.min(idleStep + 1, BACKOFF.length - 1);
            image.hidden = false;
            image.dataset.key = key;
            placeholder.hidden = true;
            const click = current.events.find(item => item.tab === tab && Number.isFinite(item.x) && Date.now() - item.at < 2800);
            marker.hidden = !click;
            if (click) {
              marker.style.left = (click.x / 12.8) + '%';
              marker.style.top = (click.y / 7.2) + '%';
            }
          }
        } catch (problem) { if (!destroyed && key === frameKey) clearFrame(problem.status === 403 && /suspendu/.test(problem.message) ? 'Aperçu suspendu : la page affichée est confidentielle ou signalée.' : 'Aperçu momentanément indisponible.'); }
      }
      if (!destroyed && !pending) await pollResources();
      if (!destroyed && !pending && Date.now() > metricsAt && (authority.owner || authority.permissions.includes('view'))) {
        metricsAt = Date.now() + 7000;
        await command('metrics', {}, current.id).catch(() => {});
      }
    } catch (problem) {
      if (destroyed) return;
      if ([401, 403].includes(problem.status)) { accessToken = ''; lease = undefined; lock('Connexion navigateur requise ou accès retiré.'); return; }
      signature = '';
      session = undefined;
      tools.replaceChildren();
      history.replaceChildren();
      roster.replaceChildren(...(profile ? [] : [...labels.values()].map(name => h('span', {}, name + ' · Indisponible'))));
      location.textContent = '';
      metric.textContent = '';
      status.textContent = 'Moteur navigateur indisponible.';
      clearFrame(problem.status === 404 ? 'Le moteur est désactivé sur ce serveur.' : 'Connexion au moteur interrompue.');
    } finally {
      running = false;
      if (!destroyed && !locked) timer = setTimeout(refresh, session?.state === 'active' ? Math.round(previewMs * (lease ? 1 : BACKOFF[idleStep])) : 900);
    }
  }
  void refresh();
  return panel;
}

