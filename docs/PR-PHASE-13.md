# feat: Browser System Archipel (Phase 13) + formation métier des agents (Phase 12)

> **Statut : brouillon préparé, NON publié.** Aucun push, aucune pull request, aucune fusion dans `main`. Voir `docs/PREPARATION-GITHUB.md` pour les commandes exactes.

## Résumé
Cette branche ajoute un navigateur d'agents **sandboxé, sur pages fictives uniquement**, pilotable par les 11 agents via un pont MCP, avec centres de contrôle pour le propriétaire (Browser, Account, Memory, Comms, Automation, Integration), et intègre la Phase 12 (référentiel Workeda, formation métier, consignes des agents).

Rien ne contacte un site réel : le navigateur sert des pages fictives depuis le moteur (`https://archipel.test/simulation/…`), sans DNS ni réseau. La navigation publique est l'objet de la Phase 14 (plan : `docs/PHASE-14-PLAN.md`).

## Contenu
**Phase 13 — Browser System** (commit `6c7a8f3`, 119 fichiers)
- Moteur Playwright/Chromium (`src/browser-engine.js`) : modes `isolated` (**défaut**), `pooled`, `hybrid` (**expérimental, jamais le défaut**) ; **2 sessions simultanées au plus** (plafond fixé par le code, non relevable par l'API ni l'interface) ; plafonds de mémoire, d'onglets, de budget ; file d'attente prioritaire.
- Pont MCP (`src/browser-bridge*.js`, `tools/browser-mcp-server.mjs`) : 11 outils `browser_*`, autorisation par exécution, observation filtrée contre l'injection, secrets rédigés.
- Live View propriétaire (prise de contrôle manuelle), comptes fictifs et espace de stockage privé, parcours e-commerce, skill `workeda-navigation` (préchargé par 10 fiches sur 11 ; **le runner d'Archipel n'injecte aucun skill** : les skills ne servent qu'aux sous-agents natifs de Claude Code, et le droit au navigateur vient des parcours autorisés par le moteur), centres de contrôle (`public/`).
- Bacs à sable (`deploy/` : Dockerfile, compose, profil seccomp), bancs et essais (`tools/`).
- Correctifs de sécurité de 13.8 bis : environnement du runner Claude assaini (liste blanche), isolation de la CLI (`--safe-mode --setting-sources ""` sans MCP ; **avec le pont MCP, sans `--safe-mode`** : `--setting-sources "" --strict-mcp-config --tools ""` + `--allowedTools` limité aux 11 outils `browser_*`), coupure des `CLAUDE.md` et de la mémoire automatique de Claude Code par variables d'environnement, dossier de travail vide, format des souvenirs décrit aux agents, propositions écartées signalées, marquage « simulation » des souvenirs fictifs.

**Phase 12 — formation métier** (commit `7057a0e`, 20 fichiers) : contexte Workeda injecté aux agents, référentiel, onboarding, fiches des 11 agents. Les connecteurs `shopify-admin` (Lucas) et `codex-cli` (Ryan) sont retirés.

**Fusion** (commit `c4ed6ce`) : 3 conflits résolus à la main (Lucas, Ryan, `src/comm-run.js`).

**Suites** (13.8 ter) : garde des consignes privées du propriétaire précisée et testée ; instrumentation du test Chromium intermittent ; plan de la Phase 14.

## Garanties à relire en priorité
1. **Une exécution qui lit le web ou le navigateur ne reçoit pas** les consignes permanentes privées du propriétaire, ni la mémoire, ni le catalogue, ni les intégrations ; elle reçoit l'objectif de la mission, le contexte, la demande, la fiche et ses permissions techniques (`src/comm-run.js`, `src/claude-reply.js`, `test/owner-instructions-guard.test.js`).
2. Aucun souvenir n'est actif sans validation du propriétaire ; un agent ne peut pas proposer de règle ; les secrets sont refusés.
3. Mode `isolated` par défaut ; `hybrid` jamais activé par défaut ; 2 navigateurs au plus.
4. Aucun appel à un modèle n'est fait par la suite de tests (faux runners).

## Tests
Voir `docs/PREPARATION-GITHUB.md` (résultats à jour au moment de la préparation).
`ARCHIPEL_BROWSER_CHANNEL=chrome ARCHIPEL_BROWSER_E2E=1 npm test` ; sans Chrome, les tests de bout en bout sont ignorés (`skip`), jamais simulés.

## Problèmes connus (non masqués)
Voir la liste complète dans `docs/PREPARATION-GITHUB.md` section 4 : test Chromium intermittent (cause établie, voir rapport 13.8 ter), croissance du tas Node non diagnostiquée, mesures faites sous Windows seulement, CPU 2 vCPU non démontré, outils web natifs de la CLI non couverts par un filtrage réseau.

## Retour arrière
`git revert -m 1 <commit de fusion dans main>` ; procédure complète dans `docs/PREPARATION-GITHUB.md` section 5.

## Coûts des essais réels (équivalent API, modèle haiku)
A 0,0027 $ · B 0,0045 $ · C 0,0165 $ · D 0,0046 + 0,0061 + 0,0068 $ (3 tentatives). Total des essais retenus < 0,04 $.
