# Phase 14.1 — Module de décision SSRF, DNS et IP (niveau L1)

Rapport du 9 décembre 2026. Branche `phase-14/navigation-reelle`, après la validation de la Phase 14.0 par le propriétaire. **Rien n'est poussé, aucune PR, aucune fusion.** Aucun accès Internet, aucun appel à un modèle, aucun achat, aucun déploiement, aucune modification Shopify. PAL MCP et le runner autonome Codex restent désactivés ; `isolated` reste le mode par défaut ; deux navigateurs simultanés au plus.

## 1. Résumé

| Question | Réponse |
| --- | --- |
| Qu'est-ce qui est livré ? | `src/egress-policy.js` : un module **pur** qui décide si une destination est autorisée (il n'ouvre aucune connexion). Le protocole de preuve `docs/PROTOCOLE-EVASION-RESEAU.md`, écrit **avant** le code. 12 tests, **220 cas adverses** exécutés (plancher du propriétaire : 60 ; plancher du protocole : 121). |
| Est-ce utilisé à l'exécution ? | **Non.** Aucun code d'exécution ne l'appelle : la sécurité réseau reste « aucun réseau du tout » (proxy mort, aucune résolution). Le module sera branché au proxy en 14.2. |
| Qu'est-ce qui est prouvé ? | Le niveau **L1** : la logique de décision, sans réseau. Pas L2 (proxy réel), L3 (pare-feu du conteneur), L4 (conteneur de production). |
| Régression | Suite complète 850/850 sous Windows avec Chromium (838 avant + 12) ; CI Linux verte. Voir section 6. |
| Conditions obligatoires | C3 (porte de sécurité) : **fonction livrée et testée**, à brancher en 14.2. C1, C2, C4 : **non commencées**. |

## 2. Ce que le module décide

```
décision(url ou « hôte:port », session)
  0. porte de sécurité C3 fermée ?                    → egress_closed
  1. session absente ?                                 → session_required
  2. syntaxe : caractères masqués, schéma https, identifiants, IP littérale,
     port 443, nom valide, nom non réservé             → codes stables
  3. liste blanche : domaine EXACT (ASCII normalisé)  → not_allowlisted (out_of_scope en redirection)
  4. résolution (injectée, plafonnée à 2 s) :
       ≤ 8 réponses, toutes bien formées, TOUTES publiques, IPv6 écarté par défaut
  5. adresse validée = adresse ÉPINGLÉE pour cette session (TTL 30 s)  →  allow + { host, port, address, family }
```

- **Aucune résolution pour un domaine non listé** (test : le résolveur n'est même pas appelé).
- **Une seule résolution par décision** ; l'adresse à utiliser pour la connexion est celle qui a été validée (invariant I4).
- **Redirections** : `decideRedirect({ from, location, hops, session })` repasse par toutes les règles ; plafond de 5 sauts ; la décision **ne renvoie jamais l'URL** (chemin et requête restent chez l'appelant).
- **Journal** borné (200 entrées par défaut) : `{ t, host, port, allow, reason }`, sans chemin, requête, identifiants ni en-têtes ; l'hôte n'est conservé que s'il a passé la syntaxe.
- **`egressGate(status)`** (condition C3) lit l'état de `GET /api/comm/emergency-status` et ferme la sortie si : état illisible, arrêt d'urgence actif, récupération en cours ou jamais faite, processus résiduel ou non identifié, erreurs de récupération, registre corrompu ou absent, table des processus indisponible, erreurs d'écriture du registre. Des orphelins **arrêtés avec succès** ne ferment pas la porte. Une porte qui lève une exception ou renvoie autre chose que `{ open: true }` est **fermée**.

## 3. Décisions de conception (à valider)

| # | Décision | Pourquoi |
| --- | --- | --- |
| D1 | **IPv6 désactivé par défaut** (recommandation du plan 1.3, option a). Activé, il subit les mêmes règles : n'est publique que `2000::/3` moins les exclusions (le **défaut est le refus**, donc une allocation future inconnue est refusée). | Le plus sûr au départ ; coût : quelques sites IPv6 seuls. |
| D2 | **Une seule adresse non publique dans une réponse DNS refuse toute la réponse**, même si les autres sont publiques et même pour une adresse IPv6 écartée. | Une réponse piégée ne se « trie » pas : c'est la signature d'un rebinding ou d'une mauvaise configuration. |
| D3 | **Le port 80 n'est pas accepté** ; une redirection vers `http:` est refusée (le moteur réécrit lui-même en https). Écart assumé par rapport au plan 1.1 (« 80 seulement pour redirection vers https ») : le protocole a été corrigé en conséquence. | Un seul port, une seule surface. |
| D4 | **Aucune IP littérale, même publique**, aucun joker, aucune entrée à un seul niveau dans la liste blanche. | Domaine exact voulu par le plan ; une IP littérale contourne la liste blanche par nom. |
| D5 | Les caractères de contrôle, l'espace, `\` et `%` (dans l'hôte) sont refusés **avant** l'analyse d'URL. | Constat vérifié sur Node 24 : `new URL('https://exam\nple.com/')` donne `example.com` (suppression silencieuse) et `%65xample.com` est décodé. Sans ce contrôle, un nom masqué passerait la liste blanche. |
| D6 | `lookup` est **injecté** ; le module n'importe que `node:net` (`isIP`) et `node:url` (conversion punycode). Un test lit le source et interdit tout autre module réseau et tout appel de connexion. | Preuve de pureté : le module ne peut pas sortir. |
| D7 | `session` est **obligatoire** ; une épingle n'est jamais partagée entre sessions. | Anti-rebinding (I5). |
| D8 | Les suffixes `localhost, local, localdomain, internal, lan, home, corp, intranet, private, test, example, invalid, onion, arpa, alt` sont refusés, ainsi que tout nom sans point. | Réseaux internes, noms de service Docker, domaines réservés. |

## 4. Preuve : catalogue de cas adverses

| Cat. | Contenu | Cas exécutés |
| --- | --- | --- |
| A | IPv4 non publiques (24 plages, bornes) + 14 témoins publics | 24 |
| B | IPv6 non publiques et formes détournées : mappée, compatible, SIIT, NAT64, 6to4, Teredo, ISATAP, `2001::/23`… + 3 témoins publics | 31 |
| C | Syntaxe d'hôte : décimal, hexadécimal, octal, abrégé, idéographique, crochets, zones, noms internes, étiquettes, caractères masqués + 5 témoins légitimes | 43 |
| D | Schéma, identifiants, ports, autorités `CONNECT` | 35 |
| E | Liste blanche : exact seulement, entrées invalides | 29 |
| F | Résolution : mixte, vide, trop longue, mal formée, en erreur, en retard, IPv6 | 14 |
| G | Rebinding : épingle, expiration, va-et-vient, sessions, une résolution par décision | 8 |
| H | Redirections : 7 formes de destination interdites, relative, `//hôte`, plafond, domaine listé résolu en privé | 20 |
| I | Porte C3 (12 états) | 12 |
| J | Journal : aucune fuite, borné, copie défensive | 4 |
| | **Total** | **220** |

Les témoins (adresses et domaines légitimes qui **doivent** passer) sont dans les mêmes tests : un module qui refuserait tout ne serait pas accepté.

### Test de mutation (la preuve que les tests détectent de vraies failles)
J'ai injecté **21 défauts** dans le module, un à la fois (IPv4 mappée acceptée, épingle anti-rebinding désactivée, une seule adresse privée tolérée, liste blanche par suffixe, NAT64 accepté, ISATAP accepté, IPv6 activé par défaut, plage 172.16/12 rognée, port non vérifié, identifiants tolérés, noms réservés tolérés, plafond de redirections ignoré, délai de résolution supprimé, session facultative, journal qui garde l'URL, porte C3 trop permissive, contrôles de caractères masqués retirés à trois endroits, etc.).
- **Premier passage : 2 survivants.** Aucun test ne couvrait les caractères masqués dans l'autorité `CONNECT` ni dans un en-tête `Location`. C'était un **vrai trou** : `exam\nple.com:443` aurait été accepté comme `example.com`.
- Cas ajoutés (6 autorités, 7 redirections) → **21 mutants détectés sur 21, 0 survivant**.

## 5. Écarts par rapport au protocole et au plan
- **Port 80** : voir D3 (plan et protocole alignés).
- **Catalogue** : le protocole fixait 121 cas minimum, 220 exécutés (la table de redirection et de syntaxe a été enrichie par le test de mutation).
- Aucune autre divergence.

## 6. Résultats de régression
| Contrôle | Résultat |
| --- | --- |
| Tests ciblés `test/egress-policy.test.js` | 12/12 (220 cas adverses) |
| Test de mutation | 21 défauts injectés, 21 détectés, 0 survivant (après comblement de 2 trous de couverture) |
| Suite complète, Windows, avec Chromium | **850/850**, 0 ignoré, 0 échec (838 avant + 12) |
| Suite complète, Windows, sans Chromium | 850 tests, 820 réussis, 30 ignorés (Chromium), 0 échec |
| 14 tests d'arrêt d'urgence et 25 tests P1 | inchangés, verts |
| Contrôles statiques Docker | 56/56 ; `docker-static.mjs` : 2 Dockerfile, profil seccomp valide |
| Scan de secrets et données personnelles | 0 problème (les littéraux « identifiants dans l'URL » sont construits à l'exécution) |
| CI Linux (lancement manuel sur la branche, https://github.com/Adam-84/workeda-ai-commerce-studio/actions/runs/48320217482) | **verte** : Node 850 tests, 818 réussis, 32 ignorés attendus, 0 échec ; Chromium réel 56/56 ; Docker statique OK. Plancher `MIN_TESTS` relevé à 850 |

## 7. Limites et risques (à lire avant 14.2)
1. **Niveau L1 seulement.** Un module correct ne prouve pas que le proxy l'appelle bien, ni que la connexion utilise l'adresse épinglée. C'est l'objet de 14.2 (le proxy **doit** se connecter par adresse et présenter le nom autorisé en SNI) et de 14.3 (le pare-feu du conteneur est la couche indépendante).
2. **Le DNS réel n'est pas testé** (délais, réponses tronquées, DNSSEC, résolveurs). Mesure prévue en 14.2 contre un serveur DNS factice local, sans Internet.
3. **Plages IANA statiques** : une nouvelle allocation réservée après la rédaction n'est pas connue pour IPv4 (liste d'exclusions explicite) ; pour IPv6 le défaut est le refus. À revoir à chaque jalon.
4. **Aucune liste de suffixes publics** : la liste blanche est exacte, donc `exemple.io` n'autorise pas ses sous-domaines ; mais le propriétaire pourrait inscrire un domaine mutualisé (hébergeur de pages) sans que le module le détecte : c'est une décision humaine documentée dans le protocole (§1).
5. **HTTPS et `CONNECT`** : le proxy ne verra ni méthode, ni chemin, ni type de ressource ; ces règles ne seront imposées que par le moteur (couche C), jamais comme seule défense.
6. **Le module n'est pas encore relié à `egressGate`** : la porte est une fonction testée, pas une protection active.
7. **Risques résiduels de la 14.0** : acceptés temporairement par le propriétaire pour le développement fictif ; ils ne le sont **pas** pour la production (voir `docs/PHASE-14-PLAN.md`, section 11).

## 8. État des conditions obligatoires avant toute navigation réelle

| Condition | État |
| --- | --- |
| P2 filtrage réseau indépendant de Chromium | décision L1 faite ; proxy (14.2), pare-feu (14.3) à faire |
| P3 raccordement du proxy à l'arrêt d'urgence | à faire en 14.2 |
| P4 confinement Linux de production | à faire (14.3, 14.5) |
| C1 fenêtre d'identification des processus | non commencée |
| C2 enregistrement sans échec silencieux | non commencée |
| C3 sortie bloquée si la récupération est incertaine | **`egressGate` livrée et testée** ; branchement en 14.2 |
| C4 confinement démontré dans le conteneur de production | non commencée |

Règle permanente : **ne jamais arrêter un processus dont la propriété ne peut pas être démontrée.** Inchangée.

## 9. Fichiers
`src/egress-policy.js` (nouveau), `test/egress-policy.test.js` (nouveau, 12 tests, 220 cas), `docs/PROTOCOLE-EVASION-RESEAU.md` (nouveau, écrit avant le code), `docs/RAPPORT-PHASE-14-1.md`, `docs/PHASE-14-PLAN.md` (sections 5, 11, 11 bis), `docs/RAPPORT-PHASE-14-0.md` (validation), `.github/workflows/ci.yml` (plancher 838 → 850).
