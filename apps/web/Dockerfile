# syntax=docker/dockerfile:1
# Web client: static Vite build served by unprivileged nginx on :8080.
# Build from the repo root:  docker build -f apps/web/Dockerfile -t dms-web .
# Mock build (no backend):   docker build -f apps/web/Dockerfile --build-arg VITE_MOCK=1 -t dms-web:mock .

FROM node:22-alpine AS build
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=1
RUN corepack enable
WORKDIR /repo

# Manifests first for a cacheable install layer.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY tooling/tsconfig/package.json tooling/tsconfig/
COPY tooling/eslint-config/package.json tooling/eslint-config/
COPY packages/domain/package.json packages/domain/
COPY packages/ui/package.json packages/ui/
COPY packages/api-client/package.json packages/api-client/
COPY packages/viewer-core/package.json packages/viewer-core/
COPY apps/web/package.json apps/web/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store,sharing=locked \
    pnpm install --frozen-lockfile --filter @dms/web... --ignore-scripts

COPY tooling/tsconfig tooling/tsconfig
COPY packages/domain packages/domain
COPY packages/ui packages/ui
COPY packages/api-client packages/api-client
COPY packages/viewer-core packages/viewer-core
COPY apps/web apps/web

# @dms/domain (metadata validation, used by the api-client) resolves to its build output.
RUN pnpm --filter @dms/domain build

ARG VITE_MOCK=0
RUN if [ "$VITE_MOCK" = "1" ]; then \
      pnpm --filter @dms/web exec vite build --mode mock --outDir dist; \
    else \
      pnpm --filter @dms/web build; \
    fi

FROM nginxinc/nginx-unprivileged:1.27-alpine
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /repo/apps/web/dist /usr/share/nginx/html
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1
