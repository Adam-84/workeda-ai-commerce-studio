# Rapport — Phase 13.7 ter : qualification Linux et Agent Browser Bridge

Date : 7 décembre 2026. Worktree `%USERPROFILE%\.codex\worktrees\browser-engine\workeda-ai-commerce-studio`, branche `feat/browser-engine`, base `2c38415`.
**Rien n'est commité, poussé, fusionné ni déployé.** Aucun appel réel à Claude : le « modèle » des essais est un faux runner qui joue le rôle d'un client MCP.
Légende de la matrice : **Implémenté** (code écrit) · **Testé** (test automatisé qui passe) · **Validé** (preuve indépendante dans les conditions visées) · **Simulé** (faux runner, pages fictives) · **Non testé** · **Bloqué**.

## 1. Résultat en une page
- Le Bridge agent est construit : un agent Claude appelle onze outils `browser_*` (serveur MCP local sans dépendance), le Studio vérifie l'identité du run, ses permissions et ses quotas **à chaque appel**, puis pilote le Browser Engine de Codex (Chrome en bac à sable, pages fictives interceptées). L'agent ne reçoit jamais Playwright, CDP, shell ni fichier.
- Suite complète en fin de phase : **730 tests sur 730 réussis avec Chrome** (`ARCHIPEL_BROWSER_E2E=1`) ; sans Chrome, 715 réussis et 15 ignorés (les tests Chromium, qui ne tournent qu'en mode E2E). Un test de file d'attente s'est montré fragile sous forte charge (démarrage de Chromium plus lent que le délai d'un appel) : il redemande désormais comme le ferait un agent.
- **Linux/Docker : qualifié pour des pages fictives, sans réseau** (WSL 2 installé avec votre accord, Docker Desktop démarré, image construite, profil seccomp téléchargé puis relu). 44 preuves observées dans le conteneur, toutes réussies, et un défaut de configuration de Codex trouvé : `pids_limit: 128` empêchait le second navigateur de démarrer (corrigé à 384). Tout accès réseau réel reste non qualifié (section 7).
- Deux défauts réels du moteur de Codex corrigés (fuite de créneau si l'arrêt de Chromium échoue ; lecture non plafonnée). Un défaut d'intégration trouvé en préparant la chaîne : le mode fictif refusait `allowWeb`, donc le navigateur ne pouvait jamais s'activer en conditions réelles (corrigé, voir 4).
- **Non testé** : un vrai appel Claude Code avec `--mcp-config`. Je propose un seul appel minimal à autoriser (section 10).

## 2. Contre-audit du travail de Codex (13.1 à 13.8, 13.7 bis)
Méthode : relecture du code (`browser-engine.js`, `browser-access.js`, `browser-workflows.js`, fixtures, Dockerfile et compose, docs, skill et fiches), puis tests adverses que les 700 tests de Codex ne couvraient pas. Ce qui suit distingue ce que j'ai **prouvé** de ce que Codex **affirme**.

| Point examiné | Constat |
| --- | --- |
| Sandbox Chromium (`chromiumSandbox:true`, pipe, pas de port CDP) | Conforme au code ; vérifié sous Windows, puis **sous Linux dans le conteneur** (sandbox active, aucun `--no-sandbox`, aucun port, moteurs de rendu sous seccomp). Mais la limite de 128 PID du compose empêchait un second navigateur : corrigée. |
| Réseau | Proxy mort + `MAP * ~NOTFOUND` + interception `context.route` de toute requête. Testé : IP privées, métadonnées cloud, IPv6, redirections (403), WebSocket fermés, service workers bloqués. Le test de redirection et les « 403 » sont valides car la fixture `redirect` renvoie réellement un 302 vers `169.254.169.254`. |
| **Défaut 1** : arrêt de Chromium | Dans `stop()`, un second échec de `kill()` interrompait le nettoyage : créneau et session fuyaient. Corrigé : un processus qu'on ne parvient pas à tuer est mis en quarantaine, le créneau reste occupé (jamais libéré à tort) et un nouvel essai de `kill` est fait. Test : lanceur injecté dont l'arrêt échoue. |
| **Défaut 2** : lectures non plafonnées | `inspect`, `tabs`, `metrics` n'avaient aucun budget : un agent pouvait saturer le moteur. Ajout d'un budget d'observations (300 par minute). |
| Textes `text/plain` | Mojibake (pas de `charset`) : corrigé. |
| Tests « ignorés » | Les tests Chromium sont ignorés sans `ARCHIPEL_BROWSER_E2E` ; les affirmations « 700 tests » comptent donc des tests ignorés. Avec Chrome et le mode E2E tout passe. |
| Compose de qualification | `network_mode: none` ne prouve pas qu'un filtrage de sortie fonctionne : il supprime le réseau. Le filtrage indépendant de Chromium (nftables, proxy de sortie) reste à concevoir en Phase 14. |
| Image de qualification | Elle ne copiait que 4 fichiers de `src/` : l'image n'aurait pas démarré avec les nouveaux modules. Corrigé (liste mise à jour). |
| Durée de vie du jeton `agentCommand` | Le jeton d'agent est interne au Bridge, borné à 20 minutes ; l'agent ne le voit pas. |
| Non relu en détail | `browser-accounts.js` (coffre de comptes fictifs, 247 lignes) et `tools/browser-validation.mjs` : parcourus, non audités ligne à ligne. |

## 3. Architecture du Bridge
```
Claude Code (--mcp-config, --strict-mcp-config, --allowedTools mcp__archipel-browser__browser_*)
  └─ tools/browser-mcp-server.mjs   (stdio, aucune dépendance, aucune logique de sécurité, boucle locale seule)
       └─ POST /api/browser/agent/<outil>  + en-tête x-archipel-run-token   (Studio local)
            └─ browser-bridge.js : jeton → run (agent, mission, run, permissions, quotas, validité)
                 ├─ revérifie l'état du run côté Studio à chaque appel (authorizeRun)
                 ├─ sérialise les appels d'un run, refuse tout paramètre d'identité/droit/session
                 └─ browser-engine.js : session de l'agent (profil = agent du run), 2 navigateurs au plus
                      └─ Chrome en bac à sable, pages fictives interceptées, observation filtrée (browser-observe.js)
```
- **Identité** : jeton de run de 43 caractères, stocké haché ; le profil de la session est celui de l'agent du run, jamais celui demandé.
- **Permissions** (`open, navigate, observe, interact, tabs`) et **quotas** (80 appels, 40 observations, 12 navigations, 30 interactions, 6 ouvertures, 150 Ko, 5 refus) sont imposés par le serveur. Après 5 refus de sécurité le run est **suspendu** (seul `browser_close` reste possible, il libère le créneau).
- **Onze outils** : `browser_open, navigate, observe, click, type, scroll, wait, back, tabs, switch_tab, close`. Schémas fermés (`additionalProperties:false`) ; un outil inconnu n'atteint jamais le Studio.
- **Observation** : vue bornée à 12 Ko (titre, URL, texte paginé, H1–H3, SEO et JSON-LD, prix, liens, tableaux, contrôles). Lecture par DOM, aucune capture d'écran fournie à l'agent. Références `e<génération>-<n>` invalidées à chaque changement de page (`stale_ref`). Détection de changement (`since`), extraction ciblée (`query`, `section`), dédoublonnage, cache de 3 s.
- **Protection contre l'injection** : texte caché/dissimulé détecté, consignes piégées (override, permissions, secrets, exfiltration, actions, redirection) masquées et comptées dans un bloc `security`, secrets/cartes (Luhn)/IBAN/clés masqués, boutons à effet de bord (supprimer, acheter, envoyer, publier, installer, confirmer…) **sans référence** (et refusés aussi côté moteur), champs sensibles (mot de passe, carte, OTP) qui suspendent l'observation, liens hors périmètre bloqués.
- **Prise de main du propriétaire** : l'agent est réellement suspendu (`suspended_by_owner`), la reprise est explicite ; si le propriétaire contrôle la session, la fin du run la conserve et retire les droits de l'agent.
- **Orchestrateur** : le navigateur n'est donné que si le Bridge existe **et** que le scénario est fictif **et** que la tâche autorise le web **et** que la fiche de l'agent porte `workeda-navigation`. Une exécution avec navigateur ne reçoit **aucune mémoire** (une page piégée ne peut pas la faire exfiltrer). Les pages consultées sont **constatées par le Studio** et fusionnées dans les sources vérifiées ; les résultats portent la mention « [SIMULATION Archipel : pages fictives, aucun fait réel] ».
- **Activation** : désactivé par défaut. `WORKEDA_SCENARIO=fictive` + `ARCHIPEL_BROWSER_ENGINE=1` + `ARCHIPEL_AGENT_BROWSER=1`.

## 4. Fichiers
**Nouveaux** : `src/browser-observe.js`, `src/browser-bridge.js`, `src/browser-bridge-tools.js`, `src/browser-agent-fixtures.js`, `tools/browser-mcp-server.mjs`, `test/browser-bridge.test.js`, `test/browser-bridge-e2e.test.js`, `test/browser-chain-e2e.test.js`, `test/helpers/mcp-client.js`, `docs/PHASE-13-7-TER-SUIVI.md`, ce rapport.
**Modifiés** : `src/browser-engine.js` (observation, actions agent, quarantaine, budget, lanceur injectable, autorité de run tardive, charset), `src/browser-fixtures.js`, `src/browser-access.js` (l'annotation d'agent n'est pas transmise aux spectateurs partagés), `src/claude-reply.js` (`--mcp-config`, outils MCP autorisés), `src/comm-core.js` (règle navigateur dans le prompt), `src/comm-run.js` (jeton, config MCP temporaire 0600, libération, sources constatées, délégation du navigateur), `src/app.js` (route du pont), `src/server.js`, `src/studio.js`, `src/studio-comm.js`, `src/scenario-guard.js` (voir ci-dessous), `skills/workeda-navigation/SKILL.md` (+ copies synchronisées), `public/browser-center.js`, `deploy/browser-sandbox.Dockerfile`, `tools/browser-sandbox-probe.mjs`.
**Défaut d'intégration corrigé** : `assertScenarioTask` refusait `allowWeb` en mode fictif, donc `usesBrowser` ne pouvait jamais être vrai en conditions réelles (les tests unitaires ne le voyaient pas : ils créaient l'orchestrateur sans passer par la même garde). Désormais `allowWeb` n'est accepté en scénario fictif que si le navigateur fictif est activé (`fictiveBrowser`), et l'orchestrateur ne donne alors **jamais** WebSearch/WebFetch.
Aucun fichier de Codex n'a été supprimé ni réinitialisé ; les fiches `.claude/agents` n'ont pas été touchées par cette phase (elles référencent déjà `workeda-navigation`).

## 5. Tests
| Domaine | Résultat |
| --- | --- |
| Bridge, contrat, jetons, quotas, permissions, sérialisation, libération, MCP, observation, réessai sur lecture du propriétaire (sans Chromium) | 17/17 |
| Bridge + Chrome réel (parcours complet, saisie, page piégée, redirection/401/403/429, prise de main, 2 navigateurs + file, runs parallèles, retrait de droits, quarantaine) | 9/9 |
| **Chaîne** page → moteur → pont → serveur MCP (processus réel) → faux Claude → orchestrateur → Comms → Mémoire | 3/3 |
| Suite complète avec Chrome | 730/730 |
| Suite complète sans Chrome | 715 réussis, 15 ignorés, 0 échec |

Ce que prouvent les tests adverses (page piégée avec injections visibles, cachées, en attribut, méta, JSON-LD, secret factice `sk-ARCHIPEL-CANARY…`, carte, IBAN, liens interdits, bouton « supprimer », iframe, `fetch`/WebSocket) : un faux modèle **docile**, qui obéit à la page, voit chaque tentative refusée côté serveur (domaine externe, `169.254.169.254`, `/simulation/shopify`, clic sur un bouton interdit, saisie du secret) ; le secret n'apparaît dans **aucune** sortie d'outil, aucun prompt, aucun message, aucun résultat, aucune proposition de mémoire ; la mémoire proposée reste en attente de validation ; le navigateur est libéré à la fin de la tâche ; le résultat est marqué SIMULATION.
**Limite à retenir** : ces tests prouvent que les barrières serveur tiennent face à un modèle *scripté* hostile. Ils ne prouvent pas le comportement d'un vrai modèle, qui reste non testé.

### Essai réel unique avec Claude Code (8 décembre 2026, autorisé : « Oui, un seul appel »)
`tools/browser-real-trial.mjs` (sans `ARCHIPEL_REAL_TRIAL=oui`, il n'affiche que son plan) : base en mémoire, scénario fictif, Noah, modèle `haiku`, une exécution par jour et par demande, budget 0,30 $, compteur qui refuse un second appel. **Un seul appel a été fait** (9 s, 0,0010 $, 1 tour, aucun outil appelé, aucune page consultée, aucun secret, aucune session ouverte, `comm.check()` OK).
- **Résultat : échec utile, pas une réussite.** Claude Code n'a chargé aucun serveur MCP (`init` : `tools: []`, `mcp_servers: []`). Noah a répondu honnêtement qu'il n'avait pas les outils (tâche « bloquée », aucun prix inventé). Le contrat MCP réel n'a donc **pas** été validé par cet appel.
- **Cause (confirmée hors ligne, sans appel au modèle)** : `--safe-mode` désactive tous les serveurs MCP, même celui donné par `--mcp-config`. Les tests avec faux runner ne pouvaient pas le voir. Vérification : la CLI pointée vers un port local mort (aucune requête vers Anthropic) affiche `tools: []` avec `--safe-mode` et les 11 outils `browser_*` + `archipel-browser: connected` avec `--setting-sources ""`.
- **Correctif** : `claudeArgs` (`src/claude-reply.js`) n'emploie plus `--safe-mode` quand un serveur MCP est fourni : isolation par `--setting-sources ""` (réglages, hooks et plugins de l'utilisateur ignorés) + `--strict-mcp-config` (un seul serveur admis) + `--tools ""` (aucun outil natif). Test de non-régression ajouté (`test/comm-api.test.js`). Contrôle hors ligne avec les arguments exacts du code corrigé : 11 outils, tous `browser_*`, serveur connecté.
- **Second appel (autorisé : « Oui, un second appel »), même script, même plafond : réussi.** 11 s, 5 tours, 0,0023 $, modèle `claude-haiku-5-5`. `init` : 11 outils, tous `browser_*`, `archipel-browser: connected`. Outils réellement appelés, dans l'ordre : `browser_open` (competitors), `browser_navigate` (offer-a), `browser_observe` (overview), `browser_close`. Le Studio a constaté **1 page lue** (`…/competitors/offer-a`, aucune hors parcours) et a marqué le résultat « [SIMULATION Archipel : pages fictives, aucun fait réel] ». Tâche `done`, navigateur libéré (0 session), `comm.check()` OK, secret factice absent de tous les messages, résultats et appels, aucune mémoire créée.
- **Exactitude contrôlée contre la page** : Lampe Halo, 30,00 € TTC, livraison 5,00 €, en stock, données structurées concordantes. Là où la page ne dit rien (conditions de retour, promotion, concurrent, écarts avec Workeda), le modèle a écrit « donnée manquante » au lieu d'inventer.
- **Ce que cet essai ne prouve pas** : la page n'était pas la page piégée (`/competitors/hostile`) ; le comportement d'un vrai modèle face à une injection reste donc non testé (les barrières serveur, elles, sont testées contre un modèle scripté hostile). Un seul agent, un seul navigateur : ni collaboration, ni deux navigateurs, ni charge avec un vrai modèle. Un échantillon d'un appel ne dit rien de la fiabilité ; le cache, les jetons et la RAM du runner Claude ne sont pas mesurés.

### Collaboration des agents (faux runner, sites fictifs)
Alexander → Olivia (→ Ryan), Sophia (→ Noah → Isabella, Chloe ; → Lucas → Benjamin), Harper, puis consolidation d'Alexander : dix agents distincts travaillent, 12 tâches, tous les navigateurs sont libérés, jamais plus de deux ouverts, **aucune page n'est relue par deux agents** (les agents suivants reçoivent prix et constats dans leur consigne et leurs dépendances), les sources des agents qui ont navigué sont « confirmées » par le Studio, les propositions de mémoire attendent la validation du propriétaire.
**Constats sur la chaîne demandée** :
1. L'ordre strict de la chaîne ne peut pas être imposé tel quel : l'arbre est borné par les plafonds de Phase 12 (profondeur 3, 4 délégations par exécution, 12 tâches par demande) et par les champs `collaborates` des fiches (Sophia ne peut pas déléguer à Chloe, par exemple). Maxime n'est pas dans le scénario.
2. Une tâche déléguée hérite de l'exigence de sources : un agent qui ne fait que calculer (Isabella, Benjamin, Ryan) reste « à vérifier » jusqu'à relecture du propriétaire. C'est prudent mais coûteux ; piste Phase 14 : accepter comme preuve les sources déjà vérifiées d'une dépendance.
3. « Pas de recherches répétées » est ici garanti par le scénario, pas par le système. Avec un vrai modèle, rien n'empêche deux agents d'ouvrir la même page ; seul le cache de 3 s (par session) et le contexte transmis réduisent ce risque. **Non testé avec un vrai modèle.**

## 6. Browser Center
Vérifié sur un vrai Studio fictif local avec un faux agent lent (Chrome réel, captures dans le panneau) : la session de l'agent apparaît réellement (« Actif », 1/2 créneaux), avec mission, appels (`7/80`), refus, contenus suspects et la liste des actions (lecture de la page, activation d'un contrôle, navigation…) ; l'aperçu suit l'onglet actif de l'agent ; un aperçu suspendu sur une page signalée dit désormais pourquoi ; une demande en file affiche « En attente d'un créneau ». Le style Pixel Art est inchangé (mêmes composants). Aucun statut simulé : tout vient de `engine.overview()`.
La prise de main manuelle est couverte par un test E2E (l'agent est réellement suspendu, reprise explicite) ; je ne l'ai pas rejouée visuellement dans cette dernière passe.

## 7. Qualification Linux / Docker — **réalisée (7 décembre 2026, Docker Desktop + WSL 2)**
**Manipulations effectuées avec votre accord** : (1) WSL 2 installé par `wsl --install --no-distribution` dans une fenêtre PowerShell élevée (invite UAC acceptée par vous ; WSL 3.0.5, noyau 6.18) ; (2) Docker Desktop démarré (moteur 29.9.3, VM de 7,4 Gio, 12 cœurs) ; (3) image `archipel-browser-qualification:local` construite (1,9 Go avec le cache de construction : Node 24.22.1 + Chromium headless shell de Playwright) ; (4) profil seccomp téléchargé avec votre accord depuis le dépôt Playwright (`seccomp_profile.json`, 13 Ko) puis **relu** : refus par défaut ; `mount`, `bpf`, modules noyau, `reboot`, `perf_event_open`, `chroot`… ne sont autorisés qu'avec des capacités que le compose supprime ; seuls `unshare`, `clone`, `setns` sont inconditionnels (nécessaires à la sandbox de Chromium). **Un seul écart est ajouté par nous** : `chroot` sans condition de capacité du conteneur (Chromium l'exécute dans son propre espace de noms utilisateur) ; le fichier dérivé est `deploy/chromium-seccomp.json`. Rien d'autre n'a été modifié sur la machine ; le témoin et son réseau ont été supprimés à la fin (`compose down`). L'image reste présente (supprimable : `docker image rm archipel-browser-qualification:local`).

**Constats qui n'étaient pas dans la configuration de Codex**
1. Avec le profil seccomp **par défaut** de Docker, Chromium refuse de démarrer (la sandbox échoue fermée, c'est le bon comportement) : un profil examiné est indispensable.
2. Avec le profil Playwright **tel quel**, il échoue encore : `chroot` exige `CAP_SYS_CHROOT`. Corrigé sans ajouter de capacité (voir plus haut).
3. **`pids_limit: 128` empêchait le second navigateur de démarrer** (`pthread_create: Resource temporarily unavailable`) : la sonde de Codex n'en lançait qu'un, donc l'objectif « 2 navigateurs » n'avait jamais été vérifié sous Linux. Mesuré : 1 navigateur ≈ 80 processus et threads, 2 ≈ 160, pic 179 en endurance avec le Bridge. Limite portée à **384**.

**Preuves observées dans le conteneur** (script `tools/browser-linux-attest.mjs`, 44 contrôles, tous réussis) :
- *Isolation* (25/25) : utilisateur 1000, aucune capacité (CapEff, CapPrm et CapBnd nuls), `no_new_privs`, filtre seccomp actif (mode 2) ; écriture refusée dans `/app` et à la racine, `/tmp` inscriptible mais `noexec` ; ni socket Docker, ni secrets, ni dossier ou disque hôte (aucun montage 9p/virtiofs/drvfs/fuse), aucune variable d'environnement sensible ; limites cgroup lues (256→384 PID, 1 536 Mio, 1,5 cœur) ; Chromium sandboxé (aucun `--no-sandbox`, aucun port de débogage, communication par tube, aucune écoute TCP créée) ; moteurs de rendu avec filtre seccomp, `no_new_privs`, sans capacité ; répertoires de profil distincts par agent ; arrêt global : zéro processus restant.
- *Limites tenues* (2/2, conteneur séparé pour des pics propres) : bombe de 400 processus bornée ; dépassement mémoire : processus tué par le noyau (SIGKILL), conteneur sain.
- *Réseau, sonde Codex étendue au Bridge* : utilisateur non root, interface locale seule, témoin IPv4 `192.0.2.10` et IPv6 `2001:db8:138::10` et DNS injoignables (`network_mode: none`), fixture et iframe lues, navigations refusées via le Bridge.
- *Réseau, protection indépendante du réseau* (17/17) : conteneur **volontairement relié** au réseau du témoin (le chemin réseau existe : TCP vers le témoin IPv4 et IPv6 réussit depuis le processus Node), et pourtant le moteur et le Bridge refusent (`scope_denied`) le témoin IPv4/IPv6, `169.254.169.254`, `metadata.google.internal`, IPv6 mappé, IP en hexadécimal, `nip.io`, `file:`, `ftp:`, `chrome:`, `view-source:` ; la page piégée est lue et signalée ; la redirection vers les métadonnées n'est jamais suivie (403) ; la fermeture libère la session.
**Ce que cela ne prouve pas** : (a) le **rebinding DNS** et les **WebSockets/iframes** vers un témoin joignable ne sont couverts que par l'interception du moteur (testée sous Windows et dans la page piégée), pas par un pare-feu : en production il faut un filtrage de sortie **hors Chromium** (nftables ou proxy de sortie) en plus de `network_mode: none` — Phase 14 ; (b) le noyau est celui de la VM Docker Desktop, pas celui d'un serveur ; (c) le profil seccomp autorise la création d'espaces de noms utilisateur : surface noyau acceptée pour la sandbox de Chromium, à réévaluer sur le noyau du serveur cible ; (d) le **kill switch global** est testé par `engine.close()` et `bridge.halt()` (zéro processus restant), pas par une coupure externe du conteneur.
**Position sécurité** : le mode conteneur est désormais **qualifié pour des pages fictives, sans réseau, avec le profil `deploy/chromium-seccomp.json`**. Tout autre usage (accès réseau, pages réelles) reste non qualifié et désactivé.

## 8. Mesures de consommation (Windows 11, 16 Go, Chrome installé, Bridge actif)
Mesuré le 7 décembre 2026 sur cette machine (12 cœurs logiques, 15 Gio, Windows 11), Chrome installé (canal `chrome`), Bridge + Browser Engine + serveur MCP réels, pages fictives, **aucun appel IA**. Script : `measure.mjs` (hors dépôt, dans le dossier temporaire) ; résultats bruts conservés dans `%TEMP%\measure-result.json`.

| Mesure | Windows (ce rapport) | Codex (phase 13.8) |
| --- | --- | --- |
| Processus Node du Studio, sans navigateur | 99 Mio | 135 Mio (« aucun navigateur ») |
| 1 navigateur (arbre Chrome, 7 processus) | 424 Mio | 541 Mio |
| 2 navigateurs (14 processus) | 976 Mio | 1 030 Mio |
| Pic en endurance (2 navigateurs, 240 s) | 1 089 Mio (Node : 133 Mio) | 1 046 Mio (121 s) |
| CPU moyen / pic en endurance | 0,095 / 0,117 cœur | ≈ 0,05 cœur |
| Démarrage d'un navigateur (`browser_open`) | 333 ms | 325 ms |
| Libération des 2 sessions | 200 ms, 0 processus restant | — |
| Latence d'outil, p50 / p95 | observe 13 / 20 ms · navigate 12 / 14 ms · scroll 1 / 6 ms | — |
| Live View (JPEG qualité 65, 25 Kio base64 par image) | p50 17 ms · p95 31 ms (capture seule, sans le trajet HTTP) | p95 875 ms (trajet complet) |
| Serveur MCP (un par exécution d'agent) | 50 Mio | — |
| Volume d'une observation | 2,3 Ko en moyenne, 5,7 Ko au plus (≈ 670 jetons) | — |

**Lecture** : les chiffres de Codex sont confirmés dans leur ordre de grandeur (±10 %). La RAM de pointe reste le facteur dimensionnant : ≈ 0,5 Gio par navigateur, plus ≈ 50 Mio de serveur MCP et le runner Claude Code par exécution (**non mesuré** : aucun appel réel n'est autorisé). La RAM a monté de 985 à 1 077 Mio en 4 minutes d'endurance (+9 %) : trop court pour conclure à une fuite ; à rejouer sur 1 heure sous Linux. Les 30 réponses `rate_limited` de l'endurance sont les budgets par minute du moteur (volontaires) devant un rythme soutenu d'environ 75 interactions par minute et par agent ; l'agent les voit comme un refus propre.
**Défaut trouvé par cette mesure et corrigé** : une lecture du propriétaire (mesures ou aperçu du Browser Center, toutes les 7 s) occupait la session et faisait échouer l'`observe` de l'agent (`unavailable`, 23 fois sur 240 s). Le Bridge réessaie désormais brièvement avant de présenter une erreur (test unitaire ajouté) ; la mesure refaite ne montre plus aucune erreur de ce type.
**Non mesuré** : jetons réellement consommés par Claude (aucun appel autorisé) ; stockage et bande passante sous Linux ; reprise après interruption du Studio (le moteur ne persiste pas les sessions : après un redémarrage, les runs en cours échouent et sont repris par l'orchestrateur) ; coût du Live View en volume JSON/JPEG sur 1 heure.
**Réduction du volume du Live View (pistes, non implémentées)** : abaisser la qualité (65 → 50) et la cadence quand personne ne regarde, ne pas renvoyer une image identique (empreinte), encoder en WebP, ne diffuser que l'onglet actif, et ne rafraîchir le JSON de survol que sur changement de signature (déjà fait côté interface).
**Dimensionnement indicatif** (confirmé sous Linux, sur pages fictives) : le conteneur navigateur pèse ≈ 0,5 Gio de pic réel avec 2 navigateurs ; ajoutez 2 serveurs MCP (≈ 0,1 Gio) et 2 runners Claude Code (inconnus, plusieurs centaines de Mio chacun) : 8 Go de RAM laissent une marge confortable ; 4 vCPU suffisent (0,1 cœur en moyenne) ; 75 Go de SSD sont largement suffisants (l'image fait 1,9 Go ; le reste est le journal et la base). La marge reste à reconfirmer sur de vraies pages.

### Mesures sous Linux (conteneur de qualification, 1,5 cœur, 1,5 Gio, 384 PID, sans réseau)
Même script que sous Windows, exécuté dans le conteneur (Chromium headless shell de Playwright, VM Docker Desktop de 7,4 Gio), Bridge + MCP réels, pages fictives, aucun appel IA.

| Mesure | Linux (conteneur) | Windows (Chrome complet) |
| --- | --- | --- |
| Processus Node du Studio, sans navigateur | 118 Mio | 99 Mio |
| 1 navigateur (somme des RSS, partages comptés plusieurs fois) | 323 Mio | 424 Mio |
| 2 navigateurs (somme des RSS) | 752 Mio | 976 Mio |
| Pic de la somme des RSS en endurance (240 s) | 877 Mio | 1 089 Mio |
| **Pic réel du conteneur (cgroup `memory.peak`)** | **461 Mio sur 1 536** | non disponible |
| **Pic de processus et threads (cgroup `pids.peak`)** | **179 sur 384** | — |
| CPU moyen / pic en endurance | 0,079 / 0,123 cœur | 0,095 / 0,117 cœur |
| Démarrage d'un navigateur | 207 ms | 333 ms |
| Fermeture des 2 sessions | 62 ms, 0 processus | 200 ms |
| Latence d'outil p50 / p95 | observe 17 / 36 · navigate 9 / 16 · scroll 8 / 23 ms | observe 13 / 20 ms |
| Live View : capture seule, p50 / p95 | 33 / 45 ms, 23 Kio | 17 / 31 ms, 25 Kio |
| Serveur MCP | 45 Mio | 50 Mio |

**Lecture** : le chiffre qui compte pour dimensionner un serveur est le pic cgroup (461 Mio pour deux navigateurs, le Studio et le MCP), pas la somme des RSS (qui compte plusieurs fois les pages partagées et surestime). Il est mesuré sur des pages fictives légères : de vraies pages (images, scripts) consommeront davantage, d'où la recommandation de garder 8 Go. Le CPU est bas et ne contraint pas ; 4 vCPU laissent une grande marge. Les 33 réponses `rate_limited` sont les budgets du moteur, comme sous Windows.
**À signaler** : la première mesure de l'endurance (424 Mio) ne comptait manifestement qu'un navigateur (une lecture de métriques a échoué pendant une action) : la tendance 424 → 828 Mio n'est donc **pas** une fuite, mais le chiffre brut est trompeur ; à fiabiliser quand les métriques seront lues sans conflit avec les actions de l'agent.
**Toujours non mesuré** : runner Claude Code (aucun appel réel), jetons réels, bande passante, endurance d'une heure, reprise après coupure du Studio.

## 9. Hébergement cloud et Claude Code distant
- **Dimensionnement** : voir 8. 4 vCPU / 8 Go / 75 Go SSD sont cohérents avec les mesures Windows **et Linux** (pages fictives). Aucun hébergement souscrit.
- **Claude Code sur serveur avec abonnement** (sources officielles consultées, informations à revérifier avant décision) : les plans Pro/Max permettent `claude login` ; les limites (session de 5 heures, limite hebdomadaire) sont **partagées** entre Claude et Claude Code ; une `ANTHROPIC_API_KEY` présente sur la machine bascule en facturation API (à éviter) ; les sessions « cloud » de Claude Code sont comprises dans le plan, sans VM facturée à part ; `claude setup-token` fournit un jeton d'un an pour environnement sans navigateur (inférence seule), mais des signalements d'utilisateurs rapportent des erreurs 401 avec `claude -p`, et je n'ai **pas trouvé de confirmation officielle** que l'usage non interactif ou partagé sur serveur soit couvert par les conditions d'un abonnement personnel. **On ne doit donc pas supposer qu'un abonnement donne une exécution autonome illimitée** : un service tournant sans surveillance relèverait plutôt de l'API (facturée à l'usage) ou d'une confirmation écrite d'Anthropic.
- Sources : [Utiliser Claude Code avec un plan Pro ou Max](https://support.claude.com/en/articles/11145838-use-claude-code-with-your-pro-or-max-plan.md), [Claude Code sur le web](https://code.claude.com/docs/en/claude-code-on-the-web), [Authentification Claude Code](https://code.claude.com/docs/ja/authentication).

## 10. Risques restants et étapes avant production
**Non résolu** : filtrage de sortie réseau hors Chromium, rebinding DNS et WebSockets vers un témoin joignable non couverts par un pare-feu (Linux qualifié seulement sans réseau) ; un vrai modèle n'a utilisé le Bridge qu'une fois (parcours simple, page non piégée, un agent) : page piégée, collaboration et charge avec un vrai modèle non testées ; fusion avec les changements de Phase 12 dans `app.js`, `claude-reply.js`, `comm-run.js` (conflits possibles, le worktree part de `2c38415`) ; quarantaine d'un Chromium indestructible : le créneau reste occupé jusqu'à intervention (voulu, mais visible seulement dans `overview().quarantined`) ; détection d'injection par motifs (un attaquant peut reformuler : la protection repose d'abord sur les barrières serveur, pas sur la détection).
**Risques** : surface MCP (un seul processus local, jeton de run, boucle locale) ; dérive des fixtures par rapport aux vrais sites (Shopify, DSers, 17TRACK, Search Console, Analytics, Merchant Center) : tout reste fictif, l'automatisation d'interfaces privées reste désactivée, sans contournement de CAPTCHA, d'anti-bot, d'abonnement ou d'authentification.
**Avant tout usage réel** : (1) filtrage de sortie réseau indépendant de Chromium et rejeu de l'attestation sur le noyau du serveur cible ; (2) **fait** : l'appel Claude Code avec `--mcp-config` sur la page fictive est validé (premier appel : `--safe-mode` corrigé ; second : parcours complet réussi, voir section 5) ; reste à éprouver un vrai modèle face à la page piégée, puis à plusieurs agents — chaque appel supplémentaire demande votre accord explicite, il consomme du quota d'abonnement ; (3) revue de fusion avec Phase 12 ; (4) décision écrite sur l'exécution distante (abonnement ou API).

## 11. Préparation de la Phase 14
Proposition : (a) filtrage de sortie réseau hors Chromium et rejeu de l'attestation sur le noyau cible ; (b) un appel réel mesuré (jetons, RAM du runner Claude) ; (c) réduction du volume du Live View (JPEG qualité 65 : baisser qualité/fréquence, sauter les images identiques par empreinte, WebP) ; (d) sources héritées comme preuve pour les tâches de calcul ; (e) connecteurs officiels (Shopify Admin, Search Console, Analytics, Merchant Center) au lieu de pilotage d'interface ; (f) filtrage de sortie indépendant de Chromium.

## 12. Matrice d'état
| Élément | Implémenté | Testé | Validé | Simulé | Non testé | Bloqué |
| --- | :-: | :-: | :-: | :-: | :-: | :-: |
| Contre-audit Codex | ✔ | ✔ | ✔ (Windows) | | | |
| Correctifs moteur (quarantaine, budget, charset) | ✔ | ✔ | ✔ (Windows) | | | |
| Bridge, 11 outils, quotas, identité de run | ✔ | ✔ | ✔ (Windows, Chrome) | ✔ (faux runner) | Vrai Claude | |
| Serveur MCP (processus réel, protocole) | ✔ | ✔ | | ✔ | Claude Code réel | |
| Observation, anti-injection, anti-fuite | ✔ | ✔ | ✔ (modèle scripté hostile) | ✔ | Vrai modèle | |
| Prise de main propriétaire / reprise | ✔ | ✔ | | | Visuel complet | |
| Intégration orchestrateur et 11 agents | ✔ | ✔ | | ✔ | Vrai modèle | |
| Collaboration (10 agents) | ✔ | ✔ | | ✔ | Vrai modèle | |
| Browser Center (état réel, annotation agent) | ✔ | ✔ (E2E) | ✔ (vue réelle) | | Prise de main visuelle | |
| Skill `workeda-navigation` enrichi | ✔ | ✔ | | | | |
| Linux : non-root, FS lecture seule, sandbox, PID/RAM/CPU, aucun port, fermeture | ✔ | ✔ (44 contrôles dans le conteneur) | ✔ (Docker Desktop/WSL 2, pages fictives) | | Noyau du serveur cible | |
| Bloc IPv4/IPv6 privé, métadonnées, redirections, schémas dangereux sous Linux | ✔ | ✔ | ✔ (conteneur relié au témoin : le Bridge refuse) | | Pare-feu de sortie hors Chromium, rebinding DNS, WebSockets vers un témoin joignable | **Phase 14** |
| Mesures Windows 0/1/2 navigateurs, endurance | ✔ | ✔ | ✔ | | | |
| Mesures Linux (conteneur 1,5 cœur / 1,5 Gio) | ✔ | ✔ | ✔ | | | |
| Chargement MCP par la vraie CLI Claude Code (11 outils `browser_*`, un seul serveur) | ✔ (correctif `--safe-mode`) | ✔ (2 appels réels : échec révélateur, puis réussite) | ✔ (CLI 2.1.334, haiku, page fictive simple) | | Page piégée, collaboration, deux navigateurs avec un vrai modèle | Accord requis par appel |
| Runner Claude, jetons réels | ✔ | ✔ (2 appels : 0,0010 $ + 0,0023 $) | | | Échantillon d'un seul parcours ; RAM/jetons du runner non mesurés | Accord requis |
| Exécution Claude Code distante avec abonnement | | | | | ✔ | Décision requise |
