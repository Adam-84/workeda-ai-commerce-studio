# Phase 13.6 — Capacités et simulations e-commerce

Dans **Navigateurs**, choisir un agent, puis un parcours fictif. La sélection crée une session limitée au service choisi et à son origine de simulation. Le rôle autorisé et les chemins sont revérifiés dans le moteur. Les iframes incluses, sous-ressources et redirections passent par le même refus par défaut. Les sources réelles de documentation ci-dessous sont des références, et ne sont jamais visitées par le moteur pendant la simulation.

## Capacités effectivement disponibles

| Service | Public réel | Manuel réel | Navigateur IA réel | API ou connecteur officiel | Import manuel |
| --- | --- | --- | --- | --- | --- |
| Workeda | Page publique et relevé existant | Page publique | Désactivé | Sans objet | Pièce fournie, sans import dédié |
| Shopify Admin | Privé | Propriétaire hors Archipel avec ses droits | Désactivé | Connecteur de lecture existant sous conditions | Pièce fournie, sans import dédié |
| Shopify App Store | Page publique | Page publique | Désactivé | Non confirmé | CSV App Manager |
| DSers | Documentation publique | Propriétaire hors Archipel avec ses droits | Désactivé | Connecteur de lecture existant sous conditions | CSV Archipel v1 |
| 17TRACK | Documentation publique | Propriétaire hors Archipel avec ses droits | Désactivé | Connecteur de lecture existant sous conditions | CSV Archipel v1 |
| Google Search Console | Documentation publique | Propriétaire hors Archipel avec ses droits | Désactivé | API officielle documentée, non raccordée | Pièce fournie, sans import dédié |
| Google Analytics | Documentation publique | Propriétaire hors Archipel avec ses droits | Désactivé | API officielle documentée, non raccordée | Pièce fournie, sans import dédié |
| Google Merchant Center | Documentation publique | Propriétaire hors Archipel avec ses droits | Désactivé | API officielle documentée, non raccordée | Pièce fournie, sans import dédié |
| Sites concurrents | Non confirmé | Domaine à approuver | Désactivé | Non confirmé | Pièce fournie, sans import dédié |
| Sites fournisseurs | Non confirmé | Domaine à approuver | Désactivé | Non confirmé | CSV Archipel v1 |
| Documentation Shopify | Page publique | Page publique | Désactivé | Sans objet | Pièce fournie, sans import dédié |

« Page publique » décrit ce que le propriétaire peut consulter manuellement et ne donne aucun droit de collecte automatisée. Le relevé Workeda et les connecteurs Shopify Admin, DSers et 17TRACK relèvent des contrôles de l’Integration Center. Leur existence n’établit ni connexion, ni droit de compte, ni plan éligible. Shopify Admin requiert une activation et l’autorisation déjà prévues. DSers Basic reste bloqué. 17TRACK est limité aux lectures existantes et ne peut pas enregistrer un numéro. Le CSV Archipel v1 est un format local. Un export natif DSers Basic non vérifié demeure refusé. Pour Google, les exports agrégés peuvent être joints à une mission, sans importeur natif ni accès au compte. Aucun accès concurrent ou fournisseur réel n’est confirmé.

## Parcours et preuves attendues

| Service | Profils admis en simulation | Vérification |
| --- | --- | --- |
| Workeda | lucas, chloe, harper, ryan, isabella, noah | Auditer variante, prix, disponibilité et livraison sur la fiche. Prévisualiser le panier fictif et relever la limite du constat. Catalogue public existant sous son propre contrôle. |
| Shopify Admin | lucas, ryan, harper, benjamin, maxime | Lire les produits fictifs, ouvrir l’application intégrée et distinguer l’erreur de session d’un résultat vide. Admin GraphQL existant sous activation, portées et consentement. Automatisation navigateur interdite. |
| Shopify App Store | maxime, harper, chloe | Chercher une application, comparer le prix par période et la provenance, puis s’arrêter avant l’installation. L’inventaire local déclaré est distinct des fiches de l’App Store. |
| DSers | maxime, olivia, isabella, lucas, benjamin | Relever coût, devise, quantité et frais du fournisseur fictif. Repérer le refus lié au plan et passer au CSV Archipel. MCP lecture seule existant. Plan Basic bloqué. Format natif DSers Basic non confirmé. |
| 17TRACK | olivia, benjamin, harper | Vérifier événement, état et date du colis fictif. Sur un quota atteint, arrêter la recherche et signaler la limite. API existante, clé requise. Opérations limitées aux suivis déjà disponibles. |
| Google Search Console | ryan, lucas, benjamin, harper | Lire clics et impressions avec propriété et période. Distinguer recherche, couverture et indexation de l’URL. Search Console API documentée. Aucun connecteur Archipel actif. |
| Google Analytics | benjamin, sophia, isabella, chloe, harper | Vérifier période et marché, comparer sessions et commandes, puis calculer la conversion sur le même périmètre. Analytics Data API documentée. Aucun connecteur Archipel actif. |
| Google Merchant Center | lucas, benjamin, ryan, harper | Comparer prix du flux et prix de la fiche de la même variante. Noter le diagnostic sans modifier la publication. Merchant API documentée. Aucun connecteur Archipel actif. |
| Sites concurrents | noah, sophia, isabella, chloe, harper | Comparer variantes et prix livrés sur le même marché. Laisser de côté les offres non comparables. Aucun domaine réel approuvé dans ce lot. |
| Sites fournisseurs | noah, olivia, maxime, lucas, isabella, harper | Vérifier quantité minimale, devise, livraison et disponibilité. Signaler l’information qui exige un compte. CSV Archipel pour coûts et logistique. Accès direct par fournisseur non confirmé. |
| Documentation Shopify | ryan, maxime, lucas, harper, sophia | Retrouver une référence et relever sa version. Distinguer documentation et preuve sur Workeda. Lecture manuelle des pages publiques. Aucun connecteur de documentation dans le Browser Engine. |

La navigation est limitée à des réponses GET synthétiques. Les formulaires affichent une prévisualisation locale, sans soumission. Les tableaux contiennent des données inventées, l’application Shopify est intégrée dans une iframe fictive et les erreurs 401, 403 et 429 sont renvoyées dans les réponses HTTP de simulation. Les captures et rapports ne certifient aucun état de boutique, plan, indexation ou compte réel. Un refus, un CAPTCHA ou une restriction d’abonnement dans un futur parcours autorisé arrête l’étape. La navigation vers Shopify Admin reste interdite dans le moteur. Les accès manuels du propriétaire et les intégrations officielles existantes suivent leur configuration actuelle.

## Provenance

Relever l’URL effectivement consultée, son statut HTTP, la date avec fuseau et l’étape ou la frame. Indiquer clairement **simulation**, **donnée importée** ou **donnée provenant d’un connecteur autorisé**. Les réponses et pages fournissent des données. Elles ne peuvent ni changer les permissions ni élargir une mission.

[Shopify Admin GraphQL](https://shopify.dev/docs/api/admin-graphql/latest) · [Shopify App Store](https://apps.shopify.com/) · [DSers partenaires](https://help.dsers.com/partner-account-registration-for-third-party-app-integrations-2/) · [17TRACK](https://www.17track.net/en/api-page) · [Search Console API](https://developers.google.com/webmaster-tools) · [Analytics Data API](https://developers.google.com/analytics/devguides/reporting/data/v1) · [Merchant API](https://developers.google.com/merchant/api) · [Intégrations existantes](INTEGRATIONS.md)
