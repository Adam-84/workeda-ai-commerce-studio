# ARCHIPEL — Contre-audit indépendant des phases 14.0 à 14.3

## Verdicts au 9 décembre 2026

| Décision | Verdict | Motif |
|---|---|---|
| Démarrer la phase 14.4 | **NO GO** | Fermer les écarts de cycle de vie du superviseur et définir le contrat d'intégration avant de poursuivre. |
| Engager une qualification VPS en 14.5 | **NO GO en l'état** | Le montage candidat doit intégrer le navigateur réel, l'arrêt distribué et la surveillance du confinement avant de pouvoir être qualifié. |
| Autoriser la navigation réelle | **NO GO** | L4, P4 et C4 restent ouverts. La navigation réelle doit rester interdite. |

## Périmètre et état du dépôt

Le checkout `phase-14/navigation-reelle` était propre à `9cd190202aa89abd0302ab2d2942bcda9704d7bf`, avec `main` à `640cebdc8dfa06e059bf5242a5c8186642b3c76c`. La référence locale `origin/phase-14/navigation-reelle` pointe sur le même commit. Le passage du rapport 14.3 indiquant que rien n'a été poussé et qu'aucune CI n'a été relancée est historique. Le run Linux [48372141100](https://github.com/Adam-84/workeda-ai-commerce-studio/actions/runs/48372141100) et ses trois jobs réussis sont signalés par le demandeur. Le lien était inaccessible depuis l'outil de consultation et la correspondance SHA/jobs reste à corroborer. Les résultats 963/963 avec Chromium et 933 réussites + 30 ignorés sous Windows restent des résultats rapportés.

Revue statique ciblée du code, des documents et des quatre fichiers de preuve, avec inventaire local en lecture seule. La lecture intégrale de tous les documents et la vérification exhaustive de tous les cas du catalogue restent à compléter. Docker Desktop refuse l'accès au canal du moteur Linux. Les tests Chromium et Docker, les témoins négatifs et les mutations n'ont pas été rejoués. Les conditions ci-dessous définissent les invariants à vérifier lors de la recette défensive. Les constats statiques et les observations historiques sont identifiés comme tels.

## Conditions d'acceptation

| Condition | Statut | Justification |
|---|---|---|
| P1 | Partiel | Les trois points de crash Linux sont documentés sur un processus de laboratoire. L'appel direct à Chromium, la durée de vie des descendants et l'envoi atomique de signaux restent à couvrir. |
| P2 | Partiel | Décision, transport IP et nftables démontrés par des preuves historiques ciblées. Intégration de production incomplète. |
| P3 | Partiel | E16 documente une réduction des émissions TCP à l'arrêt. Arrêt confirmé sous panne, trafic inverse et Chrome réel restent à attester. |
| P4 | Non validé | Confinement cible et mesures 4 Go / 2 vCPU absents. |
| C1 | Partiel | Intention Linux attestée sur le chemin instrumenté. Le lancement direct à la ligne 715 est hors preuve. |
| C2 | Partiel | Le proxy conditionne l'écoute à l'inscription. Chromium peut fonctionner après échec d'observation et le superviseur livré n'a aucun lanceur Chromium. |
| C3 | Partiel | Porte et bail Studio reliés au proxy. La disparition du superviseur ne constitue pas un signal autonome pour le proxy dans le câblage inspecté. |
| C4 | Non validé | Aucune qualification de l'image et du confinement de production. |
| L1 | Étayé historiquement | Politique pure et catalogue rapporté, suite non rejouée. |
| L2 | Étayé partiellement | Transport injecté dans des tests 14.2. L'exhaustivité du rejeu L1 sur proxy réel reste à établir. |
| L3 | Étayé pour le laboratoire | 24 entrées dans le JSON, dont E19 sur le transport par défaut. Le laboratoire emploie son propre Studio et ses sondes. |
| L4 | Non validé | Exécution de production et cible VPS absentes. |

## A — Gestion des processus

### A1 · Haute · Bloquant pour C1/C2

`src/browser-engine.js:164–190,715`, `src/process-registry.js:152–174,344–356`. Le chemin du gestionnaire persiste une intention avant lancement et rattache un échec d'observation à la porte réseau. L'appel direct à `launchSandbox(browserChannel)` ne passe pas par cet observateur. Condition de vérification : arrêt brutal sur chaque point d'entrée qui crée effectivement Chromium, avec contrôle du registre et de la porte. La preuve C1 versionnée couvre trois interruptions sur un lanceur instrumenté et ne couvre pas ce chemin. Conséquence : exception à C1 et à l'enregistrement C2. Une sortie réseau effective depuis ce chemin reste non démontrée. Correctif : imposer une voie instrumentée unique et refuser le démarrage ou l'usage quand l'identité manque. Régression : démontrer sur Chromium réel que chaque point d'entrée conserve une trace après crash et que l'échec d'inscription interdit l'utilisation.

### A2 · Haute · Bloquant pour P1

`src/process-registry.js:74–85,310–367`, `src/sandbox-supervisor.js:34–72`. Les fichiers d'intention sont synchronisés puis renommés. La synchro des métadonnées du répertoire reste à établir pour un crash de la machine, au-delà du SIGKILL testé. Le rapprochement PID/heure et la balise pour un processus renommé sont des garde-fous utiles. Le superviseur collecte une liste puis envoie TERM sur des PID numériques et vérifie à nouveau la table avant KILL. Le contrôle et le signal restent distincts. Un instantané unique ne garantit pas la capture des descendants apparus pendant l'arrêt. Conditions : panne de persistance, changement d'identité ou évolution de l'arbre pendant la récupération. Conséquences : reliquat possible ou garantie insuffisante envers les processus personnels. Correctif : employer sur Linux une référence stable au processus ou un périmètre cgroup dédié et prouvé, refuser les identités incertaines, auditer les ACL du registre et tester la résistance à la falsification indépendamment du checksum. Régression : simuler des identités changeantes et vérifier sur un périmètre jetable que les voisins restent intacts et que les rémanents restent signalés. L'équivalent Windows reste à démontrer.

## B — Protection SSRF et DNS

### B1 · Moyenne · Bloquant pour une garantie d'épinglage par session

`src/egress-policy.js:119–212,253–320`, `src/egress-resolver.js:17–28`, `src/egress-proxy.js:48,194–212`. La décision compare l'hôte normalisé à une liste exacte, classe les adresses et refuse une réponse contenant une adresse inadmissible. Le transport reçoit une IP et dispose d'un garde-fou contre une résolution implicite. Le proxy recontrôle la validité après les opérations asynchrones. Le résolveur utilise `Resolver` avec serveurs désignés. La preuve du repli TCP lors d'une réponse tronquée doit être corrélée avec les compteurs du scénario DNS et la configuration effectivement livrée.

Plusieurs résolutions d'une même clé peuvent démarrer avant la publication de la première épingle. La résolution asynchrone peut aussi se terminer après une invalidation de la politique. Condition : résolutions simultanées ou clôture de session pendant la résolution. Conséquence : l'unicité de l'adresse par session et l'absence de réinsertion tardive restent insuffisamment garanties, même si les IP sont individuellement validées. Correctif : partager la résolution en cours et l'associer à la génération active. Régression : vérifier avec un résolveur déterministe qu'une seule épingle est publiée et qu'une autorisation clôturée n'en recrée aucune. La matrice complète IPv4, IPv6, Unicode et DNS mixte reste à revalider. Dans le service 14.3, IPv6 est désactivé explicitement.

## C — Contrôle, baux et superviseur

### C1 · Haute · Bloquant pour le chemin de production

`src/server.js:80–95`, `src/sandbox-supervisor-main.js:18–21`, `src/egress-service.js:49–113`. Le Studio construit le client proxy. Le superviseur démarre avec `launchers: {}`. Le proxy décide sur son inscription, l'arrêt persistant et le bail du Studio. Le laboratoire ajoute son propre câblage dans `tools/lab/studio-main.mjs`. Condition : démarrage du montage de livraison et perte du superviseur avec Studio vivant. Conséquence : aucune chaîne Chromium de production démontrée et aucune preuve que le proxy perde son autorisation du seul fait de cette panne. Correctif : lier l'admission et le renouvellement à une instance de superviseur vérifiée et à son état de confinement, raccorder les ordres d'arrêt et les accusés au Studio. Régression : désactiver la disponibilité du superviseur dans un environnement sans réseau externe et vérifier la fermeture des admissions, des autorisations et des tunnels de test.

### C2 · Haute · Bloquant pour l'arrêt et le plafond du superviseur

`src/sandbox-supervisor.js:79–125`. Le plafond est évalué avant l'attente du lanceur. La réservation n'intervient qu'après lancement et lecture de la table. Le retour peut porter une identité incomplète. Condition : démarrages en parallèle, arrêt pendant un lancement ou lecture d'identité en échec. Conséquence : plafond de deux et absence de lancement résiduel après l'arrêt insuffisamment garantis. Correctif : réserver avant toute attente, rattacher le lancement à l'époque active, vérifier puis publier l'identité, inclure les lancements en cours dans le compte rendu d'arrêt. Régression : injecter des délais déterministes et mesurer le nombre de navigateurs vivants et l'intégrité de l'accusé d'arrêt.

### C3 · Moyenne · Bloquant pour l'affirmation générale d'anti-rejeu et de coupure bornée

`src/control-channel.js:31–79,89–109`, `src/egress-service.js:64–113`. Le contrôle HTTP emploie un secret Bearer séparé du jeton CONNECT. Les baux ont un numéro croissant par session, une durée plafonnée, et une reprise réinitialise leur état. Les messages de contrôle en général ne bénéficient pas tous du même engagement d'instance ou de génération. Le contrôle utilise l'horloge murale et un intervalle JavaScript. Conditions : rejeu d'une opération d'une ancienne génération, dérive d'horloge ou retard du processus. Conséquence : la durée nominale n'est pas une borne stricte. Correctif : horloge monotone pour les durées, liaison des messages mutateurs à la génération courante et budget explicite pour les connexions de contrôle. Régression : vérifier l'idempotence, le rejet des requêtes périmées, la charge de contrôle et l'expiration lors d'un retard du watchdog.

## D — Arrêt d'urgence distribué

### D1 · Haute · Bloquant pour une garantie de coupure stricte

`src/egress-proxy.js:124–132,194–212,224–230`, `src/egress-client.js:99–110`, `tools/network-lab.mjs:272–397`. Les chemins de sécurité tentent `resetAndDestroy` sur les deux sockets. Un échec revient à `destroy`. Les plafonds de trafic suivent la fermeture ordinaire. E16 rapporte 2 567 507 octets après confirmation avec l'ancien comportement et 9 441 après correction, avec observation d'une fin par reset. Le contrôle historique est discriminant selon le rapport, mais la trace brute négative et la direction inverse n'ont pas été vérifiées indépendamment. Le compteur noyau d'émission après confirmation ne suffit pas à attribuer tous les octets à des segments déjà en vol. Le RST ne rappelle ni les octets reçus, ni ceux déjà transmis.

Conditions : files TCP non vides, arrêt ou révocation pendant résolution, reprise et perte de bail. E13/E13b couvrent la pause et le retour du Studio, E14 le crash du Studio, E15/E15b le redémarrage du proxy, E16/E16b le transfert et la reprise, E17 les opérations en attente et E18 le périmètre du superviseur. Avec les valeurs client par défaut, le délai nominal est de 6 s à partir du dernier renouvellement reçu, plus un balayage de 250 ms, sous réserve d'ordonnancement et de l'horloge. Correctif : définir le contrat pour chaque raison de fermeture, rendre compte de l'échec d'une coupure abortive et distinguer l'ordre local de l'accusé distant et de la preuve du périmètre. Régression : corréler horodatage, files et compteurs dans les deux sens, y compris au plafond, avec un transport local et une borne explicitement mesurée.

## E — Confinement Docker

### E1 · Haute · Bloquant pour P4/C4

`deploy/egress.compose.yaml:57–105,143–195`, `deploy/egress/apply-rules.sh:8–24`, `deploy/egress/render-rules.mjs:27–69`. Les voisins pare-feu détiennent NET_ADMIN. Les services protégés partagent leurs espaces réseau, déposent leurs capacités et attendent une santé initiale. Le script vérifie les politiques des trois chaînes à l'installation. La santé périodique vérifie le marqueur et la politique de sortie. L'état de santé seul ne constitue pas un interverrouillage d'exécution permanent. La durée de vie d'un espace de noms dépend des références restantes, de sorte que la disparition immédiate affirmée par le commentaire demande une preuve. Conditions : installation refusée, perte du voisin, redémarrage et remplacement de l'espace réseau. Conséquence : état fail-closed en cours d'exécution insuffisamment démontré. Correctif : asservir les processus protégés à une vérification d'intégrité du ruleset et à l'identité de l'espace réseau. Régression : provoquer une indisponibilité contrôlée et vérifier la fermeture avant toute admission supplémentaire.

Les règles utilisent `inet`, bloquent IPv6 et limitent les nouvelles sorties aux destinations de rôle. Les règles de loopback et `established,related` sont communes. Le pare-feu borne le transport alors que l'application décide des noms. Restent à qualifier ensemble : DNS embarqué, route vers la passerelle et l'hôte, métadonnées, réseaux voisins et flux déjà établis lors d'une bascule. Le profil de production et ses limites doivent être attestés sans modifier globalement AppArmor. Le workflow Chromium applique un sysctl AppArmor sur l'exécuteur CI jetable, ce qui exclut cette preuve de L4.

## F — Validité des preuves L3

### F1 · Haute · Bloquant pour l'extrapolation à la production

`tools/network-lab.mjs:50–98,130–233,248–258,439–449`, `docs/evidence/phase-14-3-lab-evidence.json`. Le fichier contient E1 à E20, I26 et trois variantes. Les sondes vérifient selon le scénario l'échec, le delta d'un compteur nommé et les nouvelles acceptations des canaris. Plusieurs scénarios incluent un témoin avec pare-feu retiré. E19 traverse le proxy avec son transport TCP par défaut. Le cas Chromium sans proxy demande un échec Chromium et un compteur de refus en hausse. Cela étaye le laboratoire. Une hausse agrégée n'identifie pas à elle seule chaque tentative. Le rapport généralise les témoins à tous les cas alors qu'ils diffèrent par scénario. Conditions : qualification du même réseau avec les vrais points d'entrée et attribution des compteurs sous trafic concurrent. Correctif : enregistrer la correspondance espace réseau, requête, compteur et canari, vérifier l'intégrité après chaque témoin et inclure le lancement réel par le superviseur. Régression : une politique retirée lors d'un contrôle isolé doit faire échouer l'assertion associée, une fois le témoin et les règles rétablis. La CI inspectée a un job Docker statique et ne prouve pas l'exécution de ce banc.

## G — Quatorze survivants de mutation

Les fichiers JSON confirment 59/68 et 75/80 et identifient les 14 survivants. Les composites sont annoncés tués. Les résultats ci-dessous sont une appréciation de la preuve disponible, sans verdict d'équivalence formelle.

| Survivant | Appréciation et contrôle recommandé |
|---|---|
| `epoque-ignoree` | Redondance plausible avec l'invalidation de la demande. Vérifier la transition de génération pendant une opération en attente. |
| `abandon-ignore` | Un refus final peut masquer une annulation tardive. Mesurer la durée de vie des travaux abandonnés. |
| `arret-sans-changement-depoque` | Révocation et porte couvrent l'arrêt stable. Tester l'absence de réactivation lors d'une reprise. |
| `arret-sans-revocation-des-autorisations` | La fermeture de la porte ne prouve pas le retrait des autorisations. Vérifier l'état après reprise. |
| `arret-sans-oubli-des-epingles` | L'impossibilité d'ouvrir un tunnel ne prouve pas la suppression de l'état DNS. Vérifier la génération des épingles. |
| `epoque-des-jetons-ignoree` | Compensation plausible par suppression des jetons. Vérifier le contrat entre générations. |
| `revocation-ignoree` | L'état du jeton ou la fermeture du tunnel peut masquer l'omission. Vérifier séparément admission et travaux en cours. |
| `delai-de-requete-incomplete` | Le timeout HTTP peut compenser partiellement. Mesurer les sockets et la durée de rétention. |
| `serveur-sans-limite-de-connexions` | Plafonds applicatifs et plafond global protègent des ressources différentes. Mesurer les descripteurs sur charge locale synthétique. |
| `ec-bail-ignore-verification` | Retour anticipé du client plausible. Vérifier le contrat sur toutes les transitions d'inscription. |
| `ss-bail-pendant-arret` | Le contrôle `gateOk` couvre le lancement synchrone. La concurrence du cycle de vie reste ouverte (C2). |
| `pf-plafonds-non-bornes` | Clamp du moteur plausible, vérifier une configuration hors bornes au point d'admission. |
| `pf-par-autorisation-6` | Valeur D12 et borne moteur rapportées identiques. Vérifier les profils aux valeurs effectivement distinctes. |
| `pf-octets-32mio` | Équivalence plausible pour D12, à établir sur tous les profils et le traitement des files TCP. |

## H — Images et dépendances

### H1 · Moyenne · Bloquant pour une qualification reproductible

`Dockerfile:1–3`, `deploy/browser-sandbox.Dockerfile:1–2`, `deploy/egress-proxy.Dockerfile:1–4`, `deploy/egress-firewall.Dockerfile:1–7`, `.dockerignore:1–38`. Les quatre images de base sont alignées sur le tag `node:24.22.1-bookworm-slim`. F8 reste ouvert pour l'épinglage. L'empreinte `node@sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c` est rapportée par la phase 14.3 et n'a pu être contrôlée sur le moteur local. Un ID d'image Docker identifie habituellement le contenu de la configuration. Un RepoDigest identifie un objet du registre, qui peut être un index multiplateforme ou un manifeste de plateforme. Les ID locaux du proxy et du pare-feu ne suffisent donc pas à valider l'origine de l'image de base. Les paquets nftables et iproute2 sont installés sans versions dans le Dockerfile, et leurs versions installées restent indéterminées ici. Le repo possède un lockfile npm. La liste d'inclusion Docker limite les fichiers, avec inclusion large de `src/` et `public/` et exclusions de motifs sensibles.

Condition : reconstruction à une date ou sur une plateforme différente. Conséquence : dépendances effectives potentiellement différentes. Correctif : enregistrer plateforme, digest de registre vérifié, inventaire Debian et npm, permissions et manifeste du contexte, puis épingler les entrées de build. Régression : vérifier le manifeste de l'image et du contexte à chaque build autorisé. Aucun téléchargement supplémentaire effectué.

## I — Ressources et fichiers temporaires

### I1 · Moyenne · Non bloquant pour le laboratoire, bloquant pour sa répétabilité sans maîtrise des fixtures

Inventaire des dossiers directs `archipel-*` sous le temporaire Windows du compte, distinct du temporaire isolé de la session. **15 067 dossiers**, créés du **6 au 9 décembre 2026**, **28 997 fichiers**, **2 056 514 453 octets** de taille logique (environ **1,92 Gio**). Principaux préfixes : `archipel-int` 5 254, `archipel-im` 2 272, `archipel-memory` 1 136 et `archipel-comm` 1 001. Extensions observées : 12 212 `.secret`, 5 405 `.jsonl`, 3 414 `.db`, 286 `.sqlite`. Les fichiers potentiellement sensibles sont identifiés par métadonnées. Leur contenu et leur caractère réel ou fictif restent indéterminés.

`test/memory-store.test.js:9` crée des fixtures `archipel-memory-` sans mécanisme de nettoyage identifié dans ce fichier. `test/browser-accounts.test.js:15–21` inscrit déjà un nettoyage avec `t.after`. L'attribution de chaque préfixe et de chaque dossier historique reste à établir. Condition : suites répétées ou interrompues. Conséquence : occupation disque et rétention de fixtures potentiellement sensibles. Correctif : isoler chaque campagne dans une racine dédiée, inscrire la fermeture des ressources et le nettoyage dès leur création, consigner les racines abandonnées sur crash. Régression : mesurer le retour à l'état initial après succès et échec. Pour un futur nettoyage autorisé, faire valider un inventaire limité aux fixtures identifiées et inactives, exclure liens et chemins hors racine, puis utiliser la Corbeille par lots vérifiables.

La mesure historique du proxy (~22 Mio de RAM, limite 256 Mio) provient de Docker Desktop. Elle est insuffisante pour estimer les pics combinés Chromium/proxy/Studio, la pression mémoire, les fichiers temporaires et le comportement sous charge sur VPS.

## J — Limites de HTTPS CONNECT

### J1 · Haute · Bloquant pour la navigation réelle

`docs/PROTOCOLE-EVASION-RESEAU.md:13,90–104`, `src/egress-proxy.js:161–212`. CONNECT valide l'autorité et la destination TCP avant de relayer un flux d'octets. Il ne valide pas les méthodes, les chemins, les contenus, les téléversements, ni les redirections à l'intérieur du tunnel TLS. Une nouvelle connexion peut repasser par la politique, tandis qu'une interaction au sein du tunnel reste opaque. Un domaine autorisé peut héberger un service mutualisé ou accepter des données. La cohérence entre autorité CONNECT, SNI et Host HTTP n'est pas garantie par ce proxy. Condition : navigation sur un domaine autorisé avec espace partagé ou capacités d'écriture. Conséquence : l'autorisation de destination ne garantit pas la confidentialité du contenu ni une navigation en lecture seule. Correctif : autoriser des origines dédiées et maîtrisées, isoler les sessions et les données, retirer les capacités d'écriture du flux autorisé, imposer une autorisation explicite des transferts et vérifier ces contrôles au niveau du service ou du navigateur. Régression : sur une origine factice autorisée, vérifier les refus d'envoi et la politique de navigation sur les redirections hors périmètre. Aucune interception TLS ni racine personnalisée requise pour ce modèle.

