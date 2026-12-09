# Archipel dans le cloud : audit, recherche et architecture recommandée (6 décembre 2026)

Rien n'a été acheté, déployé, démarré dans Docker ni connecté. Aucun jeton personnel n'a été copié. Les chiffres de prix viennent de pages officielles lues le 06/12/2026 (liste en §8) ; ce qui n'a pas pu être lu est signalé.

## 1. Réponse en quatre phrases

1. **Phase 1 (hybride) est prête à être recettée** : serveur central, base SQLite, automatisations déterministes, interface Pixel Art/PWA et file d'attente des missions IA sont développés et testés en simulation ; **rien n'est déployé et l'image n'a jamais été construite**.
2. **Phase 2 (agents 24 h/24 sans vos PC) n'a aujourd'hui aucune voie à la fois gratuite, autorisée sans ambiguïté et robuste.** La seule voie sans ambiguïté contractuelle est une clé API payante ; les abonnements Claude Pro et ChatGPT Plus fonctionnent techniquement sur un serveur Linux mais **leurs conditions ne l'autorisent pas clairement** (voir §4).
3. **Point à décider d'abord, avant même le cloud** : les Conditions grand public d'Anthropic (version lue) contiennent une clause « usage non commercial » ; elle concerne déjà l'usage local actuel pour Workeda (voir §4.1).
4. Le moteur doit devenir **interchangeable** (fournisseur configurable, sans repli silencieux) pour que le choix de la Phase 2 ne demande aucune reconstruction.

## 2. Audit de la Cloud Foundation déjà fusionnée

Légende : **Prêt** = développé et testé en simulation, sans condition connue · **Partiel** = fonctionne avec une limite à connaître · **Manque** = à construire ou à vérifier avant production.

| Domaine | État | Constat vérifié |
|---|---|---|
| Dockerfile et dépendances | **Partiel** | 56/56 contrôles **statiques** réussis (nouveau `tools/docker-static-check.mjs` + test) : utilisateur non root, `npm ci --omit=dev --ignore-scripts`, liste autorisée `.dockerignore` (aucune base, `.env`, clé), aucun `COPY .`, aucun secret en variable. Une seule dépendance d'exécution (`@js-temporal/polyfill`). **Jamais construite** ; l'image Node est référencée par version (`node:24.13.1`), pas par empreinte (à fournir à la construction) |
| Compose | **Prêt (statique)** | Port publié sur `127.0.0.1` seulement, racine en lecture seule, capabilities retirées, `no-new-privileges`, 1 Go / 1 CPU / 128 processus, `/tmp` sans exécution, mot de passe par fichier secret, volumes nommés, healthcheck |
| Authentification | **Partiel** | Mot de passe unique du propriétaire (scrypt, 16 caractères minimum), session 12 h max / 30 min d'inactivité, cookie `HttpOnly`, `SameSite=Strict`, préfixe `__Host-` et `Secure` en HTTPS, contrôle Host/Origin, 5 échecs par adresse et 30 au total par 15 min. Limites : **un seul compte, pas de 2FA**, sessions **en mémoire** (perdues à chaque redémarrage). Par lecture du code (non testé en réel) : le compteur d'échecs repose sur l'adresse du socket ; derrière un proxy inverse, tous les visiteurs partagent celle du proxy, donc quelques mauvaises tentatives peuvent **verrouiller le propriétaire 15 minutes** (déni de service, pas intrusion) |
| En-têtes de sécurité | **Manque** | L'application pose `nosniff`, `no-store`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`. **Pas de CSP, pas de HSTS** ; l'exemple Caddy ne les ajoute pas |
| Permissions et workers | **Prêt** | Jetons de worker hachés (SHA-256), révocables, un par worker ; le serveur refuse tout outil sur un worker distant ; résultat incertain = « bloqué », jamais rejoué seul |
| Base centralisée | **Partiel** | SQLite en mode WAL, **un seul réplica** (pas de NFS, pas de deux serveurs). Suffisant pour un propriétaire unique ; pas de haute disponibilité |
| Workers | **Partiel** | Un seul type de travail : `claude.text`, **sans outil** (donc pas de recherche web pour Noah, Sophia, Maxime côté serveur), modèles `opus`/`sonnet`/`haiku` ; pas de Codex ; sans worker connecté la mission attend, sans repli |
| Sauvegardes et restauration | **Partiel** | Sauvegarde en ligne des deux bases toutes les 24 h (sûre avec WAL), manifeste, procédure de restauration par `database-transfer` avec empreinte vers un **nouveau** fichier candidat. Manque : **aucune rotation** (les dossiers s'accumulent), **aucune copie hors du serveur**, secrets et Skills modifiables hors périmètre, restauration jamais répétée sur un vrai conteneur |
| Planification centralisée | **Partiel** | Calendrier Europe/Paris vérifié par tests (saut de printemps, répétition d'automne, doublons, reprise après arrêt, arrêt général). Un seul exécuteur désigné par installation ; collecte réseau réelle bloquée tant que `ARCHIPEL_ALLOW_REAL_NETWORK=1` n'est pas posé avec votre accord |
| Gestion des secrets | **Partiel** | Linux : AES-256-GCM avec `ARCHIPEL_SECRET_KEY` (32 caractères minimum). Le compose n'en fournit aucune : **le stockage des clés d'intégration reste indisponible** par défaut (comportement voulu, sans repli en clair). **Manque** : variante `ARCHIPEL_SECRET_KEY_FILE` (documenté comme absent) pour ne pas mettre la clé dans l'environnement ; les blobs DPAPI de Windows ne sont pas transférables |
| Compatibilité Linux | **Manque (non vérifié)** | Le code ne contient qu'une branche de plateforme (DPAPI/PowerShell vs AES). **Toute la suite de tests (654) tourne seulement sous Windows** ; aucune intégration continue Linux n'existe (`.github/workflows` ne contient que la veille Codex) |
| Accès distant sécurisé | **Partiel** | Procédure documentée : tunnel SSH vers `127.0.0.1:4319`. HTTPS public : exemple Caddy seulement, DNS/pare-feu non faits, aucun test TLS |
| Compatibilité PWA | **Partiel** | Fichiers publics minimaux servis sans session (connexion, `pwa.js`, `sw.js`, page hors ligne, icônes), rien de privé en cache. Installation mobile **exige HTTPS**, appareil réel non vérifié. L'enregistrement du service worker a échoué dans le navigateur intégré (« erreur de récupération du script » alors que `/sw.js` répond 200) : non concluant, à reconfirmer sous Chrome |
| Notifications | **Manque** | Alertes locales seulement, pas de Web Push |

**Prêt pour la production aujourd'hui** : rien sans recette préalable. **Prêt pour une recette privée** : oui, par tunnel SSH, sur un hôte Docker, avec le runbook de `docs/CLOUD.md`.

### À construire avant d'ouvrir le serveur (ordre proposé)
1. Intégration continue Linux (`npm test` sous Ubuntu, Node 24) : preuve de compatibilité Linux.
2. Construire l'image et passer le runbook (hôte Docker requis ; Docker est arrêté ici, WSL absent).
3. Rotation des sauvegardes et copie chiffrée hors serveur ; répétition d'une restauration.
4. `ARCHIPEL_SECRET_KEY_FILE`.
5. HSTS et CSP au niveau du proxy ; décision sur le verrouillage par adresse derrière le proxy.
6. 2FA (ou accès restreint par réseau privé) avant toute exposition publique.

## 3. Architecture recommandée (économique, un seul serveur)

Aucune machine virtuelle graphique par agent. Les agents sont des **tâches** exécutées par un moteur ; l'interface Pixel Art ne fait qu'afficher leur état, lu dans la base.

```
Téléphone / PC ──HTTPS──▶  VPS unique (2 vCPU / 4 Go)
                           └ Caddy (TLS) → Archipel central (Node 24, SQLite WAL)
                              ├ interface Pixel Art + PWA
                              ├ automatisations déterministes (Europe/Paris)
                              ├ file de missions IA ──▶ moteur (voir phases)
                              └ sauvegardes → copie chiffrée hors serveur
Phase 1 : moteur = worker Claude Code sur votre PC (tâche en attente si PC éteint)
Phase 2 : moteur = fournisseur configurable (API, ou worker Linux si autorisé)
```

- **Phase 1 (maintenant, hybride)** : exactement ce que vous avez validé. Coût d'infrastructure estimé **7 à 10 € HT/mois** (VPS 2 vCPU/4 Go, sauvegarde, nom de domaine ramené au mois). Vos abonnements ne sont pas concernés par l'hébergement.
- **Phase 2 (autonome)** : introduire une interface de fournisseur (voir §6) puis choisir **une** voie parmi §5, après vos décisions.
- Dimensionnement : le serveur ne fait ni inférence ni GPU ; 4 Go de RAM suffisent largement au processus (limité à 1 Go dans le compose).

## 4. Recherche : abonnements Claude Pro et ChatGPT Plus sur un serveur Linux

Légende : **(A)** restriction contractuelle · **(B)** limite technique · **(C)** non précisé par les sources officielles.

### 4.1 Claude Code avec Claude Pro

| Question | Ce que disent les sources officielles |
|---|---|
| Authentification sans interface | **(B)** Possible : connexion par URL à coller dans un navigateur puis code à recopier ; identifiants stockés dans `~/.claude/.credentials.json` (0600) ; `claude setup-token` produit un jeton d'**un an** à placer dans `CLAUDE_CODE_OAUTH_TOKEN`, « for CI pipelines and scripts », avec un plan Pro/Max/Team. La connexion **expire** (visible par `claude auth status --text`) et « utiliser Claude Code ne la prolonge pas » : une session non surveillée s'arrête à l'expiration. Mode `--bare` : n'utilise jamais l'abonnement (clé API obligatoire) et « deviendra le défaut de `-p` dans une version future » (page `headless`) |
| Usage automatisé / non supervisé | **(A)** Conditions grand public §3.7 : interdit l'accès « by automated or non-human means, whether through a bot, script, or otherwise » sauf clé API ou « where we otherwise explicitly permit it ». **(A)** `legal-and-compliance` : les limites affichées « assume ordinary, individual usage » ; OAuth est prévu pour l'usage ordinaire de Claude Code. **(C)** Aucune page ne dit si `claude -p` lancé par un script ou un planificateur avec un abonnement est « explicitly permitted » ; la documentation technique de `setup-token` pour les scripts ne vaut pas, par elle-même, permission contractuelle |
| Serveur distant | **(C)** Aucune page ne cite un VPS, ni ne l'autorise, ni ne l'interdit pour un particulier. Pour les hébergeurs tiers : seul l'utilisateur final se connectant à sa propre session avec le binaire non modifié est visé ; les tiers ne peuvent pas « route requests through » des identifiants Free/Pro/Max/Ultra ni « collect, store, or intermediate » des identifiants claude.ai |
| Partage d'identifiants, plusieurs sessions | **(A)** Partage d'identifiants et revente interdits. **(B)** Plusieurs profils d'une même personne via `CLAUDE_CONFIG_DIR`. **(C)** Aucun plafond de sessions simultanées publié |
| Quotas | **(B)** Fenêtre de 5 h + limites hebdomadaires, **partagées** entre claude.ai et Claude Code ; Anthropic « may adjust usage limits at our discretion » ; aucun nombre de jetons publié pour Pro. Au-delà : « usage credits » facturés au tarif API, avec plafond réglable (les crédits achetés après le 07/12/2026 expirent après 12 mois) |
| Usage professionnel d'un abonnement personnel | **(A)** Conditions grand public §11 « Non-commercial use only » : « you will not use our Services for any commercial or business purposes » (version lue : en vigueur le 08/10/2025, **conclue avec Anthropic Ireland pour les résidents de l'EEE/Suisse**, droit irlandais ; je n'ai trouvé aucune version distincte pour d'autres régions). **(C)** « Commercial or business purposes » n'est pas défini. Les plans Team/Enterprise relèvent des Commercial Terms (usage commercial, où l'interdiction « bot, script » du §3.7 n'a pas d'équivalent dans le texte lu) |
| Sanction | **(A)** Suspension ou résiliation possibles « without notice » en cas de violation substantielle (§13) |

**Lecture prudente (non juridique)** : techniquement faisable, contractuellement **non établi**. Deux points sont à instruire **avant** tout worker distant, et le second concerne aussi votre usage local actuel : (1) l'automatisation par script avec un abonnement personnel ; (2) l'usage « business » (Workeda est une boutique) d'un plan individuel. Les options propres sont : **un plan Team** (conditions commerciales), **une clé API**, ou **une confirmation écrite d'Anthropic** (support) sur votre cas.

### 4.2 Codex CLI avec ChatGPT Plus

| Question | Ce que disent les sources officielles |
|---|---|
| Authentification sans interface | **(B)** Documentée : `codex login --device-auth` (bêta, à activer dans la sécurité ChatGPT ; échecs 403 signalés sur le dépôt public), ou connexion sur une machine avec navigateur puis copie de `~/.codex/auth.json`, ou redirection du port 1455 par SSH. « Treat ~/.codex/auth.json like a password » ; `cli_auth_credentials_store` = `file`/`keyring`/`auto`/`ephemeral` |
| Usage automatisé | **(B)** `codex exec` est prévu pour pipelines et tâches planifiées. La documentation recommande « API key authentication for programmatic Codex CLI workflows » ; la connexion ChatGPT en CI est présentée comme « advanced », surtout pour Enterprise sur des machines de confiance. **(A)** Conditions OpenAI (version EEE, 16/01/2026) : interdiction de partager ses identifiants et d'« automatically or programmatically extracting data or Output ». **(C)** Rien de précis pour Codex, un serveur distant, le nombre d'appareils ou l'usage non supervisé avec Plus |
| Quotas Plus | **(B)** Fenêtre de 5 h et limites hebdomadaires possibles, estimations par modèle (ex. 6–50 messages locaux/5 h pour le plus gros modèle, 350–3 000 pour le plus petit), partagées avec les chats cloud ; « fair-use » |
| Données | **(A/C)** Plus : conversations pouvant servir à améliorer les modèles sauf refus dans les réglages |

Dans tous les cas, **le runner Codex reste désactivé** (isolation non démontrée, voir `docs/PHASE-7-REEVALUATION-2026-12-06.md`).

## 5. Voies pour la Phase 2, classées

| Voie | Autorisation | Robustesse | Coût | Verdict |
|---|---|---|---|---|
| **A. Clé API Claude** (worker ou fournisseur central) | **Claire** (conditions commerciales) | Élevée | Voir §7 : de quelques dollars à quelques centaines par mois selon le modèle et le volume | **Seule voie sans ambiguïté**, mais payante |
| **B. Claude Code + Pro sur un worker Linux** | Non établie (§4.1) | Moyenne : connexion qui expire, quotas partagés avec vos usages | 0 € en plus | À ne faire qu'**après confirmation écrite d'Anthropic** |
| **C. Claude Code sur plan Team** | Commerciale | Moyenne | Siège Team 20 $ (annuel) à 25 $ (mensuel) ; minimum de sièges à vérifier | À chiffrer ; je n'ai pas lu les conditions de Team en détail |
| **D. Codex + Plus** | Non précisée ; clé API recommandée | Faible (isolation, auth) | 0 € en plus | **Écartée tant que l'isolation n'est pas démontrée** |
| **E. Offres gratuites de fournisseurs** | Variable (voir ci-dessous) | Faible : quotas étroits | 0 € | Utilisable seulement en **complément** |
| **F. Modèles ouverts sur le VPS (CPU)** | Licences Apache 2.0 (gpt-oss, Qwen3) | Inconnue : aucun débit CPU officiel trouvé | VPS plus gros (16 Go ≈ 16–22 €/mois) | Piste d'essai, à **mesurer** avant toute promesse |

Offres gratuites lues le 06/12/2026 :
- **GitHub Models : arrêté** depuis le 30/07/2026.
- **Mistral** : le mode gratuit n'inclut plus d'usage API (requêtes refusées en 402 sans crédits).
- **Google Gemini** : gratuit sur les modèles Flash/Flash-Lite ; contenu utilisé pour améliorer les produits Google (sauf conditions payantes applicables aux résidents EEE/CH/UK, périmètre à faire valider) ; les plafonds par modèle ne sont pas publiés sur la page publique.
- **Cloudflare Workers AI** : 10 000 « neurones »/jour gratuits (≈ 0,15 à 0,55 M de jetons/jour selon le modèle, calcul d'après leurs tarifs), pas d'entraînement ni de rétention des requêtes.
- **Groq** : gpt-oss-120b/20b gratuits, 8 000 jetons/min et 200 000 jetons/jour, données conservées jusqu'à 30 jours pour dépannage, stockage aux États-Unis.
- **OpenRouter** : variantes `:free` limitées à 50 requêtes/jour sans achat de crédits (1 000 avec 10 crédits) ; certains modèles gratuits peuvent entraîner sur vos entrées.

**Capacité** : un usage léger de 11 agents (33 exécutions/jour de ~35 000 jetons ≈ 1,2 M de jetons/jour) dépasse chaque offre gratuite prise seule (Groq ≈ 200 000/jour). Elles ne remplacent pas un moteur principal.

## 6. Changer de moteur sans reconstruire Archipel

État actuel : le serveur central ne sait demander qu'un travail `claude.text` à un worker, avec les modèles `opus|sonnet|haiku`. La branche `codex-runner` contient déjà un adaptateur de fournisseur (`createEngineProvider`) dont **l'idée** est réutilisable sans fusionner la branche.

Proposition (à valider, rien n'est codé) :
1. Remplacer le type de travail `claude.text` par `llm.text` avec un champ `provider` choisi dans une **liste fermée** (`claude-cli`, `openai-compatible`).
2. Un fournisseur = `{ id, base_url, modèle, référence de clé dans le magasin de secrets, capacités (outils : non ; web : non) }`. Le protocole « OpenAI-compatible » couvre Mistral, Groq, Gemini (mode compatible), OpenRouter, Cloudflare, Ollama/llama.cpp/vLLM.
3. Conserver les principes déjà en place : **aucun repli silencieux** vers un autre fournisseur, coût inconnu distinct de zéro, quota par fournisseur, filtrage des données avant envoi (`catalog-privacy`), journalisation de chaque exécution.
4. Choix par agent et par tâche (déjà présent pour le modèle Claude).

## 7. Estimation de coût API pour vos onze agents (aucun achat)

Prix officiels par million de jetons (entrée / sortie), lus le 06/12/2026 : **Claude Haiku 5.5** 0,10 $ / 0,50 $ (prompts ≤ 100 000 jetons) ; **Sonnet 5.5** 2 $ / 10 $ ; **Opus 5.5** 4 $ / 20 $ ; remise de 50 % en traitement par lot ; lecture du cache à ~10 % du prix d'entrée. Autres : gpt-6-luna 0,10 $ / 0,50 $ ; Mistral Small 4 0,15 $ / 0,60 $ ; Gemini 3.5 Flash-Lite 0,30 $ / 2,50 $. L'API Claude n'a ni offre gratuite ni essai en libre-service.

**Hypothèses (les miennes, à corriger par une mesure réelle)** : 30 000 jetons d'entrée et 5 000 de sortie par exécution ; le tokenizer des modèles récents compte environ 30 % de jetons en plus, non inclus. Aucune de ces valeurs n'a été mesurée : l'essai réel proposé dans `VALIDATION-AGENTS-CLAUDE-SCENARIO.md` fournirait les premiers chiffres.

| Scénario | Exécutions/jour | Haiku 5.5 | Mixte (Sonnet pour Alexander/Harper ≈ 20 %, Haiku le reste) | Sonnet 5.5 | Opus 5.5 |
|---|---|---|---|---|---|
| Léger (11 agents × 3) | 33 | ≈ 5 $/mois | ≈ 27 $/mois | ≈ 109 $/mois | ≈ 218 $/mois |
| Intense (2 M entrée + 0,3 M sortie par agent et par jour, hypothèse haute) | ≈ 730 équivalents | ≈ 115 $/mois | non calculé | ≈ 2 310 $/mois | non calculé |

Le quota du code (60 exécutions/jour) empêcherait déjà ce scénario intense. **Un cache des prompts, un traitement par lot (−50 %) et des modèles Haiku pour les spécialistes** sont les trois leviers principaux. Autres fournisseurs pour le scénario léger, à titre indicatif : gpt-6-luna ≈ 5,5 $/mois, Mistral Small 4 ≈ 7 $/mois, Gemini 3.5 Flash-Lite ≈ 21 $/mois.

Hébergement (prix HT lus le 06/12/2026) : Hetzner CX23 2 vCPU/4 Go **5,99 €** (page « actuellement indisponible » au moment de la lecture ; `docs/HOSTING.md` du 26/11 indiquait 5,49 €), CAX11 (Arm) 6,49 €, CX33 4 vCPU/8 Go 8,99 €, CX43 8 vCPU/16 Go 16,49 € ; sauvegardes à partir de 1,10 €/mois. OVHcloud VPS-1 2 vCore/4 Go : « à partir de » ≈ 4,5 $ (lecture partielle, moins sûre) contre 3,81 € HT le 26/11. Scaleway : page inaccessible (403), non revérifié.

## 8. Procédure de test Docker (à lancer plus tard)

Déjà disponible sans Docker : `node tools/docker-static-check.mjs` (56 contrôles) et `node --test test/docker-static.test.js`. Quand Docker sera démarré, dans cet ordre, sur une machine de recette et **jamais** avec la base réelle :

1. `docker build --tag archipel:recette .` ; relever digest de l'image Node et de l'image construite.
2. `docker compose -f deploy/compose.yaml config --quiet` puis `up -d --no-build` avec un hash de mot de passe de recette.
3. Vérifier : `/healthz`, refus anonyme des API, 11 agents, redémarrage (sessions invalidées), absence de fichier `.db` dans l'image (`docker run --rm archipel:recette find / -name '*.db'`), utilisateur 1000, racine en lecture seule.
4. Sauvegarde manuelle, **restauration sur un nouveau volume**, comparaison d'empreintes.
5. `docker compose down` **sans** `-v` sauf pour détruire la recette.

## 9. Sources officielles (consultées le 06/12/2026)

Anthropic : [Authentification Claude Code](https://code.claude.com/docs/en/authentication) · [Mode programmatique](https://code.claude.com/docs/en/headless) · [Coûts](https://code.claude.com/docs/en/costs) · [Légal et conformité](https://code.claude.com/docs/en/legal-and-compliance) · [Conditions grand public](https://www.anthropic.com/legal/consumer-terms) · [Commercial Terms](https://www.anthropic.com/legal/commercial-terms) · [Usage Policy](https://www.anthropic.com/legal/aup) · [Limites d'usage](https://support.claude.com/en/articles/11647753-how-do-usage-and-length-limits-work) · [Claude Code avec Pro/Max](https://support.claude.com/en/articles/11145838-use-claude-code-with-your-pro-max-or-ultra-plan) · [Claude Code avec Team](https://support.claude.com/en/articles/11845131) · [Usage credits](https://support.claude.com/en/articles/12429409-extra-usage-for-paid-claude-plans) · [Tarifs API](https://platform.claude.com/docs/en/about-claude/pricing) · [Offres](https://claude.com/pricing).
OpenAI : voir `docs/PHASE-7-REEVALUATION-2026-12-06.md` §5 ; [Tarifs API](https://developers.openai.com/api/docs/pricing).
Autres : [Gemini](https://aistudio.google.com/docs/pricing) · [Mistral](https://docs.mistral.ai/inference/pricing) · [Groq](https://console.groq.com/docs/rate-limits) · [OpenRouter](https://openrouter.ai/docs/api-reference/limits) · [Cloudflare Workers AI](https://developers.cloudflare.com/workers-ai/platform/pricing/) · [GitHub Models (arrêt)](https://docs.github.com/en/github-models/use-github-models/prototyping-with-ai-models) · [Ollama](https://docs.ollama.com/faq) · [Hetzner](https://www.hetzner.com/cloud/cost-optimized/) · [OVHcloud](https://www.ovhcloud.com/en/vps/).

## 10. Limites de cette recherche

- Pages lues par un agent de recherche ; certaines pages longues ont été partiellement résumées automatiquement (signalé dans le rapport OpenAI). Rien n'est un avis juridique : pour les points (A)/(C), **la source de référence est la page officielle**, à relire avant décision.
- La version des Conditions grand public lue est celle de l'EEE/Suisse ; je n'ai trouvé aucune autre version ni consulté l'historique des versions.
- Aucun débit CPU officiel n'a été trouvé pour les modèles ouverts : la voie F n'est pas chiffrée.
- Les estimations de coût reposent sur mes hypothèses de volume, pas sur une mesure.
