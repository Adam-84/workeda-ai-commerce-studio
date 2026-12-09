ARG NODE_IMAGE=node:24.22.1-bookworm-slim
FROM ${NODE_IMAGE}
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && ./node_modules/.bin/playwright install --with-deps chromium
COPY src/browser-engine.js src/browser-observe.js src/browser-fixtures.js src/browser-commerce-fixtures.js src/browser-agent-fixtures.js src/browser-workflows.js src/browser-bridge.js src/browser-bridge-tools.js src/browser-isolation-policy.js src/browser-resources.js src/catalog-privacy.js src/secret-store.js ./src/
COPY src/sandbox-supervisor-main.js src/sandbox-supervisor.js src/sandbox-chromium-launcher.js src/control-channel.js src/process-identity.js src/process-control.js ./src/
COPY tools/browser-sandbox-probe.mjs tools/browser-bench.mjs ./tools/
USER 1000:1000
ENV HOME=/tmp
CMD ["node", "tools/browser-sandbox-probe.mjs"]
