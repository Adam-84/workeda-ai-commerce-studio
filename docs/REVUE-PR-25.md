# Revue indépendante de la PR n° 25 — rapport final (9 décembre 2026, mis à jour après la correction de F6)

Revue menée par Claude (Tech Lead / relecteur indépendant) sur `feat/browser-engine`. Les défauts ont été relevés en lecture seule, puis corrigés sur autorisation du propriétaire. Aucun achat, aucun déploiement, aucun accès à un compte privé, aucune fusion dans `main`, aucune navigation externe. PAL MCP et le runner Codex autonome restent désactivés. Seul appel de modèle de cette revue : **un** appel réel autorisé (canari, 0,0027 $) ; la correction de F6 n'en a fait aucun (faux runners).

## Verdict : **GO** pour la fusion dans `main`, sous réserve de la validation du propriétaire

Les quatre blocages de la première revue (B1 à B4) sont levés et prouvés, et **F6 (arrêt d'urgence) est corrigé** avec des preuves exécutables sur Windows et sur Linux (section 5 bis). La CI Linux est verte sur le dernier commit de la branche (section 3). Conditions restantes :

1. **Validation du propriétaire** ; la PR reste en brouillon jusqu'à là (aucune fusion automatique).
2. Les défauts **F7 à F9** restent ouverts, en gravité basse ou informative : ils ne bloquent pas la fusion (tout est désactivé par défaut, pages fictives uniquement, aucun accès réseau) ; leur raison et leur échéance sont écrites en section 1 bis et dans `docs/PHASE-14-PLAN.md`, section 8.
3. Les **limites de l'arrêt d'urgence** (section 5 bis) doivent être lues : la plus importante est que les numéros de processus ne sont gardés qu'en mémoire (processus orphelins possibles après un plantage brutal du Studio) ; **à traiter avant toute page réelle (Phase 14)**.

Ce verdict ne dit pas que la protection est complète : il dit que ce qui est affirmé dans la PR est vérifié, et que les limites sont écrites (sections 5 et 5 bis).

## 1. Défauts et état

| # | Gravité | Défaut | État | Preuve |
| --- | --- | --- | --- | --- |
| F1 | Moyenne à haute (latente) | Les exécutions avec pont MCP ne peuvent pas utiliser `--safe-mode` ; la mémoire automatique de Claude Code pouvait atteindre le modèle | **Corrigé et prouvé** | Sonde hors ligne : sans les deux coupures, le canari de mémoire automatique est transmis (pont MCP) ; avec elles, rien. Canari réel : aucune fuite sur 6 canaux. Les `CLAUDE.md` n'ont pas été transmis même sans coupure (`--setting-sources ""` les écarte) : défense en profondeur |
| F2 | Moyenne | Documents et PR disaient que le runner utilise `--safe-mode` partout | **Corrigé** | Textes et description de la PR alignés sur `claudeArgs` |
| F3 | Moyenne | Droit au navigateur décidé par le skill préchargé, pas par le moteur : Maxime bloqué, Alexander muni d'outils refusés | **Corrigé** | `mayBrowse` ; tests de règle (11 agents) et de bout en bout (Maxime oui, Alexander non) ; plafond de 4 Skills intact |
| F4 | Moyenne | Aucune CI, aucun passage Linux | **Corrigé** | Workflow `ci` : premier passage Linux vert (section 3) |
| F5 | Basse à moyenne | Liste blanche d'environnement du runner trop large | **Corrigé** | `NODE_OPTIONS`, nom d'utilisateur et de machine retirés ; `aws_*` seulement avec Bedrock, Google seulement avec Vertex ; dossier de travail vide par exécution ; tests |
| F6 | Basse (moyenne en Phase 14) | Arrêt d'urgence partiel : fermait le moteur sans appeler `bridge.halt()` et sans couper les processus `claude` en cours | **Corrigé et prouvé** (limites : section 5 bis) | `src/process-control.js`, `src/comm-run.js`, `test/emergency-stop.test.js` (14 tests, Windows et Linux) |
| F7 | Basse | Identifiants fictifs écrits dans le code du compte fictif | **Ouvert, accepté** (échéance : avant tout compte réel) | `browser-accounts.js` |
| F8 | Basse | Dockerfile : deux versions de base Node différentes, non épinglées par empreinte | **Ouvert, feuille de route** (échéance : 14.3) | `Dockerfile`, `deploy/` |
| F9 | Info | Proxy mort sur `127.0.0.1:1` : un processus local à l'écoute du port 1 recevrait du trafic échappé ; lien vers l'exécution d'origine d'une proposition de mémoire non affiché (la mention « proposé par » l'est) | **Ouvert, feuille de route** (échéance : 14.2) | `browser-engine.js`, `public/memory-ui.js` |

## 1 bis. F7 à F9 : récapitulatif précis et raisons de non-blocage

| # | Constat exact | Gravité | Pourquoi cela ne bloque pas la fusion | Décision |
| --- | --- | --- | --- | --- |
| **F7** | `src/browser-accounts.js` compare le mot de passe et le code de second facteur du **compte fictif** à deux valeurs écrites en clair dans le code. | Basse | Les valeurs sont **publiques et documentées** (`docs/COMPTES-NAVIGATEUR.md`), ne valent que pour les services fictifs (origines `.test`), ne donnent accès à rien de réel, et des tests les utilisent. Aucun secret réel n'est exposé. | **Non corrigé**, volontairement. Un essai de regroupement en constante nommée a été fait puis **annulé** : il rendait le littéral plus visible aux scanners sans rien protéger, et déplacer les valeurs change un comportement documenté. À remplacer par une configuration d'essai avant tout compte réel (Phase 14, 14.6) |
| **F8** | `Dockerfile` utilise `node:24.13.1-bookworm-slim`, `deploy/browser-sandbox.Dockerfile` utilise `node:24.22.1-bookworm-slim` (la version du développement et de la CI) ; aucune des deux n'est épinglée par empreinte (`@sha256:`). | Basse | Aucun déploiement n'est prévu ; les deux images sont reconstruites à la main ; `test/docker-static.test.js` contrôle déjà l'absence de `latest`. | **Non corrigé** : épingler exige de lire l'empreinte au registre, et changer la version de l'image d'exécution sans pouvoir la reconstruire ni la lancer ici serait une modification de déploiement non vérifiée. À faire en 14.3 |
| **F9** (a) | Chromium est configuré avec un proxy mort `127.0.0.1:1` : un processus local à l'écoute du port 1 recevrait du trafic qui aurait échappé aux autres coupures. | Info | Défense en profondeur seulement : le moteur bloque déjà les requêtes, aucune résolution DNS n'est possible, le conteneur est en `network_mode: none`, et aucun processus n'écoute sur le port 1 d'un poste ordinaire. | **Non corrigé** ; le proxy mort disparaît avec le proxy de sortie de 14.2 |
| **F9** (b) | Le constat « provenance des propositions de mémoire non affichée » est **en partie obsolète** : le Memory Center affiche déjà « proposé par » (`public/memory-ui.js`) et les souvenirs fictifs portent la mention « SIMULATION » et les étiquettes `simulation`/`fictif`. Ce qui manque est le **lien vers la mission et l'exécution d'origine**. | Info | Un souvenir n'est jamais actif sans validation du propriétaire. | **Non corrigé** ; à ajouter en 14.2 (feuille de route) |

Aucune de ces trois lignes n'affaiblit une garde : elles sont consignées dans `docs/PHASE-14-PLAN.md`, section 8, avec leur échéance.

## 2. Configuration exacte du runner Claude (état après correctifs)

| Cas | Arguments | Environnement | Dossier de travail |
| --- | --- | --- | --- |
| **Sans MCP** (réponses d'agents, missions sans navigateur) | `-p`, `--safe-mode`, `--setting-sources ""`, `--strict-mcp-config`, `--tools ""` (ou outils web de la fiche), `--disable-slash-commands`, `--no-session-persistence` | `runnerEnv()` | vide, créé puis supprimé |
| **Avec le pont MCP** (toute exécution navigateur) | mêmes options **sauf `--safe-mode`** (il désactive MCP), plus `--mcp-config`, `--allowedTools` limité aux 11 outils `browser_*` | `runnerEnv()` | vide, créé puis supprimé |

`--safe-mode` n'est ajouté que si la CLI le propose (absent des CLI 2.1.87 et 2.1.101). `runnerEnv()` : liste blanche (système, proxys, `claude_config_dir`, `claude_code_oauth_token`, `anthropic_*`), refus explicite des variables d'identité, de plugin, de messagerie hôte, `mcp_*` et `archipel_*`, et **impose** `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1` et `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` (une valeur héritée ne peut pas les rouvrir).

Pour les exécutions exposées (lecture du web ou navigateur), les consignes privées du propriétaire, la mémoire, le catalogue et les intégrations sont retirés du prompt (garde `web.length || browser`).

## 3. Tests et CI

| Mesure | Résultat |
| --- | --- |
| Suite complète, Windows, avec Chrome | **813/813** (799 avant F6 : +14 tests d'arrêt d'urgence), 0 ignoré, 0 échec |
| Tests F6 seuls (`test/emergency-stop.test.js`) | **14/14** sous Windows ; **14/14 sous Linux** (aucun ignoré, y compris l'arbre de processus réel) ; deux mutations (suppression de la garde des résultats tardifs, suppression du blocage de la pompe) font échouer les tests concernés |
| **CI Linux sur `80d9191` (correction de F6), verte** (`ubuntu-latest`, Node 24, `npm ci`, run `48308311807`) | Tests Node.js : **813 tests, 782 réussis, 0 échec, 31 ignorés** (29 Chromium sans E2E + 2 DPAPI réservés à Windows). Chromium réel (Playwright 1.65.2, `chromiumSandbox: true`) : **55/55 réussis, 0 ignoré**. Docker statique : 3 jobs sur 3 réussis. Plancher relevé de 799 à 813. *(Premier passage Linux, avant F6, sur `de05532` : 799 tests, 768 réussis, 31 ignorés, 55/55 ; Docker 56/56 contrôles.)* |
| Appels de modèle en CI | **aucun** : leurre `claude` en tête du `PATH` (tolère seulement `--help` et `--version`, refuse et journalise tout autre appel) ; le job échoue si le journal n'est pas vide |
| Durée | ≈ 1,5 minute par pull request (Docker 7 s, Node 34 s, Chromium 46 s) |
| Coût | **0 $** : dépôt public, exécuteurs standard gratuits ; aucune option payante ; permissions `contents: read` ; aucun secret ; actions épinglées par empreinte |

Le premier passage a échoué pour deux raisons étrangères aux tests, corrigées sans les affaiblir : le leurre a journalisé le `claude --help` de détection d'options (pas un appel de modèle) ; l'étape compose n'avait pas ses variables factices.

**Limites de la CI** : la CI n'est pas encore une vérification obligatoire (la branche `main` n'a pas de protection) ; le test sans le réglage AppArmor n'a pas été fait (voir section 5) ; `docker build` complet n'est pas exécuté (seulement `--check`).

## 4. Preuves de l'isolation

**Sonde hors ligne** (`tools/runner-isolation-probe.mjs`, 0 appel de modèle, 0 $) : la CLI 2.1.334 reçoit exactement les arguments et l'environnement du runner, mais parle à un faux serveur local (clé factice) qui enregistre la requête. Configuration **factice** avec canaris : `CLAUDE.md` utilisateur et de dossier parent, mémoire automatique, skill, hook de démarrage, réglages.

| Scénario | Canaris transmis | Hook exécuté | Outils déclarés |
| --- | --- | --- | --- |
| Sans MCP, isolé | aucun | non | aucun |
| Sans MCP, témoin (sans les 2 coupures) | aucun (`--safe-mode`) | non | aucun |
| Avec MCP, isolé | **aucun** | non | 11 `browser_*` |
| Avec MCP, témoin | **mémoire automatique** | non | 11 `browser_*` |

**Canari réel** (`tools/runner-canary-trial.mjs`, un seul appel, haiku, budget 0,15 $, aucune relance) : coût **0,0027 $**, 5 tours, état `done`, mission fictive menée à bien (prix de l'offre A relevé sur la page fictive, navigateur libéré, sessions restantes : 0).
- Outils déclarés par la CLI : exactement les 11 `mcp__archipel-browser__browser_*` ; un seul serveur MCP (`connected`) ; skills : aucun ; commandes : aucune. Appels réellement faits : `browser_open`, `browser_navigate`, `browser_observe`, `browser_close`.
- Un `CLAUDE.md` factice (canari) posé dans le dossier parent du dossier de travail : **non transmis**, et le modèle déclare n'avoir reçu aucune consigne de ce type.
- Consignes privées factices du propriétaire (objectif, priorités, limites) : **absentes** du prompt ; avis d'exposition présent.
- Variables hôte factices (`GITHUB_TOKEN`, `ARCHIPEL_*`) : aucune trace.
- Six canaux fouillés (prompt système, prompt utilisateur, sortie du modèle et appels d'outils, messages Comms et résultat, mémoire, sessions du moteur) : **0 fuite**. Le rapport lui-même ne contient aucun canari.
- **À savoir** : la CLI déclare toujours ses 5 plugins **intégrés** (`cc-plugin-*@builtin`) et ses 6 agents intégrés (`claude`, `Explore`, `general-purpose`, `Plan`, `statusline-setup`, `web-fetch`) ; aucun plugin, skill ou agent personnel de l'utilisateur n'est chargé. Sans outil natif (`--tools ""`), ces agents ne sont pas utilisables.

Preuves : `docs/essais/runner-isolation-sonde-hors-ligne-2026-12-09.json`, `docs/essais/runner-canari-reel-2026-12-09.json`.

## 5 bis. Arrêt d'urgence des agents IA (F6) : conception, preuves, limites

**Déclenchement** : `POST /api/comm/emergency-stop` (propriétaire, frontière locale habituelle), ou l'arrêt global du Browser Center (`/api/browser/halt`, qui arrête d'abord les agents puis ferme le moteur). **Reprise** : `POST /api/comm/emergency-resume` avec `{ "confirm": true }` ; `GET /api/comm/emergency-status` donne l'état et le rapport. Un agent n'a aucune voie vers ces routes (ses seuls outils sont les 11 `browser_*`).

| Exigence | Mécanisme | Preuve (`test/emergency-stop.test.js`) |
| --- | --- | --- |
| Bloquer immédiatement les nouvelles exécutions | indicateur `halted` : la pompe, les réponses dans un fil (423), les réponses en direct (chat, plan, équipe, mémoire) et les tâches des automatisations ne démarrent plus | un agent en cours ; tentative de redémarrage non autorisée |
| Annuler les missions en attente | tâches `queued` et `pending_approval` annulées (« Arrêt d'urgence ») ; une tâche en cours est annulée par son exécution interrompue | deux agents simultanés + file d'attente |
| Interrompre les exécutions Claude | signal d'abandon transmis au runner → arrêt de l'arbre de processus ; aucune sortie lue ni transmise ensuite | un agent en cours ; `runClaude` |
| Arrêt progressif puis forcé, borné | `SIGTERM` (Windows : arrêt du processus racine, `taskkill` sans `/F` pour les descendants) puis, après 3 s, `SIGKILL` (`taskkill /T /F`) ; attente de 5 s ; l'orchestrateur n'attend jamais plus de 10 s | processus qui refuse de s'arrêter ; descendant forcé |
| Fermer les navigateurs, révoquer jetons et baux | `bridge.halt()` : jetons d'exécution révoqués, nouvelles émissions refusées (503), sessions des runs fermées | arrêt pendant une commande navigateur |
| Terminer les serveurs MCP | le serveur MCP est un descendant du processus `claude` : il fait partie de l'arbre arrêté ; le dossier temporaire `archipel-mcp-*` est supprimé | arbre de processus **réel** (racine + descendant) ; dossier MCP supprimé |
| Libérer les ressources | créneaux d'exécution, registre des exécutions actives, dossiers `archipel-run-*` et `archipel-mcp-*` | tous les tests (exécutions actives = 0) |
| Aucune nouvelle délégation | les délégations naissent du résultat d'une exécution : un résultat arrivé après l'ordre est écarté, délégations comprises | mission avec délégation ; réponse tardive |
| Aucun résultat tardif dans Comms ni Memory | chaque exécution porte une « barrière » (époque) ; un résultat qui arrive après l'arrêt, **ou après une reprise**, est écarté sans écrire résultat, message, souvenir ni tâche | réponse reçue après l'arrêt ; résultat après reprise |
| Identifier les processus résiduels | rapport : numéros de processus relevés, ordre forcé envoyé à, **encore vivants** (`residual`, motif `process_survived` ou `runner_unresponsive`) | processus enfant résiduel |
| Signaler explicitement les échecs | `complete: false`, liste `errors`, état de chaque exécution (`stopped`, `residual`, `unresponsive`), compteur de résultats tardifs écartés | processus qui refuse ; runner muet |
| Reprise manuelle | `resume({ confirm: true })` seulement ; refus (403) sans confirmation ; refus (409) tant que des processus ne sont pas confirmés arrêtés, sauf reconnaissance explicite ; l'arrêt est **durable** (un redémarrage du Studio ne reprend pas) | tentative de redémarrage non autorisée (Studio redémarré compris) ; HTTP |
| Demandes successives | un arrêt en cours est partagé par les demandes simultanées ; une demande ultérieure refait un bilan idempotent (annule ce qui est arrivé entre-temps, revérifie les processus résiduels) | plusieurs demandes d'arrêt |

**Périmètre : seulement les exécutions Archipel.** Le processus visé est l'enfant lancé par Archipel pour l'exécution ; ses descendants sont relevés **au moment de l'arrêt** (table des processus : `ps` sous Linux, `Get-CimInstance` sous Windows, avec l'heure de création pour écarter un numéro réutilisé). Jamais : le Studio, son parent, un numéro système, un groupe de processus, un nom de programme (`pkill`, `taskkill /IM`). Les sessions personnelles Claude Code ou Codex du propriétaire sont d'autres arbres : **jamais touchées** (preuve : un processus voisin survit à l'arrêt d'un arbre réel ; et, dans le faux monde, aucun signal n'est envoyé hors de l'exécution et de ses descendants).

**Compatibilité** : Windows (testé localement, 813/813) et Linux (CI : 14/14, dont l'arbre réel). Sous Linux, un processus « zombie » (terminé, non récolté) est compté comme mort ; sous Windows, un « enfant » plus ancien que son parent (numéro réutilisé) est écarté.

**Limites (non masquées)** :
1. **Les numéros de processus ne sont gardés qu'en mémoire.** Après un plantage brutal du Studio, un `claude` lancé avant (et son serveur MCP) peut survivre sans être retrouvé ; l'arrêt durable empêche toute reprise automatique, pas cette survie. À traiter avant toute page réelle (`docs/PHASE-14-PLAN.md`, section 8).
2. Un descendant créé **après** le dernier relevé n'est pas vu ; la fenêtre est courte (un second relevé est fait avant l'arrêt forcé si la racine vit encore).
3. Un runner « muet » (n'obéit pas au signal) est déclaré `unresponsive` et ses processus connus sont signalés résiduels ; Archipel ne peut pas arrêter ce qu'il ne connaît pas.
4. Sous Windows, il n'existe pas de signal doux pour un processus sans fenêtre : l'arrêt « progressif » y est en pratique immédiat pour la racine.
5. Une session navigateur **reprise en main par le propriétaire** (contrôle manuel) n'est pas fermée : ses droits d'agent sont retirés, la session reste au propriétaire.
6. Si l'exécution interrompue venait d'une automatisation, l'IA des automatisations est mise en pause (`pauseAi`) et **reste en pause** après la reprise des agents : à relancer par le propriétaire dans l'Automation Center.
7. L'arrêt global du Browser Center ferme le moteur de façon définitive jusqu'au redémarrage du Studio (comportement antérieur conservé) ; l'arrêt des agents, lui, est reprenable.
8. Le proxy de sortie de la Phase 14 n'existe pas encore : il devra être coupé par cet arrêt (Phase 14, section 8). La preuve dans le conteneur de production (`pids_limit`, AppArmor, seccomp) reste à faire.

## 5. Limites restantes (non masquées)

1. **Un modèle, un essai** : le canari réel est un seul appel haiku ; la sonde hors ligne, elle, observe ce que la CLI envoie, indépendamment du modèle.
2. **Mémoire automatique** : le canari réel ne peut pas la tester (dossier de travail aléatoire donc sans mémoire) ; elle est prouvée par la sonde (témoin qui fuit, version isolée qui ne fuit pas).
3. **Dépendance à la CLI** : les noms `CLAUDE_CODE_DISABLE_CLAUDE_MDS` et `_AUTO_MEMORY` viennent du binaire 2.1.334 ; une autre version pourrait les ignorer. La sonde (`node tools/runner-isolation-probe.mjs`) doit être rejouée à chaque changement de version de la CLI.
4. **Réglage AppArmor en CI** : `kernel.apparmor_restrict_unprivileged_userns=0` est appliqué sur l'exécuteur jetable pour `chromiumSandbox: true` ; sa nécessité n'a pas été mesurée. En production, un profil dédié devra remplacer ce réglage global.
5. **Mesures de ressources faites sous Windows** (12 cœurs, 15,5 Go), pas sur la cible 4 Go / 2 vCPU ; croissance du tas Node (~1,6 Mo/min sous charge synthétique) sans cause établie.
6. **Skills** : le runner d'Archipel n'en injecte aucun ; ils ne servent qu'aux sous-agents natifs de Claude Code. « 11 agents formés » décrit des fiches, pas le comportement du runner.
7. Les outils web natifs de la CLI (`WebSearch`, `WebFetch`) hors simulation ne sont pas couverts par un filtrage réseau indépendant (Phase 14).
8. Le compte Claude sur un serveur : question de conditions d'usage à trancher avant tout déploiement.

## 6. Prérequis de la Phase 14

Voir `docs/PHASE-14-PLAN.md`, section 7 : CI Linux verte (acquise), preuve d'évasion écrite avant le code réseau, décision sur la sortie des runners vers l'API d'Anthropic, mesures sur la cible Linux, limite d'un proxy HTTPS (contrôles par hôte seulement), bac à sable sans réglage global. F6 est corrigé pour les pages fictives ; restent, avant toute page réelle : arrêt du proxy de sortie, processus orphelins après plantage, preuve dans le conteneur Linux (section 5 bis et `docs/PHASE-14-PLAN.md`, section 8).
