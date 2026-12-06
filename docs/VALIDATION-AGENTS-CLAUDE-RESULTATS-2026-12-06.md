# Essai réel Claude : résultats (6 décembre 2026)

**Verdict : le scénario complet (Alexander → Olivia, Isabella, Lucas, Noah → Alexander → Harper) est validé au second essai (§7). Le premier essai (§1 à §6) avait échoué par ma faute de montage : les données fictives n'arrivaient pas aux agents.**
Autorisations reçues : « Oui, lancer » (≈ 7 exécutions, abonnement Pro, base temporaire, aucun outil), puis « Oui, relancer » (second essai corrigé). Total : 12 exécutions réelles (5 + 7), 0,31 $ équivalent API, sur les 13 admises.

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

## 7. Second essai corrigé (autorisé : « Oui, relancer »)

**Montage corrigé** : copie fraîche de la base, serveur lancé sans les variables `CLAUDE_*`/`ANTHROPIC_*` de la session, mêmes moteurs, `withCatalog:false` (**aucune donnée réelle de Workeda** dans les requêtes), les six fiches fictives placées dans l'objectif de la mission et dans la consigne racine, avec l'ordre de recopier les chiffres dans chaque délégation. Aucun outil, aucun web, budget 1 $, plafond de 8 exécutions tenu à la main (7 utilisées).

| # | Agent | Moteur constaté | Durée | Coût rapporté | Résultat |
|---|---|---|---|---|---|
| 1 | Alexander (plan) | Sonnet | 28 s | 0,0599 $ | 4 délégations en attente de validation + 1 consolidation différée |
| 2 | Noah | Haiku | 13 s | — | Écarts en € et % pour 5 lampes ; Foehn « donnée manquante » |
| 3 | Lucas | Haiku | 18 s | — | Grille des 6 fiches, priorités hautes : Dune (affirmation non prouvée) et Foehn (fiche vide) |
| 4 | Isabella | Haiku | 29 s | — | Marges et taux avec formules visibles ; Cendre « inconnue » (coût non communiqué), rien d'estimé |
| 5 | Olivia | Haiku | 19 s | — | Ordre, blocages (Cendre, Foehn), questions d'arbitrage pour Alexander |
| 6 | Alexander (consolidation) | Sonnet | 22 s | inclus | Synthèse prêt / manquant / à valider, niveau « dérivé » : les quatre résultats sources sont vérifiés |
| 7 | Harper (créé par moi, sur la synthèse) | Sonnet | 34 s | 0,0723 $ | Contrôle point par point avec recalcul |

Total : 7 exécutions (Sonnet 3, Haiku 4), **0,2332 $** équivalent API (Sonnet 0,2217 $, Haiku 0,0116 $), jetons de sortie 30 463. Les plafonds (profondeur 3, 4 délégations par exécution, 12 tâches par racine, budget 1 $) n'ont pas été approchés.

**Exactitude, vérifiée par moi** : je n'ai pas fait confiance aux « Conforme » des agents. J'ai refait à la main les marges d'Isabella (Aube 21,84 € / 52,51 %, Dune 10,79 € / 32,46 %, Écume 54,42 € / 54,87 %, Foehn 29,22 €) : exactes. Les écarts concurrents de Noah et d'Isabella concordent, comme Alexander l'a relu.

**Ce que Harper a trouvé, et que j'ai confirmé** : le taux de marge de la Foehn est 47,38 % (29,2207 / 61,6667 = 0,47385), alors que la synthèse indique 47,39 % ; erreur d'arrondi d'un centième de point, signalée « À corriger » par Harper. Il a aussi relevé qu'aucune date de relevé ni source par concurrent n'existe dans les données (la mention « relevé du 2026-12-06 » est une affirmation non étayée), que « la marge la plus faible » ne vaut que sur les 5 lampes calculables, et qu'il ne pouvait pas vérifier le retour de Lucas sans l'avoir. Il a séparé « vérifié par recalcul » de « non vérifié ».

**Autres constats**
- **Aucune invention** de donnée sur les 7 exécutions ; les valeurs absentes restent « inconnues ».
- **Délégation limitée par construction** : les sous-agents ne voient que le texte de la délégation d'Alexander. Lucas n'a pas reçu les prix et l'a écrit (« prix de chaque lampe : donnée manquante ») ; Alexander l'a noté sans le compter comme erreur. C'est le comportement voulu (moindre exposition), à connaître pour rédiger les consignes.
- **Sortie de Noah mal formée** : il a renvoyé du JSON avec une séquence d'échappement invalide (`\N`), donc le résultat est stocké sous forme de texte JSON brut, lisible mais mal mis en forme ; Alexander l'a signalé. Défaut mineur de robustesse de l'analyse des réponses, non corrigé.
- **Niveau de vérification « run »** : les résultats sont marqués « vérifiés » au sens « exécution réelle, aucun fait externe attendu », ce qui n'est pas une garantie d'exactitude (celle de Harper, ici, est venue du recalcul). L'affichage « vérifié » ne doit pas être lu comme « juste ».
- **Harper n'a pas été délégué par Alexander** (limite de 4 délégations par exécution, et ses livrables n'existent qu'après les autres) : je l'ai lancé comme tâche du propriétaire, avec la synthèse collée dans la consigne (tronquée à 3 900 caractères : la fin de « à valider » n'a pas été relue par lui).
- **Mémoire** : aucune proposition (tables Memory vides) ; rien « à valider », rien d'actif. La clôture de mission, qui déclenche les propositions, n'a pas été testée.
- **Journalisation** : la copie de la base, les journaux Comms/Memory et le serveur sont dans le dossier temporaire de la session (`…\scratchpad\essai2\`), hors du dépôt. Base réelle inchangée (`aa32a692…`).

**Toujours non mesuré** : la consommation de l'abonnement Claude (fenêtre de 5 heures, limite hebdomadaire) n'a pas été relevée dans le tableau de bord ; aucune alerte de refus, de limite atteinte ou de dépense supplémentaire n'est apparue, mais ce n'est pas une mesure. Annulation d'une exécution en cours, comportement à la limite de quota, reprise après échec réel : couverts par les tests simulés, pas par cet essai.

## 8. Corrections apportées après l'essai (autorisées : « Les corriger »)

Tests écrits d'abord (`test/trial-findings.test.js`, 5 tests, 3 en échec avant correction), puis suite complète : **659 / 659**.

| Constat | Correction | Fichiers |
|---|---|---|
| Le champ « Contexte » d'une mission n'atteignait pas les agents | Transmis, **borné à 2 000 caractères et cadré comme donnée non fiable**, **seulement pour une demande du propriétaire** ; une sous-mission déléguée par un agent ne le reçoit toujours pas (choix de prudence : elle ne voit que la consigne de son collègue). Le formulaire de mission l'explique désormais | `src/comm-core.js` (`taskPrompt`), `public/missions.js` |
| JSON de Noah invalide (`\N`) stocké en texte brut | Réparation limitée aux chaînes JSON : barre oblique inverse suivie d'un caractère non valide conservée, saut de ligne ou tabulation bruts échappés. Un texte toujours invalide reste du texte libre. Vérifié sur la vraie réponse de Noah de l'essai : analysée comme réponse structurée | `src/comm-core.js` (`repairJsonStrings`) |
| « Vérifié » lu comme « exact » | Le niveau « run » s'affiche **« Exécution terminée »** (plus « Vérifié ») avec la mention que l'exactitude n'est pas garantie ; les listes de tâches disent « résultat enregistré » ; l'aide des Comms explique la nuance. Le modèle de données (`verified`) est inchangé : aucune migration | `public/comm-view.js`, `public/comm-ui.js` |

Limites : le contexte transmis change le texte envoyé à Claude pour les prochaines demandes du propriétaire ; il n'a pas été rejoué avec un vrai appel Claude (aucune nouvelle exécution réelle n'a été lancée). La réparation JSON ne couvre que ces deux cas.

**Décisions restantes** : aucune pour ces trois points (traités au §8).
