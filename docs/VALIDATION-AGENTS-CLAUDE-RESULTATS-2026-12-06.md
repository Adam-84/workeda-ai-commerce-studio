# Essai réel Claude : résultats (6 décembre 2026)

**Verdict : essai partiel, arrêté volontairement après 5 exécutions sur 8 autorisées. Le circuit de délégation fonctionne ; le scénario prévu n'a pas été validé parce que mon montage n'a pas transmis les données fictives aux agents.**
Autorisation reçue : « Oui, lancer » (≈ 7 exécutions, abonnement Pro, base temporaire, aucun outil). Rien n'a été relancé après les constats ci-dessous.

## 1. Conditions réelles de l'essai

| Point | Constat |
|---|---|
| Base | **Copie** de `data/workeda.db` dans le dossier temporaire de la session ; journaux Memory/Comms temporaires ; port 4400. Empreinte de la base réelle identique avant et après (`aa32a692…`) |
| Authentification | `claude auth status` : connecté, méthode **claude.ai** (abonnement). Aucune clé `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `OPENAI_API_KEY`, `CODEX_API_KEY`. Seule variable `ANTHROPIC_*` : `ANTHROPIC_BASE_URL` = `https://api.anthropic.com` (posée par l'application, adresse officielle) |
| Environnement du serveur | Lancé **sans** les variables `CLAUDE_*` et `ANTHROPIC_*` héritées de la session |
| Outils | Aucun (`--tools ''`), `allowWeb:false` sur toutes les tâches, aucune intégration |
| Moteurs | Alexander et Harper : Sonnet ; Olivia, Noah, Isabella, Lucas : Haiku (vérifiés via `/api/engines`) |
| Budget | 1 $ sur la demande racine ; plafond de 8 exécutions tenu à la main |

## 2. Ce qui s'est passé

| # | Agent | Moteur constaté | Durée | Coût rapporté (équivalent API, non facturé) | Résultat |
|---|---|---|---|---|---|
| 1 | Alexander (racine) | Sonnet | 24 s | 0,0752 $ | Terminé, **4 délégations** (Olivia, Isabella, Lucas, Noah) créées en attente de validation + une tâche de consolidation en attente de ces résultats |
| 2 | Isabella | Haiku | 16 s | inclus dans le total | Terminé : aucun calcul, car aucune donnée reçue ; formules affichées ; tout « donnée manquante » |
| 3 | Olivia | Haiku | — | — | **Bloqué** : demande les 6 produits, coûts, prix concurrents |
| 4 | Lucas | Haiku | — | — | **Bloqué** : ne trouve aucun produit « Atelier Lumière » dans le catalogue réel |
| 5 | Noah | Haiku | — | — | **Bloqué** : aucun prix concurrent fourni |

Total du jour : 5 exécutions (Sonnet 1, Haiku 4), coût rapporté **0,0752 $** équivalent API (Sonnet 0,0638 $, Haiku 0,0115 $). Quota local : 55 restantes sur 60. Jetons d'entrée rapportés : 10 (le reste est vraisemblablement servi par le cache), jetons de sortie : 13 883.
Non exécutés : Harper (contrôle) et la consolidation d'Alexander (tâche en état « bloqué » car ses dépendances le sont ; elle ne repart pas seule).

## 3. Ce qui est démontré

- **Aucune donnée inventée** : face aux données absentes, les quatre agents ont répondu « inconnu » ou « donnée manquante » et ont refusé d'assimiler les lampes réelles du catalogue à la collection fictive. C'est le comportement voulu.
- **Délégation encadrée** : Alexander a proposé 4 sous-tâches ; elles sont restées en attente d'approbation jusqu'à ma validation explicite (approbation faite par mes soins, en vertu de votre autorisation). Aucun appel avant.
- **Moteurs respectés** : le modèle enregistré par tâche correspond au choix par agent (sonnet/haiku) ; chaque exécution a une durée et un coût rapportés.
- **Blocage propre** : une tâche sans données passe en « bloqué » avec une explication lisible, la consolidation dépendante attend au lieu de produire une synthèse vide.
- Aucune proposition de souvenir n'a été générée (la mission n'a pas été clôturée) ; rien n'est en attente dans Memory.

## 4. Ce qui a mal tourné (mon montage, et deux constats sur le produit)

1. **Mes données fictives sont restées dans le champ « contexte » de la mission, qui n'est jamais transmis aux agents.** `taskPrompt` (`src/comm-core.js:215`) n'inclut que le titre et l'objectif de la mission (2 000 caractères maximum) pour une demande du propriétaire, et rien de la mission pour une sous-tâche déléguée par un agent. Les sous-agents ne voient que le texte de la délégation rédigé par Alexander, lequel n'avait pas non plus les données. C'est une erreur de montage de ma part ; c'est aussi un **constat produit** : le champ « Contexte » d'une mission ne nourrit pas les agents, et l'interface ne le dit pas.
2. **J'ai demandé `withCatalog:true`, qui se propage aux sous-tâches. Le relevé réel du catalogue de workeda.com du 6 décembre (38 produits, 13 collections), enregistré dans la copie de la base, a donc été inclus dans les requêtes envoyées à Claude** (via votre abonnement, aucun outil, rien d'écrit nulle part). Ce n'est pas un accès Shopify nouveau (relevé existant, lecture seule), mais cela contredit la promesse du scénario « aucune donnée réelle de Workeda ». Je l'ai vu dans les réponses de Lucas et d'Alexander, pas avant. À ne pas reproduire : prochain essai avec `withCatalog:false`.
3. Le plafond de 8 exécutions n'est pas une protection du code (limite fixe de 60/jour) : il n'a tenu que parce que j'ai surveillé et arrêté.

## 5. Non mesuré

- Consommation de l'abonnement (fenêtre de 5 heures, limite hebdomadaire) : **pas relevée** avant/après depuis le tableau de bord ; aucune alerte de refus ni de dépense supplémentaire n'a été observée dans les réponses, mais ce n'est pas une mesure.
- Annulation d'une exécution en cours, comportement à la limite de quota, niveau de vérification de Harper, consolidation finale, propositions de souvenirs.
- Le coût rapporté est un équivalent API fourni par Claude Code ; il ne dit rien du quota d'abonnement.

## 6. Correction proposée pour un second essai (non lancé, à votre décision)

- Mettre les six fiches dans l'**objectif** de la mission (≤ 2 000 caractères) **et** dans le texte de la délégation racine, avec `withCatalog:false`, pour que chaque agent reçoive des données fictives complètes.
- Garder les mêmes moteurs, le budget de 1 $, aucun outil, et un plafond de **8 exécutions** (Alexander ×2, Olivia, Noah, Isabella, Lucas, Harper, + 1 de marge), soit 8 exécutions de plus aujourd'hui (13 au total depuis le début de l'essai).
- Optionnel : proposer de faire afficher dans l'interface que le champ « Contexte » n'est pas transmis aux agents, ou de le transmettre : à décider avec vous, aucun code n'a été modifié.

Fichiers de l'essai : dossier temporaire de la session (`…\scratchpad\essai\`), hors du dépôt ; serveur d'essai arrêté (processus du port 4400 uniquement).
