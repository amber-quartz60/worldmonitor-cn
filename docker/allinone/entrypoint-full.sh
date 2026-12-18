#!/bin/sh
# All-in-one launcher for the full-data Chinese World Monitor image.
# Runs nginx + the Node API sidecar under supervisord, plus (by default) a
# bundled Redis with the image's seeded RDB snapshot, the Redis REST proxy and
# the AIS relay. Set UPSTASH_REDIS_REST_URL/TOKEN to use external Upstash
# instead, or ENABLE_RELAY=0 / ENABLE_SEEDERS=1 to tune the bundled services.
set -eu

# Docker secrets → env var bridge (same convention as docker/entrypoint.sh).
if [ -d /run/secrets ]; then
  for secret_file in /run/secrets/*; do
    [ -f "$secret_file" ] || continue
    key=$(basename "$secret_file")
    value=$(cat "$secret_file" | tr -d '\n')
    export "$key"="$value"
  done
fi

export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
export PORT="${PORT:-8080}"
export LOCAL_API_MODE=docker
export LOCAL_API_PORT="${LOCAL_API_PORT:-46123}"
export LOCAL_API_CLOUD_FALLBACK="${LOCAL_API_CLOUD_FALLBACK:-false}"
export NODE_OPTIONS="${NODE_OPTIONS:---dns-result-order=ipv4first}"

# Fail loud if the session secret is missing/short.
node /app/validate-session-secret.mjs

if [ -z "${LOCAL_API_TOKEN:-}" ]; then
  LOCAL_API_TOKEN="$(node -e 'console.log(require("node:crypto").randomBytes(32).toString("base64url"))')"
  export LOCAL_API_TOKEN
fi

if [ -z "${RELAY_SHARED_SECRET:-}" ]; then
  RELAY_SHARED_SECRET="$(node -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))')"
  export RELAY_SHARED_SECRET
fi

# Embedded Redis is the default so the baked seed data works with no external
# infrastructure. Supplying both Upstash vars switches to external Upstash.
USE_LOCAL_REDIS=0
if [ -z "${UPSTASH_REDIS_REST_URL:-}" ] || [ -z "${UPSTASH_REDIS_REST_TOKEN:-}" ]; then
  USE_LOCAL_REDIS=1
fi

if [ "$USE_LOCAL_REDIS" = "1" ]; then
  INTERNAL_REDIS_TOKEN="${REDIS_TOKEN:-$(node -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))')}"
  export REDIS_TOKEN="$INTERNAL_REDIS_TOKEN"
  export UPSTASH_REDIS_REST_URL="http://127.0.0.1:8079"
  export UPSTASH_REDIS_REST_TOKEN="$INTERNAL_REDIS_TOKEN"
  export UPSTASH_ALLOW_INSECURE_HTTP="true"
  export SRH_CONNECTION_STRING="redis://127.0.0.1:6379"
  export SRH_TOKEN="$INTERNAL_REDIS_TOKEN"
  export SRH_BIND_HOST="127.0.0.1"
  export REDIS_MAXMEMORY="${REDIS_MAXMEMORY:-128mb}"

  mkdir -p /tmp/wm-redis
  rm -f /tmp/wm-redis/dump.rdb /tmp/wm-redis/redis.pid
  if [ -f /app/seed-data/dump.rdb ]; then
    cp /app/seed-data/dump.rdb /tmp/wm-redis/dump.rdb
  fi
  cat > /tmp/wm-redis/redis.conf <<EOF
bind 127.0.0.1
port 6379
protected-mode no
dir /tmp/wm-redis
dbfilename dump.rdb
pidfile /tmp/wm-redis/redis.pid
appendonly no
save ""
maxmemory ${REDIS_MAXMEMORY}
maxmemory-policy allkeys-lru
logfile ""
daemonize no
EOF
else
  if [ "${UPSTASH_REDIS_REST_URL#http://}" != "$UPSTASH_REDIS_REST_URL" ]; then
    export UPSTASH_ALLOW_INSECURE_HTTP="${UPSTASH_ALLOW_INSECURE_HTTP:-true}"
  fi
fi

ENABLE_RELAY="${ENABLE_RELAY:-1}"
if [ "$ENABLE_RELAY" != "0" ]; then
  export WS_RELAY_URL="${WS_RELAY_URL:-http://127.0.0.1:3004}"
fi
export API_BASE_URL="${API_BASE_URL:-http://127.0.0.1:${PORT}}"

ENABLE_SEEDERS="${ENABLE_SEEDERS:-0}"
export SEED_TIMEOUT="${SEED_TIMEOUT:-120}"
export SEED_INTERVAL_SECONDS="${SEED_INTERVAL_SECONDS:-21600}"

# Render real-IP header config and nginx config (listen port comes from PORT).
WM_SELF_HOST_UNLOCK_JS=false
if [ "${WM_SELF_HOST_UNLOCK:-0}" = "1" ]; then
  WM_SELF_HOST_UNLOCK_JS=true
fi
export WM_SELF_HOST_UNLOCK_JS
node /app/render-nginx-realip.mjs
envsubst '$LOCAL_API_PORT $LOCAL_API_TOKEN $PORT $WM_SELF_HOST_UNLOCK_JS' < /etc/nginx/nginx.conf.template > /tmp/nginx.conf

{
  cat <<'EOF'
[supervisord]
nodaemon=true
logfile=/dev/null
logfile_maxbytes=0
pidfile=/tmp/supervisord.pid

[unix_http_server]
file=/tmp/supervisor.sock
chmod=0700

[rpcinterface:supervisor]
supervisor.rpcinterface_factory = supervisor.rpcinterface:make_main_rpcinterface

[supervisorctl]
serverurl=unix:///tmp/supervisor.sock

[program:nginx]
command=/usr/sbin/nginx -c /tmp/nginx.conf -g "daemon off;"
priority=40
autostart=true
autorestart=true
startsecs=1
stdout_logfile=/dev/stdout
stdout_logfile_maxbytes=0
stderr_logfile=/dev/stderr
stderr_logfile_maxbytes=0

[program:worldmonitor-api]
command=node /app/local-api-server.mjs
directory=/app
priority=30
autostart=true
autorestart=true
startsecs=1
stdout_logfile=/dev/stdout
stdout_logfile_maxbytes=0
stderr_logfile=/dev/stderr
stderr_logfile_maxbytes=0
EOF

  if [ "$USE_LOCAL_REDIS" = "1" ]; then
    cat <<'EOF'

[program:redis]
command=/usr/bin/redis-server /tmp/wm-redis/redis.conf
priority=10
autostart=true
autorestart=true
startsecs=1
stdout_logfile=/dev/stdout
stdout_logfile_maxbytes=0
stderr_logfile=/dev/stderr
stderr_logfile_maxbytes=0

[program:redis-rest]
command=node /opt/redis-rest/redis-rest-proxy.mjs
directory=/opt/redis-rest
environment=PORT="8079"
priority=20
autostart=true
autorestart=true
startretries=20
startsecs=1
stdout_logfile=/dev/stdout
stdout_logfile_maxbytes=0
stderr_logfile=/dev/stderr
stderr_logfile_maxbytes=0
EOF
  fi

  if [ "$ENABLE_RELAY" != "0" ]; then
    cat <<'EOF'

[program:ais-relay]
command=node scripts/ais-relay.cjs
directory=/opt/relay
environment=PORT="3004"
priority=25
autostart=true
autorestart=true
startsecs=2
stdout_logfile=/dev/stdout
stdout_logfile_maxbytes=0
stderr_logfile=/dev/stderr
stderr_logfile_maxbytes=0
EOF
  fi

  if [ "$ENABLE_SEEDERS" = "1" ]; then
    cat <<'EOF'

[program:seeders]
command=/bin/sh /app/seeders-loop-full.sh
directory=/opt/seeders
priority=50
autostart=true
autorestart=true
startsecs=1
stdout_logfile=/dev/stdout
stdout_logfile_maxbytes=0
stderr_logfile=/dev/stderr
stderr_logfile_maxbytes=0
EOF
  fi
} > /tmp/supervisord-full.conf

exec /usr/bin/supervisord -c /tmp/supervisord-full.conf
