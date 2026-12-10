#!/bin/sh
# Starts as root only to make the data folder writable for the unprivileged "node" user
# (host folders bind-mounted from Linux are often owned by root), then drops privileges.
set -e
DATA="${PW_DATA_DIR:-/data}"
if [ "$(id -u)" = "0" ]; then
  mkdir -p "$DATA"
  # Only touch files that aren't already owned by node (fast on every start, no-op normally)
  find "$DATA" ! -user node -exec chown node:node {} + 2>/dev/null || echo "[entrypoint] warning: could not change ownership of $DATA" >&2
  exec setpriv --reuid=node --regid=node --init-groups -- "$@"
fi
exec "$@"
