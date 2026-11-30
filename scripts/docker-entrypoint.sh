#!/bin/sh
set -eu

DATA_DIR="${CUTSO_DATA:-/data}"

if [ "$(id -u)" -eq 0 ]; then
  mkdir -p "$DATA_DIR" "$DATA_DIR/videos" "$DATA_DIR/renders" "$DATA_DIR/uploads"
  # Migrate legacy root-owned volumes so the unprivileged cutso user can read/write SQLite and media.
  find "$DATA_DIR" \( ! -user 10001 -o ! -group 10001 \) -exec chown 10001:10001 {} +
  exec setpriv --reuid=10001 --regid=10001 --clear-groups "$@"
fi

exec "$@"
