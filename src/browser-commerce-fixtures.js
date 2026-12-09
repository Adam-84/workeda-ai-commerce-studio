// Données inventées et servies par Playwright, même pour les réponses d'erreur.
const root = '/simulation/';
const document = (title, body) => '<!doctype html><html lang="fr"><meta charset="utf-8"><title>' +
  title + '</title><style>body{font:18px system-ui;margin:2rem;color:#242138}table{border-collapse:collapse;width:min(760px,100%)}' +
  'th,td{text-align:left;padding:.45rem;border:1px solid #bbb}input,select,button{font:inherit;margin:.3rem}.tag{color:#655174}' +
  'iframe{width:min(760px,100%);height:250px}</style><p class="tag">Simulation Archipel · données fictives</p><h1>' +
  title + '</h1>' + body + '</html>';
const report = (headings, rows) => '<table><thead><tr>' + headings.map(h => '<th scope="col">' + h + '</th>').join('') +
  '</tr></thead><tbody>' + rows.map(row => '<tr>' + row.map(value => '<td>' + value + '</td>').join('') + '</tr>').join('') + '</tbody></table>';
const safeForm = (label, output, testId) => '<form><label>' + label +
  ' <input data-testid="query"></label><button type="button" data-testid="' + testId +
  '" onclick="document.querySelector(\'output\').hidden=false">Afficher</button><output hidden>' + output + '</output></form>';
const anchor = (path, label) => '<p><a data-testid="scenario-error" href="' + root + path + '">' + label + '</a></p>';
const error = (title, description, status) => ({ status, body: document(title, '<p role="alert">' + description + '</p>') });
const table = (title, filters, headings, values) => document(title, '<p>' + filters + '</p>' + report(headings, values));

export const commerceFixtures = Object.freeze({
  [root + 'workeda']: document('Workeda · Fiche Lampe Halo', '<p>TTC · France · livraison 5 €</p>' +
    '<form><label>Variante <select><option>Argile</option><option>Gris</option></select></label>' +
    '<p>29,00 € · En stock</p><button type="button" data-testid="preview-cart" onclick="document.querySelector(\'output\').hidden=false">Prévisualiser le panier</button>' +
    '<output hidden>1 Lampe Halo · 29,00 € + 5,00 € de livraison · total 34,00 €</output></form>'),
  [root + 'workeda/seo']: document('Lampe Halo · Workeda fictif',
    '<h2>Variante Argile</h2><p>29,00 EUR · En stock</p><p>Texte de démonstration de la lampe.</p>')
    .replace('<title>', '<meta name="description" content="Lampe Halo, variante Argile."><title>'),
  [root + 'shopify']: document('Shopify · Administration fictive',
    report(['Produit', 'Statut'], [['Lampe Halo', 'Actif'], ['Support Atlas', 'Brouillon']]) +
    '<h2>Application intégrée</h2><iframe title="Application catalogue fictive" src="' + root + 'shopify/embedded"></iframe>' +
    anchor('shopify/session-expired', 'Voir la session expirée')),
  [root + 'shopify/embedded']: table('Application catalogue', 'Rapport fictif des variantes', ['Variante', 'Stock'], [['Argile', '12 unités']]),
  [root + 'shopify/boundary']: document('Contrôles de navigation fictifs',
    '<iframe title="Parcours refusé" src="/simulation/competitors"></iframe>' +
    '<p id="request">Sous-requête en attente</p><p id="socket">WebSocket en attente</p>' +
    '<script>fetch("/simulation/competitors").then(()=>document.querySelector("#request").textContent="Sous-requête inattendue",' +
    '()=>document.querySelector("#request").textContent="Sous-requête refusée");' +
    'try{const socket=new WebSocket("wss://archipel.test/simulation/shopify/socket");socket.onerror=socket.onclose=()=>document.querySelector("#socket").textContent="WebSocket refusé";}' +
    'catch{document.querySelector("#socket").textContent="WebSocket refusé"}</script>'),
  [root + 'shopify/boundary-redirect']: { status: 302, body: '', location: root + 'competitors' },
  [root + 'shopify/session-expired']: error('Session expirée', 'HTTP 401 · Authentification requise. Arrêter la lecture et informer le propriétaire.', 401),
  [root + 'shopify-app-store']: document('Shopify App Store · Catalogue fictif',
    safeForm('Fonction recherchée', 'App Halo · avis éditeur · 12 €/mois · compatibilité non vérifiée', 'search-app')),
  [root + 'dsers']: document('DSers · Fournisseur fictif',
    report(['SKU', 'Achat', 'Livraison', 'Qté'], [['HALO-01', '8,00 EUR', '4,00 EUR', '1']]) +
    anchor('dsers/plan', 'Voir l’accès indisponible sur ce plan')),
  [root + 'dsers/plan']: error('Accès limité par le plan', 'HTTP 403 · Fonction indisponible. Utiliser uniquement le fichier Archipel fourni avec autorisation.', 403),
  [root + '17track']: document('17TRACK · Suivi fictif',
    safeForm('Référence fictive', 'Colis de test · En transit · 7 décembre · Paris', 'track-package') +
    anchor('17track/quota', 'Voir le quota atteint')),
  [root + '17track/quota']: error('Quota atteint', 'HTTP 429 · Arrêter. Aucun enregistrement de colis ni nouvelle tentative automatique.', 429),
  [root + 'search-console']: table('Search Console · Rapport fictif', 'Site de démonstration · France · 1–7 décembre',
    ['Page', 'Clics', 'Impressions'], [['/products/halo', '48', '1 200']]),
  [root + 'analytics']: table('Analytics · Rapport fictif', 'France · 1–7 décembre · Europe/Paris',
    ['Canal', 'Sessions', 'Commandes'], [['Recherche naturelle', '1 000', '25'], ['Direct', '200', '4']]),
  [root + 'merchant-center']: table('Merchant Center · Diagnostic fictif', 'Flux France · EUR',
    ['Variante', 'Prix flux', 'Prix fiche', 'Diagnostic'], [['Halo Argile', '25,00', '29,00', 'Écart de prix']]),
  [root + 'competitors']: table('Concurrents · Relevé fictif', 'France · même variante · prix TTC',
    ['Offre', 'Prix', 'Livraison'], [['A', '30 €', '5 €'], ['B', '34 €', 'Incluse']]),
  [root + 'competitors/trends']: table('Tendance fictive · Lampes de bureau', 'France · indice relatif · échantillon de démonstration',
    ['Période', 'Indice'], [['Octobre', '50'], ['Novembre', '75']]),
  [root + 'suppliers']: table('Fournisseurs · Devis fictif', 'Référence HALO-01 · France',
    ['Fournisseur', 'Minimum', 'Prix unitaire', 'Livraison'], [['Atelier A', '10', '8 EUR', 'À confirmer']]),
  [root + 'shopify-docs']: document('Documentation Shopify · Exemple fictif',
    '<h2>Catalogue en lecture</h2><p>Version fictive de l’exercice. Vérifier la version officielle approuvée avant de conclure.</p>')
});
