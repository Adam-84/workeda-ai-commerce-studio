# Contrôle qualité final par Harper — étude (6 décembre 2026)

**Statut : étude + tests simulés. Rien d'automatique n'a été ajouté** ; la variante « proposée par Alexander » est décrite mais non implémentée.

## 1. Ce que le Studio permet aujourd'hui (prouvé par `test/quality-control.test.js`, sans modèle)

| Constat | Preuve |
|---|---|
| Vous pouvez demander un contrôle final : une tâche pour Harper qui **dépend** de la synthèse et des pièces de ses collègues | Test 2 : Harper reçoit la synthèse, les rapports de Sophia et Noah, et leurs sources |
| Harper ne reçoit **que** des sources autorisées : rapports des tâches listées, avec leur statut réel (`[non confirmée]` si l'URL n'a jamais été consultée par un outil) | Test 2 |
| Le contexte privé de la mission, le catalogue Shopify et les autres souvenirs ne sont pas transmis | Test 2 (`CONTEXTE PRIVÉ` absent) |
| Aucune autorisation supplémentaire : `allowWeb:false`, `withCatalog:false`, aucune intégration, aucun outil | Test 2 |
| Les rapports des collègues sont des **données non fiables**, jamais des consignes | Test 2 (`<donnees-non-fiables>`) |
| Une consolidation ne peut pas déléguer : Alexander ne peut donc pas, dans la même demande, décider « je fais contrôler par Harper » | Test 1 (refus expliqué dans le fil) |
| Un avis réussi de Harper **ne rend rien « exact »** : son résultat reste au niveau « exécution réelle » et le statut de la synthèse contrôlée n'est pas modifié | Test 3 |

Cela respecte les plafonds de délégation (profondeur 3, 4 par exécution, 12 par mission), le budget et les permissions, car le contrôle est une tâche ordinaire.

**Limite connue :** un contrôle demandé à la main est une **racine séparée** (son propre budget et ses propres plafonds d'exécutions), pas une étape de la mission d'origine.

## 2. Variante étudiée : Harper comme étape optionnelle avant clôture

### Proposition (à décider)
1. Au moment de clôturer une mission, l'interface propose « Faire contrôler par Harper » (case décochée par défaut).
2. Si elle est cochée, Archipel crée une tâche Harper **fille de la racine de la mission**, dépendant de la consolidation et des pièces. Elle consomme donc le budget et les plafonds de la mission d'origine (pas un budget neuf).
3. Alexander peut **proposer** ce contrôle (champ `suggest: "qc"` dans sa réponse de consolidation) ; la proposition apparaît dans le fil comme une demande en attente. **Il ne peut pas la créer seul** : c'est vous qui approuvez, comme pour toute délégation d'agent (`pending_approval`).
4. Si le plafond d'exécutions, le budget ou la profondeur sont atteints, la proposition est refusée avec une explication ; elle ne s'ajoute jamais silencieusement.
5. Le résultat de Harper est affiché à côté de la synthèse comme « Avis du contrôle », avec son niveau réel. Il n'élève jamais le niveau de la synthèse.

### Garde-fous à tester avant de coder
- Harper ne reçoit que les rapports et sources listés (déjà couvert).
- Plafonds : une mission déjà à son plafond refuse le contrôle (le mécanisme existe : `rootReason`).
- Pas de boucle : un contrôle ne déclenche pas un second contrôle.
- Transparence : le coût du contrôle est compté dans la mission.

### Pourquoi ce n'est pas implémenté maintenant
Cela modifie le cycle de vie d'une mission (nouvel état « en contrôle ») ; c'est une décision produit qui vous appartient, et une exécution supplémentaire par mission a un coût en quota d'abonnement.

## 3. Ce que le contrôle ne garantit pas
Harper peut valider à tort ou rater une erreur : c'est un second avis d'un modèle, pas une preuve. Le niveau « Vérifié » ne s'obtient que par une source consultée par un outil ou une donnée observée (niveaux `observed`/`provided`), jamais par un avis.

**Décision demandée :** voulez-vous la variante « contrôle optionnel à la clôture, proposé par Alexander, approuvé par vous » ?
