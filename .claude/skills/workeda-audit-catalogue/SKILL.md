---
name: workeda-audit-catalogue
description: "Auditer en lecture seule le catalogue Shopify de Workeda (fiches produits, variantes, collections, images, référencement) et classer les améliorations par priorité. À utiliser pour un audit de fiches ou de collections."
---

# Audit du catalogue (lecture seule)

## Grille par fiche produit
- **Titre** : clair, descriptif, sans bourrage de mots-clés.
- **Description** : bénéfices, caractéristiques, matières et dimensions, entretien, livraison et retours ; pas de texte copié du fournisseur.
- **Variantes** : options cohérentes, libellés lisibles, stock et prix renseignés pour chaque variante.
- **Images** : plusieurs vues, texte alternatif descriptif, cohérence de format.
- **Référencement** : balise titre et méta-description propres, URL lisible, pas de doublon entre fiches.
- **Collections** : fiche rattachée à la bonne collection, collections non vides, titres cohérents.

## Priorité
- **P1** : bloque la vente (prix ou stock absent, variante cassée, fiche sans image).
- **P2** : freine la conversion (description faible, alt manquant, doublons).
- **P3** : confort et cohérence.

## Livrable
Tableau : Fiche | Constat | Priorité | Correction proposée. Puis les 5 corrections qui rapportent le plus pour le moins d'effort.

## Règles
- Tu constates et tu proposes ; tu ne modifies rien dans la boutique.
- Cite la fiche ou la collection concernée pour chaque constat ; un constat non vérifiable est « donnée manquante ».
- Les prix et les marges reviennent à Isabella ; le code du thème à Ryan.

## Lecture navigateur
- Compare la fiche visible, la variante sélectionnée et les données Product/Offer lorsqu'elles sont fournies par le Studio. Note le prix affiché, la devise, le stock et les écarts par variante. Inspecte les titres, le H1, les textes alternatifs et le lien depuis la collection.
- Les métadonnées absentes du relevé restent « non observées ». Demande un extrait autorisé pour le canonical, les directives d'indexation ou les données structurées. La présence d'un lien ne prouve pas l'indexation.
