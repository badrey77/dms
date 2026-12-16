# syntax=docker/dockerfile:1
# Platform console: static Vite build served by unprivileged nginx on :8080 (platform.<domain>).
# Build from the repo root:  docker build -f apps/console/Dockerfile -t dms-console .

FROM node:22-alpine AS build
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=1
RUN corepack enable
WORKDIR /repo

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY tooling/tsconfig/package.json tooling/tsconfig/
COPY tooling/eslint-config/package.json tooling/eslint-config/
COPY packages/domain/package.json packages/domain/
COPY packages/ui/package.json packages/ui/
COPY packages/api-client/package.json packages/api-client/
COPY apps/console/package.json apps/console/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store,sharing=locked \
    pnpm install --frozen-lockfile --filter @dms/console... --ignore-scripts

COPY tooling/tsconfig tooling/tsconfig
COPY packages/domain packages/domain
COPY packages/ui packages/ui
COPY packages/api-client packages/api-client
COPY apps/console apps/console
# @dms/domain (used by the api-client) resolves to its build output.
RUN pnpm --filter @dms/domain build
RUN pnpm --filter @dms/console build

FROM nginxinc/nginx-unprivileged:1.27-alpine
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /repo/apps/console/dist /usr/share/nginx/html
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1
