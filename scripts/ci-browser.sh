#!/usr/bin/env bash
set -euo pipefail

bun run build:shell
if [ "${BROWSER_PARALLEL:-}" = "1" ]; then
  exec bun scripts/ci-browser-parallel.ts
fi
timings=""
HERDR_DEMO_BUILD=""
finish() {
  local code=$?
  # Reporting or cleanup must not replace the lane's exit code.
  set +e
  printf '\nBrowser script summary\n%-60s %7s %5s\n' "script" "seconds" "exit"
  printf '%s' "$timings"
  printf 'Browser lane total: seconds=%s exit=%s\n' "$SECONDS" "$code"
  if [ -n "$HERDR_DEMO_BUILD" ]; then rm -rf "$HERDR_DEMO_BUILD"; fi
  exit "$code"
}
trap finish EXIT

run_script() {
  local started=$SECONDS code=0 evidence="${UI_EVIDENCE_DIR:-}" line
  if [ -n "${CI:-}${CHECK_DIR:-}" ]; then
    # These evidence branches add viewport changes, assertions or font waits, not just captures.
    case "$1" in
      scripts/ui-regression.ts|scripts/ui-terminal-regression.ts|scripts/ui-ime-regression.ts|scripts/ui-access-regression.ts|scripts/ui-contexts-regression.ts|scripts/ui-contexts-layout-regression.ts|scripts/key-bar-customization-demo-regression.ts) evidence="";;
    esac
  fi
  UI_EVIDENCE_DIR="$evidence" bun "$@" 2>&1 | while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      PASS\ *|FAIL\ *) printf '%s\n' "$line";;
      *) printf '[%s] %s\n' "$(date -Is)" "$line";;
    esac
  done || code=$?
  local seconds=$((SECONDS - started))
  printf 'TIMING %s seconds=%s exit=%s\n' "$1" "$seconds" "$code"
  timings="${timings}$(printf '%-60s %7s %5s' "$1" "$seconds" "$code")"$'\n'
  return "$code"
}

if [ -n "${CI:-}${CHECK_DIR:-}" ]; then
  export UI_EVIDENCE_DIR="${CHECK_DIR:-.ci}/browser-evidence"
  export CHECK_BROWSER_EVIDENCE_DIR="${CHECK_DIR:-.ci}/browser-evidence"
  mkdir -p "$UI_EVIDENCE_DIR" "$CHECK_BROWSER_EVIDENCE_DIR"
fi
CHROME_PATH="$(bash scripts/ci-chromium.sh)"
export CHROME_PATH
FFMPEG="${FFMPEG:-$(bash scripts/ci-ffmpeg.sh)}"
export FFMPEG
HERDR_DEMO_BUILD="$(mktemp -d)"
export HERDR_DEMO_BUILD
run_script scripts/demo-build.ts "$HERDR_DEMO_BUILD"
run_script scripts/ui-regression.ts
run_script scripts/ui-terminal-regression.ts
run_script scripts/ui-ime-regression.ts
run_script scripts/ui-access-regression.ts
run_script scripts/ui-contexts-regression.ts
run_script scripts/ui-contexts-layout-regression.ts
run_script scripts/machine-events-browser-regression.ts
run_script scripts/workspace-rows-regression.ts
run_script scripts/pending-pane-switch-regression.ts
run_script scripts/lan-exposure-notice-regression.ts
run_script scripts/herdr-restart-regression.ts
run_script scripts/sticky-modifiers-regression.ts
run_script scripts/key-bar-customization-demo-regression.ts
run_script scripts/interface-font-demo-regression.ts
run_script scripts/theme-file-demo-regression.ts
run_script scripts/alert-webhook-demo-regression.ts
run_script scripts/relay-direct-demo-regression.ts
run_script scripts/relay-device-indexeddb-regression.ts
run_script scripts/shortcut-exact-modifiers-demo-regression.ts
run_script scripts/copilot-chat-browser-qa.ts
run_script scripts/chat-visualization-browser-qa.ts
run_script scripts/file-viewer-regression.ts
run_script scripts/install-state-demo-regression.ts
run_script scripts/diff-find-demo-regression.ts
run_script scripts/file-viewer-mobile-regression.ts
run_script scripts/composer-draft-demo-regression.ts
run_script scripts/sidebar-peek-demo-regression.ts
run_script scripts/prompt-dock-demo-regression.ts
run_script scripts/artifacts-browser-regression.ts
run_script scripts/machine-dialog-regression.ts
run_script scripts/relay-client-skew-regression.ts
