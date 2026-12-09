# Phase 14.2 — Proxy de sortie sécurisé (niveau L2)

Rapport du 9 décembre 2026. Branche `phase-14/navigation-reelle`, après la validation par le propriétaire du rapport 14.1 et des décisions D1 à D8. **Le commit de documentation `13d251d` a été poussé (sans force push) ; aucun code de la 14.2 n'est poussé, aucune PR, aucune fusion.** *(Correction faite pendant la 14.3 : cette phrase décrivait l'état au moment de la rédaction. Depuis, sur autorisation explicite du propriétaire, le code 14.2 a été poussé — commit `3eb8388` sur `phase-14/navigation-reelle`, sans force push — et la CI lancée à la main est **verte** (exécution `48330333278`). Toujours aucune PR ni fusion.)* Aucun accès Internet réel par les agents, aucun appel à un modèle, aucun achat, aucun déploiement, aucun compte privé, aucune modification Shopify. PAL MCP et le runner autonome Codex restent désactivés ; mode isolé par défaut ; deux navigateurs simultanés au plus.

**Le proxy reste désactivé pour la navigation externe.** Il est *créé* par `src/server.js` avec une liste blanche vide et un résolveur qui échoue, mais il n'est **jamais démarré** : il n'écoute sur aucun port. Les conditions P2, P3, P4 et C1 à C4 ne sont pas intégralement satisfaites (section 8).

## 1. Résumé

| Question | Réponse |
| --- | --- |
| Qu'est-ce qui est livré ? | `src/egress-proxy.js` (proxy HTTPS `CONNECT`, port 443 seul), `src/egress-resolver.js` (résolveur DNS fixe, annulable), le câblage à l'arrêt d'urgence et à la porte de sécurité, l'inscription **vérifiée** au registre durable, la fin du silence sur l'inscription de Chromium (C2), l'état de la sortie dans le Centre du navigateur (propriétaire seulement) et la provenance mission/exécution des propositions de mémoire (F9). |
| Est-ce actif en production ? | **Non.** `server.js` crée le proxy sans le démarrer ; liste blanche vide ; l'orchestrateur le ferme à l'arrêt d'urgence et ne le rouvre qu'après récupération complète. Aucune navigation externe n'est possible. |
| Qu'est-ce qui est prouvé ? | Le niveau **L2** : le proxy réel, contre de faux serveurs TCP locaux et un faux serveur DNS UDP local, applique les décisions de `egress-policy.js`, se coupe pendant un transfert réel à l'arrêt d'urgence, et ne laisse rien passer en cas d'incertitude. Pas L3 (pare-feu du conteneur), pas L4 (conteneur de production). |
| Tests ajoutés | **41** : 30 pour le proxy (L2-1 à L2-29, plus L2-11b), 9 d'intégration (I-1 à I-9), 2 pour la provenance F9. Total de la suite : 850 (fin 14.1) → **891**. |
| Mutations | Deuxième passage sur le code final : **68 mutants valides, 59 détectés** ; les **9 survivants** sont des protections **doublées** (chacune est redondante avec une autre couche) et **chaque doublon est détecté dès qu'on retire les deux couches ensemble** (6 mutants doubles, 6 détectés). Voir section 5. |
| Régression | **891/891** avec Chromium réel (canal Edge) ; **861 réussis + 30 ignorés, 0 échec** sans Chromium (équivalent du job Node de la CI). Contrôles Docker statiques 56/56 et 2 Dockerfile + seccomp valides. Voir section 5 bis. |

## 2. Architecture

```
        agent / Chromium
              │  CONNECT hôte:443  + Proxy-Authorization (jeton du proxy)
              ▼
   ┌──────────────────────── src/egress-proxy.js ────────────────────────┐
   │ 1 état ouvert ?  2 porte de sécurité ouverte ?  3 jeton valide ?     │
   │ 4 plafonds ?     5 décision de la politique (liste blanche, syntaxe, │
   │   résolution unique, adresses publiques, épingle par autorisation)   │
   │ 6 revérification de l'adresse, du port, de la famille               │
   │ 7 connexion TCP vers l'IP épinglée (jamais un nom, jamais de DNS)   │
   │ 8 dernier contrôle (époque, porte, jeton) AVANT « 200 »              │
   │ 9 tunnel d'octets : plafond exact, durée, inactivité                 │
   └───────┬──────────────────────────────┬───────────────────────────────┘
           │ décision                      │ résolution
   src/egress-policy.js            src/egress-resolver.js → serveur DNS désigné
   (pure, aucune connexion)        (aucun résolveur système, aucun fichier hosts)

   src/comm-run.js : emergencyStop → proxy.halt() EN PREMIER ; resume → proxy.resume() ;
                     fin d'exécution → proxy.revokeRun() ; porte = egressGate(état réel)
   src/process-registry.js : enroll() (inscription vérifiée), noteFailure()/clearFailure()
   src/browser-engine.js   : un Chromium non inscrit est signalé (plus de silence)
```

**Où vit le proxy.** En 14.2 c'est une bibliothèque du Studio (pas un processus séparé) : c'est le plus simple à arrêter de façon synchrone avec l'orchestrateur, et rien n'écoute tant qu'on ne le démarre pas. Une variante en **processus indépendant** (utile avec le pare-feu du conteneur en 14.3) est prévue : `start()` exige déjà un inscripteur (`registrar`) qui inscrit et **relit** l'identité du processus dans le registre durable *avant* d'écouter ; sans cela le démarrage est refusé et aucun port n'est ouvert.

**Ce que le proxy ne fait jamais** : déchiffrer le TLS, installer un certificat racine, transmettre un en-tête du client à la destination (le jeton ne la quitte jamais), résoudre un nom au moment de la connexion, lire une variable d'environnement, accepter un port autre que 443, accepter une méthode autre que `CONNECT`, ouvrir IPv6 (désactivé par défaut).

### Limites propres à HTTPS `CONNECT`
Le proxy voit `hôte:port` et rien d'autre : ni la **méthode** (un `POST` ou un téléversement passe comme un `GET`), ni le **chemin** et les paramètres, ni le **type de ressource**, ni la taille d'un document, ni les redirections. Ces règles (GET seul, taille par document, types bloqués) ne peuvent être imposées que par le moteur navigateur (couche C) et le conteneur (couche D), **jamais comme seule défense**. Côté proxy, seuls l'hôte autorisé, la durée et le plafond d'octets bornent un tunnel. L'interception TLS n'est pas faite : elle exigerait un certificat racine personnalisé, ce que la décision de conception interdit.

## 3. Décisions de conception (à valider)

| # | Décision | Pourquoi |
| --- | --- | --- |
| D9 | **L'identité se prouve par un jeton émis par le proxy** (256 bits, comparé en temps constant), lié à (agent, mission, exécution, session), durée ≤ 30 min, révocable. Aucun en-tête déclaré par le client n'a d'effet. | « Une session ne doit jamais être simplement déclarée par le client. » |
| D10 | **Une autorisation = une session pour la politique** : les épingles DNS ne sont jamais partagées, même entre deux autorisations de la même exécution, et sont oubliées au retrait de l'autorisation. | Anti-rebinding et isolation (I5, I18). Découvert pendant les mutations : voir section 6. |
| D11 | **Résolveur DNS fixe** (`src/egress-resolver.js`) : 1 à 4 serveurs désignés par IP, jamais le résolveur du système ni le fichier `hosts` (donc jamais `localhost`) ; requêtes annulables. | Aucune résolution implicite ; arrêt d'urgence capable d'annuler. |
| D12 | **Plafonds par défaut** : 32 tunnels, 6 par autorisation, 300 connexions par autorisation, 32 Mio par autorisation, 120 s par tunnel, 30 s d'inactivité, 5 s pour envoyer une requête complète, 5 s pour joindre la destination, 16 connexions non authentifiées, en-têtes ≤ 8 Kio. | Bornes strictes ; à régler en 14.3 selon le VPS. |
| D13 | **Porte de sécurité vérifiée en continu** : à chaque connexion, avant et après chaque opération lente, et toutes les 250 ms pour les tunnels ouverts (qui sont coupés si la porte se ferme). Porte absente, en erreur ou ambiguë = fermée ; branchée une seule fois. | C3 : l'incertitude ferme, y compris ce qui est déjà ouvert. |
| D14 | **Arrêt d'urgence** : `halt()` est synchrone et passe **avant** l'abandon des runners ; il change l'époque, révoque tout, annule les résolutions et oublie les épingles ; la reprise ne restaure rien. L'état d'arrêt est conservé par l'indicateur durable existant ; un indicateur **illisible** garde la sortie fermée. | P3 : rien d'établi après l'arrêt, rien de restauré, rien de rouvert seul. |
| D15 | **Inscription vérifiée** (`registry.enroll`) : écrite, relue, identité (heure de départ + nom) relevée, sinon refus. Le proxy n'écoute qu'après. Les lancements Chromium dont l'inscription échoue sont comptés (`unregistered`) et ferment la porte (`unregistered_processes`) jusqu'à la fin du processus. | C2 : plus d'échec silencieux. |
| D16 | **Un seul point d'injection pour les tests** : le transport sortant (`dial`), appelé **après** la décision et la revérification. Aucune variable d'environnement, aucun mode de test, aucune exception d'adresse privée. | Séparation test / production prouvée par un test statique. |
| D17 | **F9 sans changement de schéma** : mission et exécution d'origine inscrites en fin du champ « provenance » (`origine:mission=…;run=…`), jamais fournies par l'agent (un marqueur forgé est supprimé). | Pas de migration ni de changement du format de synchronisation. |

## 4. Preuves L2

Environnement : faux serveurs TCP sur `127.0.0.1` (écho, ou émission continue), faux serveur DNS UDP local (réponses, NXDOMAIN, silence), aucun accès Internet. L'adresse publique épinglée (`93.184.216.34`) est volontairement inatteignable : les tests branchent `dial` sur le faux serveur local, **après** la décision.

| Exigence du propriétaire | Preuve |
| --- | --- |
| Connexions non autorisées refusées | L2-1, L2-3, L2-7, L2-8 (30 autorités hostiles), L2-21 |
| Aucune résolution supplémentaire après validation | L2-10, L2-25 (une seule requête DNS pour deux connexions ; aucune pour un hôte hors liste), L2-26 (porte fermée : zéro résolution) |
| DNS rebinding bloqué | L2-10 (réponse privée après expiration de l'épingle, autre session), L2-28 |
| Destinations privées refusées | L2-9 (12 adresses privées ou réservées, réponse mixte), L2-11 (le proxy revérifie même si la politique se trompait), L2-12 |
| Isolation des sessions | L2-4, L2-13, L2-28 |
| Jetons expirés / révoqués refusés | L2-14, L2-27 (même pendant qu'une connexion se termine) |
| Autorités `CONNECT` mal formées | L2-7, L2-8 (dont contrebande de requête : une 2e requête collée à la première est du flux de tunnel, jamais une requête) |
| Connexions incomplètes ou excessives | L2-15 (muettes, lentes, en-têtes de 12 Kio et 40 Kio, plafond de connexions non authentifiées) |
| Plafonds de trafic | L2-16 (octets **exacts**, tunnels, connexions, durée, inactivité) |
| Arrêt d'urgence pendant un transfert | L2-17 (transfert continu coupé, destination fermée, reprise sans restauration), L2-18, L2-19, L2-29, I-1 |
| Comportement après plantage du Studio | L2-20 (nouveau proxy fermé, ancien jeton inconnu), I-2 (arrêt conservé après redémarrage) |
| Aucune fuite dans les journaux | L2-22 (jeton, en-têtes, IP de destination, texte du client absents ; borné), L2-11b |
| Séparation test / production | L2-23 (aucune variable d'environnement, aucun TLS, `server.js` ne démarre pas le proxy) |
| Porte de sécurité (C3) | L2-21, L2-26, I-3, I-7 |
| Inscription (C2) | L2-2, I-5, I-6 |

Intégration : `test/egress-integration.test.js` (9 tests : orchestrateur réel, registre réel, faux Chromium, Centre du navigateur, F9).

## 5. Test de mutation des protections critiques

**Méthode.** Chaque mutant est une copie jetable de `src/egress-proxy.js` où **une** protection est retirée ou affaiblie par un remplacement de texte, puis `test/egress-proxy.test.js` est exécuté seul. Un mutant est « tué » si au moins un test échoue. Un mutant dont le motif ne s'applique pas à la source est écarté (compté à part, jamais comme tué).

**Premier passage** (première version du proxy) : 60 mutants valides, 41 détectés, 19 survivants. Chaque survivant a été classé : *trou de test réel* (cas ajouté ou défaut corrigé : section 6, points 2 à 6) ou *protection redondante* (voir plus bas).

**Deuxième passage** (code final, tests complétés) :

| | Nombre |
| --- | --- |
| Mutants valides (dont 6 doubles) | **68** |
| Détectés | **59** (58 au premier tir ; `abandon-sur-fermeture-client` détecté après le test L2-28 et sa correction : section 6, point 7) |
| Survivants | **9**, tous *équivalents par redondance* |

Catégories de protections couvertes par les mutants détectés : authentification (absente, comparaison non constante, jeton faible), état fermé ignoré, porte de sécurité ignorée (à la connexion, avant et après la connexion sortante, au balayage), connexion par nom au lieu de l'IP épinglée, revérification de l'adresse / de la famille / du port ignorée, IPv6 ouvert, plafonds (tunnels, par autorisation, connexions, octets, durée, inactivité, non authentifiés, taille des en-têtes), expiration, révocation pendant une opération lente, jeton retiré encore accepté, session de politique partagée, épingles non retirées, journal non assaini, jeton transmis à la destination, `halt` sans annulation des résolutions, reprise qui restaure, démarrage sans inscription, démarrage avec liste blanche vide, émission d'autorisation sans proxy démarré.

**Les 9 survivants et pourquoi ils sont équivalents** (retirer *une seule* de ces protections ne change aucun comportement observable parce qu'une autre couche, indépendante, produit le même refus) :

| Survivant | Couche qui compense | Mutant double détecté |
| --- | --- | --- |
| `epoque-ignoree` (la connexion née avant l'arrêt n'est plus comparée à l'époque) | autorisation révoquée + `grants.clear()` + abandon des opérations en cours | D1 (2 tests en échec) |
| `abandon-ignore` (le drapeau d'abandon n'est plus lu au dernier contrôle) | la course d'abandon (`Promise.race`) et la révocation | D1 |
| `epoque-des-jetons-ignoree` (le jeton n'est plus comparé à l'époque) | `revoked` + `grants.clear()` | D1 |
| `arret-sans-changement-depoque` | révocation de toutes les autorisations + `grants.clear()` | D2 (1 test en échec) |
| `arret-sans-revocation-des-autorisations` | changement d'époque + `grants.clear()` | D2 |
| `arret-sans-oubli-des-epingles` (`policy.reset()` retiré) | l'oubli par autorisation au retrait (`policy.endSession`) | D6 (2 tests en échec) |
| `revocation-ignoree` (`usable()` ne lit plus `revoked`) | retrait de l'autorisation de la table + fermeture des tunnels et des opérations qui lisent `revoked` directement | D5 (3 tests en échec) |
| `delai-de-requete-incomplete` (notre minuteur de 5 s retiré) | `requestTimeout` et `headersTimeout` du serveur HTTP de Node | D3 (1 test en échec) |
| `serveur-sans-limite-de-connexions` (`maxConnections` retiré) | notre plafond de connexions non authentifiées (et inversement) | D4 (1 test en échec) |

Un survivant d'une protection doublée n'est **pas** une preuve que la protection est inutile : c'est pourquoi le dépôt les garde toutes. Les doubles mutants montrent que, si l'on retire **les deux** couches, les tests le voient. Ce qui n'est pas démontré : qu'aucune troisième combinaison ne passe inaperçue (le test de mutation est un échantillonnage, pas une preuve exhaustive).

### « 22 mutants » (rapport de développement 14.1) ou « 21 » (rapport final 14.1) ?
Les deux chiffres sont issus d'un **comptage de ma part, et celui de 22 était faux**. Premier passage de la 14.1 : 12 mutants listés, dont **1 dont le motif ne s'appliquait pas** à la source (il n'a donc rien muté) → 11 valides. Deuxième passage : 10 mutants. **Total : 21 mutants distincts valides**, tous détectés après les 6 + 7 cas ajoutés. « 22 » additionnait 12 + 10 sans retirer le motif inapplicable. Le chiffre du rapport final (21) est le bon ; le rapport 14.1 n'est pas modifié.

## 5 bis. Régression et contrôles

| Contrôle | Résultat |
| --- | --- |
| `test/egress-proxy.test.js` (30 tests), répété 3 fois | 30/30 à chaque fois |
| `test/egress-integration.test.js` (9) + `test/memory-origin.test.js` (2) | 11/11 |
| Suite complète **avec Chromium réel** (`ARCHIPEL_BROWSER_E2E=1`, canal Edge) | **891/891**, 0 ignoré |
| Suite complète sans Chromium (job Node de la CI) | 861 réussis, **30 ignorés** (le plafond `--expect-skipped-max 32` de la CI est inchangé : 30 + 2 tests Windows sous Linux), 0 échec |
| `node tools/docker-static-check.mjs` | 56/56 |
| `node .github/scripts/docker-static.mjs` | 2 Dockerfile vérifiés, profil seccomp valide |
| `npm run skills:check`, `npm run memory:check` | cohérents |
| Motifs de secrets et de chemins personnels (`git grep` de la CI) | aucun |
| Détecteur de secrets du dépôt sur les fichiers modifiés | 6 signalements, **tous attendus** : code qui *génère* un jeton (`randomBytes`), jeton fictif de test (`mauvais-jeton-canari`), faux numéro de carte de test (`000…0:jeton`), commentaire du détecteur lui-même, deux adresses fictives en `example.com`. Aucune valeur réelle. |
| Seuil CI | `MIN_TESTS` porté de 850 à **891** ; `MIN_TESTS_E2E` (56) inchangé : aucun des nouveaux fichiers ne pilote Chromium |

**Incident d'environnement (à connaître).** Un premier passage complet avec `ARCHIPEL_BROWSER_E2E=1` a donné **28 échecs `launch_failed`** : le Chromium livré avec Playwright (`chromium_headless_shell-1255`) n'est **pas installé** sur cette machine. Cause établie par une sonde directe (`chromium.launch` : « Executable doesn't exist ») ; le même test réussit avec le canal Edge ou Chrome installé (`ARCHIPEL_BROWSER_CHANNEL=msedge` ou `chrome`), puis la suite complète passe 891/891. Je n'ai pas rejoué ces 28 tests sur l'ancien code sans le navigateur de Playwright : la preuve que ce n'est pas une régression est donc « la cause est l'exécutable absent, et tout passe dès qu'un navigateur est disponible ». La CI Linux installe son propre Chromium.

**Interface.** Le panneau « Sortie réseau » du Centre du navigateur a été vérifié visuellement sur un banc local (fausses réponses `/api/browser/*`, aucun accès extérieur) : titre « fermée · arrêt d'urgence », motifs de la porte en français, message d'arrêt d'urgence, connexions et trafic, refus et fermetures par motif, journal sans adresse IP ni jeton. Un spectateur ne reçoit aucune clé `egress` (test I-8).

## 6. Défauts trouvés pendant le travail (et corrigés)

1. **Tunnel jamais fermé quand le client coupe** (trouvé par L2-16). Les sockets du serveur HTTP gardent la demi-ouverture : à la coupure du client, le proxy ne recevait que `end`, jamais `close`, et le tunnel — avec son compteur — restait ouvert jusqu'à la limite de durée. Corrigé : la fin d'un côté est transmise à l'autre puis le tunnel est forcé de se fermer après 1 s.
2. **Épingle réutilisable par une autorisation suivante** (trouvé à la relecture après les premiers mutants). La session de la politique était (agent, mission, exécution, session) : une nouvelle autorisation de la même exécution, après une reprise, aurait pu hériter d'une épingle créée par une résolution restée en vol. Corrigé : la session de la politique est propre à chaque **autorisation** et ses épingles sont oubliées au retrait.
3. **Porte de sécurité consultée trop tard** (survivant de mutation). Avec la porte fermée, la résolution DNS avait lieu avant le refus. Un test impose désormais zéro résolution tant que la porte est fermée.
4. **Familles non revérifiées** (survivants). Une adresse IPv6 publique annoncée comme IPv4 aurait contourné le refus d'IPv6. Cas ajoutés.
5. **Révocation pendant une résolution** (survivant). Un jeton retiré restait accepté tant que la connexion précédente n'était pas terminée. Test ajouté.
6. **Proxy « ouvert » sans écoute** (constaté au démarrage réel de `server.js`) : le Centre du navigateur affichait « ouverte » alors que rien n'écoute. Il affiche « désactivée », et `grant()` refuse tant que le proxy n'est pas démarré.
7. **Client parti pendant la connexion sortante** (survivant du deuxième passage, vrai défaut). Même cause que le point 1 : le raccrochage d'un client se voit par `end`, pas par `close`. La connexion sortante en cours n'était abandonnée qu'à la fin de son délai (5 s au plus), en occupant une place « en cours ». Pas de faille de sécurité (le jeton était valide et la connexion finissait détruite), mais une ressource tenue pour rien. Corrigé (abandon aussi sur `end`), test ajouté dans L2-27.
8. **Hypothèses fausses de mes propres tests** (sans effet sur le code) : un `CONNECT` sans version HTTP vers un hôte autorisé est un cas valable, pas une contrebande ; un identifiant d'autorisation dans le journal n'est pas un secret (le jeton l'est). Tests corrigés.

## 7. Câblage et comportements à connaître

- **Ordre de l'arrêt d'urgence** : `proxy.halt()` d'abord (sortie coupée avant même l'abandon des runners), puis le reste. Le rapport d'arrêt (`report.egress`) compte les tunnels, connexions en cours et autorisations coupés.
- **Aucune reprise automatique** : ni `start()`, ni `pump()`, ni une réponse ne rouvrent la sortie. Seule `resume({confirm:true})` le fait, et **aucune ancienne autorisation n'est restaurée** (révoquées ; l'époque a changé ; un nouveau proxy ne connaît pas les anciens jetons).
- **Avec un registre durable**, la sortie ne s'ouvre qu'après la récupération des processus **complète** ; sans registre, la porte reste fermée (`registry_missing`).
- **Fin d'exécution** : `revokeRun` retire les autorisations de l'exécution.
- **Centre du navigateur** : un panneau « Sortie réseau » (propriétaire seulement) affiche l'état (désactivée / ouverte / fermée), les motifs de fermeture de la porte, l'arrêt d'urgence, les connexions actives et en cours, les connexions autorisées et refusées, le trafic, les refus et fermetures par motif, et le journal récent. Un spectateur n'en reçoit rien (test I-8) ; ni jeton, ni adresse IP de destination, ni en-tête.
- **F9** : chaque proposition de mémoire d'un agent porte la mission et l'**exécution** d'origine (affichées dans la carte de validation avec un lien vers la mission).

## 8. État des conditions obligatoires avant toute navigation réelle

| Condition | État après 14.2 |
| --- | --- |
| P2 filtrage réseau indépendant de Chromium | **L1 et L2 prouvés** ; le proxy applique la politique. Pas encore actif ; pare-feu du conteneur (L3) à faire en 14.3. |
| P3 raccordement du proxy à l'arrêt d'urgence | **Fait et prouvé** (L2-17 à L2-20, I-1, I-2) pour le proxy. Reste à rejouer avec Chromium réel dans le conteneur (14.3). |
| P4 confinement Linux de production | **Non commencé** (14.3, 14.5). |
| C1 fenêtre d'identification des processus | **Évaluée, non corrigée** : voir ci-dessous. |
| C2 enregistrement sans échec silencieux | **Proxy** : inscription vérifiée avant écoute, prouvée. **Chromium** : l'échec n'est plus silencieux, il ferme la porte ; l'inscription reste « au mieux » (le numéro n'est connu qu'après le lancement : c'est C1). |
| C3 sortie bloquée si la récupération est incertaine | **Branchée et prouvée** sur le proxy réel (récupération en cours ou incomplète, résiduel, non identifié, registre absent ou corrompu, erreur d'écriture, processus non inscrit, arrêt d'urgence, état d'arrêt illisible, porte en erreur). |
| C4 confinement démontré dans le conteneur de production | **Non commencé.** |

### Évaluation de C1 et amélioration de l'enregistrement de Chromium
Deux fenêtres restent ouvertes : (a) entre le lancement de Chromium et la lecture de son numéro (par CDP, `SystemInfo.getProcessInfo`), un plantage du Studio laisse un Chromium **sans aucune trace** ; (b) entre l'écriture du numéro et celle de l'heure de départ, l'entrée est « non identifiée » (la porte se ferme, le processus n'est pas arrêté : règle permanente). Pistes évaluées, **non implémentées** (décision du propriétaire) : 1. **pré-inscription d'une intention avec une balise unique** (nom du dossier `--user-data-dir` ou paramètre inoffensif de la ligne de commande), écrite *avant* le lancement ; la récupération retrouve les processus dont la ligne de commande porte la balise — une propriété démontrable sans le numéro. 2. **cgroup / espace de noms PID du conteneur** (C4) : tout ce qui est dans le groupe se termine avec le Studio ; c'est la solution la plus forte sous Linux et elle ne dépend pas de la mémoire du Studio. 3. Lancer Chromium **derrière un petit lanceur** qui inscrit son propre numéro avant `exec`. Recommandation : 1 + 2, à décider avant la 14.3.

## 9. Limites restantes (à lire avant la 14.3)

1. **L2 seulement** : le proxy n'est pas encore la *seule* sortie possible. Sans le pare-feu du conteneur (L3), un Chromium qui ignorerait son réglage de proxy sortirait directement. C'est l'objet de la 14.3.
2. **Proxy dans le Studio** : un plantage du Studio emporte le proxy (c'est voulu : il ne survit pas, et un nouveau démarre fermé). Une variante en processus indépendant reste à étudier.
3. **HTTPS `CONNECT` aveugle** : voir section 2.
4. **Pas de TLS côté proxy** : le jeton transite en clair entre Chromium et le proxy sur la boucle locale (`127.0.0.1`) ; acceptable tant que le proxy n'écoute que localement, à reconsidérer si le proxy devient un processus séparé réseau.
5. **DNS réel non mesuré** : le résolveur est testé contre un faux serveur UDP (réponses, NXDOMAIN, silence, annulation) ; ni troncature ni TCP de repli ni DNSSEC. Mesure sur le VPS en 14.3.
6. **Réglages à valider** : plafonds (D12) et durée de vie des jetons.
7. **Épingles d'une résolution restée en vol** : une résolution qui se termine après le retrait de son autorisation peut laisser une épingle inutilisable (clé propre à l'autorisation retirée) jusqu'à son expiration (30 s) ; sans effet de sécurité, mémoire seulement.
8. **Journal du Centre du navigateur** : noms d'hôtes visibles du propriétaire (liste blanche) ; aucune URL, aucun chemin.
9. **Risques résiduels de la 14.0** : acceptés temporairement par le propriétaire pour le développement fictif, **pas** pour la production.

## 10. Conditions pour entrer en Phase 14.3

1. Validation du présent rapport et des décisions D9 à D17.
2. Décision sur C1 (balise de lancement, cgroup, lanceur) — la 14.3 touche au conteneur.
3. Choix du déploiement du proxy : dans le Studio (état actuel) ou processus indépendant.
4. Qui fournit le serveur DNS désigné (adresse IP) pour le VPS.
5. Accord sur les plafonds (D12) pour un VPS de 4 Go / 2 vCPU.
6. ~~Autorisation explicite de pousser le code 14.2 (rien n'est poussé) et de lancer la CI à la main.~~ **Fait pendant la 14.3** : autorisation donnée, code poussé (`3eb8388`), CI Linux verte (exécution `48330333278`) ; aucune PR, aucune fusion.

## 11. Fichiers

Nouveaux : `src/egress-proxy.js`, `src/egress-resolver.js`, `test/egress-proxy.test.js`, `test/egress-integration.test.js`, `test/memory-origin.test.js`, ce rapport. Modifiés : `src/egress-policy.js` (`reset()`, motif `unregistered_processes`), `src/process-registry.js` (`enroll`, `noteFailure`, `clearFailure`, type `proxy`), `src/comm-run.js`, `src/app.js`, `src/server.js`, `src/browser-engine.js`, `src/browser-access.js`, `public/browser-center.js` et `.css`, `src/memory-core.js`, `src/studio-memory.js`, `public/memory-ui.js`, `public/memory-view.js`, `public/app.js`, `docs/PROTOCOLE-EVASION-RESEAU.md` (section 7), `docs/PHASE-14-PLAN.md`, `.github/workflows/ci.yml` (`MIN_TESTS`).
