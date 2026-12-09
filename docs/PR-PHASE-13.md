# feat: Browser System Archipel (Phase 13) + formation métier des agents (Phase 12)

> **Statut : pull request n° 25 ouverte en **brouillon** (branche `feat/browser-engine`), **jamais fusionnée dans `main`**. Revue indépendante terminée : `docs/REVUE-PR-25.md` (verdict **GO**, sous réserve de la validation du propriétaire). La description de la PR et ce document sont tenus alignés ; en cas de doute, la revue et la description de la PR font foi. Commandes de retour arrière : `docs/PREPARATION-GITHUB.md`.

## Résumé
Cette branche ajoute un navigateur d'agents **sandboxé, sur pages fictives uniquement**, pilotable par les 11 agents via un pont MCP, avec centres de contrôle pour le propriétaire (Browser, Account, Memory, Comms, Automation, Integration), et intègre la Phase 12 (référentiel Workeda, formation métier, consignes des agents).

Rien ne contacte un site réel : le navigateur sert des pages fictives depuis le moteur (`https://archipel.test/simulation/…`), sans DNS ni réseau. La navigation publique est l'objet de la Phase 14 (plan : `docs/PHASE-14-PLAN.md`).

## Contenu
**Phase 13 — Browser System** (commit `6c7a8f3`, 119 fichiers)
- Moteur Playwright/Chromium (`src/browser-engine.js`) : modes `isolated` (**défaut**), `pooled`, `hybrid` (**expérimental, jamais le défaut**) ; **2 sessions simultanées au plus** (plafond fixé par le code, non relevable par l'API ni l'interface) ; plafonds de mémoire, d'onglets, de budget ; file d'attente prioritaire.
- Pont MCP (`src/browser-bridge*.js`, `tools/browser-mcp-server.mjs`) : 11 outils `browser_*`, autorisation par exécution, observation filtrée contre l'injection, secrets rédigés.
- Live View propriétaire (prise de contrôle manuelle), comptes fictifs et espace de stockage privé, parcours e-commerce, skill `workeda-navigation` (préchargé par 10 fiches sur 11 ; **le runner d'Archipel n'injecte aucun skill** : les skills ne servent qu'aux sous-agents natifs de Claude Code, et le droit au navigateur vient des parcours autorisés par le moteur), centres de contrôle (`public/`).
- Bacs à sable (`deploy/` : Dockerfile, compose, profil seccomp), bancs et essais (`tools/`).
- Correctifs de sécurité de 13.8 bis et de la revue de la PR : environnement du runner Claude assaini (liste blanche resserrée), isolation de la CLI (`--safe-mode --setting-sources ""` sans MCP ; **avec le pont MCP, sans `--safe-mode`** : `--setting-sources "" --strict-mcp-config --tools ""` + `--allowedTools` limité aux 11 outils `browser_*`), coupure des `CLAUDE.md` et de la mémoire automatique de Claude Code par variables d'environnement imposées, dossier de travail vide, format des souvenirs décrit aux agents, propositions écartées signalées, marquage « simulation » des souvenirs fictifs, droit au navigateur décidé par le moteur (`mayBrowse`).
- **Arrêt d'urgence global des agents IA (F6)** : `src/process-control.js`, `emergencyStop()` / `resume()` dans `src/comm-run.js`, routes `/api/comm/emergency-*`. Bloque tout nouveau lancement, annule la file, interrompt les exécutions (arrêt progressif puis forcé, borné, limité à l'arbre de processus de l'exécution Archipel), ferme le pont navigateur, écarte tout résultat tardif (Comms, Memory, délégations), signale processus résiduels et échecs, **reprise manuelle du propriétaire** uniquement. Preuves : `test/emergency-stop.test.js` (14 tests, Windows et Linux). Limites : `docs/REVUE-PR-25.md`, section 5 bis.
- **CI** (`.github/workflows/ci.yml`) : tests Node.js, Chromium réel, contrôles Docker statiques, leurre `claude` anti-appel de modèle ; plancher de 813 tests.

**Phase 12 — formation métier** (commit `7057a0e`, 20 fichiers) : contexte Workeda injecté aux agents, référentiel, onboarding, fiches des 11 agents. Les connecteurs `shopify-admin` (Lucas) et `codex-cli` (Ryan) sont retirés.

**Fusion** (commit `c4ed6ce`) : 3 conflits résolus à la main (Lucas, Ryan, `src/comm-run.js`).

**Suites** (13.8 ter) : garde des consignes privées du propriétaire précisée et testée ; instrumentation du test Chromium intermittent ; plan de la Phase 14.

## Garanties à relire en priorité
1. **Une exécution qui lit le web ou le navigateur ne reçoit pas** les consignes permanentes privées du propriétaire, ni la mémoire, ni le catalogue, ni les intégrations ; elle reçoit l'objectif de la mission, le contexte, la demande, la fiche et ses permissions techniques (`src/comm-run.js`, `src/claude-reply.js`, `test/owner-instructions-guard.test.js`).
2. Aucun souvenir n'est actif sans validation du propriétaire ; un agent ne peut pas proposer de règle ; les secrets sont refusés.
3. Mode `isolated` par défaut ; `hybrid` jamais activé par défaut ; 2 navigateurs au plus.
4. Aucun appel à un modèle n'est fait par la suite de tests ni par la CI (faux runners, leurre `claude`).
5. **Arrêt d'urgence** : après `POST /api/comm/emergency-stop`, plus rien ne démarre ni ne s'enregistre jusqu'à `POST /api/comm/emergency-resume` avec `{ "confirm": true }` (l'arrêt survit à un redémarrage du Studio).

## Tests
**813/813** sous Windows avec Chrome (`ARCHIPEL_BROWSER_CHANNEL=chrome ARCHIPEL_BROWSER_E2E=1 npm test`) ; sans Chrome, les tests de bout en bout sont ignorés (`skip`), jamais simulés. **GitHub Actions, Linux** : 813 tests, 782 réussis, 31 ignorés (29 Chromium + 2 Windows), 0 échec ; Chromium réel 55/55 ; Docker statique 3/3. Détail : `docs/REVUE-PR-25.md`, section 3.

## Problèmes connus (non masqués)
Voir `docs/REVUE-PR-25.md` (sections 1 bis et 5 à 5 bis) et `docs/PREPARATION-GITHUB.md` section 4 : croissance du tas Node non diagnostiquée, mesures faites sous Windows seulement, CPU 2 vCPU non démontré, outils web natifs de la CLI non couverts par un filtrage réseau, défauts F7 à F9 ouverts (gravité basse ou info), numéros de processus des exécutions gardés en mémoire seulement (orphelins possibles après un plantage du Studio). Le test Chromium intermittent est **résolu** (13.8 ter).

## Retour arrière
`git revert -m 1 <commit de fusion dans main>` ; procédure complète dans `docs/PREPARATION-GITHUB.md` section 5.

## Coûts des essais réels (équivalent API, modèle haiku)
A 0,0027 $ · B 0,0045 $ · C 0,0165 $ · D 0,0046 + 0,0061 + 0,0068 $ (3 tentatives). Total des essais retenus < 0,04 $.
