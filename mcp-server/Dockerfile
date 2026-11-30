# syntax=docker/dockerfile:1

# Build on the build machine's own architecture (the TypeScript 7 compiler ships glibc
# binaries only); the output is plain JavaScript, so it runs on any target platform.
FROM --platform=$BUILDPLATFORM node:26-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:26-alpine
LABEL org.opencontainers.image.title="jellyfin-mcp" \
      org.opencontainers.image.description="MCP server that lets AI agents configure and operate Jellyfin" \
      org.opencontainers.image.source="https://github.com/flavio-code-535345/jellyfin-with-mcp-server" \
      org.opencontainers.image.licenses="MIT"
ENV NODE_ENV=production \
    MCP_STATE_DIR=/state \
    MCP_HOST=0.0.0.0 \
    MCP_PORT=8097
WORKDIR /app
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
RUN mkdir -p /state && chown node:node /state
USER node
VOLUME /state
EXPOSE 8097
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${MCP_PORT}/healthz" || exit 1
ENTRYPOINT ["node", "dist/index.js"]
