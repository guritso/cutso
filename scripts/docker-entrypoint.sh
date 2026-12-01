#!/bin/sh
set -eu

DATA_DIR="${CUTSO_DATA:-/data}"
SENTINEL="$DATA_DIR/.ownership_10001"

if [ "$(id -u)" -eq 0 ]; then
  mkdir -p "$DATA_DIR" "$DATA_DIR/videos" "$DATA_DIR/renders" "$DATA_DIR/uploads"
  # Run deep recursive ownership migration once for legacy root-owned volumes;
  # subsequent boots only verify top-level entries to stay fast on large media libraries.
  if [ ! -f "$SENTINEL" ] || [ "$(stat -c '%u:%g' "$DATA_DIR")" != "10001:10001" ]; then
    find "$DATA_DIR" \( ! -user 10001 -o ! -group 10001 \) -exec chown 10001:10001 {} +
    touch "$SENTINEL"
    chown 10001:10001 "$SENTINEL"
    chmod 0600 "$SENTINEL"
  else
    find "$DATA_DIR" -maxdepth 1 \( ! -user 10001 -o ! -group 10001 \) -exec chown 10001:10001 {} +
  fi
  chmod 0700 "$DATA_DIR" "$DATA_DIR/videos" "$DATA_DIR/renders" "$DATA_DIR/uploads" 2>/dev/null || true
  exec setpriv --reuid=10001 --regid=10001 --clear-groups "$@"
fi

exec "$@"
