# Phase 14 — Plan technique : navigation publique contrôlée et déploiement sur un VPS 4 Go / 2 vCPU

Statut : **plan, rien n'est implémenté ni exécuté**. Rédigé le 9 décembre 2026 à partir de l'état de `feat/browser-engine` après fusion locale des Phases 12 et 13. Aucun achat, aucun accès externe, aucun appel IA n'est nécessaire pour ce document. Chaque jalon ci-dessous demandera votre autorisation avant de toucher à Internet, à un serveur ou à un modèle.

## 0. Point de départ (constaté dans le code)

- Chromium est lancé avec un proxy mort (`http://127.0.0.1:1`), `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1` (aucune résolution DNS), QUIC et WebRTC non proxifié désactivés. Les pages « fictives » sont servies **par le moteur lui-même** (`route.fulfill` sur `https://archipel.test/simulation/…`) : le navigateur n'ouvre aucune connexion réseau. `src/browser-engine.js:31-56`.
- Conséquence : **aujourd'hui la sécurité réseau est « pas de réseau du tout »**. Dès qu'on autorise une page publique, cette garantie disparaît et il faut un filtrage réseau **indépendant de Chromium** (un défaut de Chromium, de Playwright ou du pont ne doit pas suffire à sortir).
- Le conteneur bac à sable existe (`deploy/browser-sandbox.*`, `network_mode: none`, seccomp, `cap-drop ALL`, système en lecture seule). Il faudra lui ouvrir une sortie, et uniquement celle-là.
- Les outils web `WebSearch`/`WebFetch` des agents (hors simulation) passent par la CLI Claude, pas par notre moteur : ils ne seront **pas** couverts par ce filtrage. À traiter explicitement (voir 1.7).

## 1. Filtrage réseau indépendant de Chromium

Principe : trois couches, chacune suffisante pour bloquer seule les cas graves ; aucune ne se fie à une autre.

| Couche | Rôle | Dépend de Chromium ? |
| --- | --- | --- |
| A. Proxy de sortie dédié (processus séparé, conteneur séparé) | Seul point de sortie : liste blanche de domaines, résolution DNS faite par lui, refus des IP non publiques, plafonds d'octets et de durée | Non |
| B. Pare-feu du conteneur navigateur (nftables / réseau Docker `internal`) | Le conteneur navigateur ne peut joindre **que** le proxy (IP et port fixes). Tout le reste est jeté, IPv4 **et** IPv6 | Non |
| C. Moteur (Playwright `route`) | Refus précoce, journal lisible, mêmes règles que A | Oui (confort, jamais la seule défense) |

### 1.1 Navigation publique autorisée
- **Liste blanche de domaines par service**, tenue par le propriétaire, vide par défaut (le défaut actuel « aucun service réel » reste). Chaque entrée : domaine exact (pas de joker nu), schéma `https` seul, ports 443 (et 80 seulement pour redirection vers https), lecture seule (méthode `GET`/`HEAD` ; aucune soumission de formulaire, comme aujourd'hui).
- **Un jeton d'exécution par session** déjà existant (`browser-bridge`) : le proxy n'accepte que les connexions portant le jeton de la session (en-tête `Proxy-Authorization`), ce qui interdit à un autre processus du conteneur d'emprunter la sortie.
- Redirections : chaque saut est **re-validé** (domaine autorisé, IP publique), plafond de 5 sauts ; une redirection vers un autre domaine non listé est refusée et signalée à l'agent comme « hors périmètre ».
- Premier périmètre proposé : **une seule page publique contrôlée** appartenant au propriétaire (déjà évoquée au rapport 13.7 quinquies, « second sur page publique contrôlée ») avant tout concurrent réel.

### 1.2 Protection SSRF
Le risque : une page, une redirection ou un nom de domaine amène le navigateur (ou le proxy) à joindre un service interne.
- Refuser, **après résolution**, toute adresse : boucle locale (`127.0.0.0/8`, `::1`), privée (`10/8`, `172.16/12`, `192.168/16`, `fc00::/7`), lien local (`169.254/16` — dont les métadonnées cloud `169.254.169.254` —, `fe80::/10`), partagée opérateur (`100.64/10`), multicast, réservée, non spécifiée (`0.0.0.0`, `::`), documentation et benchmarking, et les **formes détournées** : IPv4 mappée en IPv6 (`::ffff:a.b.c.d`), NAT64 (`64:ff9b::/96`), 6to4/Teredo, nombres décimaux/octaux/hexadécimaux (`2130706433`, `0x7f.1`), crochets et zone (`[fe80::1%eth0]`), points finaux (`example.com.`), IDN/punycode.
- Valider sur l'adresse **réellement utilisée pour la connexion**, pas sur celle vérifiée avant.
- Refuser `user:pass@`, les schémas autres que `https`, les ports hors liste, les noms sans point (`localhost`, noms de service Docker), les suffixes `.local`, `.internal`, `.lan`.
- Tests : une table d'adresses hostiles (au moins 60 cas), exécutée contre le **module de décision seul** (sans réseau), puis contre le proxy réel local avec des serveurs factices sur `127.0.0.1` / `::1` / une IP du sous-réseau Docker.

### 1.3 Contrôle DNS et IPv4/IPv6
- **Le navigateur ne résout rien** (garde `MAP * ~NOTFOUND`) : il demande au proxy `CONNECT hôte:443` ; le proxy résout, valide et se connecte **par IP**. Aucune confiance dans le résolveur du conteneur navigateur.
- **Anti-rebinding** : une seule résolution par connexion, l'IP validée est celle utilisée ; cache DNS du proxy avec TTL court et IP épinglée pour la durée de la session ; le nom présenté à TLS (SNI) et l'en-tête `Host` doivent rester celui du domaine autorisé.
- Résolveur du proxy : un résolveur public fixe (configuré), sans domaine de recherche, avec validation du nombre de réponses (maximum 8), de la taille et du délai (2 s). Journal des résolutions refusées.
- **IPv6** : décision à prendre : (a) le désactiver dans le conteneur navigateur et le proxy (le plus simple et le plus sûr au départ, au prix de quelques sites v6-seuls) ou (b) l'autoriser avec les mêmes filtres. **Recommandation : (a) pour la première version**, avec test qui prouve qu'aucune socket AF_INET6 sortante n'est possible. Les règles de pare-feu couvrent quand même `ip6tables`/`nft` au cas où.

### 1.4 Plafonds de ressources côté réseau
- Octets reçus par session (déjà `limits.bytes` pour les aperçus : étendre au trafic réel), par page, par jour et par agent ; durée maximale d'une réponse ; taille maximale d'un document (par ex. 3 Mo) ; nombre de requêtes par page (par ex. 80).
- Coupure franche, journal, et message clair à l'agent (« plafond de trafic atteint »), jamais de réessai automatique.

### 1.5 Contenu bloqué pour économiser la bande passante
- Types de ressources **refusés par défaut** en navigation publique : `media`, `font`, `image` (sauf demande explicite d'une capture), `websocket`, `eventsource`, `manifest`, `other`. Le texte, le DOM et l'accessibilité suffisent aux scénarios actuels.
- Effet attendu : divisé par 5 à 20 le trafic par page selon le site (**hypothèse à mesurer**, non établie).

### 1.6 Journal et preuve
- Chaque décision du proxy (autorisée/refusée, domaine, raison, octets) dans un journal borné, **sans** URL complète avec requête, sans en-têtes ni cookies. Le Browser Center affiche refus et totaux.
- Preuve de non-contournement : test de bout en bout où le navigateur reçoit une page hostile qui tente `fetch('http://169.254.169.254/')`, une redirection, un rebinding simulé, un WebSocket, un `<img src="http://10.0.0.1/">` ; **le journal du pare-feu** (et pas seulement celui du moteur) doit montrer le refus.

### 1.7 Ce que ce filtrage ne couvre pas (à décider)
- `WebSearch`/`WebFetch` natifs de la CLI Claude : ils sortent depuis le runner. Options : (i) les garder réservés aux tâches non sensibles et hors simulation (état actuel) ; (ii) faire tourner les runners dans un réseau qui n'a, lui aussi, que le proxy ; (iii) les retirer. **Recommandation : (ii) à terme, (i) d'ici là**, dit explicitement dans la documentation.

## 2. Architecture cloud proposée (un seul VPS)

```
Internet ──443──> Caddy (TLS, auth propriétaire)  ──> Studio (Node)
                                                       │ API locale (jeton d'exécution)
                                   réseau « interne »  │
                            ┌──────────────────────────┴───────────────────┐
                            │  Pont MCP (dans le Studio)                    │
                            │  Runner Claude (processus fils, 0 à 2)        │
                            └───────┬───────────────────────────────────────┘
                                    │ commandes (HTTP local, jeton)
                              Conteneur navigateur  (pas d'Internet direct)
                                    │ seul chemin : proxy de sortie
                              Conteneur proxy de sortie ──(filtré)──> Internet
```
- **Réseaux Docker** : `interne` (Studio ↔ navigateur ↔ proxy, `internal: true`), `sortie` (proxy seul). Le navigateur n'est jamais sur `sortie`.
- **Studio et runners** : dans le conteneur Studio, utilisateur non privilégié, système en lecture seule, volume `data/` (SQLite). Les runners n'héritent que de l'environnement assaini (`runnerEnv`, qui impose aussi `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1` et `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`) et d'un dossier de travail vide créé pour l'exécution. L'isolation de la CLI dépend du cas : **sans MCP**, `--safe-mode --setting-sources ""` ; **avec le pont MCP** (toute exécution navigateur), `--setting-sources "" --strict-mcp-config --tools ""` et `--allowedTools` limité aux 11 outils `browser_*`, **sans `--safe-mode`** (il désactive tout MCP). *(Correction de la revue de la PR n° 25 : ce paragraphe disait « `--safe-mode` » sans distinguer les deux cas.)*
- **Identifiants du compte Claude** : à ne pas copier sur le VPS tant que la question n'est pas tranchée par vous (abonnement personnel sur serveur partagé : conditions d'usage à relire) — **point bloquant, hors périmètre technique**.
- **Secrets** : fichier d'environnement en lecture seule, hors de l'image et du dépôt ; aucun secret dans les volumes navigateur.
- **Sauvegardes** : SQLite en mode WAL, sauvegarde quotidienne par `.backup` + chiffrement, rétention 14 jours, test de restauration mensuel ; **jamais** de sauvegarde du profil navigateur.
- **Observabilité** : journaux JSON bornés (rotation 10 Mo × 5), page d'état (sessions, file, mémoire, refus du proxy, coût du jour), alerte si mémoire disponible < 600 Mo ou processus Chromium orphelin.
- **Arrêt d'urgence** : un bouton/commande qui ferme les sessions, coupe le proxy et passe le moteur en « arrêté » (déjà testé en local pour les sessions ; à étendre au proxy).

## 3. Dimensionnement d'un VPS 4 Go / 2 vCPU

### 3.1 Ce qui est mesuré (Windows, 12 cœurs, 15,5 Go — **pas** sur la cible)
| Scénario (2 agents, mode `isolated`) | Pic mémoire total | dont Chromium | dont runners Claude | dont Studio | Pic CPU (cœurs) | CPU moyen (cœurs) |
| --- | --- | --- | --- | --- | --- | --- |
| B — deux navigations simultanées | 1 652 Mo (16 + 6 + 2 processus) | 893 Mo | 552 Mo | 139 Mo | 4,52 | 0,47 |
| C — collaboration (5 exécutions) | 1 177 Mo | 460 Mo | 532 Mo | 123 Mo | 2,09 | 0,07 |
| D — mémoire (3 exécutions) | 917 Mo | 500 Mo | 267 Mo | 126 Mo | 1,86 | 0,14 |
Après fermeture : 109 à 111 Mo (Studio seul), zéro processus résiduel.

Réserves : mémoire = *working set* Windows (pages partagées comptées plusieurs fois : borne haute) ; Linux mesuré séparément dans Docker à 1 792 Mo : 401 Mo pour 2 Chromium isolés (rapport 13.7 quinquies, sans runners). Un runner Claude pèse d'après ces mesures environ 90 Mo par processus, avec 3 processus par exécution simultanée (**valeur à confirmer sur Linux**).

### 3.2 Lecture pour 4 Go / 2 vCPU
- **Mémoire** : pic mesuré 1,0 à 1,7 Go + système et Docker (≈ 0,6 à 0,9 Go) + Caddy et proxy (≈ 0,1 Go) ≈ 2,0 à 2,7 Go : **cela tient avec 1,3 à 2 Go de réserve**, à condition de garder le plafond de 2 navigateurs, `memoryBudgetMb` 3 072 → **à abaisser à ~2 300** sur cette machine, et 1 Go de swap en filet (pas en usage normal).
- **CPU** : c'est le point **faible**. Les pics mesurés (jusqu'à 4,5 cœurs, au démarrage de Chromium et pendant l'ouverture des pages) dépassent 2 vCPU : sur la cible les démarrages seront **plus lents** (2 à 4 fois, à mesurer) et les durées de mission s'allongeront. Le CPU moyen (0,07 à 0,47 cœur) montre que la charge est faite de pics courts.
- **Conséquences à tester** : (a) démarrage de 2 Chromium simultanés sur 2 vCPU : délai et échecs `launch_failed` ; (b) 1 seul démarrage à la fois (sérialiser) ; (c) `cpuBudgetPct` du moteur (existe, désactivé) réglé à ~150 % ; (d) priorité `nice` des runners.
- **Recommandation** : 4 Go / 2 vCPU est **suffisant pour 2 agents navigateur en alternance**, **pas démontré** pour 2 en parallèle avec runners. Avant d'acheter : un banc sur une machine équivalente (Docker limité à 4 Go / 2 CPU, ce que le compose fait déjà en partie), puis, si vous le décidez, un essai sur un VPS de location horaire. **Je ne loue rien sans votre accord.**

### 3.3 Consommation réelle des runners Claude (à mesurer correctement)
- Mesuré : ≈ 270 à 550 Mo pour 3 à 6 processus selon le scénario, CPU 0,9 à 1,7 cœur au pic. Non mesuré : coût **par exécution** isolé, durée de démarrage de la CLI, effet de `--safe-mode`, croissance sur de longues missions, tas Node du Studio (pente observée de ~1,6 Mo/min sous charge synthétique, cause non établie).
- Plan : instantanés de tas (`--heapsnapshot-signal`, 3 prises espacées) pendant un banc de 30 minutes ; profil CPU du démarrage d'un runner ; mesure Linux par `cgroup` (`memory.peak`, `cpu.stat`) plutôt que par PowerShell.

## 4. Stockage et bande passante

- **Disque** : SQLite (quelques dizaines de Mo), profils navigateur **éphémères** (supprimés à la fin de la session, comme aujourd'hui), captures d'écran jamais écrites sur disque en production, journaux bornés. Budget : < 2 Go utilisés au total ; alerte à 70 %.
- **Rapports d'essai** : `docs/essais/*.json` (≈ 1 700 lignes) restent dans le dépôt, tout nouveau rapport brut passe par le scan de secrets/données personnelles avant commit.
- **Image du navigateur** : la réduire (≈ 700 Mo aujourd'hui, **à mesurer**) en n'installant que Chromium headless shell ; mise en cache des couches.
- **Bande passante** : plafonds de 1.4 et blocage de 1.5 ; compression acceptée (`Accept-Encoding: gzip, br`) ; **pas de cache partagé entre sessions** (une page d'un agent ne doit pas alimenter un autre) ; quota mensuel global avec coupure du proxy à 80 % et message au propriétaire.
- **Coût des modèles** : inchangé (plafonds existants par tâche, par jour, par mission) ; la réutilisation d'une mémoire approuvée a économisé, sur un seul essai (scénario D), 9 appels navigateur, 90 % des tours, 41,7 % du coût et 93,6 % des jetons d'entrée (essai unique, non généralisable).

## 5. Jalons proposés (chacun demande votre accord)

| # | Jalon | Livrable | Sans Internet ? | Sans appel IA ? |
| --- | --- | --- | --- | --- |
| 14.1 | Module de décision SSRF/DNS/IP (pur, testé) | `src/egress-policy.js` + table d'au moins 60 adresses hostiles. **Livré le 9 décembre 2026** (niveau L1 du protocole `docs/PROTOCOLE-EVASION-RESEAU.md` ; 220 cas adverses ; rapport `docs/RAPPORT-PHASE-14-1.md`) ; **non branché** : aucun effet à l'exécution tant que le proxy de 14.2 n'existe pas | oui | oui |
| 14.2 | Proxy de sortie local + serveur factice | `src/egress-proxy.js`, tests contre `127.0.0.1`/`::1`/sous-réseau Docker | oui | oui |
| 14.3 | Réseau Docker `internal` + pare-feu du conteneur navigateur, preuve par journal du pare-feu | `deploy/*.yaml`, test d'évasion | oui (réseaux locaux Docker) | oui |
| 14.4 | Plafonds de trafic, blocage des types de ressources, affichage Browser Center | code + tests | oui | oui |
| 14.5 | Banc Linux 4 Go / 2 CPU (cgroup), instantanés de tas, runners factices puis réels | rapport de dimensionnement | oui avec faux runners | **les runners réels exigent votre accord et un budget** |
| 14.6 | Première page publique contrôlée appartenant au propriétaire | un scénario, liste blanche d'un domaine | **non** : accès externe, votre accord | oui (faux modèle) puis un appel autorisé |
| 14.7 | Décision sur les outils web natifs de la CLI (1.7) et les identifiants du compte Claude sur serveur | note de décision | oui | oui |

Ordre : 14.1 → 14.2 → 14.3 → 14.4 puis 14.5, avant tout accès Internet réel (14.6). **Critère d'arrêt** : si la preuve d'évasion de 14.3 échoue ou si le CPU de 14.5 rend 2 vCPU inutilisable, on s'arrête et on redimensionne avant de continuer.

## 6. Risques et questions ouvertes
1. Un conteneur navigateur avec une sortie, même filtrée, est une surface d'attaque nouvelle : la preuve d'évasion (1.6) est la condition de passage.
2. Sites qui exigent JavaScript lourd, CAPTCHAs, bannières de consentement : le moteur ne contourne ni CAPTCHA ni détection de robots (règle fixe) ; ces sites seront simplement hors périmètre.
3. Conditions d'utilisation des sites visités : à vérifier un par un avant toute liste blanche.
4. Compte Claude sur serveur : voir 2.
5. Test Chromium intermittent et croissance du tas Node : voir le rapport 13.8 ter (test : cause établie et corrigée) ; ni l'un ni l'autre ne bloque 14.1 à 14.4.

## 7. Prérequis et corrections issus de la revue de la PR n° 25 (9 décembre 2026)

**Prérequis avant le jalon 14.1** (aucun n'est une autorisation d'implémenter) :

1. **CI verte sur Linux** : acquise pour le code actuel (voir `docs/REVUE-PR-25.md`, section 3 : 813 tests, Chromium réel 55/55). Elle devra rester verte et couvrir chaque jalon.
1 bis. **Arrêt d'urgence (F6) : corrigé** pour les pages fictives (section 8 ci-dessous). Reste à faire avant toute page réelle : les trois points « Phase 14 » restants de la section 8 (proxy de sortie coupé par l'arrêt, preuve sur Linux réel, signal doux sous Windows) ; les processus orphelins après un plantage sont traités en 14.0 (section 10).
2. **Preuve d'évasion** rédigée avant tout code réseau (SSRF après résolution DNS, IPv6, redirections, rebinding DNS, ports non standard), exécutée en CI sur Linux dans le conteneur, et arrêt du jalon en cas d'échec.
3. **Décision sur les runners IA** : le processus `claude` doit joindre l'API d'Anthropic, ce que le schéma des réseaux ne prévoit pas encore (voir correction 3).
4. **Mesures sur la cible** (Linux, 2 vCPU, 4 Go), pas sur le poste Windows : voir correction 5.

**Corrections du plan** :

1. **`--safe-mode`** : corrigé en 2. Les exécutions navigateur n'utilisent **pas** `--safe-mode` (il désactive MCP) ; leur isolation repose sur `--setting-sources ""`, `--strict-mcp-config`, `--tools ""`, `--allowedTools` limité aux 11 outils, les deux variables `CLAUDE_CODE_DISABLE_CLAUDE_MDS` / `_AUTO_MEMORY` imposées et un dossier de travail vide. Sonde hors ligne et canari réel : `docs/essais/runner-*-2026-12-09.json`.
2. **Limite d'un proxy HTTPS** : un proxy qui reçoit `CONNECT hôte:443` ne voit ni méthode, ni chemin, ni type de ressource, ni redirection. Il impose donc **par hôte** : liste blanche, IP publique après résolution, octets, durée, nombre de connexions. Les règles « GET seul », taille par document et types de ressources ne sont imposées que **par le moteur** (défense en profondeur, jamais seule couche) ; déchiffrer le TLS avec une autorité maison est écarté. La preuve d'évasion doit le dire.
3. **Sortie des runners** : prévoir une seconde liste blanche à un seul domaine (l'API d'Anthropic) ou une sortie dédiée, distincte de celle de Chromium ; décider de la télémétrie et des mises à jour de la CLI.
4. **Dimensionnement** : les chiffres du §3 sont des **bornes hautes mesurées sous Windows**. À mesurer sous Linux : mémoire et CPU du processus `claude` par exécution, démarrages Chromium sérialisés sur 2 vCPU, alignement du bac à sable (`pids_limit` 384, `mem_limit` 1,5 Go) avec le budget de 2,3 Go. La base des comptes est en `journal_mode=DELETE` : le plan ne doit pas parler de WAL tant que ce n'est pas décidé.
5. **Bac à sable Chromium sous Ubuntu 24.04** : la CI désactive `kernel.apparmor_restrict_unprivileged_userns` sur l'exécuteur jetable pour que `chromiumSandbox: true` fonctionne. Cette nécessité n'a pas été mesurée (le test sans ce réglage reste à faire) ; en production, un profil AppArmor ou seccomp dédié doit remplacer ce réglage global.

## 8. Arrêt d'urgence (F6, corrigé) et défauts F7 à F9 : feuille de route (9 décembre 2026)

**F6 est corrigé pour le périmètre actuel** (pages fictives) : `src/process-control.js`, `emergencyStop()` / `resume()` dans `src/comm-run.js`, routes `POST /api/comm/emergency-stop`, `GET /api/comm/emergency-status`, `POST /api/comm/emergency-resume`, preuves dans `test/emergency-stop.test.js` (14 tests, sans modèle ni vrai `claude`). Détail et limites : `docs/REVUE-PR-25.md`, section 5 bis.

**À faire en Phase 14, avant toute page réelle** (aucun n'est implémenté) :

1. **Le proxy de sortie (14.2) doit être coupé par l'arrêt d'urgence** : fermeture des connexions en cours, retrait de la liste blanche, refus de toute nouvelle connexion jusqu'à la reprise manuelle. Aujourd'hui il n'existe pas (proxy mort) : l'arrêt ferme le moteur et le pont, c'est suffisant tant qu'aucune sortie n'existe. Test attendu : arrêt pendant un transfert.
2. **FAIT en Phase 14.0 (prérequis P1, voir section 10).** Texte d'origine : **processus orphelins après un plantage ou un redémarrage du Studio** : les numéros de processus des exécutions ne sont gardés qu'en mémoire. Si le Studio meurt brutalement, un `claude` lancé avant (et son serveur MCP) peut survivre sans que le Studio le retrouve. L'arrêt durable empêche toute reprise automatique, pas la survie de ces processus. Prévoir : enregistrer numéro et heure de départ du processus de chaque exécution, et au démarrage ne terminer **que** ceux dont l'heure de départ correspond encore (jamais un numéro réutilisé), puis les signaler.
3. **Preuve sur Linux réel** : la CI Linux exécute le test d'arbre de processus (descendant terminé, voisin intact) ; il manque une preuve dans le conteneur de production (`pids_limit`, `init`, `PID 1`) et sous AppArmor/seccomp, qui peuvent interdire d'envoyer un signal à un descendant. Ajouter un cas au banc `tools/browser-linux-attest.mjs`.
4. **Signal doux sous Windows** : Node ne peut pas envoyer de signal doux ; le processus racine est terminé d'emblée, ses descendants reçoivent `taskkill` sans `/F` puis avec `/F` après le délai. À réexaminer si un jour un descendant doit pouvoir se terminer proprement.

**Défauts F7 à F9** (non bloquants pour la fusion ; voir `docs/REVUE-PR-25.md`, section 1 bis) :

| # | À faire | Quand | Pourquoi pas maintenant |
| --- | --- | --- | --- |
| F7 | Remplacer les identifiants du compte fictif par une configuration d'essai (fichier d'exemple ou variable lue seulement en essai) ; aucun mot de passe en clair dans `src/`. | Avant tout compte réel (14.6) | Les valeurs sont **publiques et documentées** (`docs/COMPTES-NAVIGATEUR.md`), valables seulement pour les origines fictives `.test`, et des tests les utilisent : les déplacer changerait un comportement documenté et ne retirerait aucun secret. Un essai de regroupement en constante a été **écarté** : il rendait le littéral plus visible aux scanners sans rien protéger |
| F8 | Aligner les deux versions de base Node (`Dockerfile` : 24.13.1 ; `deploy/browser-sandbox.Dockerfile` : 24.22.1, version du développement et de la CI), puis épingler les deux par empreinte (`@sha256:`) à la préparation de la première version. | 14.3 (réseau Docker `internal`) | Épingler exige un accès au registre pour lire l'empreinte ; changer la version de l'image d'exécution sans pouvoir la reconstruire ni la lancer ici serait une modification de déploiement non vérifiée (`test/docker-static.test.js` fige aujourd'hui `24.13.1`) |
| F9 | Remplacer le proxy mort `127.0.0.1:1` par le proxy de sortie de 14.2 (refus par défaut, journal) ; afficher dans le Memory Center le lien vers la mission et l'exécution d'origine d'une proposition. | 14.2 | Le proxy mort n'est qu'une couche de défense : Chromium n'a de toute façon aucune route, et le conteneur est en `network_mode: none`. La mention « proposé par » **est déjà affichée** (`public/memory-ui.js`) et les souvenirs fictifs portent la mention « SIMULATION » : seul le lien vers l'exécution manque |

## 9. Prérequis OBLIGATOIRES avant toute navigation réelle (décision du propriétaire, 9 décembre 2026, après la fusion de la PR n° 25)

La PR n° 25 est fusionnée dans `main` (commit `640cebd`). La navigation reste **limitée aux pages fictives**. Aucune page réelle, aucun accès externe, aucun achat, aucun déploiement et aucun nouvel appel IA ne sont autorisés tant que les quatre prérequis ci-dessous ne sont pas remplis **et prouvés**, et que le propriétaire ne l'a pas autorisé par écrit. PAL MCP et le runner autonome Codex restent désactivés.

| # | Prérequis obligatoire | Preuve attendue (critère de sortie) | Jalon |
| --- | --- | --- | --- |
| P1 | **Récupération et arrêt des processus orphelins après un plantage du Studio.** Enregistrer, pour chaque exécution, le numéro et l'heure de départ du processus ; au démarrage, terminer seulement ceux dont l'heure de départ correspond encore (jamais un numéro réutilisé, jamais une session personnelle Claude Code ou Codex) et signaler tout échec. Voir section 8, point 2. | Test : processus Archipel simulé laissé vivant, Studio « redémarré », processus retrouvé et arrêté ; processus voisin et numéro réutilisé intacts ; Windows et Linux | avant 14.1. **Statut (Phase 14.0) : implémenté, prouvé sous Windows (faux Studio tué brutalement, Chromium réel) ; preuve Linux obtenue en CI. Voir section 10 et `docs/RAPPORT-PHASE-14-0.md`.** |
| P2 | **Filtrage réseau indépendant de Chromium** : la sortie est contrôlée hors du navigateur (réseau Docker `internal`, proxy de sortie, liste blanche par hôte, IP publique après résolution, plafonds), jamais par le seul moteur. | Preuve d'évasion écrite avant le code réseau, exécutée en CI sur Linux dans le conteneur (SSRF après DNS, IPv6, redirections, rebinding, ports non standard) ; arrêt du jalon en cas d'échec | 14.1 à 14.3 |
| P3 | **Raccordement du futur proxy à l'arrêt d'urgence** : l'arrêt ferme les connexions en cours, retire la liste blanche et refuse toute nouvelle connexion jusqu'à la reprise manuelle. Voir section 8, point 1. | Test : arrêt pendant un transfert ; plus aucun octet ensuite ; reprise manuelle seulement | 14.2 |
| P4 | **Qualification du confinement Linux en conditions de production** : mêmes `pids_limit`, mémoire, `init`, AppArmor/seccomp, utilisateur non privilégié que la cible (VPS 4 Go / 2 vCPU), sans réglage global de l'hôte ; arrêt d'urgence et arbre de processus prouvés dans ce conteneur. | Rapport de qualification avec mesures sur la cible, banc `tools/browser-linux-attest.mjs` étendu | 14.3 et 14.5 |

**Ordre** : P1, puis P2 et P3 (le proxy est conçu avec son arrêt), puis P4 ; la première page publique (14.6) ne peut être demandée qu'après les quatre.

**Feuille de route conservée (non bloquante)** : F7 identifiants du compte fictif (avant tout compte réel), F8 versions de base Node alignées et épinglées par empreinte (14.3), F9 proxy mort remplacé et lien vers l'exécution d'origine des souvenirs (14.2). Voir section 8 et `docs/REVUE-PR-25.md`, section 1 bis.

## 10. Phase 14.0 — P1 : registre durable et récupération des processus orphelins (9 décembre 2026)

**Statut : implémenté et prouvé sous Windows et sous Linux (CI verte : Node 838 tests / 0 échec, Chromium réel 56/56).** Rapport : `docs/RAPPORT-PHASE-14-0.md`.

| Élément | Résultat |
| --- | --- |
| Registre durable | `src/process-registry.js` : un fichier par exécution (`data/process-registry/<exécution>.json`), écriture atomique (fichier temporaire, fsync, copie de sauvegarde, renommage), somme de contrôle, quarantaine des fichiers corrompus. Aucun secret, jeton, cookie, environnement, ligne de commande ni contenu de prompt. |
| Preuve de propriété | numéro + **heure réelle de départ** + nom du programme, relevés au lancement ; jamais le numéro seul. Doute = « non identifié », jamais terminé. |
| Récupération | au démarrage, avant toute exécution : processus orphelins arrêtés (progressif puis forcé, borné), dossiers temporaires d'Archipel supprimés, exécutions interrompues closes, **aucune mission reprise d'elle-même**, arrêt d'urgence maintenu, orphelin récalcitrant = arrêt d'urgence. |
| Interface | Comms Center, onglet Activité, section « Sécurité des exécutions » (propriétaire seulement). |
| Tests | `test/process-recovery.test.js` (24) et `test/process-recovery-e2e.test.js` (1, Chromium réel) ; 14 tests d'arrêt d'urgence préservés ; suite complète 838/838 sous Windows avec Chromium. |

**Conditions de passage à la Phase 14.1** (toutes à réunir) :
1. ~~CI Linux verte sur la branche avec les 25 nouveaux tests~~ : **obtenue**.
2. Validation du rapport `docs/RAPPORT-PHASE-14-0.md` par le propriétaire.
3. Les limites listées au rapport (section « Risques restants ») acceptées ou traitées, notamment le suivi des processus d'un Studio dans un conteneur et la fenêtre de quelques centaines de millisecondes avant le relevé de l'identité.
4. P2, P3 et P4 restent **obligatoires avant toute navigation réelle** ; 14.1 ne les remplace pas.

## 11. Validation du propriétaire (9 décembre 2026) : rapport 14.0 validé, démarrage de la Phase 14.1

**Décision du propriétaire** : le rapport `docs/RAPPORT-PHASE-14-0.md` est validé et le démarrage de la Phase 14.1 est autorisé. Les risques résiduels de la section 9 de ce rapport sont acceptés **temporairement**, **exclusivement** pour poursuivre le développement en environnement fictif et sans accès Internet. **Cette décision n'est pas une acceptation de ces risques pour la mise en production.**

**Règle permanente** : ne jamais arrêter un processus dont la propriété ne peut pas être démontrée.

**Interdits maintenus** : aucune PR, aucune fusion, aucune navigation externe, aucune dépense, aucune exécution d'IA réelle. PAL MCP et le runner autonome Codex restent désactivés ; `isolated` reste le mode par défaut ; deux navigateurs simultanés au plus.

**Conditions OBLIGATOIRES avant toute navigation réelle** (s'ajoutent à P2, P3 et P4, qui restent entiers) :

| # | Condition | Preuve attendue | Jalon |
| --- | --- | --- | --- |
| C1 | **Maîtriser la fenêtre d'identification** des processus après leur lancement (aujourd'hui : quelques centaines de millisecondes entre le lancement et le relevé de l'heure de départ ; un plantage dans ce délai laisse un processus « non identifié ») | Mesure de la fenêtre ; réduction ou fermeture par construction (identité relevée avant que le processus puisse agir, ou sortie réseau refusée tant que l'identité n'est pas enregistrée) ; test de plantage dans la fenêtre | avant 14.6 |
| C2 | **Garantir l'enregistrement** des processus Chromium et du futur proxy, **sans échec silencieux** (aujourd'hui l'observation de Chromium est « au mieux ») | Tout lancement dont l'enregistrement échoue est refusé ou arrêté et signalé ; le proxy de 14.2 s'enregistre au démarrage ; test d'échec d'enregistrement | 14.2 et avant 14.6 |
| C3 | **Bloquer la sortie réseau si la récupération des processus reste incertaine** (récupération en cours, processus résiduel ou non identifié, erreur d'écriture du registre, arrêt d'urgence actif) | Fonction de décision `egressGate` (livrée en 14.1, testée) branchée sur le proxy en 14.2 : aucune connexion tant que la porte est fermée | 14.1 (fonction), 14.2 (branchement) |
| C4 | **Démontrer le confinement dans le conteneur Linux de production** (mêmes limites, utilisateur, seccomp/AppArmor, `init`) | Rapport de qualification, voir P4 | 14.3 et 14.5 |

**Plan d'exécution de la 14.1** : (1) documenter cette validation ; (2) rédiger le protocole de preuve d'évasion (`docs/PROTOCOLE-EVASION-RESEAU.md`) **avant toute implémentation** ; (3) écrire d'abord les cas adverses (au moins 60) ; (4) développer `src/egress-policy.js` (décision SSRF, DNS, IP, sans réseau) ; (5) régression complète. Rapport : `docs/RAPPORT-PHASE-14-1.md`.

### 11 bis. État du jalon 14.1 (module de décision SSRF, DNS et IP)

**Livré, non branché.** `src/egress-policy.js` décide (liste blanche exacte, syntaxe fermée, adresses non publiques, résolution épinglée par session, redirections revalidées, porte de sécurité C3) mais n'ouvre aucune connexion et n'est appelé par aucun code d'exécution. Preuve : niveau L1 seulement. **Le niveau L2 (proxy réel), L3 (pare-feu du conteneur) et L4 (conteneur de production) restent à faire** ; tant qu'ils ne sont pas prouvés, la sécurité réseau reste « aucun réseau du tout ».

| Condition | État après 14.1 |
| --- | --- |
| C1 fenêtre d'identification des processus | **non commencée** |
| C2 enregistrement sans échec silencieux (Chromium, proxy) | **non commencée** |
| C3 sortie bloquée si la récupération est incertaine | **fonction `egressGate` livrée et testée** ; à brancher sur le proxy en 14.2 |
| C4 confinement du conteneur de production | **non commencée** (14.3, 14.5, P4) |

## 12. Validation du propriétaire (9 décembre 2026) : rapport 14.1 validé, démarrage de la Phase 14.2

Le propriétaire a validé les résultats de la Phase 14.1 et les décisions de conception D1 à D8, autorisé le push du commit de documentation `13d251d` (fait, sans force push) et le démarrage de la Phase 14.2. Restrictions maintenues : aucun accès Internet réel par les agents, aucun nouvel appel IA, aucun achat, aucun déploiement, aucun compte privé, aucune modification Shopify, aucune PR ni fusion, aucun nouveau push de code sans validation, PAL MCP et runner autonome Codex désactivés, mode isolé par défaut, deux navigateurs simultanés au plus. **Le proxy reste désactivé pour la navigation externe tant que P2, P3, P4 et C1 à C4 ne sont pas intégralement satisfaits.** La Phase 14.3 ne commence pas sans validation.

### 12 bis. État du jalon 14.2 (proxy de sortie sécurisé, niveau L2)

**Livré, créé mais jamais démarré en production.** `src/egress-proxy.js` applique réellement les décisions de `src/egress-policy.js` (jeton prouvé par autorisation, `CONNECT` 443 seul, connexion vers l'IP épinglée, plafonds, arrêt d'urgence synchrone, porte de sécurité en continu) ; `src/egress-resolver.js` interroge un serveur DNS désigné ; l'orchestrateur coupe le proxy **avant** tout le reste à l'arrêt d'urgence ; le registre durable offre une inscription vérifiée ; un Chromium non inscrit n'est plus silencieux ; le Centre du navigateur montre l'état de la sortie au propriétaire ; F9 (provenance mission/exécution des propositions de mémoire) est traité. Détails, preuves, mutations et limites : `docs/RAPPORT-PHASE-14-2.md`.

| Condition | État après 14.2 |
| --- | --- |
| P2 filtrage réseau indépendant de Chromium | L1 + **L2 prouvés** ; L3 (pare-feu du conteneur) à faire en 14.3 |
| P3 proxy raccordé à l'arrêt d'urgence | **Fait et prouvé** pour le proxy (transfert réel coupé, aucune reprise automatique, rien restauré) ; à rejouer avec Chromium réel en 14.3 |
| P4 confinement Linux de production | non commencé |
| C1 fenêtre d'identification des processus | **évaluée** (balise de lancement, cgroup, lanceur) ; décision demandée avant 14.3 |
| C2 enregistrement sans échec silencieux | proxy : **inscription vérifiée avant écoute** ; Chromium : échec **visible** et porte fermée ; reste « au mieux » tant que C1 n'est pas réglée |
| C3 sortie bloquée si la récupération est incertaine | **branchée et prouvée** sur le proxy réel |
| C4 confinement du conteneur de production | non commencé |

Règle permanente : **ne jamais arrêter un processus dont la propriété ne peut pas être démontrée.** Inchangée.

### 12 ter. État du jalon 14.3 (isolation réseau Docker, niveau L3) — 9 décembre 2026

**Livré et prouvé en laboratoire Docker local** (rapport : `docs/RAPPORT-PHASE-14-3.md`). Trois services distincts, pare-feu nftables indépendant de Chromium, canal de contrôle à bail borné, arrêt d'urgence distribué, intentions de lancement durables. Laboratoire L3 : **24/24 cas conformes** (E1–E20, I26, variantes). Suites : 963 tests, 933 réussis + 30 ignorés sans Chromium, 963/963 avec Chromium réel. Deux défauts réels trouvés par les épreuves et corrigés : octets TCP encore émis après l'arrêt d'urgence (coupure abortive, contrôle négatif prouvé) et processus renommé non reconnu par C1. F8 : versions alignées sur 24.22.1, empreinte relevée, épinglage préparé non appliqué.

| Condition | État après 14.3 |
| --- | --- |
| P1 | fait, preuve avec vrai /proc |
| P2 | L1–L3 prouvés en laboratoire ; non actif en production |
| P3 | prouvé (distribué) ; à rejouer sur la cible |
| P4 | non qualifié (14.5) |
| C1 | prouvée (trois étapes de plantage, conteneur Linux réel) |
| C2 | prouvée (trois couches) |
| C3 | prouvée (bail expiré, Studio perdu, redémarrage) |
| C4 | non démontré en production (14.5) |
| L1–L3 | prouvés |
| L4 | **NON validé** (qualification de production et banc 4 Go / 2 vCPU requis) |

Prochaine étape : contre-audit indépendant par Codex, puis validation du propriétaire. **Phase 14.4 non commencée.**

### 12 quater. État du jalon 14.3 bis (chaîne réelle navigateur ⇄ superviseur ⇄ proxy) — 9 décembre 2026

Après le contre-audit indépendant (`docs/AUDIT-INDEPENDANT-PHASE-14-0-A-14-3.md`, trois NO GO), la 14.3 bis ferme les deux blocages principaux : **le vrai lanceur Chromium du superviseur** (`src/sandbox-chromium-launcher.js`, client et lanceur supervisé réutilisant le moteur du Browser Center) et **l'attestation de sécurité** lue par le proxy (preuve de vie du superviseur par défi, autorisation liée à l'identité du navigateur, inscription durable avant le point d'accès). Preuves : 29/29 cas du laboratoire L3 en conteneurs Linux (E1–E24), vrai `server.js` (W-1, W-2), vrai Chromium (CE-1 à CE-4), suite complète 1002/1002 avec Chromium et 968 + 34 ignorés sans, mutation rejouée (survivants redondants couverts par des composites tués). Rapport : `docs/RAPPORT-PHASE-14-3-BIS.md`.

| Condition | État après 14.3 bis |
| --- | --- |
| P1 | prouvée (périmètre navigateur et plantage du Studio) ; signaux atomiques à qualifier |
| P2 | L1–L3 avec la chaîne réelle ; non actif en production |
| P3 | prouvé avec un vrai Chromium (perte du superviseur, arrêt d'urgence, plantage du Studio) |
| P4 / C4 | **non validés** (seccomp de production, utilisateurs distincts, interverrouillage du pare-feu) |
| C1, C2, C3 | prouvées sur le chemin de production ; liaison de génération des opérations (C3) ouverte |
| L1–L3 | prouvés ; **L4 non validé** |

**Verdicts** : Phase 14.4 **GO conditionnel** (validation du propriétaire + recette de Codex) ; qualification VPS 14.5 **NO GO en l'état** ; navigation réelle **NO GO**.

