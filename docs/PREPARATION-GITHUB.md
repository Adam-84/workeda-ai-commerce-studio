# Préparation GitHub — `feat/browser-engine` vers `main` (rien n'est exécuté)

Rédigé le 9 décembre 2026. **Aucun push, aucune pull request, aucune fusion dans `main`, aucun déploiement n'a eu lieu.** Ce document ne fait que préparer. Chaque commande ci-dessous demande votre autorisation explicite au moment de l'exécuter.

## 1. État constaté (local)
- Dépôt distant : `origin` = `https://github.com/Adam-84/workeda-ai-commerce-studio.git`. La branche `feat/browser-engine` **n'existe pas** sur le distant (constat : voir le rapport 13.8 ter, section 7).
- `main` local : `472a920` (fusion de la PR n° 22). `feat/browser-engine` est **13 commits en avance, 0 en retard** sur `main` : la pull request se fusionnerait sans conflit et en avance rapide possible.
- Contenu : 152 fichiers, +13 134 / −127 lignes par rapport à `main` (au moment de la préparation ; le compte exact est dans la PR).
- Les 13 commits (au moment de la préparation, avant les commits de la 13.8 ter) : 10 commits d'audit et d'essais du 6 décembre (`3a4d8a1` … `2c38415`), puis `7057a0e` (Phase 12), `6c7a8f3` (Phase 13), `c4ed6ce` (fusion) et les commits de la 13.8 ter.
- `gh` n'est pas connecté sur cette machine : l'ouverture d'une PR demande `gh auth login` par vous (ou la création sur le site).
- Point de retour local : `pre-fusion/phase13-6c7a8f3` (branche locale, jamais poussée).

## 2. Contrôle avant tout push (refait le 9 décembre 2026)
À relancer **la veille et juste avant** le push, parce que de nouveaux rapports peuvent s'ajouter :
```powershell
# scan de motifs de secrets : script de la session (non versionné) ou, à défaut, les git grep ci-dessous
git diff main...feat/browser-engine --name-only
git grep -nIE "sk-[A-Za-z0-9_-]{12,}|eyJ[A-Za-z0-9_-]{15,}|AKIA[0-9A-Z]{12,}|-----BEGIN [A-Z ]*PRIVATE KEY" -- . ":(exclude)test" ":(exclude)docs/essais"
# remplacer les crochets par votre nom d'utilisateur Windows, votre e-mail et votre identifiant numérique GitHub (ne pas les écrire dans ce dépôt)
git grep -nIiE "<nom-utilisateur-windows>|<e-mail>|<identifiant-numerique>|[A-Z]:\\\\Users" -- . ":(exclude).git"
```
Résultat du 9 décembre 2026 sur les rapports bruts `docs/essais/*.json` (5 fichiers, ≈ 1 600 lignes) : **aucune** adresse e-mail, adresse IP, chemin de fichier, jeton, clé, empreinte hexadécimale longue, numéro de carte ni IBAN. Les 19 alertes du scan de la Phase 13 sont des données de test fictives (canari `sk-ARCHIPEL-CANARY`, carte de test 4111, mots de passe inventés), des jetons générés aléatoirement par le code ou des faux positifs (identifiants à zéros, coûts décimaux). **Le nom d'utilisateur Windows a été retiré des documents** (`%USERPROFILE%`). Les rapports de diagnostic du test Chromium (`archipel-test-diagnostics`) contiennent des chemins locaux : ils sont **hors du dépôt** et ne doivent jamais être ajoutés.
À noter : les 10 commits d'audit du 6 décembre et les commits de cette branche utilisent l'adresse « noreply » de GitHub comme auteur, et non une adresse personnelle.

## 3. Commandes (à exécuter plus tard, une par une, avec votre accord)
```powershell
# 1. Vérifier la branche et l'état
git -C "<worktree>" status --short
git -C "<worktree>" log --oneline main..feat/browser-engine

# 2. Pousser la branche (crée la branche distante ; ne touche pas main)
git -C "<worktree>" push -u origin feat/browser-engine

# 3. Ouvrir la pull request (après gh auth login), brouillon d'abord
gh pr create --base main --head feat/browser-engine --draft --title "feat: Browser System Archipel (Phase 13) + formation métier des agents (Phase 12)" --body-file docs/PR-PHASE-13.md
```
Recommandation : ouvrir la PR en **brouillon** (`--draft`), laisser tourner l'intégration continue du dépôt s'il y en a une, relire, puis seulement la passer en « prête ». **Ne jamais activer la fusion automatique** sans demande.

## 4. Problèmes connus (non masqués)
1. **Test Chromium intermittent** : cause établie (course entre la durée du test et l'expiration d'inactivité du moteur), corrigée dans le test, validée sur 20 suites complètes consécutives (avant correction : 3 échecs sur 14) ; le comportement du moteur (une lecture ne prolonge pas l'inactivité) est voulu et inchangé (rapport 13.8 ter, 2).
2. **Croissance du tas Node** : ≈ 1,6 Mo/min sous charge synthétique, sans plateau en 8 minutes ; cause non localisée (aucun instantané de tas) ; non conclu.
3. **Mesures faites sous Windows** (12 cœurs, 15,5 Go), pas sur un VPS 4 Go / 2 vCPU ; pics de CPU jusqu'à 4,5 cœurs : le démarrage simultané de deux Chromium sur 2 vCPU n'est pas démontré.
4. ~~**Maxime n'ouvre pas le navigateur**~~ — **corrigé après la revue de la PR n° 25** : le droit au navigateur est décidé par les parcours autorisés par le moteur, plus par le skill préchargé (le plafond de quatre Skills n'est pas touché).
5. **Les outils web natifs de la CLI Claude** (`WebSearch`, `WebFetch`) hors simulation ne sont pas couverts par un filtrage réseau indépendant ; la navigation publique via le moteur n'existe pas (pages fictives uniquement). Voir `docs/PHASE-14-PLAN.md`.
6. **Consignes privées** : les quatre champs sont traités comme privés pour une exécution exposée ; pas de partage par champ (choix du propriétaire en attente).
7. **Un seul modèle (haiku)** et des essais uniques par scénario : les coûts et économies mesurés (dont ceux de la mémoire) ne se généralisent pas.
8. **Cloud** : la lecture croisée des fins de ligne dépend de `core.autocrlf=true` (aucun `.gitattributes`) ; sans effet sur l'index mais les copies de skills peuvent différer par `CRLF` selon la machine (le test de validation les compare normalisées).
9. **Identifiants du compte Claude sur un serveur** : question de conditions d'usage à trancher avant tout déploiement (hors périmètre technique).

## 5. Résultats des tests (au 9 décembre 2026)
| Suite | Résultat |
| --- | --- |
| `feat/browser-engine`, avec Chrome et tests de bout en bout (`ARCHIPEL_BROWSER_CHANNEL=chrome ARCHIPEL_BROWSER_E2E=1 npm test`) | **794/794** ; 20 exécutions consécutives identiques après correction du test intermittent |
| Même branche, `npm test` sans Chrome | 765 réussis, 29 **ignorés** (les tests Chromium réels, jamais simulés), 0 échec |
| Phase 12 seule, dépôt principal (commit `7057a0e`) | 691/691 |
| Phase 13 seule (commit `6c7a8f3`) | 779/779 |
| Fusion (commit `c4ed6ce`) | 781/781 (une exécution à 780/781 : le test intermittent, depuis corrigé) |

Avant correction, le test « Chromium fictif : capacité, isolation, DOM, reprise et métriques » a échoué 5 fois sur 23 suites complètes (2 sur 9, puis 3 sur 14). Aucune exécution n'a été relancée « jusqu'à réussite » : chaque échec a été conservé et analysé.

## 6. Procédure de retour arrière
| Situation | Action |
| --- | --- |
| Avant le push (aujourd'hui) | `git branch -f feat/browser-engine pre-fusion/phase13-6c7a8f3` annule la fusion et les commits de la 13.8 ter (ou `git reset --hard pre-fusion/phase13-6c7a8f3` sur la branche) ; la Phase 12 reste sur `audit/validation-v3-2026-12-06` (`7057a0e`) |
| Après le push, avant la fusion de la PR | fermer la PR ; supprimer la branche distante : `git push origin --delete feat/browser-engine` (**seulement avec votre accord**) |
| Après la fusion dans `main` | `git revert -m 1 <commit de fusion>` crée un commit qui annule toute la PR ; on ne réécrit pas l'historique de `main` |
| Données | le diff de `src/` ne contient **aucun** `ALTER TABLE` ni `DROP TABLE` : seulement des `CREATE TABLE IF NOT EXISTS` (comptes, accès, état de navigation) et des `DELETE` d'entrées expirées dans ces tables. Un retour arrière du code laisse ces tables inutilisées, sans effet. Contrôle à refaire avant la fusion : `git diff main...feat/browser-engine -- src` filtré sur `ALTER|DROP` |
| Sauvegardes | `workeda-backups\2026-12-09-avant-phase-13-8-bis` et `…apres-phase-13-8-bis` (patchs, archives, SHA256) : **ne pas supprimer** |
| Arrêt d'urgence si déployé un jour | moteur `halted`, `hybrid` jamais activé, plafond de 2 non relevable |
