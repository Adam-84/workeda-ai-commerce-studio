const names = {
  authentication_denied: 'Connexion refusée', factor_required: 'Second facteur demandé',
  signed_in: 'Connexion manuelle validée', signed_out: 'Déconnexion', session_revoked: 'Session et droits révoqués',
  session_expired: 'Session expirée', permission_granted: 'Autorisation accordée', permission_revoked: 'Autorisation retirée',
  permission_expired: 'Autorisation expirée', preference_cookie_removed: 'Préférence supprimée',
  session_cookie_removed: 'Cookie de connexion supprimé', profile_cleared: 'Profil de navigation effacé',
  access_denied: 'Accès refusé', access_verified: 'Accès privé vérifié', access_failed: 'Vérification privée interrompue'
};
const format = at => new Date(at).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' });

export function accountCenter({ h, profiles, onLeave }) {
  const agentNames = new Map(profiles.map(item => [item.slug, item.displayName]));
  let key = '', closed = false, busy = false, verifying = false, selected, stage = 'password', data;
  onLeave(() => { closed = true; key = ''; slot.replaceChildren(); });
  const button = (text, fn, className) => h('button', { type: 'button', class: className, onclick: fn }, text);
  const error = h('p', { class: 'err', role: 'alert' });
  const status = h('p', { class: 'note', role: 'status' });
  const slot = h('div', { class: 'account-content' });

  async function send(command) {
    const response = await fetch('/api/browser/accounts', {
      method: 'POST', credentials: 'same-origin', cache: 'no-store',
      headers: { 'content-type': 'application/json', 'x-archipel-owner-key': key },
      body: JSON.stringify(command)
    });
    const body = await response.json();
    if (!response.ok) throw Object.assign(new Error(body.error), { status: response.status });
    return body;
  }

  async function act(task) {
    if (busy || closed) return;
    busy = true;
    error.textContent = '';
    try { await task(); } catch (problem) {
      if (!closed) {
        status.textContent = '';
        error.textContent = problem.status === 404 ? 'Account Center désactivé sur ce serveur.' : problem.message;
      }
    } finally { busy = false; }
  }

  async function refresh() {
    data = await send({ action: 'overview' });
    if (!closed) render();
  }

  function secretForm({ label, submit, handler, max = 200, numeric = false }) {
    const input = h('input', { type: 'password', required: true, maxlength: max, autocomplete: 'off',
      inputmode: numeric ? 'numeric' : 'text', spellcheck: 'false' });
    return h('form', { class: 'account-secret', autocomplete: 'off', onsubmit: event => {
      event.preventDefault();
      if (busy) return;
      const secret = input.value;
      input.value = '';
      void act(() => handler(secret));
    } }, h('label', {}, label, input), h('button', { type: 'submit', class: 'primary' }, submit));
  }

  function unlock() {
    slot.replaceChildren(secretForm({ label: 'Clé locale du propriétaire', submit: 'Ouvrir',
      handler: async secret => {
        key = secret;
        try { await refresh(); } catch (problem) { key = ''; throw problem; }
      } }));
  }

  function render() {
    const agentLabel = slug => agentNames.get(slug) ?? slug;
    const service = data.services.find(item => item.id === selected) ?? data.services[0];
    selected = service.id;
    const call = (action, extra) => send({ service: service.id, action, ...extra });
    const update = (action, extra, message = '') => act(async () => {
      await call(action, extra);
      if (closed) return;
      status.textContent = message;
      await refresh();
    });
    async function verify(grant) {
      if (verifying || busy || closed) return;
      verifying = true;
      status.textContent = 'Vérification privée en cours…';
      error.textContent = '';
      try {
        await call('verify', { agent: grant.agent });
        if (!closed && selected === service.id) status.textContent = 'Connexion fictive vérifiée dans Chromium.';
      } catch (problem) {
        if (!closed && selected === service.id) error.textContent = problem.message;
      } finally {
        verifying = false;
        if (!closed && key && !busy) await refresh().catch(() => {});
      }
    }
    const agent = h('select', { 'aria-label': 'Agent à autoriser' }, data.profiles.map(slug =>
      h('option', { value: slug }, agentLabel(slug))));
    const duration = h('select', { 'aria-label': 'Durée de l’autorisation' },
      h('option', { value: 15 }, '15 min'), h('option', { value: 60 }, '1 h'));
    const auth = stage === 'factor' ? secretForm({
      label: 'Code fictif à six chiffres', submit: 'Valider le second facteur', max: 6, numeric: true,
      handler: async code => {
        stage = 'password';
        try { await call('factor', { code }); } finally { if (!closed) await refresh(); }
      }
    }) : secretForm({ label: 'Mot de passe fictif', submit: 'Se connecter manuellement',
      handler: async password => {
        await call('begin', { password });
        if (!closed) { stage = 'factor'; await refresh(); }
      } });
    const controls = service.expires ? h('div', { class: 'account-actions' },
      button('Se déconnecter', () => update('logout')),
      button('Révoquer la session et ses droits', () => { stage = 'password'; void update('revoke'); }, 'browser-stop'),
      button('Supprimer le cookie de connexion', () => update('clearCookie', { cookie: 'session' })),
      button('Supprimer la préférence', () => update('clearCookie', { cookie: 'preference' }))) : auth;
    slot.replaceChildren(
      h('div', { class: 'tabs', 'aria-label': 'Services configurés' }, data.services.map(item =>
        h('button', { type: 'button', 'aria-pressed': String(item.id === selected), onclick: () => {
          if (busy) return;
          selected = item.id;
          stage = 'password';
          status.textContent = '';
          error.textContent = '';
          render();
        } }, item.label))),
      h('h3', {}, service.label),
      h('p', { class: 'browser-location' }, service.origin),
      h('p', { class: 'note' }, service.expires ? 'Session manuelle jusqu’au ' + format(service.expires) : 'Déconnecté'),
      controls,
      !service.expires && h('div', { class: 'account-actions' },
        button('Supprimer la préférence', () => update('clearCookie', { cookie: 'preference' })),
        button('Révoquer les droits', () => { stage = 'password'; void update('revoke'); }, 'browser-stop')),
      h('h3', {}, 'Autorisations par agent'),
      h('div', { class: 'account-actions' }, agent, duration,
        button('Autoriser', () => update('grant', { agent: agent.value, minutes: Number(duration.value) }, 'Autorisation enregistrée.'))),
      service.grants.length ? h('ul', {}, service.grants.map(grant => h('li', { class: 'account-actions' },
        h('span', {}, agentLabel(grant.agent) + ' · jusqu’au ' + format(grant.expires)),
        service.expires && button('Vérifier en privé', () => void verify(grant)),
        button('Retirer', () => update('revokeGrant', { agent: grant.agent }, 'Autorisation retirée.')))))
        : h('p', { class: 'note' }, 'Aucun agent autorisé sur ce domaine.'),
      h('h3', {}, 'Profil de navigation automatique'),
      button('Fermer et effacer le profil sélectionné', () => {
        const name = agentLabel(agent.value);
        if (window.confirm('Fermer et effacer le profil de navigation de ' + name + ' ?')) void update('clearProfile', { agent: agent.value }, 'Profil effacé.');
      }),
      h('h3', {}, 'Journal des accès'),
      data.history.length ? h('ul', {}, data.history.slice(0, 20).map(item =>
        h('li', {}, format(item.at) + ' · ' + (data.services.find(s => s.id === item.service)?.label ?? 'Navigation') +
          (item.agent ? ' · ' + agentLabel(item.agent) : '') + ' · ' + names[item.action])))
        : h('p', { class: 'note' }, 'Aucun accès enregistré.'),
      button('Verrouiller', () => { key = ''; data = undefined; stage = 'password'; status.textContent = ''; unlock(); })
    );
  }
  unlock();
  return h('section', { class: 'browser-center account-center' }, h('h2', {}, 'Account Center'),
    h('p', { class: 'note' }, 'Comptes fictifs · connexion privée du propriétaire'), error, status, slot);
}
