# Phase 14.0 — P1 : registre durable des processus et récupération après un plantage du Studio

Rapport du 9 décembre 2026. Branche `phase-14/navigation-reelle` (depuis `main` = `640cebd`). **Rien n'est poussé, rien n'est fusionné.** Aucun appel à un modèle, aucun accès Internet par un agent, aucun achat, aucun déploiement, aucune modification Shopify. PAL MCP et le runner autonome Codex restent désactivés. `isolated` reste le mode par défaut, deux navigateurs simultanés au plus, `hybrid` désactivé, pages fictives seulement.

## 1. Statut du prérequis P1

| Critère (plan, section 9) | Statut |
| --- | --- |
| Enregistrer, pour chaque exécution, le numéro et l'heure de départ du processus | **Fait** (registre durable, voir 2) |
| Au démarrage, ne terminer que les processus dont l'heure de départ correspond encore | **Fait et prouvé** (numéro réutilisé, voisin, faux Studio tué brutalement) |
| Jamais une session personnelle (Claude Code, Codex, VS Code, navigateurs personnels) | **Fait et prouvé** (processus aux noms identiques non enregistrés : intacts) |
| Signaler tout échec | **Fait** : « résiduel » (arrêt d'urgence posé), « non identifié » (jamais terminé), erreurs listées |
| Windows | **Prouvé** (suite complète 838/838 avec Chrome ; vrais processus et vrai Chromium) |
| Linux | **Prouvé par la CI Linux** (lancement manuel sur la branche, https://github.com/Adam-84/workeda-ai-commerce-studio/actions/runs/48314799096) : les 25 tests P1 réussis, y compris faux Studio tué brutalement et Chromium réel |

**Verdict P1 : satisfait sous Windows et sous Linux (CI).** La Phase 14.1 ne doit pas démarrer avant votre validation (section 11).

## 2. Architecture retenue

```
 exécution Claude ──spawn──▶ runClaude ──onProcess(pid, cwd)──▶ orchestrateur ──register()──▶ ┐
 Chromium (moteur) ──observe()──▶ processObserver.opened(pid) ─────────────────attach()────▶ ├─▶ registre : data/process-registry/<id>.json
                                                                                              ┘       (écriture atomique, somme de contrôle)
 relevé périodique (10 s) : descendants de chaque racine vérifiée ───────────────────────────▶ mise à jour
 fin normale : finish() ── tous les processus morts ? ── oui : entrée supprimée ── non : état « residual » conservé

 démarrage du Studio ─▶ orchestrateur.start()
      1. comm.recover({ autoResume:false })   ─ exécutions « en cours » closes, tâches → « échouée » (reprise manuelle)
      2. registre.recover()                   ─ orphelins arrêtés si identité PROUVÉE ; dossiers temporaires supprimés
      3. orphelin survivant ? ─ oui ─▶ arrêt d'urgence (durable) ; reprise = confirmation du propriétaire
      4. pompe bloquée pendant 1-2-3 ; puis reprise normale (sauf arrêt d'urgence)
```

### 2.1 Contenu d'une entrée (aucun secret)
`v`, `id`, `kind` (`task`, `reply`, `chromium`), `runId`, `taskId`, `agentId`, `missionId`, `mode` (isolé/mutualisé pour Chromium), `state` (`running`/`residual`), `boot` (identifiant de démarrage de la machine, Linux), `studio {pid, start}` (le Studio qui a lancé le processus), `spawnedAt`, `updatedAt`, `root {pid, start, name}`, `descendants [{pid, start, name}]` (serveur MCP, rendus Chromium…), `dirs` (dossiers temporaires `archipel-run-*` / `archipel-mcp-*` à supprimer), `checksum` (SHA-256).
**Jamais écrits** : jeton, cookie, variables d'environnement, ligne de commande, prompt, résultats. Le registre ne recopie que ces champs : un test y passe des « canaris » (jeton, cookie, prompt, environnement) construits à l'exécution et vérifie leur absence du fichier.

### 2.2 Preuve de propriété
Un processus est « à Archipel » si et seulement si, au démarrage suivant, **numéro, heure réelle de départ et nom du programme** correspondent à ce qu'Archipel a relevé au lancement. L'heure de départ vient de l'`starttime` de `/proc/<pid>/stat` (Linux, plus l'identifiant de démarrage de la machine), du `CreationDate` de `Win32_Process` (Windows, en FileTime) ou de `ps lstart` (autres Unix). Deux processus qui portent successivement le même numéro ont deux heures de départ différentes : le numéro seul n'est **jamais** une preuve.

Décision par processus : `gone` (absent), `owned` (identité prouvée → arrêté), `pid_reused` (vivant mais autre heure/nom → **intact**, entrée retirée), `unverifiable` (heure jamais relevée, table illisible, Studio d'origine peut-être encore en marche → **intact**, signalé « non identifié », entrée conservée), `protected` (Studio lui-même, son parent, numéro ≤ 4 → **jamais signalé**).
Sont aussi **intacts** : tout processus d'un Studio d'origine encore vivant (autre instance), tout enregistrement d'avant un redémarrage de la machine, et tout fichier du registre illisible (aucun processus n'en est déduit).
Les descendants **actuels** d'un processus dont la propriété est démontrée lui appartiennent aussi (processus apparu après le dernier relevé) ; un processus plus ancien que son « parent » n'en est pas un (numéro de parent réutilisé, comportement de Windows).

### 2.3 Arrêt des orphelins
Progressif (SIGTERM ; `taskkill` sans `/F`), attente bornée (3 s), puis **identité relue** et arrêt forcé (SIGKILL ; `taskkill /F`) seulement pour ceux qui ont toujours la même identité, attente bornée (5 s). Sous Windows, chaque processus de la liste vérifiée est visé **individuellement, sans `/T`** (les liens de parenté de Windows ne sont pas mis à jour et un numéro réutilisé pourrait désigner des enfants étrangers). Les survivants sont « résiduels » : l'entrée est conservée (état `residual`), le Studio passe en **arrêt d'urgence durable**, et la reprise exige la confirmation du propriétaire, plus une reconnaissance explicite des processus restants.

### 2.4 Missions
Avec un registre configuré (production), **aucune mission interrompue n'est remise en file d'elle-même** : l'exécution est close « en erreur », la tâche passe à « échouée » avec la mention « reprise manuelle du propriétaire », et seul « Relancer » la remet en file. Les tâches d'automatisation dont le bail courait encore voient leur autorisation **révoquée** (décision humaine requise). Sans registre (tests unitaires historiques), l'ancien comportement est inchangé.

### 2.5 Jetons et autorisations
Les jetons du pont MCP ne vivent qu'en mémoire du pont : un nouveau Studio n'en reconnaît **aucun** ancien (testé, réponse 401). Leur copie sur disque (`mcp.json` dans `archipel-mcp-*`, créé en mode 0600) est supprimée par la récupération.

### 2.6 Interface
Comms Center, onglet **Activité**, section « Sécurité des exécutions » : état de l'arrêt d'urgence (avec bouton d'arrêt et de reprise à double confirmation), exécutions récupérées, processus orphelins arrêtés, processus non identifiés (laissés intacts), processus encore vivants, ressources libérées, fichiers de registre corrompus, erreurs de récupération et d'écriture. Les numéros et noms de processus ne sont servis que par `GET /api/comm/emergency-status` (propriétaire, hôte local, refus sous un autre nom d'hôte) ; aucun chemin du disque n'est exposé ; rien n'est ajouté aux routes des spectateurs du Browser Center.

## 3. Mécanismes étudiés

| Mécanisme | Windows | Linux | Décision |
| --- | --- | --- | --- |
| Groupes de processus | Inexistants au sens Unix | `setpgid` : un signal au groupe viserait tout le groupe, hors périmètre prouvé | **Écartés** : élargiraient la portée d'un signal |
| Job Objects | Seul mécanisme natif qui contient un arbre. **Aucune API Node** : un module natif serait nécessaire | — | **Écartés** (module natif). Constat utile : libuv place déjà les enfants **non détachés** dans un Job « kill on close » → sous Windows ils **meurent avec le Studio** ; seuls les processus détachés survivent. Le test d'orphelin réel les détache pour cette raison |
| cgroups | — | Contiennent un arbre et le tuent d'un coup, mais exigent des droits (systemd, v2 délégué) absents d'un Docker non privilégié | **Écartés** pour la production actuelle ; à réexaminer en P4 |
| Namespace PID du conteneur | — | Dans le conteneur de production, la mort du PID 1 tue tous les processus : un plantage ne laisse **pas** d'orphelin | **À qualifier en P4** ; le registre reste utile hors conteneur (poste de développement, exécution directe) et pour les dossiers temporaires |
| Identité (numéro + heure de départ + nom) + relevé des descendants | Oui | Oui | **Retenu** |

## 4. Fichiers

| Fichier | Nature |
| --- | --- |
| `src/process-registry.js` | **Nouveau** : registre, identité, relevé, `finish`, `recover` |
| `src/process-control.js` | `processTable` (Windows, Linux, autres Unix), `descendantsIn`, `signalPid` (sans `/T`), `protectedPid` exporté |
| `src/comm-run.js` | suivi des exécutions (`trackPid`), `finish`, récupération au démarrage, arrêt d'urgence en cas de survivant, état exposé |
| `src/claude-reply.js` | `onProcess(pid, { cwd })` : le dossier de travail temporaire est communiqué au registre |
| `src/studio-comm.js` | `recover({ autoResume, force })` : pas de remise en file automatique, révocation des baux |
| `src/browser-engine.js` | `processObserver` : le processus principal de Chromium est enregistré (meilleur effort, ne bloque jamais le navigateur) |
| `src/app.js`, `src/server.js` | câblage du registre (`data/process-registry/`, ignoré par git) |
| `public/comm-view.js`, `public/comm-ui.js` | section « Sécurité des exécutions » |
| `test/process-recovery.test.js` (24), `test/process-recovery-e2e.test.js` (1) | **Nouveaux** |
| `.github/workflows/ci.yml` | plancher 838 tests ; E2E 56 (10 fichiers) ; ignorés attendus sous Linux 32 |
| `docs/PHASE-14-PLAN.md`, `docs/RAPPORT-PHASE-14-0.md` | documentation |

## 5. Mécanismes de récupération, cas par cas

| Situation | Comportement | Preuve (test) |
| --- | --- | --- |
| Studio tué brutalement, `claude` + serveur MCP + petit-enfant vivants | tous arrêtés, dossier MCP supprimé, registre vidé, 2ᵉ récupération = rien | « processus réels — un faux Studio tué brutalement… » |
| Descendant dont le parent est mort | arrêté d'après son identité enregistrée | « plantage : le processus Archipel survivant… » |
| Serveur MCP résiduel | idem (descendant enregistré) | idem |
| Chromium résiduel (navigateur + rendus) | arrêté ; un navigateur personnel du même nom : intact | « un Chromium résiduel… » ; **Chromium réel** : « Chromium réel — enregistré, puis arrêté après un plantage » |
| Numéro réutilisé (même nom, autre heure ; même heure, autre nom) | **intact**, entrée retirée | « numéro réutilisé » (simulé) et « processus réels — numéro réutilisé » |
| Processus voisin sans lien (mêmes noms `claude`, `code`, `codex`) | **intact**, aucun signal | tests ci-dessus (la liste des signaux est vérifiée) |
| Entrée forgée visant le Studio ou un numéro système | aucun signal | « jamais le Studio, son parent ni un numéro système » |
| Registre illisible, tronqué, falsifié, sans champs, sauvegarde valide, écriture interrompue | quarantaine, restauration depuis la sauvegarde, aucun arrêt hasardeux | « registre incomplet ou corrompu » |
| Identité invérifiable (heure inconnue, table indisponible, Studio d'origine peut-être vivant) | rien n'est terminé, « non identifié » | deux tests dédiés |
| Échec de fermeture | « résiduel », entrée conservée, arrêt d'urgence, reprise refusée sans reconnaissance | « échec de fermeture » ; « un orphelin qui refuse de mourir… » |
| Deux exécutions simultanées | traitées séparément (l'une n'est forcée qu'à l'étape forcée) | « deux exécutions simultanées » (registre et orchestrateur) |
| Redémarrage après arrêt d'urgence | arrêt maintenu, orphelins arrêtés, rien ne démarre, reprise = confirmation | « redémarrage après arrêt d'urgence » |
| Reprise automatique | aucune mission remise en file ; « Relancer » explicite possible | « plantage du Studio puis redémarrage » |
| Machine redémarrée / autre instance du Studio vivante | rien n'est terminé | « un Studio encore vivant… » |
| Écriture interrompue (disque plein, renommage refusé) | ancienne version intacte, aucun fichier résiduel, échec compté et affiché | « l'écriture est atomique » |
| Ancien jeton MCP | refusé (401) ; fichier de configuration supprimé | « aucun ancien jeton MCP n'est reconnu » |

## 6. Preuves Windows et Linux

**Windows** (Windows 11, Node 24.22.1, Chrome installé) : tous les tests ci-dessus, vrais processus et vrai Chromium compris.
**Linux** : exécution réelle **non faite ici** (pas de Linux local ; lancer un conteneur n'est pas autorisé). Ce qui est prouvé sans Linux : l'analyseur de `/proc/<pid>/stat` (noms contenant des parenthèses, zombies écartés, champ `starttime`) sur des sorties simulées, et les mêmes tests de logique (faux système) qui sont indépendants de la plateforme. Ce qui reste à obtenir par la CI Linux (job « Tests Node.js » : 838 tests, dont l'arbre de processus réel ; job « Chromium réel » : 56 tests) : le test du faux Studio tué brutalement (sous Linux le faux « claude » n'est pas détaché : il survit naturellement, reparenté), le relevé `/proc` réel et la récupération du vrai Chromium.

## 7. Résultats

| Contrôle | Résultat |
| --- | --- |
| Tests ciblés P1 (Windows, Chrome) | 25/25 |
| 14 tests d'arrêt d'urgence (F6) | 14/14 inchangés |
| Suite complète, Windows, avec Chromium | **838/838**, 0 ignoré, 0 échec (813 avant + 25) |
| Suite sans Chromium, Windows | 838 tests, 808 réussis, 30 ignorés (Chromium), 0 échec |
| Contrôles statiques Docker | 56/56 (`tools/docker-static-check.mjs`) ; `docker-static.mjs` : 2 Dockerfile, profil seccomp valide. `docker build --check` et `docker compose config` : exécutés par la CI (ils appellent le registre/démon ; non lancés ici) |
| `actionlint` sur `ci.yml` | sans remarque |
| CI Linux (ubuntu, lancement manuel du workflow sur la branche) | **verte** : Node 838 tests, 806 réussis, 32 ignorés attendus, 0 échec ; Chromium réel 56/56 ; Docker statique OK. https://github.com/Adam-84/workeda-ai-commerce-studio/actions/runs/48314799096 |

## 8. Indépendance du nouveau worktree
`node_modules` était une **jonction** vers le worktree `browser-engine`. Elle a été retirée (`rmdir` sur la jonction : le lien seul, **le dossier cible est intact**, 4 entrées vérifiées avant/après) et remplacée par `npm ci --offline --ignore-scripts` à partir du cache npm (5 paquets, 0 vulnérabilité, verrou `package-lock.json` inchangé). La suite complète a été relancée avec cette installation. Sur une machine neuve : `npm ci --ignore-scripts` (comme la CI).

## 9. Risques restants

1. **Fenêtre d'identité** : l'entrée est écrite dès le lancement (numéro, Studio, dossiers), mais l'heure de départ du processus n'est relevée que quelques centaines de millisecondes plus tard (sous Windows, via PowerShell). Un plantage dans cette fenêtre laisse un processus « non identifié » : signalé, **jamais terminé**. Choix volontaire : ne jamais deviner.
2. **Processus non enregistrés** : seuls les processus d'exécutions (`claude`, ses descendants) et le Chromium du moteur sont suivis. Un futur processus lancé autrement (proxy de la Phase 14.2, par exemple) doit s'enregistrer.
3. **Dossiers temporaires** : ceux créés entre `mkdtemp` et l'enregistrement du processus (instants) ne sont pas suivis ; ils ne contiennent que des fichiers déjà invalidés (jetons liés à un pont disparu). Aucun balayage par nom et par âge n'est fait (risque de supprimer ce qui n'est pas à nous).
4. **Conteneur de production** : dans un conteneur, la mort du PID 1 emporte tous les processus ; le registre est alors surtout un filet pour le poste de développement et pour les dossiers. L'identité par heure de départ reste valable après un redémarrage du conteneur (numéros réattribués : heures différentes), mais la qualification du conteneur réel est le prérequis P4.
5. **Windows et signal doux** : un processus sans fenêtre ne reçoit pas de signal doux ; l'étape progressive y est symbolique (limite déjà connue de F6).
6. **Linux non éprouvé localement** (voir 6). **Hôte restreint** : avec `hidepid` ou une politique qui masque `/proc`, la table peut être partielle ; la conséquence est « absent » (rien n'est terminé), jamais « terminé à tort ».
7. **Sessions de navigateur reprises en main par le propriétaire** : après un plantage, leur Chromium est un processus d'Archipel et il est arrêté (le contexte est perdu de toute façon). Le propriétaire n'est averti que par le bilan.
8. **Registre et sauvegarde sur le même disque** : une panne du disque lui-même n'est pas couverte.

## 10. Ce qui n'a PAS été fait (volontairement)
Aucun développement du proxy réseau (14.2) ni de filtrage réseau (P2, P3, P4 restent entiers). Aucun push, aucune fusion, aucun appel à un modèle, aucun accès Internet par un agent. F7, F8, F9 restent dans la feuille de route.

## 11. Validation du propriétaire et conditions de passage à la Phase 14.1

**Validé par le propriétaire le 9 décembre 2026.** Les risques de la section 9 sont acceptés **temporairement et exclusivement** pour le développement en environnement fictif et sans accès Internet ; **ce n'est pas une acceptation pour la mise en production**. Quatre conditions supplémentaires (C1 à C4 : fenêtre d'identification, enregistrement sans échec silencieux, sortie bloquée si la récupération est incertaine, confinement du conteneur de production) sont inscrites comme **obligatoires avant toute navigation réelle** : voir `docs/PHASE-14-PLAN.md`, section 11.

Conditions initiales (état au moment de la validation) :
1. ~~CI Linux verte avec les 25 nouveaux tests~~ : **obtenue** (section 7).
2. Votre validation de ce rapport et des risques restants (section 9).
3. P2, P3, P4 restent des prérequis **obligatoires** avant toute navigation réelle.
