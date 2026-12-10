# syntax=docker/dockerfile:1
# NestJS API (BFF) on :3000. The same image runs the migrations (`node /repo/packages/db/dist/cli/migrate.js`)
# and the provisioning CLI (`node /repo/apps/api/dist/cli/tenant-create.js`).
# Build from the repo root:  docker build -f apps/api/Dockerfile -t dms-api .
#
# Workspace-aware: the runtime keeps the monorepo layout (/repo/apps/..., /repo/packages/...) because
# packages resolve files relative to themselves (db migrations, infra/keycloak realm template).

FROM node:22-alpine AS build
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=1
RUN corepack enable
WORKDIR /repo
COPY . .
# The workspace root (`dms`) brings the shared toolchain (typescript, turbo).
RUN --mount=type=cache,id=pnpm,target=/pnpm/store,sharing=locked \
    pnpm install --frozen-lockfile --filter dms --filter @dms/api... --ignore-scripts
RUN pnpm exec turbo run build --filter=@dms/api... --output-logs=errors-only
# Keep production dependencies only.
RUN --mount=type=cache,id=pnpm,target=/pnpm/store,sharing=locked \
    pnpm install --prod --frozen-lockfile --filter dms --filter @dms/api... --ignore-scripts --config.confirmModulesPurge=false \
 && rm -rf node_modules/.cache .turbo

FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /repo
COPY --from=build --chown=node:node /repo /repo
USER node
WORKDIR /repo/apps/api
EXPOSE 3000
HEALTHCHECK --interval=5s --timeout=3s --start-period=10s --retries=12 CMD wget -qO- http://127.0.0.1:3000/health/live >/dev/null || exit 1
CMD ["node", "dist/main.js"]
