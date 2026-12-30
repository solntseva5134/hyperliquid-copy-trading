FROM node:22-alpine AS build
WORKDIR /app
COPY package*.json tsconfig*.json ./
COPY src ./src
COPY web ./web
COPY scripts ./scripts
COPY tests ./tests
COPY release ./release
ARG REBUILD=0
RUN --mount=type=cache,target=/root/.npm \
    if [ "$REBUILD" = 1 ] || ! node scripts/fingerprint.mjs; then \
      npm ci --ignore-scripts --no-audit --no-fund && npm run release; \
    fi

FROM node:22-alpine AS test
WORKDIR /app
COPY --from=build /app/release/app/test.mjs ./
COPY .env.example docker-compose.yml .dockerignore ./
USER node
CMD ["node","--test","test.mjs"]

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
RUN mkdir -p data keys && chown node:node data keys && chmod 700 data keys
COPY --from=build /app/release/app/server.mjs /app/release/app/NOTICE.txt ./dist/
COPY --from=build /app/release/app/web ./dist/web
USER node
EXPOSE 3000
CMD ["node", "dist/server.mjs"]
