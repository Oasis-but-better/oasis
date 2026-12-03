#!/usr/bin/env bash
# Repo gate. --fast: typecheck + unit tests. --full: typecheck + all tests (adds golden/integration).
# Prints a final single line: VERIFY PASS or VERIFY FAIL.
set -u
# Keep the Mac awake for the run: a sleep mid-suite shows up as 10+ minute test timeouts.
if [ -z "${VERIFY_AWAKE:-}" ] && command -v caffeinate >/dev/null; then
  VERIFY_AWAKE=1 exec caffeinate -i "$0" "$@"
fi
mode="${1:---fast}"
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root/daemon" || { echo "VERIFY FAIL"; exit 1; }

case "$mode" in
  --fast) tests=(npx vitest run --exclude 'src/**/*.golden.test.ts') ;;
  --full) tests=(npx vitest run) ;;
  *) echo "usage: scripts/verify.sh [--fast|--full]" >&2; echo "VERIFY FAIL"; exit 2 ;;
esac

# --full also builds ios-next and runs OasisNextTests, when Xcode is installed.
ios_next() {
  command -v xcodebuild >/dev/null || return 0
  local sim
  sim="$(xcrun simctl list devices available | sed -n 's/^ *\(iPhone[^(]*[^ (]\) (.*/\1/p' | head -1)"
  [ -n "$sim" ] || { echo "no iPhone simulator available" >&2; return 1; }
  (cd "$root/ios-next" && xcodegen generate && xcodebuild test -project OasisNext.xcodeproj -scheme OasisNext -destination "platform=iOS Simulator,name=$sim" -quiet)
}

if npm run typecheck && "${tests[@]}" && { [ "$mode" != "--full" ] || ios_next; }; then
  echo "VERIFY PASS"
else
  echo "VERIFY FAIL"
  exit 1
fi
