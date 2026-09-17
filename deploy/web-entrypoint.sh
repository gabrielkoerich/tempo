#!/bin/sh
# Render the nginx config, then hand over to nginx with an empty environment.
#
# Fly scopes secrets to an app, not to a process group, so every machine in this
# app receives every secret. The web machine is the only one exposed to the
# internet and it uses none of them: nginx serves files and proxies to the api.
# Leaving them in its environment means a compromise of the public process hands
# over the database URL, the fee payer key and the memo secret, none of which it
# ever had a reason to hold.
#
# Fly will not let us filter what arrives, so we drop them on the way in. The
# config is rendered first, while the two variables we need are still present,
# and nginx is then exec'd through `env -i` with nothing but a PATH.
set -eu

: "${API_UPSTREAM:?API_UPSTREAM is required}"
# Fly's internal DNS. Docker's embedded resolver is 127.0.0.11 locally.
: "${NGINX_RESOLVER:=fdaa::3}"

# nginx wants an IPv6 literal in brackets and rejects a bare one with
# "invalid port in resolver". Fly's resolver is IPv6, so this is the normal
# case rather than the exception.
case "$NGINX_RESOLVER" in
  \[*\]) ;;
  *:*) NGINX_RESOLVER="[${NGINX_RESOLVER}]" ;;
esac
export NGINX_RESOLVER

mkdir -p /etc/nginx/http.d
envsubst '${API_UPSTREAM} ${NGINX_RESOLVER}' \
  < /etc/nginx/templates/default.conf.template \
  > /etc/nginx/http.d/default.conf

nginx -t
# The pid goes to a path the unprivileged user can write
exec env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
  nginx -g 'daemon off; pid /tmp/nginx.pid;'
