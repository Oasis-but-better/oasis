#!/usr/bin/env bash
# The branch daemon, beside the installed one. It never writes ~/.oasis.
#   scripts/dev-daemon.sh seed          copy the live DB read-only into ~/.oasis-dev, write machine.json, mint a dev token
#   scripts/dev-daemon.sh run [--fake]  run on 127.0.0.1:7879 (loopback only, no Bonjour); --fake makes both agents fake
# Never run `oasis autostart`, `update` or `setup` with these variables: they touch the LaunchAgent and ~/.local/bin.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
dev="${OASIS_DEV_HOME:-$HOME/.oasis-dev}"
live="$HOME/.oasis"
port="${OASIS_DEV_PORT:-7879}"

case "${1:-}" in
  seed)
    [ "$dev" != "$live" ] || { echo "refusing: dev home is the live home" >&2; exit 2; }
    mkdir -p "$dev/data"
    chmod 700 "$dev"
    rm -f "$dev/data/oasis.db" "$dev/data/oasis.db-wal" "$dev/data/oasis.db-shm"
    # Read-only on the live side; consistent under WAL.
    sqlite3 "file:$live/data/oasis.db?mode=ro" ".backup '$dev/data/oasis.db'"
    host="$(scutil --get LocalHostName 2>/dev/null || hostname -s)"
    printf '{\n  "host": "%s-dev"\n}\n' "$host" > "$dev/machine.json"
    (cd "$root/daemon" && npx tsx ../scripts/dev-token.ts "$dev/data" dev-simulator) > "$dev/dev-token"
    chmod 600 "$dev/dev-token"
    echo "seeded $dev (host ${host}-dev, token in $dev/dev-token)"
    ;;
  run)
    shift
    fake=""
    [ "${1:-}" = "--fake" ] && fake="1"
    cd "$root/daemon"
    export OASIS_HOME="$dev" OASIS_USER_HOME="$HOME" OASIS_WORKSPACES="$HOME/Workspaces" OASIS_PORT="$port" OASIS_DEV=1
    [ -n "$fake" ] && export OASIS_FAKE_AGENTS=1
    exec npx tsx src/cli/main.ts start --foreground
    ;;
  *)
    echo "usage: scripts/dev-daemon.sh seed | run [--fake]" >&2
    exit 2
    ;;
esac
