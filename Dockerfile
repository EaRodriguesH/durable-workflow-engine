FROM node:22-slim AS builder

RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/* \
    && corepack enable && corepack prepare pnpm@12.16.1 --activate

WORKDIR /app

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/core/package.json packages/core/tsconfig.json ./packages/core/
COPY packages/api/package.json packages/api/tsconfig.json ./packages/api/
COPY packages/cli/package.json packages/cli/tsconfig.json ./packages/cli/
COPY packages/web/package.json packages/web/tsconfig.json ./packages/web/

RUN pnpm install --frozen-lockfile

COPY packages ./packages
RUN pnpm build

FROM node:22-slim AS runner

ENV NODE_ENV=production \
    DWE_HOST=0.0.0.0 \
    DWE_PORT=3000 \
    DWE_DB_PATH=/data/workflows.db \
    DWE_WEB_DIR=/app/packages/web/dist

RUN groupadd --system appuser && useradd --system --gid appuser --create-home appuser \
    && mkdir -p /data /app && chown -R appuser:appuser /data /app

WORKDIR /app

COPY --from=builder --chown=appuser:appuser /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=builder --chown=appuser:appuser /app/node_modules ./node_modules
COPY --from=builder --chown=appuser:appuser /app/packages/core/package.json ./packages/core/
COPY --from=builder --chown=appuser:appuser /app/packages/core/dist ./packages/core/dist
COPY --from=builder --chown=appuser:appuser /app/packages/core/node_modules ./packages/core/node_modules
COPY --from=builder --chown=appuser:appuser /app/packages/api/package.json ./packages/api/
COPY --from=builder --chown=appuser:appuser /app/packages/api/dist ./packages/api/dist
COPY --from=builder --chown=appuser:appuser /app/packages/api/node_modules ./packages/api/node_modules
COPY --from=builder --chown=appuser:appuser /app/packages/web/dist ./packages/web/dist

USER appuser

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:3000/health').then((r) => { if (!r.ok) process.exit(1); }).catch(() => process.exit(1))"

CMD ["node", "packages/api/dist/start.js"]
