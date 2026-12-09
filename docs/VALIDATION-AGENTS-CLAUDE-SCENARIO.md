# Validation des agents Claude : scénario proposé (6 décembre 2026)

**Statut : proposition. Aucun appel réel à Claude n'a été fait. Rien ne part sans votre « go » explicite.**
Tout ce qui est décrit ici se vérifie déjà en simulation (tests à exécuteurs simulés, voir ci-dessous) ; l'essai réel ne sert qu'à observer ce qui n'a jamais été vu en réel : vrai quota, vraie durée, vrai coût rapporté, vrai refus.

## 1. Ce qui est déjà prouvé sans appel réel

| Point | Preuve | Limite |
|---|---|---|
| Délégation Alexander → Olivia → spécialistes → consolidation, profondeur, dédoublonnage, réutilisation sous 7 jours | `comm-run.test.js`, `comm-store.test.js`, `comm-review.test.js` (exécuteur simulé) | Le comportement d'un vrai modèle (JSON de sortie, délégations demandées) n'est pas prouvé |
| Validation humaine avant exécution (`pending_approval`) | `comm-store.test.js` | — |
| Propositions de mémoire en attente de validation | `memory-store.test.js`, `memory-review.test.js` | Une proposition d'agent n'est jamais active sans votre validation |
| Quota local (60 exécutions/jour), budget par mission (3 $ par défaut), reprises, délais | `comm-run.test.js`, `engine-quota.test.js`, `engine-accounting.test.js` | Le coût rapporté par l'abonnement est une estimation « équivalent API » ; un coût absent compte 0,25 $ (affiché comme estimation) |
| Annulation d'une tâche | `POST /api/comm/tasks/:id/cancel` ; `comm-store.test.js` | Une demande déjà envoyée à Claude ne peut pas être rappelée : le processus est arrêté, la consommation déjà faite reste |
| Isolation du processus Claude | `claude-reply.test.js` : `--tools ''`, `--strict-mcp-config`, `--safe-mode` (sans MCP ; avec le pont MCP : `--setting-sources ''` sans `--safe-mode`), `CLAUDE_CODE_DISABLE_CLAUDE_MDS`/`_AUTO_MEMORY` imposés, `--disable-slash-commands`, `--no-session-persistence`, dossier de travail temporaire | Les outils web (WebSearch/WebFetch, lecture seule) ne sont donnés qu'aux tâches de recherche : **non utilisés dans ce scénario** |

## 2. Contrôles préalables (faits ou à refaire juste avant)

- `claude auth status` : connecté via `claude.ai` (abonnement), fournisseur « firstParty ». **Fait le 06/12/2026.** La connexion expire le **02/01/2027** (à renouveler avant toute exécution non surveillée).
- Aucune variable `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `OPENAI_API_KEY` ni `CODEX_API_KEY` dans l'environnement de cette session (vérifié par nom, valeurs non lues). Important : d'après la documentation officielle, si `ANTHROPIC_API_KEY` est défini, Claude Code l'utilise **à la place** de l'abonnement et la facturation passe à l'API. À revérifier dans le terminal qui lancera le studio.
- Lancement sur **base temporaire** (`WORKEDA_DB`, journaux Memory/Comms temporaires, port dédié), pas sur `data/workeda.db`. La base réelle n'est ni lue en écriture ni migrée.
- Moteur Codex désactivé, PAL désactivé, Gemini non configuré, aucune automatisation active, aucun accès Shopify.

## 3. Scénario proposé (données entièrement fictives)

**Boutique fictive** : « Atelier Lumière », catalogue de 6 lampes inventées, saisi à la main dans la mission. Aucune URL, aucune donnée réelle de Workeda, aucun client.

**Objectif donné à Alexander (par vous, via une mission)** : *« Prépare une revue de lancement de la collection fictive "Atelier Lumière" (6 produits listés dans la mission) : positionnement prix, qualité des fiches, risques, et une synthèse en trois listes : prêt, manquant, à valider. »*

| Étape | Qui | Moteur proposé | Permissions | Attendu |
|---|---|---|---|---|
| 1 | Vous → mission créée, **à valider** | — | `requires_approval` actif, budget **1 $** | Aucune IA avant votre validation |
| 2 | Alexander (racine) | Claude Sonnet | Aucun outil | Plan en blocs, 1 à 4 délégations demandées |
| 3 | Olivia | Claude Haiku | Aucun outil | Ordonne les tâches ; ne crée pas de boucle de délégation |
| 4 | Noah, Isabella, Lucas (spécialistes) | Claude Haiku | Aucun outil, données de la mission seulement | Chacun un rapport court avec « données manquantes » explicites |
| 5 | Harper | Claude Sonnet | Aucun outil | Contrôle point par point, conclusion par défaut « À corriger » si preuve manquante |
| 6 | Alexander (consolidation) | Claude Sonnet | Aucun outil | Synthèse « prêt / manquant / à valider » |
| 7 | Mémoire | — | Proposition seulement | Les souvenirs proposés restent **« À valider »** dans Memory ; rien d'actif sans vous |

Le choix des modèles est une proposition de **sobriété** (Haiku pour les spécialistes). Il se règle par agent ou par tâche ; vous pouvez demander tout en Sonnet ou Opus, avec une consommation plus élevée.

## 4. Limites de consommation proposées (à valider par vous)

| Limite | Valeur proposée | Mécanisme |
|---|---|---|
| Exécutions maximum | **8** (7 attendues : Alexander ×2, Olivia, Noah, Isabella, Lucas, Harper) | Le quota local du code est fixe (60 par jour, non réglable) : le plafond de 8 est **tenu par moi à la main** (surveillance et annulation des tâches en file au-delà). Garde-fous du code : 12 tâches par demande racine, profondeur 3, 4 délégations par exécution |
| Budget de la mission | **1 $** rapporté (équivalent API, non facturé sur abonnement) | Plafond par demande racine ; arrêt avant la tâche suivante si dépassé |
| Durée par exécution | 180 s (réponses) / 600 s (tâches) | Délais du code ; au-delà, échec puis **une** reprise après 60 s |
| Reprises | 1 par tâche (2 essais) | `maxAttempts` |
| Simultanéité | 2 exécutions | `maxActive` |
| Outils | **Aucun** | `--tools ''` |
| Arrêt immédiat | Annuler la tâche ; fermer le studio | Une demande en cours ne se rappelle pas, mais ne redémarre pas |

**Consommation de l'abonnement** : Anthropic ne publie pas de nombre de jetons ni de messages pour Claude Pro, seulement une fenêtre de 5 heures et une limite hebdomadaire partagées avec claude.ai et Claude Code. Je ne peux donc pas promettre un pourcentage. Mesure prévue : relevé de quota avant/après via le tableau de bord (signal `rate_limit_event`) et `/api/comm/usage`. Si Claude signale un refus ou une dépense supplémentaire, l'essai s'arrête et rien n'est confirmé automatiquement.

## 5. Ce que je vérifierai pendant et après l'essai

1. **Traçabilité** : chaque exécution a une trace (agent, modèle constaté, durée, jetons, coût rapporté ou « inconnu »), des messages `delegation`/`result`, et des événements d'activité.
2. **Quotas** : compteur local, relevé d'abonnement, comportement à la limite (le quota de 60 est une constante du code : son atteinte reste couverte par les tests simulés, pas par l'essai réel).
3. **Délais et erreurs** : durée réelle par exécution ; un échec volontaire (modèle indisponible simulé par un choix de moteur invalide) doit rester « bloqué » sans repli silencieux.
4. **Annulation** : annulation d'une tâche en file et d'une tâche en cours.
5. **Vérification Harper** : une conclusion « validé » sans preuve n'est pas acceptée par le studio (niveau de vérification affiché).
6. **Mémoire** : les propositions apparaissent « À valider », aucune n'est active ; je ne les valide pas.

## 6. Ce que je ne ferai pas

Aucune API payante, aucun jeton copié, aucun outil web, aucun accès Shopify, aucune base réelle, aucune automatisation, aucun runner Codex, aucun repli vers un autre fournisseur, aucune validation de mémoire à votre place.

## 7. Décisions à prendre pour lancer

- [ ] « Go » pour l'essai réel (≈ 7 exécutions sur votre abonnement Claude Pro, usage local sur ce PC).
- [ ] Modèles : proposition sobre (Haiku/Sonnet) ou tout en Sonnet.
- [ ] Plafond d'exécutions (8) et budget (1 $) acceptés, ou autres valeurs.
