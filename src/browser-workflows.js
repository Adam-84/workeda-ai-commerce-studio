// Déclarations de capacité. Une fiche publique ou une API documentée ne vaut pas autorisation réseau.
const origin = 'https://archipel.test';
const serviceSpecs = [
  ["workeda","Workeda","workeda.com","public_existing_read","public","none","attachment",["lucas","chloe","harper","ryan","isabella","noah"],"Auditer variante, prix, disponibilité et livraison sur la fiche. Prévisualiser le panier fictif et relever la limite du constat.","Catalogue public existant sous son propre contrôle."],
  ["shopify","Shopify Admin","admin.shopify.com","private","owner_external","existing_read_gated","attachment",["lucas","ryan","harper","benjamin","maxime"],"Lire les produits fictifs, ouvrir l’application intégrée et distinguer l’erreur de session d’un résultat vide.","Admin GraphQL existant sous activation, portées et consentement. Automatisation navigateur interdite."],
  ["shopify-app-store","Shopify App Store","apps.shopify.com","public","public","unconfirmed","existing_inventory",["maxime","harper","chloe"],"Chercher une application, comparer le prix par période et la provenance, puis s’arrêter avant l’installation.","L’inventaire local déclaré est distinct des fiches de l’App Store."],
  ["dsers","DSers","www.dsers.com","documentation_only","owner_external","existing_read_gated","existing_csv",["maxime","olivia","isabella","lucas","benjamin"],"Relever coût, devise, quantité et frais du fournisseur fictif. Repérer le refus lié au plan et passer au CSV Archipel.","MCP lecture seule existant. Plan Basic bloqué. Format natif DSers Basic non confirmé."],
  ["17track","17TRACK","www.17track.net","documentation_only","owner_external","existing_read_gated","existing_csv",["olivia","benjamin","harper"],"Vérifier événement, état et date du colis fictif. Sur un quota atteint, arrêter la recherche et signaler la limite.","API existante, clé requise. Opérations limitées aux suivis déjà disponibles."],
  ["search-console","Google Search Console","search.google.com","documentation_only","owner_external","official_not_wired","attachment",["ryan","lucas","benjamin","harper"],"Lire clics et impressions avec propriété et période. Distinguer recherche, couverture et indexation de l’URL.","Search Console API documentée. Aucun connecteur Archipel actif."],
  ["analytics","Google Analytics","analytics.google.com","documentation_only","owner_external","official_not_wired","attachment",["benjamin","sophia","isabella","chloe","harper"],"Vérifier période et marché, comparer sessions et commandes, puis calculer la conversion sur le même périmètre.","Analytics Data API documentée. Aucun connecteur Archipel actif."],
  ["merchant-center","Google Merchant Center","merchants.google.com","documentation_only","owner_external","official_not_wired","attachment",["lucas","benjamin","ryan","harper"],"Comparer prix du flux et prix de la fiche de la même variante. Noter le diagnostic sans modifier la publication.","Merchant API documentée. Aucun connecteur Archipel actif."],
  ["competitors","Sites concurrents",null,"unconfirmed","requires_site_approval","unconfirmed","attachment",["noah","sophia","isabella","chloe","harper"],"Comparer variantes et prix livrés sur le même marché. Laisser de côté les offres non comparables.","Aucun domaine réel approuvé dans ce lot."],
  ["suppliers","Sites fournisseurs",null,"unconfirmed","requires_site_approval","unconfirmed","existing_csv",["noah","olivia","maxime","lucas","isabella","harper"],"Vérifier quantité minimale, devise, livraison et disponibilité. Signaler l’information qui exige un compte.","CSV Archipel pour coûts et logistique. Accès direct par fournisseur non confirmé."],
  ["shopify-docs","Documentation Shopify","shopify.dev","public","public","none","attachment",["ryan","maxime","lucas","harper","sophia"],"Retrouver une référence et relever sa version. Distinguer documentation et preuve sur Workeda.","Lecture manuelle des pages publiques. Aucun connecteur de documentation dans le Browser Engine."]
];

const services = new Map(serviceSpecs.map(([id, name, referenceHost, publicAccess, manual, official, manualImport, agents, task, limit]) =>
  [id, Object.freeze({ id, name, referenceHost, publicAccess, manual, official, manualImport,
    automated: 'external_blocked', agents: Object.freeze(agents), task, limit,
    entry: origin + '/simulation/' + id })]));

export function browserWorkflows() {
  return [...services.values()];
}

export function authorizeWorkflow(id, profile) {
  const service = services.get(id);
  if (!service?.agents.includes(profile)) {
    throw Object.assign(new Error('Parcours fictif non autorisé pour cet agent.'), { status: 403 });
  }
  return service;
}

export function allowsFixture(workflow, path) {
  if (!workflow) return path === '/' || path === '/product';
  const base = '/simulation/' + workflow.id;
  return path === base || path.startsWith(base + '/');
}
