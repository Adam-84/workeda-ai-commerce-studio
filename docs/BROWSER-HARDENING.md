# Phase 13.7 bis — Recette du durcissement navigateur

L’audit de référence a relevé six écarts : authentification Live View, isolation système/réseau, identité d’exécution des agents, restitution de données sensibles, arrêt global et quotas. Cette phase conserve les comptes et les pages en simulation et garde le serveur cloud sans Browser Manager.

## Studio local

Le Browser Center demande un mot de passe propriétaire dédié. En mode fictif avec ARCHIPEL_BROWSER_ENGINE=1, configurer ARCHIPEL_BROWSER_PASSWORD_HASH_FILE sur un fichier hors dépôt contenant l’empreinte scrypt de Cloud Auth. ARCHIPEL_BROWSER_ORIGIN fixe l’origine exacte si elle diffère de http://127.0.0.1 et du port du serveur. L’empreinte s’obtient avec le [mécanisme scrypt existant](CLOUD.md), dans un fichier distinct pour le Browser Center. Sans empreinte valide, le Studio garde ses autres fonctions et désactive le Browser Center. L’Account Center conserve sa propre clé. Le spectateur saisit un code à usage de session transmis hors de l’URL. Les codes sont conservés hachés côté serveur et bornés à une session et une échéance. L’interface de partage émet des codes de consultation. Le contrat HTTP accepte des droits de consultation, de contrôle et d’arrêt distincts. Un code ne donne accès à aucun autre ticket. La révocation ferme les réponses en cours et libère le contrôle associé. Les aperçus sont des réponses JPEG ponctuelles sous no-store.

Le Studio transmet les opérations internes via des commandes typées. Le futur adaptateur agent doit fournir une validation d’exécution par mission et run. Le contrat agent dédié est bloqué par défaut. Sa projection ne restitue que le service, le chemin synthétique et le statut HTTP. Les champs saisis et les surfaces reconnues sensibles suspendent l’inspection et les captures de l’onglet. Les profils et fenêtres temporaires restent séparés. Les observations ne doivent pas être recopiées dans la mémoire.

L’arrêt global est réservé au propriétaire. Il ferme l’admission, retire les codes et demande la terminaison des Chromium et vérifications privées. Le Studio doit être redémarré pour rouvrir l’admission. Le budget par navigateur et par fenêtre de 60 s limite actions, captures et octets d’aperçu. Ces budgets complètent les limites de processus, RAM et CPU du conteneur de qualification.

## Qualification Linux avec Docker

Utiliser un moteur Docker Linux de test. L’environnement ci-dessous ne publie aucun port et ne monte aucun dossier du poste. Examiner le profil seccomp compatible Chromium recommandé par Playwright, l’épingler à une version et définir ARCHIPEL_CHROMIUM_SECCOMP sur son chemin. Ne pas utiliser un profil unconfined. Exécuter depuis la racine du worktree.

    docker compose -f deploy/browser-sandbox.compose.yaml config
    docker compose -f deploy/browser-sandbox.compose.yaml build browser
    docker compose -f deploy/browser-sandbox.compose.yaml up -d --wait sentinel
    docker compose -f deploy/browser-sandbox.compose.yaml run --rm browser
    docker compose -f deploy/browser-sandbox.compose.yaml down

Le canal de contrôle Chromium utilise un pipe et n’ouvre pas d’écoute TCP. Le navigateur de recette est non root. Il dispose d’une racine en lecture seule et de tmpfs. Docker lui donne uniquement sa propre boucle locale. Le témoin fictif vit dans un autre réseau Docker interne. La sonde vérifie que les adresses IPv4 et IPv6 du témoin et son point de test DNS restent injoignables, puis lance Chromium sandboxé et ouvre une fixture et son iframe. Les adresses utilisées sont réservées à la documentation. Le démarrage de Chrome doit échouer plutôt que désactiver son sandbox. Un résultat Docker réussi qualifie cette enveloppe de test. Il ne valide pas encore le raccordement du Browser Manager central, ni les redirections, les changements DNS et les sous-ressources dans un futur mode avec réseau sortant.

[Sandbox Playwright](https://playwright.dev/docs/docker) · [Réseau Docker none](https://docs.docker.com/engine/network/drivers/none/)
