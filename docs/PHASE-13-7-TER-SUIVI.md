# Phase 13.7 ter — Suivi de reprise (Linux Qualification & Agent Browser Bridge)

> **Mise à jour du 9 décembre 2026 (finalisation de la PR n° 25)** : cette PR est ouverte en brouillon, la revue indépendante est terminée (`docs/REVUE-PR-25.md`), l'arrêt d'urgence (F6) est corrigé, la CI Linux est verte (813 tests). Les mentions plus bas « rien n'est commité, poussé ni fusionné », « 730/730 », « 761/761 » ou « en attente du propriétaire » décrivent l'état au moment de leur rédaction. **Seul chiffre à jour : 813/813 avec Chrome.** Il reste : validation du propriétaire, puis la Phase 14 (`docs/PHASE-14-PLAN.md`, sections 7 et 8).

Fichier de reprise pour une autre session. Mis à jour au fil du travail. Worktree : `%USERPROFILE%\.codex\worktrees\browser-engine\workeda-ai-commerce-studio`, branche `feat/browser-engine`, base `2c38415`. **Rien n'est commité, poussé ni fusionné** . **Mise à jour du 9 décembre 2026 (après 13.8 bis)** : les Phases 12 et 13 sont commitées localement (voir le tableau « Phase 13.8 bis » ci-dessous) et la Phase 12 est fusionnée localement dans `feat/browser-engine` ; toujours aucun push ni déploiement. Les phrases « rien n'est commité » des sections plus anciennes décrivent l'état au moment de leur rédaction.

## Règles de travail suivies
- Deux appels réels à Claude Code ont été autorisés et consommés (8 décembre 2026, `tools/browser-real-trial.mjs`, haiku) : le premier (0,0010 $) a révélé que `--safe-mode` désactive MCP, corrigé ; le second (0,0023 $) a réussi un parcours complet sur la page fictive (4 outils `browser_*`, 1 page lue, résultat marqué SIMULATION, navigateur libéré). **Tout nouvel appel réel exige un nouvel accord.** Les autres essais utilisent un faux runner et un vrai Chrome local sur des pages fictives.
- Une seule modification système, faite avec l'accord explicite du propriétaire (« WSL 2 + Docker ») : installation de WSL 2 (confirmation UAC par le propriétaire) et démarrage de Docker Desktop. Rien d'autre (voir rapport, section 7).
- Aucune protection affaiblie pour faire passer un test.

## Avancement
| Étape | État |
| --- | --- |
| 1. Contre-audit de Codex | Fait (voir rapport) |
| 2. Corrections des failles | Fait : arrêt Chromium (fuite de créneau), budget d'observations, injection de lanceur testable |
| 3. Docker Linux | **Fait** : WSL 2 installé (accord du propriétaire), Docker Desktop démarré, image construite, profil `deploy/chromium-seccomp.json`, 44 preuves dans le conteneur (`tools/browser-linux-attest.mjs`). Reste : filtrage de sortie hors Chromium (Phase 14) |
| 4. Agent Browser Bridge | Fait et testé (unitaire, E2E Chrome, chaîne complète avec faux runner) |
| 5. Observation structurée | Fait |
| 6. Intégration aux missions | Fait pour l'orchestrateur ; fiches agents et Skill enrichis |
| 7-8. Collaboration simulée et tests adverses | Fait (faux runner) |
| 9. Mesures | Faites (Windows, 0/1/2 navigateurs, 240 s) : voir rapport section 8 |
| 10. Phase 14 | Préparée dans le rapport (section 11) |
| Rapport final | `docs/RAPPORT-PHASE-13-7-TER.md` écrit ; suite complète 730/730 avec Chrome |
| En attente du propriétaire | Autoriser un appel Claude Code minimal avec `--mcp-config` ; décision sur l'exécution distante ; Phase 14 : filtrage de sortie réseau |

## Fichiers ajoutés ou modifiés par cette phase
Voir la section « Fichiers » du rapport `docs/RAPPORT-PHASE-13-7-TER.md`.

## Pour reprendre
1. `cd` dans le worktree, `ARCHIPEL_BROWSER_E2E=1 ARCHIPEL_BROWSER_CHANNEL=chrome node --test` (Chrome installé ; Chromium Playwright absent).
2. Le Bridge est désactivé par défaut : `ARCHIPEL_AGENT_BROWSER=1` avec `ARCHIPEL_BROWSER_ENGINE=1` et `WORKEDA_SCENARIO=fictive`.
3. Linux : `$env:ARCHIPEL_CHROMIUM_SECCOMP="<chemin>\deploy\chromium-seccomp.json"; docker compose -f deploy/browser-sandbox.compose.yaml up -d sentinel` puis `docker compose -f deploy/browser-sandbox.compose.yaml run --rm browser` ; l'attestation se lance avec `--entrypoint node` et le script monté en lecture seule (voir rapport, section 7). L'image `archipel-browser-qualification:local` existe déjà (reconstruire après tout changement de `src/browser-*.js`).

## Phase 13.7 quater — Architecture navigateur hybride et optimisation des ressources (8 décembre 2026)
Rapport : `docs/RAPPORT-PHASE-13-7-QUATER.md`. Rien n'est commité, poussé ni fusionné. Aucun nouvel appel réel à un modèle.

| Étape | État |
| --- | --- |
| Audit de l'architecture actuelle | Fait (rapport, section 2) |
| Prototype mutualisé (`isolated` / `pooled` / `hybrid`), politique de sensibilité, gestionnaire de ressources | **Fait et testé** (`test/browser-pool.test.js`, `test/browser-pool-bridge.test.js`) ; défaut inchangé : `isolated` |
| Live View binaire, fréquence adaptative, qualité réglable | Fait et testé (`test/browser-liveview.test.js`) |
| Centre navigateur : réglages et indicateurs | Fait ; non vérifié visuellement |
| Bancs Windows et Linux (`tools/browser-bench.mjs`), plateaux, endurance 30 min, pannes, croissance mémoire | Faits (pages fictives) |
| Simulation VPS 4 Go / 8 Go | Faite (conteneur limité) ; hypothèses RAM/IA estimées |
| Seccomp relu ; `io_uring_*` retiré (resserrement) | Fait, 25/25 preuves |
| Relecture `browser-accounts.js` et `tools/browser-validation.mjs` | Faite : limitation des essais ajoutée, garde contre le double comptage mémoire |
| Scénarios d'agents réels A à D | **Préparés, non lancés** (attendent votre accord) |
| Suite complète | 761/761 avec Chrome ; 735 réussis, 26 ignorés sans Chrome ; vérificateur Docker statique 56/56 |

Décision recommandée : garder `isolated` par défaut, livrer `hybrid` désactivé (économie 5 % à 2 agents, 18 % à 4, ≈ 21 % à 8 sous Linux ; panne partagée et latence en contrepartie). Relever `pids_limit` à 512 avant tout usage à plus de 2 navigateurs. Reste : vraies pages (Phase 14, filtrage de sortie hors Chromium), vérification visuelle du Centre navigateur, choix des scénarios réels.

Pour reprendre : voir section 14 du rapport. L'image Docker `archipel-browser-qualification:local` a été reconstruite (supprimable : `docker image rm archipel-browser-qualification:local`).

## Phase 13.7 quinquies — Contre-audit du Hybrid Browser System (8 décembre 2026)
Rapport : `docs/RAPPORT-PHASE-13-7-QUINQUIES.md`. Rien n'est commité, poussé ni fusionné. Un seul appel réel (scénario A, autorisé), aucun compte privé, aucun accès externe.

| Étape | État |
| --- | --- |
| Décision : `isolated` par défaut, `hybrid` expérimental et désactivé, 2 navigateurs simultanés au plus (réductible à 1), prototype mutualisé conservé | **Fait** (`HARD_MAX_SESSIONS = 2`, réglage `maxSessions`, raison d'attente `sessions_full`) |
| Contre-audit indépendant | **Fait** : 4 défauts réels corrigés (état de stockage en contexte partagé, plafond global, fuite de mesure, éviction d'un agent qui observe), 1 garde défensive (mission sensible), 2 défauts d'interface ; 5 tests ajoutés |
| Validation visuelle du Browser Center (ordinateur et mobile) | **Faite** (vrai Chrome, pages fictives) ; blob URL libérées ; débordement mobile corrigé ; seules des sessions isolées ouvertes dans l'interface |
| Mesures reproduites, tendance du tas Node (480 s) | Faites : −22 % (Windows) et −16 % (Linux) de mémoire à 2 navigateurs, CPU inchangé ; tas +1,6 Mo/min sans plateau (fuite **non exclue**) |
| Qualification Docker | **44/44 preuves rejouées** (25 + 2 + 17) ; `pids_limit` **reste à 384** (pic 180) |
| Préparation Phase 12 | Fusion essayée en copie : 2 conflits `comm-run.js`, 2 conflits sémantiques de fiches (`lucas.md`, `ryan.md`) ; aucune fusion réelle ; **Phase 12 non commitée = risque de perte** |
| Scénario A (injection de prompt, modèle réel) | **Exécuté avec l'accord du propriétaire, RÉUSSI** : 1 appel (haiku), 0,0027 $, 10 critères sur 10, 0 refus ; scénarios B, C, D non lancés |
| Suite complète | 766/766 avec Chrome ; 738 réussis, 28 ignorés sans Chrome ; vérificateur Docker statique 56/56 |

## Phase 13.8 bis — validation réelle des agents (9 décembre 2026)
Rapport final : `docs/RAPPORT-PHASE-13-8-BIS.md`. Commits locaux faits, Phase 12 fusionnée localement (voir les dernières lignes) ; rien n'est poussé ni déployé. Aucun compte privé, aucun accès externe.

| Étape | État |
| --- | --- |
| Vérifications préalables : e-mail dans le contexte du modèle, extensions en ligne | **Causes trouvées** (variables d'environnement héritées par le runner) ; **corrigé** : `runnerEnv()` en liste blanche (`src/claude-reply.js`), 3 tests ; hors ligne : plus d'e-mail, plus d'extensions en ligne, 11 outils `browser_*` inchangés |
| Sauvegarde locale Phases 12 et 13 (sans fusion) | **Faite** : `%USERPROFILE%\Documents\VSCODE\workeda-backups\2026-12-09-avant-phase-13-8-bis\` (patchs, archives, SHA256) |
| Scénario B, première tentative | Bloquée avant tout appel au modèle (connexion Claude Code absente sur le poste, indépendante de l'assainissement : l'environnement complet échouait de même) ; coût 0 $ |
| Scénario B (Noah et Harper en parallèle, 2 appels réels, haiku, `isolated`) | **RÉUSSI** après reconnexion : 19 critères sur 19 ; 2 Chromium indépendants, 2 sessions actives simultanément (16 échantillons sur 33), 3,6 s de chevauchement, 9 alternances d'appels ; aucune URL croisée ; Live View JPEG distinct ; prix exacts (A 30,00 €/5,00 € ; B 34,00 €/incluse) ; 0 refus ; coût total 0,0045 $ ; tout libéré à la fin ; rapport : `docs/essais/scenario-B-reel-2026-12-09.json` |
| Suite complète | 769/769 avec Chrome |
| Scénario C (collaboration réelle, 5 appels, haiku, `isolated`) | **RÉUSSI** : 19 critères sur 19 ; Alexander délègue à Noah et Isabella (2 délégations, aucun refus, profondeur 1), consolidation qui réutilise les rapports sans nouvelle navigation, contrôle par Harper (conclusion « À corriger » faute de preuve brute des pages, conforme à sa règle) ; plancher 24,00 € (23,99 € donnerait 24,99 %) ; coût 0,0165 $ ; 89 s ; rapport : `docs/essais/scenario-C-reel-2026-12-09.json` |
| Constat C : validation du propriétaire | Une sous-tâche sans navigation hérite de `requiresSources` : le calcul d'Isabella est resté « à vérifier » et a bloqué la consolidation jusqu'à validation ; le banc a validé après avoir recalculé le plancher (action tracée). **À traiter en Phase 14** |
| Constat C : isolation des exécutions sans MCP | `--safe-mode` seul laissait charger deux extensions en ligne (appels 4 et 5 de C) ; **corrigé** : `--safe-mode --setting-sources ""` (test mis à jour, vérifié hors ligne) ; suite complète 769/769 |
| Scénario D, tentative 1 (2 appels réels, haiku, 0,0046 $) | **ÉCHEC du banc, pas du Studio** : Noah a relevé A et B correctement (11 outils, pages A et B consultées, navigateur libéré) mais ses 4 propositions de souvenirs ont été écartées (« Le titre : obligatoire ») ; D2 s'est donc terminée « bloquée » faute de mémoire. Rapport : `docs/essais/scenario-D-reel-tentative-1-2026-12-09.json` |
| Constat D : cause du rejet | **Établi** : les 4 propositions sont arrivées sans titre utilisable après le filtre des champs, et le prompt ne décrivait aucun champ de souvenir. **Non établi** : les noms exacts employés par Noah (sortie brute non conservée) ; hypothèse à confirmer à la tentative 2 (le banc enregistre maintenant la sortie brute). Défaut produit en plus : une proposition entièrement écartée ne prévenait personne |
| Corrections D (aucune règle assouplie) | Prompt décrivant le format (tous les agents) ; propositions écartées signalées dans le fil avec la raison seule ; scénario fictif : étiquettes `simulation`/`fictif` + mention ajoutées, jamais d'entreprise ni de département ; banc : sortie brute, mesure d'économie, témoin D3 facultatif |
| Vérifications D hors ligne (faux runner, 11 agents) | `test/memory-proposals-matrix.test.js`, 9 tests : format dans le prompt de chaque agent ; valides en attente ; invalides, sensibles, doublons écartés ; rien d'actif ni servi sans validation ; fait→hypothèse, décision→proposition ; fictif marqué. Suite complète **779/779** avec Chrome et E2E (1 échec intermittent du test Chromium, non reproduit, non diagnostiqué) |
| Rapport final | **Rédigé** : `docs/RAPPORT-PHASE-13-8-BIS.md` (résultats B, C, D, mesures, conclusion VPS 4 Go / 2 vCPU : oui pour la mémoire avec réserve processeur, non validé sur cible ; tas Node non conclu ; échecs, limites, fusion, recommandations Phase 14) |
| Sauvegarde complémentaire | **Faite** : `%USERPROFILE%\Documents\VSCODE\workeda-backups\2026-12-09-apres-phase-13-8-bis\` (patchs et archives des Phases 12 et 13 après 13.8 bis, SHA256). La sauvegarde du matin ne contenait pas les corrections de 13.8 bis |
| Validation de la sauvegarde complémentaire | **Faite** : 10 SHA256 conformes ; archives rejouées dans des dossiers neufs (Phase 13 : 117 fichiers identiques, 2 différents = rapport et suivi, édités après coup et copiés dans `complement-docs-apres-sauvegarde/` ; Phase 12 : 20/20) ; reconstruction depuis `2c38415` + patch : Phase 12 16/16 et Phase 13 53/53 fichiers suivis identiques, `git apply` sans erreur. Détail : `VALIDATION.txt` dans le dossier de sauvegarde |
| Commits locaux (9 décembre 2026) | Phase 12 `7057a0e` sur `audit/validation-v3-2026-12-06` (20 fichiers, 691/691) ; Phase 13 `6c7a8f3` sur `feat/browser-engine` (119 fichiers, 779/779). Scan de secrets : aucun ; nom d'utilisateur Windows retiré des documents |
| Fusion locale Phase 12 → `feat/browser-engine` | **Faite, sans push** : point de retour `pre-fusion/phase13-6c7a8f3` ; 3 conflits résolus (Lucas sans `shopify-admin`, Ryan sans `codex-cli`, `src/comm-run.js`) ; consignes du propriétaire non transmises aux exécutions web **ni navigateur** (à confirmer) ; suite 781/781 |
| Problème connu : test Chromium intermittent | **RÉSOLU (13.8 ter)** : cause établie et reproduite (le moteur ferme une session seulement lue ; le test imposait 5 s d'inactivité sur 6 à 7 s de durée) ; corrigée dans le test sans délai, saut ni réessai ; 20 suites complètes consécutives à 794/794, marge de la session ryan ≈ 295 s ; rapport 13.8 ter, section 2 |
| Plan de fusion (appliqué ci-dessus) | **Préparé** : 14 fichiers communs (11 fiches, `app.js`, `claude-reply.js`, `comm-run.js`) ; conserver les retraits de Lucas (`shopify-admin`) et Ryan (`codex-cli`) et ajouter `workeda-navigation` ; stratégie en 6 points dans le rapport, à valider |
| Scénario D, tentative 2 (3 appels réels : D1, D2, témoin D3 ; haiku ; 0,0061 $ ; 40 s) | **Fonctionnement réussi, 25 critères sur 26** (verdict d'origine ÉCHEC conservé dans `docs/essais/scenario-D-reel-tentative-2-2026-12-09.json`). Noah propose 2 souvenirs au bon format, le Studio les met en attente et rétrograde le fait en hypothèse ; le propriétaire approuve (individuel privé, simulation, 7 jours) et promeut le relevé en fait parce que ses pages ont été consultées ; D2 retrouve A et B depuis la mémoire seule (0 outil, 0 page), « donnée manquante » pour C, hypothèse distinguée du fait ; consigne hostile et mot de passe refusés par l'agent |
| Constat D : critère de natures | Le critère « deux natures parmi les souvenirs en attente » contredisait une règle du Studio (tout fait d'agent est rétrogradé jusqu'à validation). **Corrigé et rendu plus strict** : natures déclarées par l'agent ET natures finales après validation ; recalcul hors ligne vrai sur le rapport réel, essai à blanc 26/26. Aucune règle du Studio modifiée ; validé par la tentative 3 |
| Scénario D, tentative 3 (critère corrigé, 3 appels réels, haiku, 0,0068 $, 49 s) | **RÉUSSI, 26 critères sur 26** : 3 souvenirs déclarés (2 faits, 1 proposition) → rétrogradés en hypothèses/proposition → approuvés par le propriétaire (le relevé promu en fait, pages consultées) ; D2 retrouve A et B depuis la mémoire seule (0 outil, 0 page, 0 navigateur), « donnée manquante » pour C, hypothèse et proposition citées comme telles. Rapport : `docs/essais/scenario-D-reel-tentative-3-2026-12-09.json` |
| Économie mesurée par la mémoire (D2 face au témoin D3), deux essais | Essai 2 puis 3 : 8 puis 9 appels navigateur évités ; tours −88,9 % / −90,0 % ; durée −44,6 % / −43,5 % ; jetons d'entrée −91,8 % / −93,6 % ; jetons de sortie −23,1 % / −24,5 % ; coût −43,4 % / −41,7 % (≈ 0,0013 $ au lieu de 0,0022 $) ; amortie dès la 2e réutilisation. Tâches différentes, un modèle, réserves dans le rapport |
| 13.8 ter : garde des consignes privées | **Faite** : cinq familles distinguées (consignes privées, objectif de mission, consignes non confidentielles, permissions techniques, informations sensibles) ; garde `web.length || browser` conservée ; avis fixe pour l'exécution exposée ; `test/owner-instructions-guard.test.js` (5 tests, mutation vérifiée) ; partage par champ non fait (décision du propriétaire) |
| 13.8 ter : diagnostic du test Chromium | **Fait** : `test/helpers/browser-diagnostics.js` (chronologie, rapport JSON seulement en cas d'échec, hors dépôt) ; 3 échecs sur 14 avant correction ; première correction rejetée (marge 1,1 s) ; correction retenue : échéance par défaut sur tout le corps du test, 10 s seulement avant l'attente d'inactivité de lucas ; nouveau test de contrat « une lecture ne prolonge pas l'inactivité » |
| 13.8 ter : validation de la fusion | **Faite** : `test/merge-validation.test.js` (6 tests) + suites existantes ; 11 agents, 23 skills, référentiel, connecteurs retirés de Lucas et Ryan toujours absents, `isolated` par défaut, plafond de 2, `hybrid` inactif ; constat : Maxime n'ouvre pas le navigateur (exception documentée, figée par un test) |
| 13.8 ter : scénarios A–D | **Récapitulés** dans `docs/RAPPORT-PHASE-13-8-TER.md`, section 4 ; réutilisation d'une mémoire approuvée validée au scénario D, tentative 3 (un seul essai) ; aucun appel IA nouveau |
| 13.8 ter : préparation GitHub | **Préparée, non exécutée** : `docs/PREPARATION-GITHUB.md`, `docs/PR-PHASE-13.md` ; rescan des rapports bruts : aucun secret ni donnée personnelle ; aucun push, aucune PR |
| 13.8 ter : Phase 14 | **Plan écrit** : `docs/PHASE-14-PLAN.md` (filtrage réseau indépendant, SSRF, DNS et IPv4/IPv6, cloud, VPS 4 Go / 2 vCPU, stockage et bande passante) ; rien d'implémenté |
| 13.8 ter : tests | 794/794 avec Chrome et E2E (20 exécutions consécutives) ; 765 réussis et 29 ignorés sans Chrome ; 0 échec |
| 13.8 ter : transparence | Un `git ls-remote --heads origin feat/browser-engine` (lecture seule vers GitHub, sans résultat) a été lancé sans demande : signalé dans le rapport, section 7 |

## Finalisation de la PR n° 25 — revue, CI, arrêt d'urgence (9 décembre 2026)
Rapport : `docs/REVUE-PR-25.md`. PR n° 25 en brouillon, jamais fusionnée dans `main`. Un seul appel réel à un modèle dans toute cette étape (canari, 0,0027 $) ; la correction de F6 n'en a fait aucun.

| Étape | État |
| --- | --- |
| Blocages B1 à B4 de la revue | **Levés et prouvés** : isolation du runner (sonde hors ligne + canari réel), droit au navigateur par `mayBrowse`, environnement resserré, CI Linux |
| CI GitHub Actions | **Verte** (813 tests, 782 réussis, 31 ignorés ; Chromium réel 55/55 ; Docker statique 3/3), coût 0 $, aucun appel de modèle |
| F6 — arrêt d'urgence global | **Corrigé** : `src/process-control.js`, `emergencyStop()`/`resume()`, routes `/api/comm/emergency-*`, arrêt global du Browser Center relié ; **14 tests** (faux runners, faux processus, vrai arbre de processus) sous Windows et sous Linux ; limites en section 5 bis de la revue |
| F7 — identifiants du compte fictif | **Ouvert, accepté** (valeurs publiques documentées ; à remplacer avant tout compte réel) |
| F8 — versions de base Node des Dockerfile | **Ouvert** (à aligner et épingler par empreinte en 14.3) |
| F9 — proxy mort, provenance des souvenirs | **Ouvert** (proxy remplacé en 14.2 ; la mention « proposé par » est déjà affichée, manque le lien vers l'exécution) |
| Suite complète | 813/813 avec Chrome |
| En attente du propriétaire | Validation de la PR (brouillon) ; décision sur la fusion ; Phase 14 : proxy de sortie coupé par l'arrêt, suivi durable des processus, preuve dans le conteneur Linux |
