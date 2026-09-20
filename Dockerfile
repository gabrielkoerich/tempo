# syntax=docker/dockerfile:1

# ---------------------------------------------------------------- deps ------
FROM oven/bun:1.4.2-alpine AS deps
WORKDIR /app
# Manifests only, so the dependency layer survives source edits.
COPY package.json bun.lock ./
COPY packages/shared/package.json packages/shared/
COPY packages/db/package.json packages/db/
COPY packages/ledger/package.json packages/ledger/
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/cli/package.json apps/cli/
COPY apps/web/package.json apps/web/
RUN bun install --frozen-lockfile

# ---------------------------------------------------------------- server ----
# Shared runtime for api, worker, migrate and bootstrap. They differ only by
# the command compose gives them.
FROM oven/bun:1.4.2-alpine AS server
WORKDIR /app
ENV NODE_ENV=production
COPY --from=deps /app/node_modules node_modules
COPY --from=deps /app/packages/shared/node_modules packages/shared/node_modules
COPY --from=deps /app/packages/db/node_modules packages/db/node_modules
COPY --from=deps /app/apps/api/node_modules apps/api/node_modules
COPY --from=deps /app/apps/worker/node_modules apps/worker/node_modules
COPY --from=deps /app/apps/cli/node_modules apps/cli/node_modules
COPY package.json bun.lock ./
COPY packages packages
COPY apps/api apps/api
COPY apps/worker apps/worker
COPY apps/cli apps/cli
COPY scripts scripts
USER bun
CMD ["bun", "run", "apps/api/src/index.ts"]

# ------------------------------------------------------------- web build ----
FROM oven/bun:1.4.2-alpine AS web-build
WORKDIR /app
# Both are optional. An unset ARG still yields an ENV set to the empty string,
# which is why the app treats empty as absent rather than relying on `??`.
ARG VITE_API_URL
ARG VITE_WALLET_HOST
ENV VITE_API_URL=$VITE_API_URL
ENV VITE_WALLET_HOST=$VITE_WALLET_HOST
COPY --from=deps /app/node_modules node_modules
COPY --from=deps /app/packages/shared/node_modules packages/shared/node_modules
COPY --from=deps /app/apps/web/node_modules apps/web/node_modules
COPY package.json bun.lock ./
COPY packages/shared packages/shared
COPY apps/web apps/web
RUN cd apps/web && bun run build

# ------------------------------------------------------------------- web ----
FROM nginx:1.29-alpine AS web
COPY --from=web-build /app/apps/web/dist /usr/share/nginx/html
# The nginx image runs envsubst over templates at start. Restricted to
# API_UPSTREAM so nginx's own $uri and $host survive untouched.
COPY apps/web/default.conf.template /etc/nginx/templates/default.conf.template
ENV NGINX_ENVSUBST_FILTER='API_UPSTREAM|NGINX_RESOLVER'
ENV API_UPSTREAM=api:8787
# Docker's embedded DNS. Fly overrides this with its own resolver.
ENV NGINX_RESOLVER=127.0.0.11

# --------------------------------------------------------------- runtime ----
# One image for Fly, where every process group of an app shares an image.
#
# docker-compose targets `server` and `web` above and gets a minimal image per
# service. Fly cannot: `web` and `api` must run from the same build, so this
# stage carries bun and nginx together. It is last so that a build with no
# target selects it.
FROM oven/bun:1.4.2-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production

# gettext supplies envsubst. The nginx official image runs it from an entrypoint
# script that does not exist here, so the web process does it explicitly.
RUN apk add --no-cache nginx gettext

COPY --from=server /app /app
COPY --from=web-build /app/apps/web/dist /usr/share/nginx/html
COPY apps/web/default.conf.template /etc/nginx/templates/default.conf.template
COPY deploy/web-entrypoint.sh /usr/local/bin/web-entrypoint

# Nothing here runs as root.
#
# One image serves all three process commands, so the user has to suit each of
# them. That is why nginx listens on 8080: binding 80 needs root or a
# capability, and neither is worth keeping for a static file server that also
# proxies. Fly and compose map the public port to it.
#
# nginx writes its pid, temp files and logs, so those directories have to belong
# to the user rather than to root.
RUN mkdir -p /etc/nginx/http.d /var/lib/nginx/tmp /var/log/nginx /run/nginx \
 && chown -R bun:bun /etc/nginx/http.d /var/lib/nginx /var/log/nginx /run/nginx \
 && ln -sf /dev/stdout /var/log/nginx/access.log \
 && ln -sf /dev/stderr /var/log/nginx/error.log

USER bun

CMD ["bun", "run", "apps/api/src/index.ts"]
