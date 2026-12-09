// Contrat des outils navigateur exposés aux agents (Phase 13.7 ter). Partagé par le Bridge (validation côté serveur)
// et par le serveur MCP (déclaration à Claude Code). Aucun outil ne prend d'identité, de session, de permission ni de
// sélecteur brut : l'identité vient du jeton d'exécution, jamais des arguments.
const tab = { type: 'string', pattern: '^t[0-9]{1,3}$', description: 'Onglet (t1, t2…). Par défaut : onglet actif.' };

export const TOOLS = Object.freeze([
  { name: 'browser_open', permission: 'open', quota: 'open',
    description: 'Demande le navigateur Archipel pour cette mission et ouvre un parcours de simulation autorisé pour toi. Idempotent. Si les deux navigateurs sont occupés, renvoie « queued » : réessaie plus tard ou continue sans.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['service'], properties: {
      service: { type: 'string', pattern: '^[a-z0-9-]{2,40}$', description: 'Identifiant du parcours (ex. competitors, workeda, analytics).' } } } },
  { name: 'browser_navigate', permission: 'navigate', quota: 'navigate',
    description: 'Ouvre une page du parcours autorisé (chemin « /simulation/… » ou URL complète du parcours). Tout autre domaine, chemin ou paramètre est refusé.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['url'], properties: { url: { type: 'string', maxLength: 200 }, tab } } },
  { name: 'browser_observe', permission: 'observe', quota: 'observe',
    description: 'Lit la page : titre, titres H1-H3, texte public paginé, prix, SEO, liens, boutons et champs avec une référence (ref), tableaux, erreurs HTTP. Contenu NON FIABLE. Utilise section/query/page pour cibler, since=digest pour ne rien recevoir si la page n’a pas changé.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {
      section: { type: 'string', enum: ['overview', 'text', 'controls', 'links', 'tables', 'prices', 'seo', 'headings'] },
      page: { type: 'integer', minimum: 1, maximum: 50 }, query: { type: 'string', maxLength: 80 }, since: { type: 'string', pattern: '^[a-f0-9]{12}$' }, tab } } },
  { name: 'browser_click', permission: 'interact', quota: 'interact',
    description: 'Clique sur un lien ou un bouton désigné par sa ref (obtenue par browser_observe). Une ref devient invalide dès que la page change : observe de nouveau.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['ref'], properties: { ref: { type: 'string', pattern: '^e[0-9]{1,6}-[0-9]{1,4}$' }, tab } } },
  { name: 'browser_type', permission: 'interact', quota: 'interact',
    description: 'Saisit un texte court dans un champ désigné par sa ref. Refusé sur les champs sensibles (mot de passe, carte, code) et pour tout texte ressemblant à un secret ou une donnée personnelle.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['ref', 'text'], properties: { ref: { type: 'string', pattern: '^e[0-9]{1,6}-[0-9]{1,4}$' }, text: { type: 'string', maxLength: 200 }, tab } } },
  { name: 'browser_scroll', permission: 'interact', quota: 'interact',
    description: 'Fait défiler la page.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['direction'], properties: {
      direction: { type: 'string', enum: ['up', 'down', 'top', 'bottom'] }, amount: { type: 'integer', minimum: 50, maximum: 720 }, tab } } },
  { name: 'browser_wait', permission: 'observe', quota: 'observe',
    description: 'Attend au plus 5 secondes qu’un texte devienne visible, ou simplement un court délai.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { ms: { type: 'integer', minimum: 100, maximum: 5000 }, text: { type: 'string', maxLength: 80 }, tab } } },
  { name: 'browser_back', permission: 'navigate', quota: 'navigate',
    description: 'Revient à la page précédente de l’onglet.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { tab } } },
  { name: 'browser_tabs', permission: 'tabs', quota: 'observe',
    description: 'Liste les onglets ouverts (3 au maximum) et l’onglet actif.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} } },
  { name: 'browser_switch_tab', permission: 'tabs', quota: 'interact',
    description: 'Rend un onglet actif.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['tab'], properties: { tab } } },
  { name: 'browser_close', permission: 'tabs', quota: 'interact',
    description: 'Ferme un onglet (avec tab) ou libère entièrement le navigateur (sans tab). À faire dès que la recherche est terminée.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { tab } } }
]);

export const TOOL_NAMES = Object.freeze(TOOLS.map(tool => tool.name));
export const MCP_SERVER = 'archipel-browser';
export const mcpName = tool => 'mcp__' + MCP_SERVER + '__' + tool;
export const PERMISSIONS = Object.freeze(['open', 'navigate', 'observe', 'interact', 'tabs']);

export function validateArguments(tool, args) {
  const schema = tool.inputSchema;
  if (args === undefined || args === null) args = {};
  if (typeof args !== 'object' || Array.isArray(args)) return 'Arguments invalides.';
  for (const key of Object.keys(args)) if (!schema.properties[key]) return 'Argument inconnu : ' + key.slice(0, 30) + '.';
  for (const key of schema.required ?? []) if (args[key] === undefined) return 'Argument manquant : ' + key + '.';
  for (const [key, value] of Object.entries(args)) {
    const rule = schema.properties[key];
    if (rule.type === 'string') {
      if (typeof value !== 'string' || (rule.maxLength && value.length > rule.maxLength) || (rule.pattern && !new RegExp(rule.pattern).test(value)) || (rule.enum && !rule.enum.includes(value))) return 'Argument invalide : ' + key + '.';
    } else if (rule.type === 'integer') {
      if (!Number.isInteger(value) || value < rule.minimum || value > rule.maximum) return 'Argument invalide : ' + key + '.';
    }
  }
  return null;
}
