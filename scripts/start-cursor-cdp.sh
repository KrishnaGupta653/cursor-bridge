#!/usr/bin/env bash
# Restart Cursor with CDP (remote debugging) so Chrome UI + Telegram can use IDE Agent sessions.
set -euo pipefail

CURSOR_ID="com.todesktop.230313mzl4w4u92"  # Cursor's app ID: finds it even if the app was renamed
CURSOR_APP="${CURSOR_APP:-$(mdfind "kMDItemCFBundleIdentifier == '$CURSOR_ID'" 2>/dev/null | head -1)}"
CURSOR_APP="${CURSOR_APP:-/Applications/Cursor.app}"
CURSOR_BIN="${CURSOR_BIN:-$CURSOR_APP/Contents/MacOS/$(defaults read "$CURSOR_APP/Contents/Info" CFBundleExecutable 2>/dev/null || echo Cursor)}"

echo "Quitting Cursor…"
osascript -e "quit app id \"$CURSOR_ID\"" >/dev/null 2>&1 || true
sleep 3

if [[ ! -x "$CURSOR_BIN" ]]; then
  echo "Cursor not found at $CURSOR_BIN"
  exit 1
fi

echo "Starting Cursor with --remote-debugging-port=9222…"
exec "$CURSOR_BIN" --remote-debugging-port=9222
