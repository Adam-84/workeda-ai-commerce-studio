# Audit de validation d'Archipel V3 (6 décembre 2026)

Branche : `audit/validation-v3-2026-12-06` (créée sur 472a920, rien n'est fusionné, rien n'est poussé).
Méthode : serveur lancé sur une **copie** de la base dans un dossier temporaire (port 4400, journaux Memory/Comms temporaires), navigateur intégré à 800 px et 375 px, appels d'API et tests automatiques. La base réelle `data/workeda.db` n'a pas été ouverte par le serveur d'audit : empreinte SHA-256 identique avant et après (`aa32a692…`).
Légende : **Vérifié** = observé aujourd'hui · **Tests** = couvert par la suite automatique (exécuteurs simulés), non reparcouru à l'écran · **Non vérifié**.

## 1. Fonctionnalités

| Domaine | Résultat | Détail |
|---|---|---|
| Interface Pixel Art | **Vérifié** | Île isométrique, 8 départements, 11 agents (Marketing et Service client vides), boutons « Recruter » par département, cycle jour/soir, plan de l'archipel, rendu correct à 800 et 375 px |
| Navigation et paramètres | **Vérifié** | Barre d'outils (Tableau de bord, Skills, Memory, Comms, Automations, Integrations, Réglages), panneau Réglages (ciel, zoom, légende des statuts), navigation basse sur mobile (Accueil, Équipe, Missions, Messages, Plus) |
| Recrutement | **Tests** / partiel | Boutons présents ; les 11 fiches `.claude/agents` sont chargées sans avertissement. Le formulaire de recrutement n'a pas été soumis (il écrirait en base) |
| Agents et départements | **Vérifié** | Profil d'agent : onglets Discussion, Missions, Profil, Apparence, Skills, Memory, Comms, Activité. Statut « En attente · source : manual » avec la mention honnête qu'aucun connecteur ne vérifie l'activité |
| Skills | **Vérifié** | 22 Skills en 8 catégories, filtres, versions, estimation de jetons, « préchargé par » correct (ex. Alexander : Déléguer, Décider) |
| Memory Center | **Vérifié** | Mémoire vide, message d'aide clair, onglets Souvenirs / À valider / Ajouter, filtres. « Les agents proposent, vous validez » affiché |
| Communication Center | **Vérifié** | Fils, Délégations, Notifications, Activité ; message « Un message simple n'appelle aucune IA » ; états vides cohérents |
| Integration Center | **Vérifié** | Mode hors ligne affiché avec la variable à poser pour autoriser le réseau, lecture seule DSers/17TRACK/import manuel, accès par agent « aucun par défaut », stockage des jetons « protégé (dpapi) », quotas d'appels et remise à zéro. Aucune connexion réelle faite |
| Shopify App Manager | **Tests** | `shop-apps*.test.js`. Non parcouru à l'écran ; aucun accès Shopify |
| Automation Center | **Vérifié (API) + Tests** | 10 modèles, 0 règle, propriétaire non désigné (`owner:false`), suspension générale disponible ; panneau non relu visuellement |
| Consignes des agents | **Vérifié** | Formulaire à quatre champs (objectif, priorités, préférences, limites), enregistrement et affichage, mention explicite « ne donnent aucun accès supplémentaire » |
| Plans d'action | **Tests** | `plan.test.js` ; aucune mission ni plan dans la base (donc rien à afficher) |
| Choix du moteur IA | **Vérifié** | Sélecteur dans le Profil : Claude Opus/Sonnet/Haiku disponibles, **Codex « Désactivé : isolation non démontrée, autorisation requise, aucun runner »**, Gemini « Non configuré » |
| Quotas et consommation | **Vérifié** | « Aucune exécution » aujourd'hui, limite interne « 60 exécutions restantes sur 60 », quotas fournisseurs « Inconnu » avec explication honnête |
| Cloud Foundation | **Tests + statique** | Voir `docs/CLOUD-AUTONOME-2026-12-06.md` |
| Mobile PWA | **Partiel** | Mise en page 375 px vérifiée. Enregistrement du service worker : échec dans le navigateur intégré (« unknown error when fetching the script ») alors que `/sw.js` répond 200 `text/javascript` : **non concluant**, à reconfirmer dans Chrome ; installation sur appareil réel non vérifiée |

Erreurs et états de chargement : un titre de mission vide est refusé par le champ obligatoire du navigateur (« Veuillez renseigner ce champ ») ; le bandeau « Mode hors ligne » explique le blocage réseau ; les panneaux vides affichent un message au lieu d'une erreur. Aucune requête d'API n'a renvoyé d'erreur 5xx. **Je n'ai déclenché aucune action pouvant lancer Claude** (pas d'envoi de message en Discussion, pas de mission avec agent).

## 2. Bugs identifiés

| # | Constat | Gravité | Statut |
|---|---|---|---|
| 1 | `GET /assets/characters/manifest.json` → 404 à chaque chargement : sonde volontaire d'un fichier optionnel (le code traitait déjà l'absence comme « personnages générés »), mais une erreur rouge dans la console | Faible (bruit) | **Corrigé** : manifeste vide livré, le chargeur l'ignore sans avertissement (commit 3a4d8a1, test ajouté). Remplacer ce fichier quand vous ajoutez vos sprites |
| 2 | `GET /api/operations` → 404 en mode local : sonde du mode central ; le tableau de bord traite le 404 comme « mode local » (« Sauvegarde automatique réservée au serveur central ») | Aucune | **Attendu**, non modifié |
| 3 | Enregistrer le formulaire des consignes **vide** inscrit « Modifiées le … » sans contenu | Cosmétique | Non corrigé (à décider : refuser le vide ou l'accepter comme « effacer ») |
| 4 | `HEAD` sur un fichier statique (ex. `/sw.js`) renvoie 404 JSON alors que `GET` renvoie 200 | Faible | **Corrigé** : HEAD servi pour les fichiers publics (test `pwa-install`) |
| 5 | Échec d'enregistrement du service worker dans le navigateur intégré | Environnemental | **Diagnostiqué** : même `/pwa.js` échoue dans ce navigateur intégré ; le serveur répond correctement. Désormais visible (bandeau « Installation et mode hors connexion indisponibles ici », Archipel reste utilisable) ; cache lié à l'empreinte du contenu ; install/hors ligne **non vérifiés dans Chrome réel** (non connecté) |
| 6 | Un autre processus Node (PID 24788, démarré à 19:22, avant cet audit) répond « Archipel » sur le port 4399 | À vérifier par vous | Je n'y ai pas touché ; il ne vient pas de cette session |

## 3. Automatisations (étape 4)

Aucune règle n'a été activée ; tout est simulé (`:memory:`, aucun réseau, aucune IA).

| Exigence | Preuve |
|---|---|
| Dix modèles, désactivés par défaut, IA interdite par défaut | `automation-templates-matrix.test.js` (nouveau) : 10 agents distincts, `allowAi:false`, `enabled:false` après enregistrement, activation refusée (409) sans exécuteur désigné |
| Planification Europe/Paris | Nouveau : 09:00 Paris = 08:00Z en hiver, 07:00Z en été, sans doublon autour du changement d'heure du 28/03/2027. Existants : heure de printemps inexistante sautée, heure d'automne répétée prise une fois (`automation-schedule.test.js`) |
| Déclenchement | Manuel : une occurrence par lancement (dix lancements → dix occurrences, aucune dupliquée par des interrogations répétées) ; événements : variation de prix, données périmées, anomalie logistique (`automation-run.test.js`) |
| Prévention des doublons | Existants : `automation-store.test.js` (observations dédoublonnées), `automation-recovery.test.js` (une seule occurrence après redémarrage, un seul événement par transition) |
| Reprise après interruption | `automation-recovery.test.js` ; une interruption d'appel IA est « incertaine » et jamais rejouée seule |
| Quotas | `automation-store.test.js` (réservation par règle avant un second envoi), un seul exécuteur actif à la fois (le test de matrice vide la file occurrence par occurrence) |
| Réutilisation des résultats | `automation-run.test.js` : analyse vérifiée et inchangée réutilisée même quota épuisé ; refusée hors fenêtre de fraîcheur |
| Suspension générale | Nouveau : suspendu, aucune mission ni tâche créée, aucune occurrence terminée ; la reprise n'active rien. Existants : `cloud-operations.test.js` |
| Disponibilité des moteurs IA | `automation-ui.test.js` (attente explicite d'un moteur, reprise), `engine-*.test.js` ; moteur indisponible = attente, sans repli |
| Désactivées par défaut | Vérifié à l'écran et par l'API : `rules: []`, `owner:false` ; le test de matrice contrôle qu'un lancement manuel n'active aucune règle |

Limite : les collectes réseau réelles (Shopify, DSers, 17TRACK) ne sont pas exécutées ; elles sont simulées.

## 4. Résultats des tests

| Suite | Résultat |
|---|---|
| Départ (`main`, 472a920) | 647 / 647 |
| Fin de l'audit (branche) | **654 / 654**, 0 échec, 0 ignoré (≈ 20 s, Node 24.22.1) |
| Nouveaux tests | `sprites` (+1), `automation-templates-matrix` (+4), `docker-static` (+2) |
| Contrôles statiques de l'image | 56 / 56 (`node tools/docker-static-check.mjs`) |

## 5. Préservation des données (étape 6)

- `data/workeda.db` : même empreinte avant et après (aa32a692…) ; `data/automation-executor.local.json` inchangé ; aucune migration lancée ; aucune écriture dans `data/`.
- Les 11 sauvegardes de `data/backups` sont présentes (4 dossiers et 7 fichiers).
- La branche `backup/ancienne-copie-vscode-2026-11-26` existe toujours ; aucune branche supprimée, aucun worktree élagué (les 3 entrées orphelines de l'ancien profil n'ont pas été touchées).
- Aucune donnée du PC portable n'a été récupérée.
- Les fichiers de travail de l'audit sont dans le dossier temporaire de la session (copie de base, journaux), hors du dépôt.
- Les commits de cette branche ont été créés avec une identité Git ponctuelle (`-c`), reprise de l'historique public du dépôt, car ce PC n'a pas d'identité Git configurée ; la configuration Git n'a pas été modifiée.
