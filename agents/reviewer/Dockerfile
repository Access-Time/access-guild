# Build context is the repository root; agents/reviewer/Dockerfile.dockerignore
# allowlists only this package and the workspace manifests (never .state or .env).
FROM node:24-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54
RUN npm install -g pnpm@10.34.1 --no-audit --no-fund
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY agents/reviewer/package.json agents/reviewer/
RUN pnpm install --frozen-lockfile --prod --filter @access-guild/reviewer
COPY agents/reviewer/agent agents/reviewer/agent
COPY agents/reviewer/src agents/reviewer/src
WORKDIR /app/agents/reviewer
# Eve compiles the model identity into its manifest at build time, so the model is
# a build argument: reported and requested model always agree. Change it by rebuilding.
ARG REVIEWER_MODEL=gpt-6.1-sol
ENV REVIEWER_MODEL=${REVIEWER_MODEL}
# Mount points for the persistent volumes: Eve workflow storage and diagnostic evidence.
RUN pnpm build \
  && mkdir -p .eve/.workflow-data /var/lib/reviewer/evidence \
  && chown node:node .eve/.workflow-data /var/lib/reviewer/evidence
USER node
ENV NODE_ENV=production PORT=3000 WORKFLOW_LOCAL_BASE_URL=http://127.0.0.1:3000 \
  EVIDENCE_DIR=/var/lib/reviewer/evidence
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/eve/v1/health').then(r=>r.json()).then(b=>process.exit(b.status==='ready'?0:1),()=>process.exit(1))"]
CMD ["./node_modules/.bin/eve", "start", "--host", "0.0.0.0"]
