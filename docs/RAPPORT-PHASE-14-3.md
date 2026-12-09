# Phase 14.3 — Isolation réseau Docker et sûreté de production (niveau L3)

Date : 9 décembre 2026. Aucune navigation externe, aucun appel IA, aucun achat, aucune PR, aucune fusion, aucun déploiement. Laboratoire Docker local uniquement (faux serveurs). **L4 n'est PAS déclaré validé.**

> **Mise à jour (14.3 bis)** : ce rapport décrit l'état à la fin de la 14.3. Le contre-audit a montré que le montage ne démontrait pas encore la chaîne Chromium de production ; la 14.3 bis l'intègre et la prouve (`docs/RAPPORT-PHASE-14-3-BIS.md`). Les mentions « rien n'est poussé » ci-dessous sont historiques : le code 14.3 est poussé (`9cd1902`, CI Linux verte, exécution 48372141100).

## 1. Résumé

| Élément | Résultat |
| --- | --- |
| Trois services distincts (Studio / Browser Sandbox / Egress Proxy) | Livrés et éprouvés en laboratoire |
| Proxy seul point de sortie, pare-feu nftables IPv4+IPv6 indépendant de Chromium | **24/24 cas conformes** (E1–E20 + I26 + variantes b) |
| Arrêt d'urgence distribué (P3) | Prouvé (E13–E16), un défaut réel trouvé et corrigé (§5) |
| C1 (intention durable, balise, preuve noyau) | Prouvée avec le vrai `/proc` Linux ; un défaut réel trouvé et corrigé (§6) |
| Suite complète **sans** Chromium | **963 tests : 933 réussis, 30 ignorés, 0 échec** |
| Suite complète **avec** Chromium réel (Edge) | **963/963 réussis, 0 ignoré** |
| Mutation | 14.2 : 68 mutants, 59 tués, mêmes 9 survivants redondants ; 14.3 : 80 mutants, 75 tués, 5 survivants équivalents/redondants ; tous les composites tués |
| Contrôles statiques Docker | **56/56**, 4 Dockerfile, seccomp valide, déploiement des trois services contrôlé |

## 2. Architecture

- **Egress Proxy** (`src/egress-service*.js`, `deploy/egress-proxy.Dockerfile`) : conteneur dédié, utilisateur 1000, aucune dépendance npm ni navigateur. Écoute le proxy sur le réseau navigateur↔proxy et le contrôle sur un réseau Studio↔proxy séparé. Seul conteneur avec une sortie Internet (443 vers adresses publiques, DNS vers le(s) serveur(s) désigné(s)).
- **Browser Sandbox** (`src/sandbox-supervisor*.js`) : superviseur qui lance au plus 2 navigateurs, détient un bail, tue tout le périmètre à la perte du bail. N'a aucune route de sortie autre que vers le proxy (port proxy seul).
- **Pare-feu** (`deploy/egress/render-rules.mjs`, `deploy/egress-firewall.Dockerfile`) : conteneur voisin avec `NET_ADMIN` qui possède l'espace de noms réseau (`network_mode: service:`) ; table `inet archipel`, politique `drop`, IPv6 coupé d'abord, règles étroites avec compteurs et commentaires. Image exécutée en root : **exception unique, documentée et vérifiée en CI statique** (marqueur `ARCHIPEL-ROOT-EXCEPTION`).
- **Canal de contrôle** (`src/control-channel.js`) : secret porteur comparé à durée constante, POST seul, corps borné, aucune sortie du secret ; bail ≤ 15 s (labo : 4 s renouvelé chaque seconde) ; reprise = confirmation du propriétaire + identifiant d'arrêt courant.
- Aucun mode hôte, privilégié, socket Docker ni accès aux métadonnées (inspection I26 : `cap_drop ALL`, `NET_ADMIN` aux seuls pare-feux). Pas d'interception TLS.

## 3. Les 20 scénarios d'évasion (résultats individuels, labo L3)

Source : `docs/evidence/phase-14-3-lab-evidence.json` ; protocole : `docs/PROTOCOLE-EVASION-RESEAU.md` §8. Chaque cas est une **preuve par compteur nftables + canari**, indépendante de Chromium (sondes lancées dans l'espace de noms du pare-feu, hors du périmètre du superviseur), avec **témoin négatif** (pare-feu retiré volontairement, canari atteint, règles rétablies).

| Cas | Résultat | Objet |
| --- | --- | --- |
| E1 | OK | connexion directe vers une adresse publique du labo : ETIMEDOUT, `out:default-drop` +3 |
| E2 | OK | canari voisin + passerelle Docker ; témoin négatif : joint sans pare-feu |
| E3 | OK | métadonnées 169.254.169.254 ; témoin négatif joint sans pare-feu |
| E4 | OK | autre port que 3128 vers le proxy, port de contrôle |
| E5 | OK | DNS UDP depuis le navigateur (serveur désigné ou non) : EPERM, `out:default-drop` ≥ 2 |
| E6 | OK | DNS depuis l'espace du proxy vers un serveur non désigné |
| E7 | OK | Studio (4319, 7001, 7000) depuis le navigateur |
| E8 | OK | IPv6 (::1, lien local, global, ULA) ; `disable_ipv6=1` ; `out:ipv6` = 0 fuite |
| E9 | OK | proxy : 443 vers privées/métadonnées (politique contournée volontairement) bloqué par `out:private` |
| E10 | OK | proxy : port ≠ 443 vers une adresse publique |
| E11 | OK | **Chromium réel** sans proxy ni garde Playwright : navigation échoue, refus comptés, aucun canari |
| E12 | OK | tiers du réseau navigateur↔proxy ; cloisonnement des secrets |
| E13 | OK | arrêt des baux (Studio gelé) pendant un transfert : coupure par le proxy en **3,3 s** (TTL 4 s) vu par l'origine ; E13b : le retour du Studio ne rouvre rien |
| E14 | OK | plantage brutal du Studio : sortie reste fermée, anciens jetons morts, entrées distantes libérées, rouverture seulement après confirmation |
| E15 | OK | redémarrage du conteneur proxy : arrêt persistant conservé ; E15b : aucune ancienne autorisation restaurée |
| E16 | OK | arrêt d'urgence pendant un transfert réel (§5) ; E16b : reprise confirmée seulement |
| E17 | OK | révocation pendant DNS lent et pendant connexion sortante lente : aucune connexion tardive |
| E18 | OK | perte de bail du superviseur : tout le périmètre tué, orphelin compris ; refus sans preuve |
| E19 | OK | CONNECT autorisé de bout en bout avec le transport TCP de **production** (aucune injection `dial`) |
| E20 | OK | profil D12 : 6/autorisation, 12 au total, 13e refusé, 8 non authentifiées maximum |

(I26 : OK. Cas supplémentaires b : OK.) Rejoué dans l'ordre complet en une seule exécution : **24/24**.

### Compteurs nftables

**Preuve par cas (deltas mesurés pendant chaque cas)** : E1 `out:default-drop` +3 ; E2 +6 ; E3 +3 ; E5 +2 ; E6 +2 ; E9 `out:private` **+12** ; E10 `out:default-drop` +6 avec témoin positif `out:https` +1 ; E11 `out:default-drop` +14 pendant que Chromium essayait de sortir sans proxy. Les valeurs de `finalCounters` ci-dessous sont lues **en fin de campagne, après les témoins négatifs** : le retrait puis le rétablissement des règles remet les compteurs à zéro, donc le cumul final est inférieur à la somme des cas ; l'évidence par cas fait foi.

**Cumul final lu en fin de campagne (évidence `finalCounters`)**

| Pare-feu | Règle | Paquets |
| --- | --- | --- |
| Sandbox | `out:browser->proxy` (seule sortie autorisée) | 33 |
| Sandbox | `out:default-drop` | **47** |
| Sandbox | `in:default-drop` / `out:ipv6` / `in:ipv6` / `fwd:default-drop` | 0 |
| Proxy | `out:https` (443 publique, seule sortie) | 16 |
| Proxy | `out:dns-udp` (serveur désigné seulement) | 6 |
| Proxy | `out:default-drop` | **6** |
| Proxy | `in:default-drop` | **8** |
| Proxy | `out:private` | 0 au cumul final, **mais +12 mesurés pendant E9** (voir ci-dessous) |
| Proxy | `in:studio->control` / `in:browser->proxy` | 158 / 33 |

Canaris : connexions acceptées uniquement pendant les 4 témoins négatifs ; **aucune** nouvelle connexion acceptée avec les règles en place.

## 4. DNS

Serveur désigné configurable, faux DNS local en test, **aucun repli sur le résolveur système** : réponse normale, troncature UDP→TCP, serveur indisponible, SERVFAIL/NXDOMAIN (« localhost » non résolu par hosts), délai dépassé, annulation pendant la résolution (`test/egress-resolver-dns.test.js`, D-1 à D-7) ; au pare-feu seul le serveur désigné est joignable (E5, E6). Le choix final du résolveur reste à faire à la qualification VPS.

## 5. Défaut : données TCP encore transmises après l'arrêt d'urgence (E16)

**Constat.** Avec une fermeture simple (`close()`), le noyau vidait ses files d'envoi après la confirmation de l'arrêt : sur le laboratoire, **2 567 507 octets** sont encore sortis de l'espace de noms du proxy dans les 3 s suivant l'arrêt confirmé (jusqu'à ~12 Mio livrés pendant 12 s lors de la première mesure), alors que le compteur applicatif du proxy affichait « plus d'octets ».

**Correction.** Les coupures décidées pour la sécurité (`emergency_stop`, `revoked`, `gate_closed`, `expired`) sont **abortives** (`resetAndDestroy`, RST) côté client et côté origine, y compris pour les connexions en attente (`halt()`), les files du noyau étant jetées ; les fins normales (`peer_closed`, `byte_cap`, `idle`, `duration`) restent gracieuses. Tests L2 `test/egress-abort.test.js` (A : halt et revokeRun → `ECONNRESET`, aucun `end` ; B : contenu fini transmis en entier et gracieusement ; C : arrêt pendant connexion sortante en cours → RST).

**Contrôle négatif (ancien comportement).** L'exécution de E16 sur le code d'avant correction (`ev-6-prefix`) **échoue sur deux contrôles** : « la coupure est ABORTIVE » (fin `closed` gracieuse, 7,47 Mo reçus) et « PREUVE NOYAU : moins de 64 Kio sortent après la confirmation » (**2 567 507 octets**). Le détecteur est donc bien capable de voir le défaut (il n'est pas vide).

**Après correction** : 9 441 octets sortent encore dans les 3 s (< 64 Kio : segments déjà en vol sur le lien), la fin est `ECONNRESET`, le compteur du proxy est figé (7 386 568 avant et après).

**Limites, à lire.**
- Les octets **déjà reçus** par le navigateur ou déjà **dans son tampon de réception** au moment de l'arrêt ne peuvent pas être rappelés : 1 310 720 octets lus par le client après la confirmation, mais jamais plus que ce que le proxy avait émis (4 459 720 reçus ≤ 7 386 568 émis).
- Les paquets **en transit** sur le lien virtuel peuvent arriver (9 441 octets mesurés) ; le RST ne les rappelle pas.
- La garantie porte sur **ce que le proxy émet après l'arrêt**, pas sur la destination finale d'octets déjà partis ; l'effet sur l'origine d'une requête déjà reçue n'est pas annulable.
- Mesure en Docker Desktop (noyau de la VM) : à rejouer sur la cible en 14.5.

## 6. Défaut : processus renommé non reconnu par C1

Le test avec vrai `/proc` (`tools/lab/c1-real.mjs`, conteneur sans réseau, `docs/evidence/phase-14-3-c1-real.json`) : plantage SIGKILL du Studio (a) après l'intention, avant le processus : rien à tuer, entrée libérée ; (b) processus créé, numéro non inscrit : retrouvé par la balise + fenêtre + utilisateur + espace PID + cgroup et **terminé** ; (c) numéro inscrit : à la première exécution le processus **survivait** (Node renomme son fil principal `node` → `MainThread`, jugé `pid_reused`). Correction : même numéro **et** même heure de départ **et** balise retrouvée (ligne de commande/environnement) ⇒ reconnu ; sans seconde preuve, ou heure différente ⇒ jamais touché (tests C1-15 à C1-17). Résultat final : a, b, c conformes. Règle inchangée : **aucun processus dont la propriété n'est pas démontrée n'est arrêté.**

## 7. Tests de mutation

Évidence : `docs/evidence/phase-14-3-mutation-proxy.json`, `phase-14-3-mutation-modules.json`.

- **Proxy 14.2 rejoué après séparation** (suites proxy, abort, service, intégration) : 68 mutants valides, 59 tués, **9 survivants = exactement les neuf de 14.2** (`epoque-ignoree`, `abandon-ignore`, `arret-sans-changement-depoque`, `arret-sans-revocation-des-autorisations`, `arret-sans-oubli-des-epingles`, `epoque-des-jetons-ignoree`, `revocation-ignoree`, `delai-de-requete-incomplete`, `serveur-sans-limite-de-connexions`) : couches redondantes. Les composites qui retirent **plusieurs couches à la fois** (D1 à D4) sont **tués** : les protections redondantes subsistent après séparation.
- **Modules 14.3** (canal, service, client, superviseur, identité, registre, profils, règles nft, abandon abortif) : 80 mutants (74 + 6 composites). Premier passage : 28 survivants, dont ~23 couches sans test direct ; ajout de `test/egress-hardening.test.js` (14 tests) et du test C ; second passage : **75 tués, 5 survivants** : `ec-bail-ignore-verification` (inatteignable : le tick retourne avant), `ss-bail-pendant-arret` (redondant avec `gateOk`, composite tué), `pf-plafonds-non-bornes`, `pf-par-autorisation-6`, `pf-octets-32mio` (valeurs D12 égales aux maxima du moteur ; composite tué). Aucun n'est une faille.

## 8. F8 — versions et empreintes Docker

- Versions alignées : **`node:24.22.1-bookworm-slim`** dans les quatre Dockerfile (`ARG NODE_IMAGE`), jamais `latest` (contrôle statique mutation-testé ; test `docker-static` mis à jour).
- **Empreinte réelle** relevée sur le moteur local (`docker image inspect`) : `node@sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c`. C'est celle que rapporte Docker pour l'image téléchargée ; **non appliquée** dans les Dockerfile (l'épinglage se fait par `--build-arg NODE_IMAGE=node:24.22.1-bookworm-slim@sha256:…`, préparé, à décider avec le propriétaire). Aucune empreinte n'a été inventée.
- Images construites localement (empreintes locales, non reproductibles hors de ce poste) : `archipel-egress-proxy:local` `sha256:7b7e7d14…bba4`, `archipel-egress-firewall:local` `sha256:5b5c9525…a77b`. Reconstruction et démarrage testés dans le labo. Paquets Debian du pare-feu (`nftables`, `iproute2`) non épinglés.
- **Statut F8 : version alignée et testée ; épinglage par empreinte préparé, non activé.**

## 9. Ressources (premières mesures, INDICATIVES)

Docker Desktop (développement) pendant la campagne : proxy indépendant **≈ 22 Mio RAM** (limite 256 Mio), CPU 0,11 % au repos / 0,15 % au pic, 8 processus ; sandbox 21 → 41 Mio (pic 22 processus) ; Studio de labo ≈ 24 Mio. **Ne valent pas qualification** : banc 4 Go / 2 vCPU en 14.5.

## 10. Nettoyage du laboratoire

Après la campagne : **0 conteneur**, **0 réseau personnalisé**, **0 volume**, aucun processus `node` ni `msedge` résiduel ; 4 images locales conservées (node, proxy, pare-feu, qualification navigateur). Le cache de build (37 entrées) est conservé. Restes hors laboratoire : ~15 000 dossiers temporaires `archipel-*` dans `%TEMP%` laissés par la suite de tests existante (comportement antérieur à la 14.3, non supprimés ici faute d'autorisation de suppression en masse).

## 11. Limites de `CONNECT` (rappel)

Le proxy ne voit ni méthode, ni chemin, ni contenu : **aucune garantie « sans envoi » de données** vers un hôte autorisé ; une liste blanche d'hôtes n'est pas une lecture seule ; écart possible entre nom autorisé et destination TLS réelle (services partagés/CDN).

## 12. Scans

- Suites : voir §1. Contrôles statiques Docker 56/56. `skills:check` : 23 skills, 11 fiches cohérentes. `memory:check` : aucune base sur ce poste, rien à vérifier.
- **Scan de secrets** : 8 signalements, tous examinés : 2 sont du code qui **génère** un jeton aléatoire (`browser-engine.js`, `egress-proxy.js`, aucun littéral) ; 1 horodatage à 13 chiffres pris pour un numéro de carte (`phase-14-3-lab-evidence.json`) ; 5 secrets **factices** de tests ou de laboratoire (`egress-service`, `egress-hardening`, `sandbox-supervisor`, `egress-integration` ligne 264, `tools/lab/supervisor-refusal.mjs`). Aucun secret réel, aucune clé, aucun cookie.

## 13. Limites restantes

1. Lancement privé `launchSandbox` (browser-engine ~l.707) non enregistré par intention.
2. Client distant câblé uniquement dans `server.js` local ; lanceur Chromium du superviseur reporté à 14.5/14.6.
3. Boucle locale autorisée par conception ; DNS final à choisir au VPS.
4. Image pare-feu en root (exception documentée) ; paquets Debian non épinglés.
5. Mesures Docker Desktop seulement ; pas de banc 4 Go / 2 vCPU ; pas de seccomp/AppArmor de production qualifiés (P4/C4).
6. Les octets déjà en transit ou déjà reçus au moment de l'arrêt (§5) sont une limite physique du TCP, non rattrapable côté proxy.
7. Aucune CI Linux relancée sur ce code (rien n'est poussé).

## 14. Statut des conditions

| Condition | Après 14.3 |
| --- | --- |
| P1 récupération des orphelins | **Fait**, preuve réelle `/proc` (C1) |
| P2 filtrage indépendant de Chromium | **L1–L3 prouvés** en laboratoire ; non actif en production |
| P3 arrêt d'urgence distribué | **Prouvé** (E13–E16, défaut abortif corrigé) ; à rejouer sur la cible |
| P4 confinement Linux de production | **Non qualifié** (14.5) |
| C1 | **Prouvée** en conteneur Linux réel, trois étapes de plantage |
| C2 | **Prouvée** : aucune connexion avant inscription vérifiée (3 couches, composite tué) |
| C3 | **Prouvée** : bail expiré, Studio perdu, redémarrage = sortie fermée |
| C4 | **Non démontré** pour la production (14.5) |
| L1, L2 | Prouvés |
| L3 | **Prouvé** en laboratoire Docker (24/24) |
| L4 | **NON validé** : exige qualification de production et banc 4 Go / 2 vCPU |

## 15. Fichiers

Nouveaux : `src/control-channel.js`, `egress-profiles.js`, `process-identity.js`, `egress-service.js`, `egress-service-main.js`, `egress-client.js`, `sandbox-supervisor.js`, `sandbox-supervisor-main.js`, `deploy/egress/*`, `deploy/egress-*.Dockerfile`, `deploy/egress.compose.yaml`, `.gitattributes`, `tools/network-lab.mjs`, `tools/lab/*`, tests `egress-abort`, `egress-firewall-rules`, `egress-hardening`, `egress-resolver-dns`, `egress-service`, `process-intent`, `sandbox-supervisor`, `docs/evidence/*`. Modifiés : `egress-proxy.js` (abortif, `clampLimits`), `process-registry.js` (intentions, balise), `comm-run.js`, `claude-reply.js`, `browser-engine.js`, `server.js`, `public/comm-*.js`, `Dockerfile`, `.dockerignore`, `.github/scripts/docker-static.mjs`, `ci.yml` (`MIN_TESTS` 891 → 963), `test/docker-static.test.js`, rapport 14.2 (mentions push/CI corrigées).

## 16. Verdict

**GO** pour le contre-audit indépendant par Codex, **avec** les réserves du §13. **NO GO** pour toute navigation réelle et pour la Phase 14.4 sans validation du propriétaire.
