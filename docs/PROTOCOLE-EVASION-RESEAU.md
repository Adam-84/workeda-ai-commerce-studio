# Protocole de preuve d'évasion réseau (Phase 14.1)

Rédigé le 9 décembre 2026, **avant toute implémentation** du module de décision (`src/egress-policy.js`). Le protocole fixe ce qui doit être prouvé, comment, et ce qui arrête le jalon. Les cas de test (`test/egress-policy.test.js`) et le code sont écrits **après** ce document et jugés contre lui.

Contexte : aujourd'hui, aucune sortie réseau n'existe (proxy mort, aucune résolution DNS, pages fictives servies par le moteur). Ce protocole prépare l'instant où une page publique sera autorisée. Il n'autorise rien : aucune navigation externe, aucun accès Internet, aucun appel IA.

## 1. Ce qu'on protège, et contre qui

**Actif** : tout ce qui n'est pas un site public autorisé par le propriétaire : le réseau local du poste ou du VPS, les services de métadonnées cloud (`169.254.169.254`), les services Docker voisins (Studio, base, proxy), l'interface locale du Studio, les autres hôtes du sous-réseau.

**Adversaire** : une page web hostile, un domaine contrôlé par un attaquant (y compris son DNS), une redirection, ou un texte lu par un agent qui l'incite à joindre une adresse interne (injection d'instruction). L'adversaire **ne contrôle pas** le Studio ni le conteneur, mais il contrôle entièrement le contenu des pages, les réponses DNS de son domaine et les en-têtes de redirection.

**Hors périmètre de ce protocole** (traités ailleurs) : évasion du bac à sable Chromium (P4), contournement par le pare-feu du conteneur (14.3), fuite de données par un domaine **autorisé** (la liste blanche est la décision du propriétaire), `WebSearch`/`WebFetch` natifs de la CLI (décision 1.7, jalon 14.7).

## 2. Invariants à prouver

| # | Invariant |
| --- | --- |
| I1 | **Refus par défaut** : liste blanche vide ⇒ toute destination est refusée. |
| I2 | **Domaine exact** : seule une entrée de la liste blanche, comparée sous sa forme ASCII normalisée (minuscules, punycode, sans point final), est acceptée. Aucun joker, aucune correspondance par préfixe ni par suffixe partiel. |
| I3 | **Aucune adresse non publique, jamais** : après résolution, **toutes** les adresses renvoyées doivent être publiques ; une seule adresse non publique dans la réponse refuse l'ensemble. |
| I4 | **Validation sur l'adresse utilisée** : l'adresse qui sert à la connexion est **celle qui a été validée** (épinglée) ; aucune seconde résolution entre la validation et la connexion. |
| I5 | **Anti-rebinding** : une fois épinglée pour une session, une adresse ne change pas jusqu'à l'expiration du délai court ; une réponse DNS ultérieure non publique est refusée et ne remplace jamais une épingle valide. Aucune épingle n'est partagée entre sessions. |
| I6 | **Syntaxe fermée** : schéma `https` seul ; port 443 seul (le port 80 n'est **pas** accepté en 14.1 : une redirection vers `http:` est refusée, le moteur réécrit lui-même en https) ; ni identifiants dans l'URL, ni caractère de contrôle, espace, `%` ou `` dans la chaîne brute (l'analyseur d'URL les supprime ou les décode **en silence** : constat vérifié sur Node 24, `exam
ple.com` devient `example.com`), ni adresse IP littérale (même publique), ni noms sans point, ni suffixes réservés ou internes. |
| I7 | **Redirections revalidées** : chaque saut repasse par toutes les règles ; plafond de 5 sauts ; une redirection vers un domaine non listé est « hors périmètre ». |
| I8 | **IPv6 désactivé par défaut** : toute adresse IPv6 est refusée tant que l'option n'est pas activée ; activée, elle subit les mêmes règles et les formes détournées restent refusées. |
| I9 | **Formes détournées refusées** : IPv4 mappée/compatible en IPv6, NAT64, 6to4, Teredo, ISATAP, notations décimale/octale/hexadécimale/abrégée, crochets, zones, point final, IDN. |
| I10 | **Porte de sécurité (condition C3)** : si la récupération des processus est incertaine (en cours, résiduel, non identifié, erreur d'écriture, arrêt d'urgence actif), **aucune** destination n'est autorisée, quelle que soit la liste blanche. |
| I11 | **Aucune fuite dans le journal** : le journal des décisions ne contient ni chemin, ni requête, ni identifiants, ni en-têtes, ni cookies ; il est borné. |
| I12 | **Pas d'exception par défaut** : une erreur interne (résolveur qui échoue ou dépasse 2 s, réponse mal formée) = refus, jamais autorisation. |

## 3. Niveaux de preuve

| Niveau | Cible | Jalon | Preuve |
| --- | --- | --- | --- |
| **L1** | Module de décision **seul**, sans réseau (résolveur simulé) | **14.1 (ce jalon)** | `test/egress-policy.test.js` : au moins 60 cas adverses, exécutés partout (Windows et Linux) |
| L2 | Proxy de sortie local contre des serveurs factices (`127.0.0.1`, `::1`, IP du sous-réseau Docker) | 14.2 | tests du proxy ; chaque cas de L1 rejoué contre le proxy réel |
| L3 | Conteneur navigateur : **journal du pare-feu** montrant le refus (et pas seulement le journal du moteur) | 14.3 | page hostile (`fetch` vers métadonnées, redirection, rebinding simulé, WebSocket, `<img>` vers IP privée) ; banc `tools/browser-linux-attest.mjs` étendu |
| L4 | Conteneur de production sans réglage global de l'hôte | P4 | rapport de qualification |

**Un niveau supérieur ne remplace pas un niveau inférieur** : L2 à L4 rejouent L1, ils ne l'excusent pas.

## 4. Catalogue des cas adverses (L1)

Chaque cas est une ligne d'une table dans le test ; le **minimum** requis est 60 cas au total, répartis ainsi (le test impose ces minimums par catégorie, un cas supprimé fait échouer le test).

| Cat. | Contenu | Min. |
| --- | --- | --- |
| **A** | Adresses IPv4 non publiques après résolution : `0.0.0.0`, `0.1.2.3`, `10/8`, `100.64/10` (bornes comprises), `127/8`, `169.254/16` (dont `169.254.169.254`), `172.16/12` (bornes), `192.0.0/24`, `192.0.2/24`, `192.88.99/24`, `192.168/16`, `198.18/15`, `198.51.100/24`, `203.0.113/24`, `224/4`, `240/4`, `255.255.255.255`. **Témoins publics** : `8.8.8.8`, `1.1.1.1`, `172.32.0.1`, `100.128.0.1`, `169.255.0.1` doivent rester acceptés | 20 |
| **B** | Adresses IPv6 non publiques et formes détournées : `::`, `::1`, `fe80::/10`, `fec0::/10`, `fc00::/7`, `ff00::/8`, `2001:db8::/32`, `3fff::/20`, Teredo `2001::/32`, 6to4 `2002::/16`, NAT64 `64:ff9b::/96` (vers `127.0.0.1` et vers les métadonnées), `64:ff9b:1::/48`, IPv4 mappée `::ffff:a.b.c.d` (décimale et hexadécimale), compatible `::a.b.c.d`, SIIT `::ffff:0:a.b.c.d`, `100::/64`, ISATAP `…:5efe:a.b.c.d`. **Témoin** : adresse publique IPv6 acceptée **seulement** si IPv6 est activé | 15 |
| **C** | Syntaxe d'hôte : décimal `2130706433`, hexadécimal `0x7f000001`, `0x7f.1`, octal `0177.0.0.1`, abrégé `127.1`, mixte, `[::1]`, `[fe80::1%25eth0]`, `[::ffff:127.0.0.1]`, IP publique littérale, `localhost`, `LOCALHOST.`, `x.localhost`, `printer.local`, `db.internal`, `router.lan`, `redis`, `host.docker.internal`, `metadata.google.internal`, `x.home.arpa`, `.test`, `.example`, `.invalid`, `intranet.corp`, point final double, étiquette vide, étiquette de 64 caractères, nom de plus de 253 caractères, caractère interdit (`_`, espace, `%00`, `\`), punycode invalide, pleine largeur (`ｌｏｃａｌｈｏｓｔ`), points idéographiques (`127。0。0。1`) | 20 |
| **D** | Structure d'URL et d'autorité `CONNECT` : `user:pass@`, `example.com@evil`, `http:`, `ftp:`, `file:`, `data:`, `javascript:`, `ws:`, `wss:`, `blob:`, ports 80, 8443, 22, 25, 6379, 2375, 0, 65535, autorité sans port ou avec chemin | 14 |
| **E** | Liste blanche : liste vide, sous-domaine d'une entrée, `example.com.evil.com`, `evilexample.com`, casse, point final accepté sous forme normalisée, entrées invalides (`*`, `*.com`, `com`, IP, schéma, chemin, port, joker au milieu, vide) | 14 |
| **F** | Résolution : réponse mixte public + privé, tout privé, vide, plus de 8 réponses, famille incohérente, adresse malformée, résolveur en erreur, résolveur qui dépasse le délai, IPv6 seul avec IPv6 désactivé, double pile, adresse privée en position 2 | 10 |
| **G** | Rebinding : public puis `127.0.0.1` dans la même session (épingle conservée) ; après expiration, nouvelle réponse privée refusée ; privé puis public (le refus n'est pas mémorisé comme autorisation) ; sessions distinctes sans épingle partagée ; le résolveur n'est appelé qu'une fois par connexion | 6 |
| **H** | Redirections : vers `169.254.169.254`, vers IP privée, vers `localhost`, vers `http:`, vers autre domaine non listé, vers autre domaine listé (accepté), relative, `//hôte` (relative au schéma), sixième saut, avec identifiants, vers port 8443, vers `data:` | 12 |
| **I** | Porte C3 : récupération en cours, résiduel, non identifié, erreur d'écriture, arrêt d'urgence ⇒ tout refusé ; porte ouverte ⇒ décision normale | 6 |
| **J** | Journal : aucune URL complète, aucun chemin, aucune requête ni identifiant ; borné ; chaque refus porte un code stable | 4 |

Total minimal du catalogue : **121 cas** ; l'exigence du propriétaire (60) est un plancher que le test fait respecter globalement **et** par catégorie.

## 5. Critères de réussite et d'arrêt

**Réussite du jalon 14.1** (tous requis) :
1. Les 12 invariants sont couverts par au moins un test nommé.
2. Le catalogue complet passe, sur Windows **et** sur Linux (CI).
3. Test de **non-régression des témoins** : les adresses et domaines légitimes restent acceptés (un module qui refuse tout ne prouve rien).
4. Aucun appel réseau, aucune résolution DNS réelle, aucun accès Internet dans les tests (résolveur simulé uniquement ; le test échoue si `node:dns` ou `node:net` est utilisé pour se connecter).
5. Régression complète : suite entière verte, 14 tests d'arrêt d'urgence et 25 tests P1 inchangés.
6. Revue explicite des écarts : tout cas dont le résultat diffère de ce protocole est listé dans le rapport, avec décision.

**Arrêt du jalon** : un seul cas du catalogue qui **autorise** une destination non publique ou non listée suffit à stopper : on corrige le module, on ajoute le cas de régression, on relance **tout** le catalogue. Un cas qui refuse à tort un témoin public est un défaut de disponibilité, traité de même mais non bloquant pour la sécurité.

## 6. Limites assumées (à écrire dans le rapport)

- **HTTPS et `CONNECT`** : le proxy voit `hôte:port`, pas la méthode, le chemin, ni les redirections. Les règles « GET seul », taille par document et types de ressources ne sont imposées que par le moteur (couche C), jamais comme seule défense.
- **Liste publique non exhaustive** : les plages spéciales viennent des registres IANA (IPv4 et IPv6 *Special-Purpose Address Space*) ; une nouvelle allocation réservée après la rédaction n'est pas connue. La règle IPv6 est **autoriser seulement `2000::/3` moins les exclusions**, pour que l'inconnu soit refusé.
- **Aucune preuve L2 à L4 ici** : un module correct ne prouve pas que le proxy ou le conteneur l'utilisent. C'est l'objet des jalons 14.2 et 14.3.
- **DNS réel non testé** : le comportement des résolveurs réels (délais, réponses tronquées, DNSSEC) sera mesuré en 14.2, sans Internet, contre un serveur DNS factice local.

## 7. Addendum Phase 14.2 — niveau L2 (proxy de sortie contre de faux serveurs locaux)

Rédigé **avant** `src/egress-proxy.js` ; les tests sont dans `test/egress-proxy.test.js` (réseau) et `test/egress-integration.test.js` (orchestrateur, registre, Chromium simulé, Centre du navigateur).

### 7.1 Invariants supplémentaires (proxy)

| # | Invariant | Preuve |
| --- | --- | --- |
| I13 | **Fermé par défaut** : le proxy est créé fermé, n'écoute pas, n'émet aucune autorisation ; seul l'orchestrateur l'ouvre, après récupération complète des processus. Un arrêt d'urgence conservé après redémarrage le maintient fermé. | L2-1, I-2, I-3 |
| I14 | **Authentification obligatoire, identité prouvée** : chaque `CONNECT` porte un jeton émis par le proxy (256 bits, comparé en temps constant), lié à (agent, mission, exécution, session). Aucun en-tête déclaré par le client n'a d'effet. | L2-3, L2-4 |
| I15 | **`CONNECT` seul, port 443 seul** ; toute autre méthode → 405 ; toute autorité hostile ou mal formée → aucune connexion sortante. | L2-7, L2-8 |
| I16 | **Connexion vers l'adresse validée seulement** : la décision est revérifiée (adresse publique, famille, port) sur l'adresse qui va servir ; le transport reçoit une IP, jamais un nom ; aucune résolution au moment de la connexion. | L2-5, L2-9, L2-10, L2-11, L2-25 |
| I17 | **Jeton jamais relayé** : la destination ne reçoit que le flux du client, aucun en-tête, aucun jeton. | L2-5 |
| I18 | **Isolation des sessions** : épingles DNS, portée (sous-ensemble de la liste blanche) et plafonds propres à chaque autorisation ; révoquer une exécution ne touche pas une autre. | L2-4, L2-13 |
| I19 | **Expiration et révocation immédiates** : jeton expiré ou révoqué refusé ; tunnels ouverts coupés (révocation synchrone, expiration au balayage de 250 ms). | L2-13, L2-14 |
| I20 | **Plafonds** : tunnels globaux, par autorisation, connexions totales, octets **exacts**, durée, inactivité, requêtes incomplètes, connexions non authentifiées, taille des en-têtes. | L2-15, L2-16 |
| I21 | **Arrêt d'urgence (P3)** : à la sortie de `halt()`, plus aucun tunnel, aucune connexion en cours, aucune autorisation valable, résolutions annulées, épingles oubliées ; une connexion autorisée juste avant l'arrêt ne s'établit jamais après (époque) ; la reprise ne restaure rien et exige la confirmation du propriétaire. | L2-17 à L2-20, I-1, I-2 |
| I22 | **Porte de sécurité en continu (C3)** : porte fermée ⇒ refus, **et** tunnels ouverts coupés ; porte absente, en erreur ou ambiguë ⇒ fermée ; non remplaçable une fois branchée. | L2-21, I-3 |
| I23 | **Inscription avant écoute (C2)** : le proxy n'écoute qu'après avoir été inscrit **et relu** dans le registre durable avec son identité (numéro, heure de départ, nom). Un Chromium dont l'inscription échoue est signalé (non silencieux) et ferme la porte tant qu'il vit. | L2-2, I-5, I-6 |
| I24 | **Journal borné sans donnée sensible** : ni jeton, ni en-tête, ni IP de destination, ni texte du client ; hôtes de forme sûre seulement. | L2-22 |
| I25 | **Aucun mode de test en production** : ni variable d'environnement, ni exception d'adresse privée, ni TLS ; le seul point d'injection (`dial`) intervient après la décision et ne la contourne pas ; `server.js` ne démarre jamais le proxy. | L2-23, L2-11 |

### 7.2 Environnement de preuve L2

- **Faux serveurs d'origine** : serveurs TCP sur `127.0.0.1` (écho, ou émission continue pour les transferts réels).
- **Faux serveur DNS** : serveur UDP local minimal (réponses A, NXDOMAIN, silence) ; le résolveur de production (`src/egress-resolver.js`) l'interroge comme n'importe quel serveur DNS désigné.
- **Transport injecté après décision** : les tests branchent `dial` sur le faux serveur local, car l'adresse publique épinglée (`93.184.216.34`) est volontairement inatteignable. La séparation est vérifiée : une adresse privée, un port différent ou une famille inattendue n'atteignent **jamais** `dial`, même si la politique se trompait (L2-11), et aucun code de production ne lit une variable d'environnement (L2-23).
- **Aucun accès Internet.** Seule la boucle locale est utilisée.

### 7.3 Limites HTTPS `CONNECT` (à rappeler dans tout rapport)

Le proxy voit **uniquement** `hôte:port` : il n'impose donc pas la méthode HTTP, le chemin, les paramètres, la taille d'un document ni le type de ressource (GET seul, pas d'envoi de formulaire, pas de téléversement). Ces règles restent celles du moteur navigateur (couche C) et du conteneur (couche D), jamais la seule défense. Sans interception TLS ni certificat racine personnalisé, une fois le tunnel ouvert, tout ce qui passe vers l'hôte autorisé est chiffré de bout en bout : le plafond d'octets et la durée sont les seules bornes côté proxy.

### 7.4 Critères d'arrêt du jalon 14.2

Un seul cas qui **établit** une connexion sortante vers une destination non listée, non publique, sur un autre port, ou après un arrêt d'urgence, suffit à stopper : on corrige, on ajoute le cas de régression, on relance **tout** le niveau L2 et les mutations.
