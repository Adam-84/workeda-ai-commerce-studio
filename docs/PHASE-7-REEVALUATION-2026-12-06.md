# Phase 7 : réévaluation avec Codex CLI 0.174.0 (6 décembre 2026)

**Verdict : le runner Codex reste désactivé (refus fermé). PAL MCP reste désactivé. Aucune branche n'a été fusionnée.**
Les trois blocages identifiés le 22/11/2026 (testés sur 0.164.0) ne sont pas levés de façon démontrée. L'un d'eux (skills du vrai profil) est reproduit tel quel sur 0.174.0, sans aucun appel de modèle.

## 1. Ce qui a été examiné

| Source | Usage |
|---|---|
| `codex --version`, `codex --help`, `codex exec --help`, `codex sandbox --help`, `codex features list`, `codex doctor`, `codex debug prompt-input` | Aide et état local de la **0.174.0** (aucun appel de modèle) |
| `git show`/`git diff` des branches `origin/codex-runner` (+5 / −60 commits) et `origin/pal-hardening` (+10 / −60) | Lecture seule ; `docs/CODEX-RUNNER.md`, `docs/PAL-HARDENING.md`, sondes `test/codex-*.test.js` |
| `npm run codex:watch` (lecture publique npm + GitHub) | Notes de 0.165 à 0.174 : baseline testée **0.164.0**, dernière stable **0.174.0** |
| Documentation officielle (voir §5) | Isolation, authentification, conditions |

Aucune des deux branches n'a été fusionnée, rebasée ni modifiée. Elles ont 60 commits de retard sur `main` : toute reprise passera par une branche d'essai séparée.

## 2. Les trois blocages face à la 0.174.0

| Blocage | Ce que montrent les sources | Niveau de preuve | État |
|---|---|---|---|
| **1. Catalogue d'outils intégrés non restreint** | Des indicateurs existent : `features.shell_tool`, `unified_exec`, `plugins`, `apps`, `hooks`, `sleep_tool` sont désormais listés ; `multi_agent` est « deprecated » ; `agents.enabled` (0.168) désactive les outils de sous-agents ; `skill_search` est « removed ». Aucun indicateur ne garantit un catalogue **vide** | Documentation et notes de version seulement. Sonde du vrai client (faux fournisseur local) **non rejouée** : refusée par la couche de permissions de cette session, non contournée | Non levé |
| **2. Skills et configuration du profil utilisateur envoyés au modèle** | **Reproduit** : depuis un dossier vide, `codex debug prompt-input` produit environ **88 Ko** d'entrée visible par le modèle, citant `~/.codex/skills`, `~/.codex/skills/.system` et un cache de plugins. Avec `CODEX_HOME`, `HOME` et `USERPROFILE` redirigés vers des dossiers vides **et** `shell_tool`, `unified_exec`, `plugins`, `apps`, `hooks` coupés : l'entrée reste d'environ **67 Ko** et cite toujours le vrai `C:/Users/<profil>/.agents/skills` (Windows résout le profil par l'API, pas par les variables d'environnement) | **Démontré localement, sans modèle** (commande reproductible ci-dessous) | **Persistant sur 0.174.0** |
| **3. Réseau limité à un fournisseur unique** | `features.network_proxy` : « experimental », **désactivé**. Documentation officielle : le proxy ne contraint que les sous-processus de commande, quand leur réseau est déjà actif ; il ne filtre ni les requêtes du modèle, ni MCP, ni la recherche web, ni le navigateur | Documentation officielle (via un résumé) | Non levé |

Reproduction du blocage 2 (aucun modèle, aucun compte, aucun réseau d'IA ; sortie écrite dans un fichier, contenu non affiché) :

```powershell
mkdir $env:TEMP\codex-empty; cd $env:TEMP\codex-empty
codex debug prompt-input "PROBE-FICTIVE" > $env:TEMP\prompt-input.json
Select-String -Path $env:TEMP\prompt-input.json -Pattern 'skills' -SimpleMatch | Select-Object -First 5
```

## 3. Pourquoi l'isolation reste insuffisante pour Archipel

1. Les skills et instructions de **votre vrai profil** partent dans la requête au modèle, même quand le dossier de travail est vide et que l'environnement est redirigé. Pour des agents Workeda, c'est une fuite de contexte hors de votre contrôle.
2. Le réseau du client ne peut pas être limité à un seul hôte par un réglage du client lui-même.
3. Le catalogue d'outils annoncé au modèle ne devient pas vide par configuration documentée.
4. **Conditions d'utilisation** (voir §5) : l'automatisation avec un abonnement ChatGPT Plus n'est ni expressément autorisée ni interdite ; la documentation officielle recommande la clé API pour les usages programmatiques. L'usage non supervisé avec Plus reste donc une zone grise, même si la technique le permet.
5. Le `codex-runner` de la branche suppose Windows/MXC ; l'étude de cette branche conclut déjà « verdict insuffisant ».

## 4. Intégration sécurisée possible plus tard : seulement avec une frontière d'isolation externe

Une intégration crédible exige que **l'isolation ne dépende pas du client Codex** : un conteneur Linux dédié, sans profil utilisateur réel (`CODEX_HOME` et `~/.agents` vides, cela étant vérifiable sous Linux où la résolution du profil suit `HOME`), réseau sortant filtré par le conteneur ou l'hôte (un seul hôte fournisseur), système de fichiers en lecture seule, aucun secret Archipel dans l'environnement, authentification dédiée. Le client Codex y tournerait avec ses protections natives (bubblewrap/seccomp sous Linux) **en plus** de la frontière du conteneur.

Preuves reproductibles à produire avant d'autoriser quoi que ce soit (rien n'est lancé aujourd'hui, Docker étant arrêté) :

1. `codex debug prompt-input` dans le conteneur : aucune racine de skills hors du dossier fourni.
2. Sonde du faux fournisseur local (`test/codex-client-catalog.test.js` de `pal-hardening`) rejouée **dans** le conteneur sur 0.174.0 : catalogue et skills observés.
3. Test de sortie réseau : seul le fournisseur est joignable (second hôte et `127.0.0.2` refusés).
4. Test d'écriture hors du dossier de travail refusé.
5. Mise à jour de `tools/codex-watch/baseline.json` seulement après ces preuves.

Option d'authentification, à décider par vous, **après** lecture des conditions : (a) clé API OpenAI (payante, recommandée par la documentation officielle pour l'automatisation) ; (b) abonnement ChatGPT Plus (non précisé par les conditions pour un usage serveur ; ne pas copier `auth.json` sans accord). Aucun des deux n'est utilisé ici.

## 5. Sources officielles consultées (6 décembre 2026)

Les pages `developers.openai.com/codex/*` redirigent désormais (HTTP 308) vers `learn.chatgpt.com/docs/*`. Plusieurs pages ont été lues en partie par résumé automatique ; les constats concernés sont à relire sur la page avant tout usage contractuel.

- Authentification et usage sans interface : <https://learn.chatgpt.com/docs/auth> : `codex login --device-auth` (bêta, à activer côté compte), copie de `~/.codex/auth.json` ou redirection du port 1455 par SSH ; « Treat ~/.codex/auth.json like a password » ; clé API recommandée pour les flux programmatiques.
- Mode non interactif et CI : <https://learn.chatgpt.com/docs/non-interactive-mode> ; GitHub Action (clé API seulement) : <https://learn.chatgpt.com/docs/github-action>.
- Sécurité et approbations : <https://learn.chatgpt.com/docs/agent-approvals-security> : réseau coupé par défaut en local, bac à sable `bwrap` + `seccomp` (Linux), MXC (Windows), `.git`/`.codex`/`.agents` en lecture seule même en écriture de l'espace de travail, `network_proxy` limité aux sous-processus.
- Skills : <https://learn.chatgpt.com/docs/build-skills> : dépôt `.agents/skills`, utilisateur `$HOME/.agents/skills`, administrateur `/etc/codex/skills`.
- Tarifs et limites Plus : <https://learn.chatgpt.com/docs/pricing> ; aide : <https://help.openai.com/en/articles/11369540-codex-in-chatgpt>.
- Conditions d'utilisation (version EEE, mise à jour le 16/01/2026) : <https://openai.com/policies/terms-of-use/> : interdiction du partage d'identifiants et de l'extraction automatisée ou programmatique de données ou de sorties ; rien de précis sur Codex, un serveur distant ou le nombre d'appareils.
- Dépôt : <https://github.com/openai/codex> (Apache-2.0).

## 6. Limites de cette réévaluation

- La sonde du vrai client contre le faux fournisseur n'a **pas** été rejouée : l'exécution a été refusée par les permissions de la session et je ne l'ai pas contournée. Pour la rejouer vous-même (opt-in, clé factice, `CODEX_HOME` temporaire, jamais OpenAI), extraire `origin/pal-hardening` dans un dossier jetable puis : `$env:ARCHIPEL_CODEX_PROBES=1; node --test test/codex-client-catalog.test.js`.
- Les points 1 et 3 reposent sur la documentation et les notes de version, pas sur une observation faite aujourd'hui.
- Codex Watch (rapport du 06/12/2026) signale 0.165 à 0.174 comme « pertinentes » par mots-clés : détection heuristique, lecture humaine nécessaire.
- Le fichier `.github/workflows/codex-watch.yml` est présent dans `main`. Son activité côté GitHub (planification, issues) n'a pas été vérifiée ici.

## 7. Statut de la phase 7 après la finalisation V3 (6 décembre 2026)

- **Le runner autonome Codex reste désactivé.** Aucune exécution Codex n'est lancée par Archipel ; aucun jeton OpenAI n'est utilisé. Condition de réouverture : la frontière d'isolation externe et les cinq preuves de la section 4, puis votre autorisation.
- **La sonde refusée par les permissions n'a pas été relancée** ni contournée (cf. section 6). Elle reste une procédure à exécuter par vous, en opt-in.
- **Codex Watch reste opérationnel** : rapport, référence (`tools/codex-watch/baseline.json`) et tests inchangés ; la détection est heuristique (mots-clés) et exige une lecture humaine.
- **Limites restantes** : (1) blocage n°2 reproduit sur 0.174.0 par documentation, non réobservé aujourd'hui ; (2) authentification serveur (clé API ou abonnement) non décidée ; (3) isolation conteneur non construite.
- **Cette phase ne bloque plus le reste du travail** : les autres chantiers (quotas, mémoire, automatisations, PWA, cloud) n'en dépendent pas ; l'intégration Codex est reportée jusqu'à ces décisions.
