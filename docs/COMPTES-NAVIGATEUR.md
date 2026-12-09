# Phase 13.5 — Sessions et comptes fictifs

## Disponible dans le Studio local

Ouvrir **Navigateurs → Comptes navigateur**, ou **Plus → Comptes navigateur** sur mobile. L’Account Center présente la boutique et Analytics fictifs, les profils autorisés sur chaque domaine, les échéances et le journal.

Pour l’activer sur un Studio de simulation, utiliser une base et des journaux fictifs distincts. Régler `WORKEDA_SCENARIO=fictive`, `ARCHIPEL_BROWSER_ENGINE=1` et `ARCHIPEL_ACCOUNTS=1`. Créer hors dépôt un fichier de clé propriétaire aléatoire de 32 à 200 caractères, accessible au seul propriétaire, puis définir `ARCHIPEL_ACCOUNTS_OWNER_KEY_FILE` sur ce chemin. Le navigateur n’enregistre pas cette clé et demande de la ressaisir à la réouverture du panneau. Sur Windows, le coffre utilise DPAPI. Sur Linux, configurer la clé secrète du protecteur AES-GCM existant, `ARCHIPEL_SECRET_KEY`.

Les identifiants de simulation sont `Atelier-fictif-13.5` et `135246`. Ce code fixe permet de tester l’étape du second facteur. Les formulaires refusent de poursuivre sans le mot de passe fictif et le code. Ces deux valeurs ne correspondent à aucun compte réel et ne sont pas un mécanisme MFA de production.

## Session et autorisations

- Le propriétaire ouvre une session fictive pendant 15 minutes. Il peut accorder, sur un domaine précis, une autorisation de 15 ou 60 minutes à un agent. Elle autorise le propriétaire à vérifier l’accès privé pour ce profil. Elle ne donne aucun cookie ni accès à la session manuelle à l’agent.
- **Vérifier en privé** lance Chromium sandboxé avec un processus et un contexte distincts. Le moteur vérifie l’envoi du cookie au service fictif exact et ne renvoie qu’un résultat booléen. La vérification emploie un des deux créneaux. Elle ne crée aucun ticket visible dans le Browser Center.
- La déconnexion retire l’état du compte et conserve les droits configurés. La révocation retire l’état et les droits. Le retrait d’un droit annule une vérification engagée pour cet agent. Une suppression sélective retire le cookie fictif choisi. Retirer le cookie de connexion rend la session inutilisable et conserve la préférence si elle existe.
- Le coffre SQLite contient les états chiffrés et bornés, les droits et un journal de 250 événements maximum. Les événements contiennent service, agent éventuel, type d’action et heure. Les réponses privées sont servies sans cache. La suppression en base ne supprime pas les copies de sauvegarde éventuelles du volume.
- Le profil automatique peut restaurer sa préférence fictive pendant 24 h. Le coffre filtre cookies, localStorage et IndexedDB. Il enregistre uniquement le cookie de préférence de la fixture à la mise en veille. L’arrêt immédiat ferme sans sauvegarder l’état courant. Le propriétaire peut fermer une session automatique et effacer la préférence du profil.
- Les pages de connexion et de second facteur appartiennent à l’Account Center, hors de la surface capturable par le Browser Engine. Le processus de vérification privée n’accepte ni capture, ni inspection DOM, ni outil agent. Le mode privé refuse les diagnostics Playwright activés via l’environnement.

## Périmètre

Les deux domaines sont virtuels. Le moteur sert leurs réponses de simulation sans accès réseau externe. Aucun profil navigateur Windows, cookie personnel ou compte existant n’est utilisé. Le centre est absent du serveur cloud. Les services réels, la MFA réelle et toute délégation d’accès à un moteur automatisé demandent une intégration et une qualification distinctes.

