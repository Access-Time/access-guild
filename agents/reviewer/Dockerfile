# Build context is the repository root; agents/reviewer/Dockerfile.dockerignore
# allowlists only this package and the workspace manifests (never .state or .env).
FROM node:24-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54
RUN npm install -g pnpm@10.34.1 --no-audit --no-fund
# git reads reviewed repositories' objects (bare caches, never checked out); nothing else is added.
RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY agents/reviewer/package.json agents/reviewer/
# Workspace dependencies: shared exchange contracts (review request and report), the agent
# runtime (credentials, Eve sessions, model endpoint, session evidence), the repository
# snapshot library (pinned commits read from bare caches, requirement sources) and the Board
# task lifecycle (board-worker).
COPY packages/contracts/package.json packages/contracts/
COPY packages/agent-runtime/package.json packages/agent-runtime/
COPY packages/repository-snapshot/package.json packages/repository-snapshot/
COPY packages/board-worker/package.json packages/board-worker/
RUN pnpm install --frozen-lockfile --prod --filter "@access-guild/reviewer..."
COPY packages/contracts/src packages/contracts/src
COPY packages/agent-runtime/src packages/agent-runtime/src
COPY packages/repository-snapshot/src packages/repository-snapshot/src
COPY packages/board-worker/src packages/board-worker/src
COPY agents/reviewer/agent agents/reviewer/agent
COPY agents/reviewer/src agents/reviewer/src
WORKDIR /app/agents/reviewer
# Eve compiles the model identity into its manifest at build time, so the model is
# a build argument: reported and requested model always agree. Change it by rebuilding.
ARG REVIEWER_MODEL=gpt-6.2-sol
ENV REVIEWER_MODEL=${REVIEWER_MODEL}
# Operators read the model the running reviewer was built with from this label.
LABEL io.access-guild.reviewer.model=${REVIEWER_MODEL}
# On Linux hosts bootstrap passes the operator's uid/gid: bind-mounted 0400 secrets keep
# host ownership, so `node` takes those ids to read them. 1000 is the image default.
# The reviewer never runs as root: a uid/gid of 0 (or a zero-padded or non-numeric id) fails the build.
ARG REVIEWER_UID=1000
ARG REVIEWER_GID=1000
RUN case "$REVIEWER_UID:$REVIEWER_GID" in \
    0*|*:0*|*[!0-9:]*|:*|*:|*:*:*) echo "REVIEWER_UID/REVIEWER_GID must be non-zero numeric ids (got $REVIEWER_UID:$REVIEWER_GID); the reviewer never runs as root." >&2; exit 1;; \
  esac \
  && if [ "$REVIEWER_GID" != 1000 ]; then groupmod -o -g "$REVIEWER_GID" node; fi \
  && if [ "$REVIEWER_UID" != 1000 ]; then usermod -o -u "$REVIEWER_UID" -g "$REVIEWER_GID" node; fi
# Mount points for the persistent volumes: Eve workflow storage, diagnostic evidence and
# repository caches.
RUN pnpm build \
  && mkdir -p .eve/.workflow-data /var/lib/reviewer/evidence /var/lib/reviewer/repos \
  && chown node:node .eve/.workflow-data /var/lib/reviewer/evidence /var/lib/reviewer/repos
USER node
ENV NODE_ENV=production PORT=3000 WORKFLOW_LOCAL_BASE_URL=http://127.0.0.1:3000 \
  EVIDENCE_DIR=/var/lib/reviewer/evidence REVIEW_WORKSPACE_DIR=/var/lib/reviewer/repos
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/eve/v1/health').then(r=>r.json()).then(b=>process.exit(b.status==='ready'?0:1),()=>process.exit(1))"]
CMD ["./node_modules/.bin/eve", "start", "--host", "0.0.0.0"]
