FROM node:24.22.3-bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN corepack enable pnpm && corepack install
RUN pnpm fetch --prod
COPY . .
RUN pnpm install --offline --frozen-lockfile --prod --filter "@access-guild/explainer..."
WORKDIR /app/agents/explainer
ARG AGENT_UID=1000
ARG AGENT_GID=1000
RUN case "$AGENT_UID:$AGENT_GID" in \
    0*|*:0*|*[!0-9:]*|:*|*:|*:*:*) echo "AGENT_UID/AGENT_GID must be non-zero numeric ids (got $AGENT_UID:$AGENT_GID); the explainer never runs as root." >&2; exit 1;; \
  esac \
  && if [ "$AGENT_GID" != 1000 ]; then groupmod -o -g "$AGENT_GID" node; fi \
  && if [ "$AGENT_UID" != 1000 ]; then usermod -o -u "$AGENT_UID" -g "$AGENT_GID" node; fi
ARG AGENT_MODEL
RUN test -n "$AGENT_MODEL" || { echo "AGENT_MODEL is required; run pnpm factory setup." >&2; exit 1; }
ENV EXPLAINER_MODEL=${AGENT_MODEL}
LABEL io.access-guild.model=${AGENT_MODEL}
RUN pnpm build \
  && mkdir -p .eve/.workflow-data /var/lib/explainer/repos \
  && chown node:node .eve/.workflow-data /var/lib/explainer/repos
USER node
ENV NODE_ENV=production PORT=3000
ENV WORKFLOW_LOCAL_BASE_URL=http://127.0.0.1:${PORT}
EXPOSE ${PORT}
CMD ["./node_modules/.bin/eve", "start", "--host", "0.0.0.0"]
