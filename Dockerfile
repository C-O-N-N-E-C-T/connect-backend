# syntax=docker/dockerfile:1.7
# OSP-95 (DVPS-1, DVPS-3): production image for connect-backend. Used by docker-compose.yml
# and by Render (Docker runtime). Secrets are NEVER baked in: all config comes from the
# container environment (Render dashboard / compose env_file). See README > Docker / Deployment.
# Node major matches .nvmrc and CI (26); engines allows >=24, so 24 also works.
ARG NODE_VERSION=26

# ---- build: compile TypeScript (dev dependencies only live here) ----
FROM node:${NODE_VERSION}-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

# ---- deps: production node_modules only ----
FROM node:${NODE_VERSION}-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force

# ---- runtime ----
FROM node:${NODE_VERSION}-alpine AS runtime
# tini as PID 1: forwards SIGTERM/SIGINT to node (index.ts closes the server on SIGTERM).
RUN apk add --no-cache tini
ENV NODE_ENV=production \
    PORT=3000
WORKDIR /app
# Files stay root-owned (read-only for the runtime user).
COPY package.json ./
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
USER node
EXPOSE 3000
# Liveness probe. In production (NODE_ENV=production, TRUST_PROXY>=1) requireHttps answers 426
# to plain HTTP, so the probe identifies itself the way the TLS edge does. Render ignores Docker
# HEALTHCHECK; see README for Render's own health check.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/v1/health', { headers: { 'X-Forwarded-Proto': 'https' }, signal: AbortSignal.timeout(4000) }).then((r) => process.exit(r.status === 200 ? 0 : 1), () => process.exit(1))"]
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/index.js"]
