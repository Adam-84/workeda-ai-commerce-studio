# Revue indépendante de la PR n° 25 — rapport final (9 décembre 2026)

Revue menée par Claude (Tech Lead / relecteur indépendant) sur `feat/browser-engine`. Les défauts ont été relevés en lecture seule, puis corrigés sur autorisation du propriétaire. Aucun achat, aucun déploiement, aucun accès à un compte privé, aucune fusion. PAL MCP et le runner Codex autonome restent désactivés. Seuls appels de modèle de cette revue : **un** appel réel autorisé (canari, 0,0027 $).

## Verdict : **GO conditionnel** pour la fusion dans `main`

Les quatre blocages de la première revue (B1 à B4) sont levés et prouvés. Conditions restantes, toutes mineures :

1. **Pousser le dernier commit local** (sonde, canari, documents) et vérifier que la CI reste verte sur le dernier commit de la branche (le dernier passage vert porte sur `de05532`, avant l'ajout de ces fichiers, qui ne touchent ni `src/` ni `test/`).
2. **Validation du propriétaire**, la PR restant en brouillon jusqu'à là.
3. Les défauts F6 à F9 ci-dessous restent ouverts : ils ne bloquent pas cette fusion (tout est désactivé par défaut, pages fictives uniquement) mais **F6 doit être corrigé avant toute navigation sur un site réel (Phase 14)**.

Ce verdict ne dit pas que la protection est complète : il dit que ce qui est affirmé dans la PR est maintenant, pour l'essentiel, vérifié, et que les limites sont écrites (section 5).

## 1. Défauts et état

| # | Gravité | Défaut | État | Preuve |
| --- | --- | --- | --- | --- |
| F1 | Moyenne à haute (latente) | Les exécutions avec pont MCP ne peuvent pas utiliser `--safe-mode` ; la mémoire automatique de Claude Code pouvait atteindre le modèle | **Corrigé et prouvé** | Sonde hors ligne : sans les deux coupures, le canari de mémoire automatique est transmis (pont MCP) ; avec elles, rien. Canari réel : aucune fuite sur 6 canaux. Les `CLAUDE.md` n'ont pas été transmis même sans coupure (`--setting-sources ""` les écarte) : défense en profondeur |
| F2 | Moyenne | Documents et PR disaient que le runner utilise `--safe-mode` partout | **Corrigé** | Textes et description de la PR alignés sur `claudeArgs` |
| F3 | Moyenne | Droit au navigateur décidé par le skill préchargé, pas par le moteur : Maxime bloqué, Alexander muni d'outils refusés | **Corrigé** | `mayBrowse` ; tests de règle (11 agents) et de bout en bout (Maxime oui, Alexander non) ; plafond de 4 Skills intact |
| F4 | Moyenne | Aucune CI, aucun passage Linux | **Corrigé** | Workflow `ci` : premier passage Linux vert (section 3) |
| F5 | Basse à moyenne | Liste blanche d'environnement du runner trop large | **Corrigé** | `NODE_OPTIONS`, nom d'utilisateur et de machine retirés ; `aws_*` seulement avec Bedrock, Google seulement avec Vertex ; dossier de travail vide par exécution ; tests |
| F6 | Basse (moyenne en Phase 14) | Arrêt d'urgence partiel : ferme le moteur mais n'appelle pas `bridge.halt()` et ne coupe pas les processus `claude` en cours | **Ouvert** | `browser-access.js`, `browser-bridge.js` |
| F7 | Basse | Identifiants fictifs écrits dans le code de test du compte fictif | **Ouvert** | `browser-accounts.js` |
| F8 | Basse | Dockerfile : deux versions de base Node différentes, non épinglées par empreinte | **Ouvert** | `Dockerfile`, `deploy/` |
| F9 | Info | Proxy mort sur `127.0.0.1:1` : un processus local à l'écoute du port 1 recevrait du trafic échappé ; provenance des propositions de mémoire non affichée | **Ouvert** | `browser-engine.js` |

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
| Suite complète, Windows, avec Chrome | **799/799**, trois passages consécutifs après les correctifs (794 avant : +5 tests) |
| Suite complète, Windows, sans Chrome | 770 réussis, 29 ignorés, 0 échec |
| **CI Linux, premier passage vert** (`ubuntu-latest`, Node 24, `npm ci`) | Tests Node.js : **799 tests, 768 réussis, 0 échec, 31 ignorés** (29 Chromium sans E2E + 2 DPAPI réservés à Windows). Chromium réel (Playwright 1.65.2, Chrome Headless Shell 159, `chromiumSandbox: true`) : **55/55 réussis, 0 ignoré**. Docker statique : 56/56 contrôles, 2 Dockerfile et seccomp valides, garde-fous du bac à sable ok, `docker build --check` ok |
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

Voir `docs/PHASE-14-PLAN.md`, section 7 : CI Linux verte (acquise), preuve d'évasion écrite avant le code réseau, décision sur la sortie des runners vers l'API d'Anthropic, mesures sur la cible Linux, limite d'un proxy HTTPS (contrôles par hôte seulement), bac à sable sans réglage global. Correction de F6 (arrêt d'urgence complet) avant toute page réelle.
