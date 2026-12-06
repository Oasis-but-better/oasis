#!/usr/bin/env bash
# The branch daemon, beside the installed one. It never writes ~/.oasis.
#   scripts/dev-daemon.sh seed          copy the live DB read-only into ~/.oasis-dev, write machine.json, mint a dev token
#   scripts/dev-daemon.sh init          as seed, but with an empty DB (a second "Mac": see docs/spec-m2-multi-mac.md 5.2)
#   scripts/dev-daemon.sh run [--fake|--demo]  run on 127.0.0.1:7879 (loopback only, no Bonjour); --fake makes both agents fake
# Env: OASIS_DEV_HOME (~/.oasis-dev), OASIS_DEV_PORT (7879), OASIS_DEV_SUFFIX (dev; the machine.json host is <LocalHostName>-<suffix>),
#      OASIS_DEV_WORKSPACES (~/Workspaces; passed as OASIS_WORKSPACES).
# Never run `oasis autostart`, `update` or `setup` with these variables: they touch the LaunchAgent and ~/.local/bin.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
dev="${OASIS_DEV_HOME:-$HOME/.oasis-dev}"
live="$HOME/.oasis"
port="${OASIS_DEV_PORT:-7879}"
suffix="${OASIS_DEV_SUFFIX:-dev}"
workspaces="${OASIS_DEV_WORKSPACES:-$HOME/Workspaces}"

# machine.json and the dev token, for seed and init.
write_identity() {
  host="$(scutil --get LocalHostName 2>/dev/null || hostname -s)"
  printf '{\n  "host": "%s-%s"\n}\n' "$host" "$suffix" > "$dev/machine.json"
  (cd "$root/daemon" && npx tsx ../scripts/dev-token.ts "$dev/data" dev-simulator) > "$dev/dev-token"
  chmod 600 "$dev/dev-token"
  echo "$1 $dev (host ${host}-${suffix}, token in $dev/dev-token)"
}

case "${1:-}" in
  seed)
    [ "$dev" != "$live" ] || { echo "refusing: dev home is the live home" >&2; exit 2; }
    mkdir -p "$dev/data"
    chmod 700 "$dev"
    rm -f "$dev/data/oasis.db" "$dev/data/oasis.db-wal" "$dev/data/oasis.db-shm"
    # Read-only on the live side; consistent under WAL.
    sqlite3 "file:$live/data/oasis.db?mode=ro" ".backup '$dev/data/oasis.db'"
    write_identity seeded
    ;;
  init)
    [ "$dev" != "$live" ] || { echo "refusing: dev home is the live home" >&2; exit 2; }
    mkdir -p "$dev/data"
    chmod 700 "$dev"
    rm -f "$dev/data/oasis.db" "$dev/data/oasis.db-wal" "$dev/data/oasis.db-shm"
    write_identity initialised
    ;;
  run)
    shift
    fake=""
    [ "${1:-}" = "--fake" ] && fake="1"
    # --demo: fake agents that answer any ask with a scripted reply (with an image) after about 3 s; for the demo video.
    [ "${1:-}" = "--demo" ] && { fake="1"; export OASIS_DEMO_ASSETS="$root/scripts/demo-assets"; }
    cd "$root/daemon"
    export OASIS_HOME="$dev" OASIS_USER_HOME="$HOME" OASIS_WORKSPACES="$workspaces" OASIS_PORT="$port" OASIS_DEV=1
    [ -n "$fake" ] && export OASIS_FAKE_AGENTS=1
    exec npx tsx src/cli/main.ts start --foreground
    ;;
  *)
    echo "usage: scripts/dev-daemon.sh seed | init | run [--fake]" >&2
    exit 2
    ;;
esac
