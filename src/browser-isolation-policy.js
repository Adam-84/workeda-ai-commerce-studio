// Choix du mode d'exécution d'une session navigateur : un Chromium partagé (« mutualisé », un BrowserContext par agent)
// ou un Chromium indépendant (« isolé »). Le choix est fait par le SERVEUR à partir du service, jamais par l'agent ni par une page.
//
// Les BrowserContexts séparent cookies, stockage, cache et renderers, mais partagent le processus principal, le réseau et le GPU,
// et tournent sous le même utilisateur système et le même bac à sable : ce n'est PAS une frontière de sécurité système complète.
// Le mode mutualisé est donc réservé aux consultations publiques autorisées. En cas de doute : isolé, ou refus.
export const MODES = Object.freeze(['isolated', 'pooled', 'hybrid']);

// Classement explicite de chaque service. Un service absent de cette table est « incertain » : jamais mutualisé.
const PUBLIC = new Set(['workeda', 'shopify-app-store', 'shopify-docs', 'competitors']);
// Comptes du propriétaire ou données privées (Shopify Admin, DSers, 17TRACK, Search Console, Analytics, Merchant Center).
const SENSITIVE = new Set(['shopify', 'dsers', '17track', 'search-console', 'analytics', 'merchant-center']);
// Fournisseurs : pages publiques, mais l'accès peut exiger un compte ; l'accès n'est pas confirmé → traité comme incertain.

export function sensitivityOf(serviceId) {
  if (typeof serviceId !== 'string') return 'uncertain';
  if (SENSITIVE.has(serviceId)) return 'sensitive';
  if (PUBLIC.has(serviceId)) return 'public';
  return 'uncertain';
}

const refuse = message => Object.assign(new Error(message), { status: 403, code: 'pool_refused' });

// engineMode : réglage du propriétaire. workflow : service autorisé (ou undefined pour une session ouverte à la main).
// sensitive : la mission porte des données privées (catalogue, intégrations) → jamais mutualisé.
export function chooseMode({ engineMode = 'isolated', workflow, sensitive = false }) {
  if (!MODES.includes(engineMode)) throw refuse('Mode navigateur inconnu.');
  if (engineMode === 'isolated') return { mode: 'isolated', reason: 'mode isolé choisi par le propriétaire' };
  const level = sensitive === true ? 'sensitive' : sensitivityOf(workflow?.id);
  if (level === 'public') return { mode: 'pooled', reason: 'consultation publique autorisée' };
  // Sensible ou incertain : jamais dans le navigateur partagé, même pour économiser de la mémoire.
  if (engineMode === 'hybrid') return { mode: 'isolated', reason: level === 'sensitive' ? 'service ou mission sensible' : 'sensibilité non établie : navigateur indépendant' };
  throw refuse(level === 'sensitive' ? 'Le mode mutualisé est réservé aux consultations publiques : ce service est sensible.' : 'Sensibilité du service non établie : ouverture refusée en mode mutualisé.');
}
