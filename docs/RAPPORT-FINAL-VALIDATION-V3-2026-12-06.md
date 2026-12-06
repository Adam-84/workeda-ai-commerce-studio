# Archipel — Rapport final de la validation V3 (6 décembre 2026)

Branche `audit/validation-v3-2026-12-06`. **Aucun push, aucune fusion, aucun nouvel appel réel à un modèle, aucune dépense, aucune modification Shopify, aucun abonnement, aucun déploiement.** Le processus du port 4399 (PID 24788) n'a pas été touché.

## 1. Résultats en bref

| Élément | Résultat |
|---|---|
| Suite de tests complète | **689 / 689**, 0 échec, 0 ignoré (≈ 19 s, Node 24.22.1) — contre 654 à la fin de l'audit précédent |
| Base réelle `data/workeda.db` | Empreinte inchangée (`aa32a692…`) ; 11 sauvegardes présentes ; branche `backup/ancienne-copie-vscode-2026-11-26` présente ; aucune migration |
| Essai réel du contexte (≤ 2 exécutions) | **Préparé, non lancé** — conditions à valider : `docs/VALIDATION-CONTEXTE-MINIMALE-2026-12-06.md` |
| Phase 7 Codex | Runner **désactivé**, sonde non relancée, Codex Watch opérationnel |
| Cloud | Recherche présentée (§6) ; rien souscrit ni déployé |

## 2. Corrections et ajouts de code (par point de votre message)

**1. Contexte de mission.** Outil `tools/context-trial.mjs` + `test/context-trial.test.js` : le scénario complet (contexte > 2 000 caractères, données fictives, consigne piégée, délégation à Harper) est rejoué avec un faux modèle ; un modèle fautif est reconnu comme tel ; une réponse illisible est « non concluante ».

**2. Protection des données.**
- Nouveau **mode scénario fictif** (`WORKEDA_SCENARIO=fictive`, `src/scenario-guard.js`) : refuse une base dans le dépôt (`data/`) ou contenant des données réelles ; interdit web, catalogue Shopify et intégrations sur toute tâche ; connecteur Shopify nul ; environnement d'intégration vide. Les constats de l'essai précédent (catalogue réel transmis par erreur) ne peuvent plus se reproduire dans ce mode.
- **Héritage des permissions** verrouillé par 9 tests (`delegation-permissions.test.js`) : web seulement si le parent l'a et que la cible dispose d'outils web ; catalogue et intégrations ⊆ parent ; budget uniquement sur la racine ; une délégation ne peut jamais étendre les droits de la mission initiale.

**3. Budget et quotas.** Plafond d'exécutions **par jour** (défaut 60, plafond dur 200) et **par mission** (défaut 16, dur 40), réglables dans Comms → Activité et par l'API ; vérification **atomique** à la prise de la tâche et au démarrage de l'exécution (transaction `BEGIN IMMEDIATE`, réservation pour éviter le dépassement en concurrence) ; arrêt automatique (tâche bloquée avec explication, ou remise en file quand c'est le plafond du jour) ; 2 tentatives au maximum par tâche ; suspension sur refus du fournisseur. L'écran distingue quatre notions : **équivalent API** (pas une facture), **dépenses réellement facturées** (Archipel ne les connaît pas), **quotas locaux d'Archipel**, **limites réelles de l'abonnement** (connues seulement si Claude Code les signale). **Aucun pourcentage d'abonnement n'est affiché ni inventé** (un test l'interdit). 6 tests (`run-caps.test.js`) + 1 test d'automatisation.

**4. Mémoire.** `memory-closure.test.js` : clôture complète d'une mission fictive — propositions toujours « en attente » (même si l'agent écrit `active`), aucun fait déclaré par un agent, secret refusé, provenance (agent, mission), validation et refus humains avec historique, souvenir refusé non modifiable ni injecté, visibilité limitée à la mission et à ses participants.

**5. Contrôle qualité.** Étude + 3 tests (`docs/CONTROLE-QUALITE-HARPER-2026-12-06.md`) : un contrôle demandé par vous est possible aujourd'hui, avec sources autorisées seulement ; un avis réussi ne rend rien « exact ». La variante « proposée par Alexander, approuvée par vous » est décrite, **non implémentée** (décision produit, §8).

**6. Interface et PWA.**
- Bandeau explicite quand l'installation/hors ligne est impossible (« Archipel reste utilisable en ligne ») au lieu d'une erreur muette ; `HEAD` servi pour les fichiers publics ; `sw.js` jamais mis en cache par le navigateur ; **version du cache liée à l'empreinte du contenu** (un test échoue si un fichier public change sans changer la version).
- Le service worker **échoue dans le navigateur intégré de l'application Claude**, même pour `/pwa.js` alors que le serveur répond 200 : cause environnementale, pas un défaut du serveur.
- Vérifié à l'écran : bureau et **mobile 375 px** (aucun débordement horizontal, bandeau, formulaire de plafonds, lignes de comptabilité, mention du mode fictif). Style Pixel Art conservé.
- **Non vérifié** : installation PWA et mode hors ligne dans un vrai Chrome (non connecté ici).

**7. Phase 7.** Voir `docs/PHASE-7-REEVALUATION-2026-12-06.md` §7 : runner désactivé, sonde non relancée, Codex Watch inchangé, la phase ne bloque plus rien.

**8. Automatisations.** Matrice simulée complétée (planification Europe/Paris, doublons, interruptions, quotas, permissions, suspension générale, reprise, moteur indisponible) : `docs/AUDIT-ARCHIPEL-V3-2026-12-06.md` §3. Aucune règle activée, aucune collecte réseau réelle.

## 3. Tests ajoutés

`pwa-install` (5), `run-caps` (6), `delegation-permissions` (9), `memory-closure` (1 scénario complet), `quality-control` (3), `context-trial` (5), `automation-templates-matrix` (+1) ; ajustement de `automation-api` (le scénario de volume utilisait un type d'exécution désormais plafonné).

## 4. Limites restantes (à connaître)

- **Contexte** : la transmission réelle au modèle n'est pas encore observée (essai préparé, non lancé) ; un modèle réel peut se comporter autrement que le faux.
- **PWA** : installation, hors ligne et mise à jour du cache non vérifiés dans un navigateur réel ; en HTTP hors `localhost`, l'installation est impossible (HTTPS requis).
- **Mémoire** : un souvenir validé dans une sous-mission n'est pas relu automatiquement par la mission parente (à rattacher à la main).
- **Contrôle qualité** : un contrôle manuel est une racine séparée (son budget et ses plafonds propres).
- **Concurrence** : garantie par transactions et tests unitaires, pas par un test multi-processus réel.
- **Quota d'abonnement réel** : inconnu d'Archipel, par choix.
- **Codex** : isolation non démontrée ; runner désactivé.
- **Linux** : toute la suite ne tourne que sous Windows ; aucune CI Linux.

## 5. Mode d'emploi du mode fictif
`WORKEDA_SCENARIO=fictive` avec une base vide hors du dépôt ; Comms → Activité affiche « Mode scénario fictif » en tête. Le mode normal n'est pas modifié.

## 6. Résultats de la recherche cloud (rien souscrit, rien déployé)

Détail et sources : `docs/CLOUD-AUTONOME-2026-12-06.md`. Les ordinateurs virtuels individuels sont abandonnés ; l'architecture retenue est **un seul serveur** où les agents sont des tâches (l'interface Pixel Art lit leur état).

| Question | Constat |
|---|---|
| **Techniquement possible avec les abonnements actuels ?** | **Claude Pro** : oui (connexion par URL, identifiants dans `~/.claude/.credentials.json`, ou `claude setup-token` : jeton d'un an pour scripts). **ChatGPT Plus + Codex** : oui (`codex login --device-auth` en bêta, copie de `auth.json`). Limite technique : la connexion expire ; les quotas sont partagés avec vos usages interactifs |
| **Conditions d'utilisation** | **Claude** : les Conditions grand public (§3.7) interdisent l'accès « by automated or non-human means… script » sauf clé API ou autorisation explicite ; §11 « usage non commercial ». Rien ne dit qu'un script avec abonnement Pro est « explicitement permis » ni qu'un VPS est autorisé ou interdit. **OpenAI** : interdiction d'extraction programmatique de sorties et de partage d'identifiants ; rien de précis sur Codex/serveur ; la **clé API est recommandée** pour l'automatisation. Je n'en tire pas d'interdiction : **c'est non établi**, donc à ne pas supposer |
| **Limites de quota** | Claude : fenêtre de 5 h + limites hebdomadaires, aucun nombre publié pour Pro, crédits supplémentaires facturés au tarif API au-delà. Plus : estimations par modèle (ex. 6–50 messages locaux/5 h pour le plus gros), « fair-use » |
| **Coûts supplémentaires** | Clé API (estimation, hypothèses non mesurées) pour 33 exécutions/jour : ≈ 5 $/mois en Haiku 5.5, ≈ 27 $ en mixte, ≈ 109 $ en Sonnet 5.5, ≈ 218 $ en Opus 5.5. Plan Team : 20–25 $/siège/mois (minimum de sièges non vérifié). Hébergement : ≈ 6–9 €/mois (VPS 2 vCPU/4 Go), 7–10 € HT/mois tout compris pour la phase 1 |
| **Offres gratuites** | GitHub Models arrêté (30/07/2026) ; Mistral gratuit sans API ; Gemini Flash gratuit mais données utilisées ; Cloudflare 10 000 neurones/jour ; Groq 200 000 jetons/jour ; OpenRouter 50 requêtes/jour. **Complémentaires seulement** : 1,2 M de jetons/jour pour un usage léger dépasse chacune |

**Piste non étudiée** : fonctions cloud officielles d'Anthropic (exécution planifiée d'agents hébergée par Anthropic). Leurs conditions, quotas et la place de vos abonnements n'ont pas été lus dans cette recherche ; à instruire avant de conclure.

## 7. Recommandations d'hébergement

1. **Phase 1 (hybride), recommandée** : un VPS unique 2 vCPU/4 Go (Hetzner CX23/CAX11 ou équivalent, ≈ 6–7 €/mois + sauvegardes ≈ 1,1 €) ; automatisations déterministes et interface 24 h/24 ; missions IA exécutées par votre PC (elles **attendent** s'il est éteint). C'est exactement ce qui est développé et testé.
2. **Avant toute ouverture du serveur** : CI Linux, construction de l'image et recette Docker sur une machine de test, rotation + copie hors serveur des sauvegardes, `ARCHIPEL_SECRET_KEY_FILE`, HSTS/CSP, 2FA ou réseau privé (liste ordonnée dans le document cloud §2).
3. **Phase 2 (agents sans vos PC)** : seule la **clé API** est sans ambiguïté contractuelle (payante). Un worker Claude Code avec abonnement Pro ne devrait être envisagé qu'après **confirmation écrite d'Anthropic** ; le plan Team est l'alternative commerciale. Rendre le moteur interchangeable (§6 du document cloud) rend ce choix réversible.

## 8. Décisions qui exigent votre autorisation

1. **Lancer l'essai réel du contexte** (2 exécutions Haiku, base fictive vide, aucune API payante) — conditions dans `docs/VALIDATION-CONTEXTE-MINIMALE-2026-12-06.md`.
2. **Fusionner / pousser** cette branche (rien n'est poussé ni fusionné).
3. **Contrôle qualité optionnel à la clôture**, proposé par Alexander et approuvé par vous : le voulez-vous ?
4. **Usage de l'abonnement personnel pour Workeda** (clause « non commercial » déjà concernée par l'usage local) : demande de clarification écrite à Anthropic, ou plan Team ?
5. **Phase 2 cloud** : clé API (budget mensuel à fixer), ou attente de la réponse d'Anthropic ?
6. **Souscrire un VPS** pour la phase 1 (≈ 7–10 € HT/mois) — après recette Docker.
7. **Réactivation de Codex** : seulement après isolation externe et auth décidée.
8. **Consignes vides** (bug n°3, cosmétique) : refuser ou accepter comme « effacer » ?
9. **Vérification dans Chrome réel** : me connecter à votre Chrome pour tester l'installation PWA et le hors ligne.
