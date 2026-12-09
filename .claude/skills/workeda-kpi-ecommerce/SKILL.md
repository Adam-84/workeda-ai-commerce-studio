---
name: workeda-kpi-ecommerce
description: "Définir, calculer et interpréter les indicateurs e-commerce de Workeda (chiffre d'affaires, commandes, panier moyen, taux de conversion, trafic, retours) avec formules, période et source. À utiliser pour tout rapport de ventes, de trafic ou de conversion."
---

# Indicateurs e-commerce

## Définitions (à écrire dans le rapport)
- **Chiffre d'affaires** : précise HT ou TTC, avant ou après remises et retours.
- **Commandes** : nombre de commandes payées sur la période.
- **Panier moyen** = chiffre d'affaires ÷ commandes.
- **Taux de conversion** = commandes ÷ sessions (précise si c'est par session ou par visiteur).
- **Taux d'abandon de panier** = 1 − (commandes ÷ paniers créés), si la donnée existe.
- **Taux de retour** = commandes retournées ÷ commandes livrées.
- **Part de nouveaux clients** = commandes de nouveaux clients ÷ commandes.

## Règles de lecture
- Chaque chiffre : valeur, période, source (rapport Shopify, export fourni), date d'extraction.
- Compare des périodes de même durée et, pour la saisonnalité, la même période de l'an passé quand elle existe.
- Sur un petit volume (peu de commandes ou de sessions), signale que la variation peut être du hasard : n'en tire pas de conclusion.
- Corrélation n'est pas cause : formule une hypothèse à tester, pas une certitude.

## Livrable
- Tableau Indicateur | Valeur | Période | Source | Variation et sa formule.
- 3 constats maximum, chacun avec la donnée qui l'appuie.
- Données manquantes et personne à qui les demander.

## Règles
- Aucun chiffre inventé ni complété : « donnée manquante ».
- Tu lis les données fournies ; tu ne modifies rien dans la boutique.

## Tableau de bord autorisé
- Privilégie l'export agrégé fourni par le Studio. Pour une vue autorisée, relève titre du rapport, filtres, fuseau, période, marché, devise, unité et segment. Vérifie en-têtes, totaux, pagination et valeurs absentes avant le calcul.
- Si la métrique ou son dénominateur dépend d'une page privée non accessible, demande une projection officielle ou un export agrégé. Une cellule vide n'établit pas un zéro.
