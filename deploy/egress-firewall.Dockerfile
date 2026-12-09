# Conteneur « pare-feu » (Phase 14.3, P2) : possède l'espace de noms réseau du service qu'il protège, y pose les règles nftables, puis ne fait plus rien. Capacité NET_ADMIN, et elle seule.
# Les paquets nftables et iproute2 viennent du dépôt Debian de l'image de base (installation à la construction uniquement, autorisée pour cette phase) ; aucune autre source.
ARG NODE_IMAGE=node:24.22.1-bookworm-slim
FROM ${NODE_IMAGE}
RUN apt-get update \
    && apt-get install -y --no-install-recommends nftables iproute2 \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/firewall
COPY deploy/egress/render-rules.mjs deploy/egress/apply-rules.sh ./
RUN chmod 0555 apply-rules.sh && printf '{"type":"module"}\n' > package.json
# ARCHIPEL-ROOT-EXCEPTION: nft exige NET_ADMIN ; seule image du dépôt autorisée à rester root (voir .github/scripts/docker-static.mjs).
# Reste root DANS CE CONTENEUR SEULEMENT : nft exige NET_ADMIN. Ce conteneur n'exécute que apply-rules.sh, n'écoute sur aucun port et n'a accès à aucun secret.
CMD ["/opt/firewall/apply-rules.sh"]
