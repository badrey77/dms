# syntax=docker/dockerfile:1
# NestJS standalone worker (pg-boss jobs); /healthz and /metrics on :3001.
# Build from the repo root:  docker build -f apps/worker/Dockerfile -t dms-worker .
#
# Workspace-aware: the runtime keeps the monorepo layout (/repo/apps/..., /repo/packages/...) because
# packages resolve files relative to themselves (infra/keycloak realm template via @dms/core).

FROM node:22-alpine AS build
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=1
RUN corepack enable
WORKDIR /repo
COPY . .
# The workspace root (`dms`) brings the shared toolchain (typescript, turbo).
RUN --mount=type=cache,id=pnpm,target=/pnpm/store,sharing=locked \
    pnpm install --frozen-lockfile --filter dms --filter @dms/worker... --ignore-scripts
RUN pnpm exec turbo run build --filter=@dms/worker... --output-logs=errors-only
# Keep production dependencies only.
RUN --mount=type=cache,id=pnpm,target=/pnpm/store,sharing=locked \
    pnpm install --prod --frozen-lockfile --filter dms --filter @dms/worker... --ignore-scripts --config.confirmModulesPurge=false \
 && rm -rf node_modules/.cache .turbo

FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /repo
COPY --from=build --chown=node:node /repo /repo
USER node
WORKDIR /repo/apps/worker
EXPOSE 3001
HEALTHCHECK --interval=5s --timeout=3s --start-period=10s --retries=12 CMD wget -qO- http://127.0.0.1:3001/healthz >/dev/null || exit 1
CMD ["node", "dist/main.js"]
