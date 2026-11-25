#!/usr/bin/env bash
# Build and codesign oasis-vault. Usage: build.sh <identity-sha1> <out-path>
# The identity comes from `security find-identity -v -p codesigning`. Hardened runtime, so the Keychain
# access list is bound to this signed program and a different binary cannot take its place.
set -euo pipefail
[ $# -eq 2 ] || { echo "usage: build.sh <identity-sha1> <out>" >&2; exit 2; }
id="$1"; out="$2"
here="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$(dirname "$out")"
tmp="$(mktemp "$out.XXXXXX")"
trap 'rm -f "$tmp"' EXIT
swiftc -O -o "$tmp" "$here/oasis-vault.swift"
codesign --force --options runtime -s "$id" "$tmp"
chmod 755 "$tmp"
mv -f "$tmp" "$out"
trap - EXIT
