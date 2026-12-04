#!/usr/bin/env bash
# Install or update the `oasis` command from a git clone. The repo is private, so clone it with gh:
#   gh repo clone Oasis-but-better/oasis ~/.oasis/source && ~/.oasis/source/install.sh
set -euo pipefail

script_dir=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi

user_home="${OASIS_USER_HOME:-$HOME}"
oasis_root="${OASIS_HOME:-$user_home/.oasis}"
bin_dir="$user_home/.local/bin"
repo_url="${OASIS_REPO_URL:-https://github.com/Oasis-but-better/oasis.git}"

if ! command -v node >/dev/null 2>&1; then
  echo "Node 25 or newer is needed. Run: brew install node" >&2
  exit 1
fi
node_major="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$node_major" -lt 25 ]; then
  echo "Node 25 or newer is needed (found $(node -v)). Run: brew upgrade node" >&2
  exit 1
fi
if ! command -v git >/dev/null 2>&1; then
  echo "git is needed. Run: xcode-select --install" >&2
  exit 1
fi

if [ -n "$script_dir" ] && [ -f "$script_dir/daemon/package.json" ]; then
  repo="$script_dir"
else
  repo="${OASIS_SOURCE:-$oasis_root/source}"
  if [ -d "$repo/.git" ]; then
    git -C "$repo" pull --ff-only
  else
    mkdir -p "$(dirname "$repo")"
    git clone "$repo_url" "$repo"
  fi
fi

cd "$repo/daemon"
npm ci
npm run build

mkdir -p "$bin_dir"
shim="$bin_dir/oasis"
tmp="$shim.tmp.$$"
sq() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }
repo_q="$(sq "$repo")"
home_q="$(sq "$oasis_root")"
node_q="$(sq "$(command -v node)")"
cat >"$tmp" <<EOF
#!/bin/sh
# Written by install.sh. Do not edit; run install.sh again.
root="\${OASIS_HOME:-}"
[ -n "\$root" ] || root=$home_q
export OASIS_SOURCE=$repo_q
main="\$root/app/current/daemon/dist/cli/main.js"
[ -f "\$main" ] || main=$repo_q/daemon/dist/cli/main.js
exec $node_q "\$main" "\$@"
EOF
chmod +x "$tmp"
mv "$tmp" "$shim"

echo "Installed: $shim"
case ":$PATH:" in
  *":$bin_dir:"*) echo "Run: oasis setup" ;;
  *)
    echo "$bin_dir is not on your PATH. Add this line to ~/.zshrc, then open a new terminal:"
    echo "  export PATH=\"$bin_dir:\$PATH\""
    echo "Or run now: $shim setup"
    ;;
esac
