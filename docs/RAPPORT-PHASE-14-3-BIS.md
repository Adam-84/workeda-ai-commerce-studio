# Phase 14.3 bis — chaîne réelle navigateur ⇄ superviseur ⇄ proxy (rapport final de la reprise)

Date : 9 décembre 2026. Branche `phase-14/navigation-reelle`, base `9cd1902`. Aucun push, aucune fusion, aucun achat, aucun téléchargement, aucune navigation réelle, aucun appel IA. Laboratoire Docker local uniquement (faux serveurs), images locales déjà présentes.

> Ce rapport **remplace** l'état « livraison partielle » du premier rapport de Codex (copie conservée : `_sauvegarde-codex-14-3-bis/RAPPORT-PHASE-14-3-BIS.codex-original.md`, hors dépôt). Il en reprend les corrections et ajoute l'intégration d'architecture demandée. **Trois verdicts distincts** au §9.

## 1. Reprise du travail de Codex

- Modifications locales de Codex **inventoriées et sauvegardées avant toute intervention** : patch complet + fichiers non suivis dans `_sauvegarde-codex-14-3-bis/` (hors dépôt). Rien n'a été réinitialisé ni supprimé ; toutes ses corrections (A1, A2, B1, C1 Dockerfile, C2, C3, fixtures I1, lecture `/proc`) sont **conservées**.
- Rapports lus : contre-audit (`docs/AUDIT-INDEPENDANT-PHASE-14-0-A-14-3.md`), rapport 14.3 bis de Codex, rapport 14.3, plan.
- Le dispositif de preuve de vie **lue par le proxy** (défi, secret distinct, `/v1/attest`) commencé par Codex a été **complété, branché, testé et éprouvé en conteneurs**.

## 2. Blocage principal 1 — le vrai lanceur Chromium

| Pièce | Rôle |
| --- | --- |
| `src/sandbox-chromium-launcher.js` (nouveau) | Chromium lancé **dans le conteneur** par le superviseur, en serveur Playwright (même durcissement que le moteur : bac à sable actif, proxy par défaut sans issue, aucune résolution de noms sauf boucle locale **et** adresse du proxy de sortie, WebRTC sans UDP direct). Point d'accès à chemin aléatoire. Environnement filtré (aucun secret). 2 ports = 2 navigateurs au plus. |
| `src/sandbox-client.js` (nouveau) | Client du superviseur côté Studio : identité vérifiée (service, processus, **espace PID distinct**, **init prouvé**) → **inscription durable** (registre) → inscription auprès du superviseur → bail ; lancement refusé tant que le dernier bail accepté n'était pas « porte ouverte » ; arrêt synchrone côté Studio. |
| `src/supervised-launcher.js` (nouveau) | `launcher(channel, beacon)` du moteur : **réutilise** `createBrowserManager` sans second moteur. Intention durable → `launch` → (le moteur inscrit) → `ready` → point d'accès → connexion Playwright. Aucun repli local. |
| `src/browser-engine.js` | `observeRemote` : refus **et fermeture** du navigateur si pas d'intention, pas de reçu d'inscription ou connexion impossible ; la porte reste fermée tant que la **mort** n'est pas confirmée ; les vérifications privées passent aussi par le lanceur (A1) ; jamais de lecture du `/proc` local pour un navigateur distant. |
| `src/process-registry.js` | `enrollBrowser` : écriture **puis relecture** de l'identité complète, exige une intention, la retire seulement ensuite ; à la récupération, entrée **libérée** (jamais un numéro local visé). `intend({supervised})` : une intention supervisée ne ferme pas la porte de sortie. |
| `src/sandbox-supervisor.js` | Point d'accès **retenu jusqu'à `/v1/browser-ready`** (après l'inscription durable) ; délai d'inscription (`registerMs`) : navigateur jamais inscrit = périmètre terminé ; attestation **seulement** des navigateurs inscrits dont numéro + heure + nom concordent ; reprise **sans effet** si rien n'est arrêté (elle remettait le bail à zéro, ce qui éteignait la preuve lue par le proxy). |
| `src/server.js`, `src/comm-run.js`, `src/app.js` | `ARCHIPEL_SANDBOX_CONTROL` + secret : **tous** les navigateurs du Browser Center passent par le superviseur ; une session Studio commune aux deux clients ; arrêt d'urgence, reprise et porte réelle étendus au superviseur. Sans configuration (développement local) : lancement direct inchangé. |

**Préservé** (suite complète verte) : 11 agents, 23 Skills, Browser Bridge MCP, Browser Center et Live View, prise de contrôle manuelle (`CE-1`), mode isolé par défaut, deux sessions simultanées au plus.

## 3. Blocage principal 2 — l'attestation de sécurité

Le **proxy** lit lui-même la preuve du superviseur (défi aléatoire neuf à chaque lecture, secret de lecture distinct, jamais détenu par le Studio ; flux ouvert dans les pare-feux, compté, étroit : `proxy → superviseur:9444` seulement). Il exige **simultanément** :

| Exigence | Où |
| --- | --- |
| Preuve de vie du **Studio** (bail valide, porte ouverte, session) | bail du proxy |
| Preuve de vie du **superviseur** (défi repris, bail valide, porte, périmètre init prouvé, instance inchangée, même **session du Studio** que le bail du proxy) | `checkSupervisor`, `AT-5…AT-9` |
| **Identité de la session Chromium** : l'autorisation n'est délivrée **qu'à un navigateur attesté** et est liée à son identifiant de lancement | `/v1/grant`, `AT-5`, `SI-2`, `E21` |
| **Inscription durable** : un navigateur n'est attesté (et son point d'accès livré) qu'après `browser-ready`, donné après l'écriture durable du Studio | `AT-1`, `AT-2`, `W-1` |
| Validité des baux | proxy + superviseur |
| Permissions de l'exécution | l'autorisation reste émise par l'orchestrateur pour une exécution en cours (14.2) ; **non branchée au Browser Bridge** en 14.3 bis (voir §8) |
| État de l'arrêt d'urgence | arrêt persistant + porte réelle |

**Perte de preuve** : preuve **fausse** (défi, session, instance, liste) = arrêt persistant **immédiat**, raison inscrite ; superviseur **muet ou trop lent** = la preuve n'est pas renouvelée et expire seule (≤ 1,5 s) → arrêt persistant ; un navigateur qui sort de la liste perd **ses** autorisations (tunnels coupés par RST), les autres restent.

## 4. Validation progressive — scénarios demandés

| Scénario | L2 (services réels, sans conteneur) | Vrai `server.js` | Vrai Chromium (Edge) | **L3 conteneurs Linux** |
| --- | --- | --- | --- | --- |
| Ouverture normale d'une session | `SI-1` | `W-1` (ordre des appels et état du registre à chaque étape) | `CE-1` | `E21` |
| Refus d'une session non enregistrée | `SI-2`, `AT-2`, `AT-5` | `W-2` (superviseur injoignable : **aucun navigateur**, aucun appel) | — | `E21` (mauvais mot de passe, contexte sans proxy) |
| Perte du superviseur, Studio actif | `SI-4`, `SI-7`, `AT-7` | — | `CE-3` | **`E22`** : tunnel coupé (RST) **1,53 s** après la mort du superviseur, arrêt persistant « preuve du superviseur expirée », 0 autorisation, Studio toujours joignable |
| Arrêt d'urgence pendant un transfert | `SI-5` | — | `CE-4` | **`E23`** : proxy + périmètre confirmés, RST, **0 processus** navigateur, aucun lancement avant la reprise ; `E23b` : nouvelle chaîne, ancien jeton mort |
| Plantage et redémarrage des services | `SI-6`, `SI-7` | — | — | **`E24`** (Studio), `E14`, `E15`, `E15b`, `E22` (superviseur) |
| Anciennes autorisations inutilisables | `SI-5`, `SI-6` | — | — | `E22`, `E23b`, `E24` |

**E21 (chaîne réelle)** : Chromium vit dans le conteneur (balise de lancement dans sa ligne de commande), entrée distante dans le registre du Studio, aucune intention en attente ; contexte avec l'autorisation liée → le serveur fictif reçoit un ClientHello TLS (octet `0x16`) **depuis l'adresse du proxy** ; contexte sans proxy → `ERR_PROXY_CONNECTION_FAILED`, rien de plus chez le serveur ; mauvais mot de passe → refusé (`denied` +2), rien de plus ; compteurs nftables : `out:browser->proxy` +3, `in:browser->proxy` +3, `out:https` +2, `in:proxy->attest` / `out:proxy->attest` > 0 ; aucun canari n'a accepté.

## 5. Rejeu complet et résultats

| Épreuve | Résultat |
| --- | --- |
| **Laboratoire L3** (E1–E20, I26, variantes, + E21–E24, E23b) | **29/29** cas conformes (`docs/evidence/phase-14-3-bis-lab-evidence.json`) |
| C1 avec vrai `/proc` (plantage à chaque étape) | a, b, c conformes (`docs/evidence/phase-14-3-bis-c1-real.json`) |
| Suite complète **avec** Chromium réel (Edge) | **1002/1002** |
| Suite complète **sans** Chromium | **968 réussis + 34 ignorés** (dont 30 antérieurs et 4 de la chaîne réelle), 0 échec |
| Contrôles Docker statiques | 56/56 ; 4 Dockerfile, seccomp valide |
| `skills:check` / `memory:check` | 23 skills, 11 fiches cohérentes / aucune base locale |
| CI | `MIN_TESTS` 963 → **1002**, `MIN_TESTS_E2E` 56 → **60** (le nouveau fichier de bout en bout est dans la matrice Chromium), `--expect-skipped-max` 32 → **36** ; **non rejouée sur GitHub** (rien n'est poussé) |

Tests ajoutés (963 → 1002) : `sandbox-attestation` (20), `sandbox-integration` (9), `server-sandbox-wiring` (2), `sandbox-chromium-e2e` (4), + ceux de Codex.

### Défauts trouvés par l'intégration (tous corrigés, avec test)

1. **Chaque lancement supervisé fermait la porte** : une intention Chromium en attente (`browser_registration_pending`) fermait la porte de sortie ; le client du superviseur envoyait alors un bail « fermé » et le superviseur **terminait le périmètre et s'arrêtait** — à chaque session. Révélé par `W-1` (vrai serveur). Correction : `intend({supervised})`, `AT-20`.
2. **Chromium ne pouvait pas joindre le proxy** : la règle `--host-resolver-rules=MAP * ~NOTFOUND` s'applique **aussi aux adresses littérales** ; l'adresse du proxy est maintenant exclue (et elle seule). Révélé par `E21`.
3. **Une « reprise » sans arrêt remettait le bail du superviseur à zéro** : la preuve lue par le proxy s'éteignait et le proxy s'arrêtait. Révélé par `E13` ; correction + `AT-18`.
4. **Une réponse de preuve lente arrivée périmée** arrêtait le proxy de façon persistante : elle expire désormais seule (`AT-19`).
5. **Récupération du démarrage** : une session ouverte pendant la récupération voyait sa propre intention comme « non identifiée » (sans heure de départ du Studio) ; la porte reste fermée tant que la récupération n'est pas terminée — comportement voulu, `W-1` attend maintenant la fin de la récupération.
6. `test/docker-static`, `egress-firewall-rules` (F-11) et un test DNS sans délai (**blocage de 9 minutes** observé une fois, non reproduit) : chaque épreuve DNS a maintenant un délai de 20 s.

## 6. Tests de mutation (version corrigée)

| Jeu | Valides | Tués | Survivants |
| --- | --- | --- | --- |
| Proxy 14.2 rejoué (suites proxy, abort, service, intégration, durcissement) | 68 | 59 | **9 = les neuf de 14.2** (couches redondantes) ; composites D1–D4 **tous tués** |
| Modules 14.3 (canal, service, client, superviseur, identité, registre, profils, règles nft) | 77 | 72 | 5 : `ec-bail-ignore-verification` (inatteignable), `ss-bail-pendant-arret` (redondant avec `gateOk`), `pf-plafonds-non-bornes`, `pf-par-autorisation-6`, `pf-octets-32mio` (valeurs D12 = maxima du moteur) ; composites tués |
| 14.3 bis (superviseur, proxy, client, registre, moteur, lanceur, règles) | 39 | 36 | 3 : `es-porte-preuve-autre-session`, `es-reprise-garde-la-preuve` (doublons de l'effacement fait à l'arrêt ; **le composite des trois couches est tué**), `en-distant-lecture-locale` (**tué** par `CE-1` avec Chromium, non lancé par le moteur parallèle) |
| Compléments (preuve : défi, session, instance, périmée, liste ; point d'accès ; nom du processus ; reprise ; relecture ; observateur ; composite) | 12 | **12** | 0 |
| Baux monotones et plafond de deux navigateurs (version Codex) | 5 | **5** | 0 |

Les quatre motifs devenus caducs (le code de preuve a été restructuré) ont été réécrits dans « compléments ». Chaque survivant individuel redondant est couvert par un composite tué.

## 7. Ressources (premières mesures, Docker Desktop — INDICATIF)

Pic de la campagne : proxy indépendant **≈ 29 Mio**, 0,4 % CPU ; conteneur navigateur avec **Chromium réel** ≈ **295 Mio**, 149 processus, 0,5 % CPU ; Studio de laboratoire ≈ 62 Mio. Ne valent pas qualification : banc 4 Go / 2 vCPU en 14.5.

## 8. Limites et conditions restantes (ne rien déclarer validé au-delà)

| Réf. audit | État |
| --- | --- |
| **A1** point d'entrée direct | **Fermé** pour le montage supervisé (`AT-15`, `W-1`, `W-2`, `E24`) ; le lancement local de développement reste observé par intention. |
| **A2** durabilité (sync du répertoire, signaux atomiques, descendants tardifs) | **Partiel** (correctif Codex : sync après renommage sur Linux ; envoi atomique lié à l'identité non démontré). |
| **B1** épinglage DNS concurrent | Corrigé par Codex (test déterministe) ; contrat DNS rejoué dans le montage L3. |
| **C1** chaîne de production | **Fermé** : lanceur, attestation, perte du superviseur à Studio actif (`E22`). |
| **C2** plafond et arrêt pendant un lancement | Réservation avant lancement (Codex) ; plafond de deux **éprouvé avec un vrai Chromium** (`CE-1`) ; lanceur bloqué non qualifié. |
| **C3** baux : liaison de génération des opérations mutatrices, retard de la boucle d'événements | **Ouvert** pour la liaison de génération ; horloge monotone en place ; session du Studio désormais liée entre proxy et superviseur. |
| **D1** coupure stricte | Abortive éprouvée avec Chromium réel (`E22`, `E23`) ; **mesure des deux directions au noyau** et autres chemins de fermeture **ouverts**. |
| **E1** interverrouillage d'exécution du pare-feu (perte ou remplacement) | **Ouvert** : seule la santé périodique l'atteste ; à traiter avant toute qualification. |
| **F1** validité des preuves L3 | Le laboratoire exerce maintenant les **modules de production** (clients, lanceur, supervision) ; compteurs attribués par cas (E21 : flux distincts). Le Studio de laboratoire reste un pilote (`tools/lab/studio-main.mjs`), **pas** `server.js` en conteneur (le vrai `server.js` est éprouvé par `W-1`/`W-2` hors conteneur). |
| **H1** images | Épinglage par empreinte **préparé, non appliqué** ; empreinte à établir depuis le registre (aucun téléchargement fait). |
| **I1** fixtures temporaires | Corrigé par Codex pour les principaux producteurs ; ~15 000 dossiers historiques **non supprimés** (aucune suppression sans votre accord) ; `tools/archipel-temp-cleanup.ps1` en simulation. |
| **J1** limites de `CONNECT` | Inchangées (opaque : méthode, chemin, contenu, téléversement) — **bloquant la navigation réelle**. |

Limites propres à cette passe :
- Le superviseur et Chromium **partagent le même utilisateur** du conteneur : un navigateur entièrement compromis pourrait lire le secret de la lecture de preuve ou tuer le superviseur puis répondre à sa place. À traiter à la qualification (utilisateurs distincts, permissions) — **non démontré**.
- Le conteneur du laboratoire lance Chromium **sans bac à sable Chromium** (profil seccomp examiné absent) ; la production le garde actif. P4/C4 ouverts.
- L'autorisation du proxy exige un navigateur attesté, mais **personne ne la demande encore pour une navigation** : le pont navigateur (14.6) devra émettre une autorisation liée à l'identifiant de lancement pour une exécution en cours. Aucune navigation réelle n'a lieu.
- Un bail « porte fermée » (arrêt, registre incertain…) termine le périmètre **et** arrête le superviseur de façon persistante : reprise confirmée requise. C'est voulu (fermeture sûre) mais strict.
- Les identités de processus des épreuves L2 sont **synthétiques** ; le vrai `/proc` n'est éprouvé qu'en conteneur Linux.
- Instabilité locale observée : en exécutant **toute** la suite avec Chromium réel (12 processus en parallèle), un test Chromium existant et un test de la chaîne ont échoué une fois chacun sous la charge (cause : délais de 8 s des actions) ; deux exécutions complètes ont été interrompues ou en échec avant la dernière **réussie à 1002/1002**. La CI n'exécute que 11 fichiers à la fois.

## 8 bis. Vérifications indépendantes de Codex (conservées, antérieures à l'intégration ci-dessus)

- Docker 29.9.3 répond via `desktop-linux` hors du bac à sable. Le même appel dans le bac à sable est refusé sur le canal nommé du moteur Linux. Aucune modification du système. Les exécutions Docker de vérification ont utilisé les images présentes, `--pull never` et `--network none`.
- C1 réel sous Docker, avec `init` et le dépôt monté en lecture seule. Après SIGKILL avant création, aucun processus cible à arrêter. Après création avant inscription et après inscription, cible vivante avant récupération et disparue après récupération. Zéro entrée restante et zéro identité indéterminée dans les trois cas. Une première exécution sans `init` conservait des PID visibles au sondage même après le signal. Cette variante ne prouve pas la disparition des PID.
- Suite locale défensive ciblée, **63 réussis**, incluant arrêt, révocation, inscription et concurrence du superviseur. Après ajout du test d'épinglage et de l'horloge monotone, suite politique/service/durcissement **40 réussis**. Après ajout du garde pendant inscription et des fixtures DPAPI/import, suite ciblée **47 réussis**. Ces lots se recoupent.
- Rejeu Linux complet sans Chromium. Premier passage : échec de la découverte du descendant sans `ps` et échec du contrôle Git sans binaire Git. Après réutilisation de `/proc` : **967 tests, 934 réussis, 32 ignorés, 1 échec d'environnement**. Le contrôle `.gitignore` a été exécuté séparément sous Windows et a réussi. Le chiffre de ce rejeu précède les derniers ajustements du garde Chromium et du nettoyage DPAPI, vérifiés en suite ciblée.
- Edge réel sur fixtures Windows : **56 réussis** sur les dix fichiers de la matrice Chromium de la CI, dont comptes fictifs et récupération. Le lot initial de 9 tests en fait partie.
- Docker statique **2 réussis** après la correction du Dockerfile. Vérification des skills réussie. La vérification mémoire indique qu'aucune base locale n'existe. `git diff --check` ne signale pas d'erreur d'espacement.
- Le run historique [GitHub Actions 48372141100](https://github.com/Adam-84/workeda-ai-commerce-studio/actions/runs/48372141100) a trois jobs réussis, confirmés indépendamment via le connecteur d'après le demandeur. Il ne couvre pas ce worktree.
- Les 24 scénarios L3, les campagnes de mutation et les nouveaux scénarios de perte du superviseur sur le montage de production restent sans nouveau résultat. Les anciens 59/68 et 75/80 ne sont pas comptés comme preuve 14.3 bis.

L'inspection locale a renvoyé la même chaîne `sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c` dans les valeurs affichées pour l'ID d'image et le RepoDigest de Node. Elle ne permet pas de confirmer le type de l'objet servi par le registre ni de choisir à elle seule une référence de build multiplateforme. Aucun épinglage appliqué.

## 8 ter. Fichiers temporaires et fichiers .secret (Codex, conservé)

Le relevé historique confirme 15 067 dossiers, environ 1,92 Gio et 12 212 fichiers `.secret`. L'analyse locale n'a produit que des agrégats. 11 644 fichiers ont la structure `T:` + base64 du protecteur de test d'Archipel, qui n'est pas un chiffrement. Sur les 568 autres, 426 ont un en-tête compatible DPAPI (142 sous le préfixe `dpapi`, 284 sous `secrets`) et 142 restent de format indéterminé sous `secrets`. Le code source prévoit des fixtures DPAPI et AES. La classification de format ne confirme ni le caractère fictif de chaque fichier historique ni la validité d'un identifiant éventuel. Aucun contenu n'a été affiché et aucune décryption ni tentative d'authentification n'a été effectuée.

| Préfixe de fixture | Source identifiée | Dossiers observés | Taille logique |
|---|---|---:|---:|
| `archipel-int` | `test/integrations-service.test.js` | 5 254 | 1 456 636 octets |
| `archipel-im` | `test/integrations-missions.test.js` | 2 272 | 756 292 octets |
| `archipel-memory` | `test/memory-store.test.js` | 1 136 | 505 621 956 octets |
| `archipel-comm` | `test/comm-store.test.js` | 1 001 | 668 779 714 octets |
| `archipel-secrets` | `test/secret-store.test.js` | 852 | 188 576 octets |
| `archipel-import-journal` | `test/integrations-prepared.test.js` | 852 | 2 786 608 octets |
| `archipel-review` | `test/memory-review.test.js` | 852 | 172 356 050 octets |
| `archipel-journal` | `test/integrations-missions.test.js` et autres tests de journaux | 710 | 9 072 294 octets |
| `archipel-dpapi` | `test/integrations-security.test.js` | 142 fichiers DPAPI observés | Taille non capturée dans le premier relevé |

L'accumulation vient au moins en partie de la création répétée de répertoires par ces suites sans libération. Les corrections utilisent des dossiers jetables Node et une libération `afterEach`, y compris quand une assertion échoue. Une interruption qui empêche Node d'exécuter ses hooks peut encore laisser des fixtures. Le correctif ne qualifie pas la conservation de diagnostics ni la révocation des jetons sur un crash.

La commande `./tools/archipel-temp-cleanup.ps1` fonctionne en simulation. `-ListCandidates` rend les chemins candidats et leur taille, sans lire les contenus. Les liens et inventaires incomplets restent exclus. **Zéro dossier historique est déclaré admissible à la suppression**. L'association d'un préfixe à un test permet de cibler l'inventaire. Il faut relier chaque dossier à une campagne connue, vérifier qu'il n'est plus utilisé et obtenir l'autorisation avant toute mise à la Corbeille. Aucun dossier historique n'a été supprimé.

## 9. Conditions et verdicts

| Condition | Statut 14.3 bis |
| --- | --- |
| P1 | Prouvée (C1 réel, périmètre navigateur, plantage Studio) ; signaux atomiques et descendants tardifs à qualifier |
| P2 | L1–L3 prouvés **avec la chaîne réelle** ; non actif en production |
| P3 | Distribué prouvé avec un vrai Chromium (`E22`, `E23`, `E24`) ; à rejouer sur la cible |
| P4 | **Non validé** |
| C1 | Prouvée sur le chemin de production (intention durable, inscription, attestation) |
| C2 | Prouvée : aucune connexion avant inscription durable (superviseur + proxy + moteur) |
| C3 | Prouvée pour la perte du superviseur et du Studio ; liaison de génération ouverte |
| C4 | **Non validé** |
| L1, L2, L3 | Prouvés (L3 : 29/29 sur les modules de production en conteneurs) |
| L4 | **Non validé** |

1. **Phase 14.4 : GO conditionnel** — les deux blocages (lanceur de production, attestation) sont levés et prouvés jusqu'au conteneur ; condition : votre validation et la recette de Codex sur cette passe. 14.4 (plafonds de trafic, types de ressources, affichage Browser Center) ne touche à aucun accès externe.
2. **Qualification VPS 14.5 : NO GO en l'état** — il manque l'interverrouillage d'exécution du pare-feu (E1), la séparation des utilisateurs superviseur/Chromium, le profil seccomp de production, la mesure des deux directions au noyau et les mesures 4 Go / 2 vCPU.
3. **Navigation réelle : NO GO** — P4, C4, L4 et les limites de `CONNECT` restent ouverts.

## 10. Fichiers

Nouveaux : `src/sandbox-chromium-launcher.js`, `src/sandbox-client.js`, `src/supervised-launcher.js`, tests `sandbox-attestation`, `sandbox-integration`, `server-sandbox-wiring`, `sandbox-chromium-e2e`, preuves `docs/evidence/phase-14-3-bis-*`. Modifiés : `src/sandbox-supervisor.js`, `sandbox-supervisor-main.js`, `egress-service.js`, `egress-client.js`, `process-registry.js`, `browser-engine.js`, `server.js`, `comm-run.js`, `app.js`, `deploy/egress/render-rules.mjs`, `proxy-topology.json`, `sandbox-topology.json`, `deploy/egress.compose.yaml`, `deploy/browser-sandbox.Dockerfile`, `.github/workflows/ci.yml`, `tools/network-lab.mjs`, `tools/lab/*`, `docs/PROTOCOLE-EVASION-RESEAU.md` (§9), tests existants ajustés (`egress-firewall-rules` F-11, `egress-resolver-dns`).
