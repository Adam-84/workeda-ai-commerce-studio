#!/bin/sh
# Pose les règles nftables du rôle demandé dans l'espace de noms de CE conteneur (partagé avec le service protégé), les VÉRIFIE, puis reste en veille.
# Entrée : /etc/archipel/topology.json (monté en lecture seule). Toute erreur → code de sortie ≠ 0 : le service qui dépend de ce conteneur ne démarre pas.
set -eu
TOPOLOGY="${ARCHIPEL_FIREWALL_TOPOLOGY:-/etc/archipel/topology.json}"
RULES="/run/archipel-rules.nft"

node /opt/firewall/render-rules.mjs "$TOPOLOGY" > "$RULES"
nft -c -f "$RULES"                 # syntaxe validée avant toute application
nft -f "$RULES"

# Vérification : politique « drop » sur les trois chaînes, sinon échec (la santé du conteneur reste rouge, le service ne démarre pas).
for chain in input forward output; do
  nft list chain inet archipel "$chain" | grep -q 'policy drop' || { echo "pare-feu : la chaîne $chain n'est pas en politique drop" >&2; exit 70; }
done
# IPv6 : désactivé dans cet espace de noms (sysctl posé par Docker) ; on le constate au lieu de le supposer.
if [ -r /proc/sys/net/ipv6/conf/all/disable_ipv6 ] && [ "$(cat /proc/sys/net/ipv6/conf/all/disable_ipv6)" != "1" ]; then
  echo "pare-feu : IPv6 n'est pas désactivé dans l'espace de noms" >&2; exit 71
fi
: > /run/archipel-rules.ok
echo "pare-feu : règles posées ($(nft list table inet archipel | grep -c 'comment') règles commentées)"
# Veille sans processus enfant : si ce conteneur s'arrête, l'espace de noms disparaît avec lui et le service protégé perd tout réseau (fermeture, pas ouverture).
exec sleep infinity
