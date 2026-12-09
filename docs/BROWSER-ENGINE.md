# Phase 13.2 — Moteur navigateur local

Depuis la [Phase 13.7 bis](BROWSER-HARDENING.md), les routes navigateur exigent une identité dédiée. Le canal Chromium utilise un pipe privé. Les modalités de cette phase priment sur la description historique ci-dessous.

Le moteur sert deux pages fictives depuis Playwright. L'adresse https://archipel.test/ est virtuelle. Chromium ne contacte aucun serveur pour obtenir ces pages. Le moteur est désactivé par défaut et n'est raccordé qu'au serveur local en scénario fictif.

## Exécution

Node.js 24 et les dépendances du verrou npm sont requis. Installer Chromium avec npx playwright install chromium ou utiliser une installation Chrome locale avec ARCHIPEL_BROWSER_CHANNEL=chrome. Le moteur lance un profil temporaire distinct du profil Chrome habituel et demande explicitement le sandbox Chromium.

Lancer npm start avec WORKEDA_SCENARIO=fictive et ARCHIPEL_BROWSER_ENGINE=1. Pointer WORKEDA_DB, WORKEDA_MEMORY_JOURNAL et WORKEDA_COMM_JOURNAL vers des emplacements temporaires distincts des données habituelles. Toutes les routes acceptent POST avec Content-Type application/json sur le Studio lié à 127.0.0.1. Elles sont absentes du serveur cloud.

- /api/browser/profiles avec {} renvoie les slugs chargés par le Studio.
- /api/browser/session avec {"profile":"lucas"} renvoie un ticket id et un état.
- /api/browser/command attend le ticket id et une action. Interroger status avant d'envoyer des commandes actives.
- tabs liste les onglets, newTab en ouvre un et closeTab prend tab. navigate prend tab et url. inspect prend tab et un frame facultatif, et renvoie le texte DOM, des cibles de la page fictive et le snapshot d'accessibilité. Le tableau frames permet une inspection séparée.
- click prend tab, target et éventuellement frame. fill prend en plus text. scroll prend tab et delta. screenshot prend tab et renvoie du JPEG encodé en base64, sans chemin de destination.
- metrics relève le CPU cumulé des processus connus de Chromium, l'équivalent en cœurs depuis la mesure précédente, et la somme RSS ou Working Set. stop révoque immédiatement le ticket pour les actions et demande l'arrêt forcé du navigateur. Pendant le lancement, la fermeture physique dépend de l'achèvement ou du délai de lancement.

Deux créneaux et un seul ticket par profil. Trois onglets par session. Attente maximale et inactivité de cinq minutes. Durée de session de quinze minutes. À la mise en veille, le moteur conserve en RAM l'état Playwright du profil fictif. L'arrêt forcé n'enregistre pas l'état courant. Un redémarrage invalide tous les tickets et efface les états en RAM. Il ne rejoue aucune opération.

## Sécurité et limites avant fusion

Les requêtes HTTP du navigateur passent par une interception qui sert uniquement les pages fictives autorisées. Les service workers et WebSockets sont bloqués. Le proxy Chromium est configuré pour refuser les sorties, y compris vers la boucle locale. Les commandes refusent les URL de fichier et les URL hors fixtures. Les téléchargements sont désactivés et les écritures fichier et l'exécution de code ne font pas partie du contrat. Le canal Playwright écoute sur la boucle locale et son adresse reste interne au moteur.

Cette configuration est réservée aux pages intégrées. Avant d'ouvrir des sites publics autorisés, mettre en service un cloisonnement Linux par session et un filtrage des sorties imposé au niveau du réseau. Les profils et processus séparés cloisonnent le stockage, tandis que le sandbox Chromium protège les processus de rendu. La frontière système par conteneur et le filtrage indépendant du navigateur restent à qualifier. Les tickets UUID sont destinés à un opérateur local unique. Une exposition multiutilisateur nécessite des droits liés au run et une authentification adaptée.

Le DOM renvoyé est une projection bornée. Les cibles sont annotées dans les fixtures. Les identifiants de frames peuvent être renouvelés lors d'une inspection ou d'une navigation. Le prototype fournit des captures à la demande. Le direct, la reprise humaine dans Pixel Art et l'adaptateur Claude relèvent des phases suivantes.

## Vérification

Sous PowerShell, définir ARCHIPEL_BROWSER_E2E=1, puis lancer npm test. Utiliser ARCHIPEL_BROWSER_CHANNEL=chrome si le Chromium Playwright n'est pas installé. Sans ARCHIPEL_BROWSER_E2E, le test Chromium est explicitement ignoré et les validations serveur tournent quand même.

Le scénario Chromium mesure deux sessions sur Windows avec des pages fictives. Les premières mesures ont donné environ 451 Mio et 414 Mio de Working Set par session, environ 864 Mio au total. Une fenêtre courte de la première session a donné environ 0,39 cœur. Le Working Set additionné peut compter des pages partagées plusieurs fois. Les mesures CPU varient avec la navigation et la durée d'échantillonnage. Elles excluent Archipel, Windows et Claude Code. Les pointes et la tenue sur VPS restent à mesurer.


## Phase 13.3 — Browser Center

Le bouton Navigateurs ouvre le centre sur ordinateur. Sur mobile, il figure dans Plus. Chaque agent lié à une fiche dispose d’un onglet Navigateur. La même API locale et la même session servent les deux vues.

L’aperçu se rafraîchit par captures JPEG à intervalles d’environ une seconde, selon la charge. Il s’interrompt à la fermeture de la vue ou lorsque l’onglet du Studio est masqué. Le plein écran agrandit la vue dans le navigateur. Les captures restent en mémoire, avec des réponses HTTP sans cache. La diffusion est limitée aux pages et frames fictives connues. Les champs à caractère sensible sont masqués. Les journaux bornés en RAM ne contiennent ni captures ni texte saisi.

La prise de contrôle se fait après la fin de la commande en cours. Si Chromium est occupé, la demande est refusée et peut être renouvelée. Le moteur délivre un bail exclusif de 60 secondes renouvelé par chaque interaction manuelle. Fermer la vue ou rendre le contrôle laisse l’agent en pause. L’expiration du bail laisse également l’agent en pause. La reprise est explicite. Tant que le contrôle agent est suspendu, le contrat moteur de l’agent refuse les opérations navigateur. Le raccordement au runner Claude reste à faire.

Le moteur et les routes restent réservés au scénario fictif sur le Studio lié à la boucle locale. Ces routes supposent un opérateur local unique. Une exposition du flux hors du PC demanderait une authentification liée au profil et à la session, ainsi que la qualification du cloisonnement Linux. L’historique de sessions est volatil.

