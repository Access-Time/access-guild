FROM node:24-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY agent ./agent
COPY entrypoint.sh ./entrypoint.sh
RUN npm run build && mkdir -p .eve/.workflow-data && chown -R node:node /app
USER node
ENV PORT=3000 WORKFLOW_LOCAL_BASE_URL=http://127.0.0.1:3000
EXPOSE 3000
ENTRYPOINT ["sh", "/app/entrypoint.sh"]
CMD ["./node_modules/.bin/eve", "start", "--host", "0.0.0.0"]
