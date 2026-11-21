#!/bin/sh
# Install the `oasis` command from this git clone. Safe to run again.
#   1. check Node 25+
#   2. npm ci and build in daemon/
#   3. write the `oasis` shim into ~/.local/bin
# The shim runs the live two-slot build (~/.oasis/app/current) once `oasis update` has made one,
# and this clone's build until then.
set -eu

repo="$(cd "$(dirname "$0")" && pwd)"
user_home="${OASIS_USER_HOME:-$HOME}"
bin_dir="$user_home/.local/bin"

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

cd "$repo/daemon"
npm ci
npm run build

mkdir -p "$bin_dir"
shim="$bin_dir/oasis"
tmp="$shim.tmp.$$"
cat >"$tmp" <<EOF
#!/bin/sh
# Written by $repo/install.sh. Do not edit; run install.sh again.
root="\${OASIS_HOME:-$user_home/.oasis}"
export OASIS_SOURCE="$repo"
main="\$root/app/current/daemon/dist/cli/main.js"
[ -f "\$main" ] || main="$repo/daemon/dist/cli/main.js"
exec "$(command -v node)" "\$main" "\$@"
EOF
chmod +x "$tmp"
mv "$tmp" "$shim"

echo "Installed: $shim"
case ":$PATH:" in
  *":$bin_dir:"*) echo "Run: oasis" ;;
  *)
    echo "$bin_dir is not on your PATH. Add this line to ~/.zshrc, then open a new terminal:"
    echo "  export PATH=\"$bin_dir:\$PATH\""
    echo "Or run now: $shim"
    ;;
esac
