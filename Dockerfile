# Multi-stage production Dockerfile for OpenTrigger (arkiv-triggers) worker daemon.
# Runs as non-root user `opentrigger` (UID 1001) on Node 22 Alpine with /healthz HEALTHCHECK.

FROM node:22-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsup.config.ts ./
COPY src ./src
RUN npm run build

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8080
ENV LOG_FORMAT=json

RUN addgroup -g 1001 -S opentrigger && adduser -u 1001 -S opentrigger -G opentrigger

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=builder /app/dist ./dist

RUN mkdir -p /data && chown -R opentrigger:opentrigger /app /data
USER opentrigger

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["node", "dist/cli.js"]
