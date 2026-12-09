# Assainissement de l'environnement du runner Claude — conception courte (9 décembre 2026)

Statut : **approuvée par le propriétaire** (« Oui, assainir », 9 décembre 2026). Rien n'est commité.

## Intention
Le runner (`runClaude`, `src/claude-reply.js`) lance `claude` sans choisir son environnement : il hérite de tout celui du Studio. Lancé depuis l'application Claude, cela transmet au runner l'adresse e-mail du compte (`CLAUDE_CODE_USER_EMAIL`, vue par le modèle dans son contexte), deux extensions en ligne qui exécutent des commandes système (`CLAUDE_CODE_PLUGIN_DIRS`), un jeton et un socket de messagerie de l'hôte, des identifiants de compte et d'organisation. Aucun n'est nécessaire à une exécution navigateur. Le but : le runner ne reçoit que ce dont il a besoin.

## Buts, non-buts, anti-buts
- But : liste blanche d'environnement pour le runner ; l'e-mail n'apparaît plus dans le contexte du modèle ; les extensions en ligne ne se chargent plus.
- Non-but : changer l'authentification, la configuration de l'utilisateur ou les options d'isolation (`--tools ""`, `--strict-mcp-config`, `--setting-sources ""`…).
- Anti-but : « faire marcher » le runner en réintroduisant une variable d'identité ou de plugin. Si l'authentification échoue avec l'environnement assaini, on s'arrête et on le dit ; on ne contourne pas.

## Approches
1. **Liste noire** des variables d'identité : simple, mais toute nouvelle variable de l'hôte passerait (déjà 40 variables `CLAUDE_*`). Écartée.
2. **Liste blanche** (retenue) : système minimal pour exécuter le CLI + authentification (`ANTHROPIC_*`, `CLAUDE_CONFIG_DIR`, `CLAUDE_CODE_OAUTH_TOKEN`, fournisseur Bedrock/Vertex) + proxy ; tout le reste est retiré, y compris les secrets propres au Studio.
3. **Dossier personnel vide** pour le runner : insuffisant (testé : les extensions viennent de la variable, pas du dossier) et casserait l'authentification par fichier. Écartée.

## Conception
- `runnerEnv(env = process.env)` exporté de `src/claude-reply.js` : fonction pure, renvoie un nouvel objet.
- Conservé : `PATH`, `Path`, `PATHEXT`, `SystemRoot`, `windir`, `ComSpec`, `TEMP`, `TMP`, `USERPROFILE`, `HOME`, `HOMEDRIVE`, `HOMEPATH`, `APPDATA`, `LOCALAPPDATA`, `ProgramData`, `ProgramFiles`, `ProgramFiles(x86)`, `ProgramW6432`, `NUMBER_OF_PROCESSORS`, `PROCESSOR_ARCHITECTURE`, `OS`, `LANG`, `LC_ALL`, `TZ`, `NODE_OPTIONS`, `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` (et variantes minuscules), `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`, toutes les variables `ANTHROPIC_*`, `CLAUDE_CONFIG_DIR`, `CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, `AWS_*`, `GOOGLE_APPLICATION_CREDENTIALS`.
- Retiré explicitement, même si un jour ajouté à la liste blanche par erreur : `CLAUDE_CODE_USER_EMAIL`, `CLAUDE_CODE_ACCOUNT_UUID`, `CLAUDE_CODE_ORGANIZATION_UUID`, `CLAUDE_CODE_PLUGIN_DIRS`, `CLAUDE_CODE_MESSAGING_*`, `CLAUDE_CODE_HOST_*`, `CLAUDE_CODE_CHILD_*`, `CLAUDE_CODE_SIMPLE`, `CLAUDECODE`, `CLAUDE_AGENT_SDK_*`, `MCP_*`.
- `runClaude` passe `env: runnerEnv()` au `spawn` (une ligne). Les tests qui injectent un faux `spawn` voient l'option.
- Le serveur MCP du navigateur reçoit déjà un environnement explicite (`ARCHIPEL_BRIDGE_URL`, `ARCHIPEL_RUN_TOKEN`) : inchangé.

## Vérifications
1. Test unitaire de `runnerEnv` (ce qui reste, ce qui part, valeurs non modifiées, pas de mutation de l'entrée) et test que `runClaude` transmet `env` au `spawn`.
2. Hors ligne, sans modèle : runner réel pointé vers un faux serveur local avec l'environnement assaini : pas d'e-mail dans le contexte, plugins en ligne absents, 11 outils `browser_*`.
3. En ligne : le premier appel du scénario B sert de test d'authentification ; en cas d'échec d'authentification, B s'arrête, coût nul.

## Laissé au constructeur
Nom exact des variables Windows supplémentaires si le CLI en réclame (ajout justifié par un échec constaté, jamais une variable d'identité) ; emplacement du test.

## Conflit prévisible
`src/claude-reply.js` est modifié par la Phase 12 : cette ligne et la fonction sont à reprendre telles quelles à l'intégration (voir le rapport quinquies, section 8).
