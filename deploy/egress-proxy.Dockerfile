# Proxy de sortie INDÉPENDANT (Phase 14.3) : aucun navigateur, aucun code du Studio, aucune dépendance npm (Node seul).
# Épinglage : renseigner NODE_IMAGE avec « node:<version>-bookworm-slim@sha256:<empreinte> » à la préparation d'une version (empreinte relevée par « docker inspect », jamais inventée).
ARG NODE_IMAGE=node:24.22.1-bookworm-slim
FROM ${NODE_IMAGE}
ENV NODE_ENV=production
WORKDIR /app
COPY --chown=root:root src/egress-service-main.js src/egress-service.js src/egress-proxy.js src/egress-policy.js src/egress-resolver.js src/egress-profiles.js src/control-channel.js src/process-identity.js ./src/
RUN printf '{"type":"module"}\n' > package.json \
    && mkdir -p /var/lib/egress && chown 1000:1000 /var/lib/egress && chmod 0700 /var/lib/egress
USER 1000:1000
ENV HOME=/tmp
STOPSIGNAL SIGTERM
CMD ["node", "src/egress-service-main.js"]
