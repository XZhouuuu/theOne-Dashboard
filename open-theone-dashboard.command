#!/bin/bash
# Open the HLF Quota HUD in full-screen kiosk on the iPad Sidecar display.
# Double-click this file, or run it from Terminal.
#
# The Sidecar 12.9" panel sits to the RIGHT of the built-in display; its
# top-left in Chrome's coordinate space is 1496,0 (computed from NSScreen).
# If your display arrangement changes, re-run and adjust SIDECAR_POS.

URL="http://127.0.0.1:8765/"
CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
PROFILE="$HOME/theOne/theOne-Dashboard/.chrome-profile"
SIDECAR_POS="1496,0"

# Make sure the always-on server is up (LaunchAgent normally handles this).
if ! curl -s -o /dev/null --max-time 2 "$URL"; then
  echo "HUD server not responding — (re)loading LaunchAgent..."
  launchctl bootstrap gui/$(id -u) "$HOME/Library/LaunchAgents/com.hlf.theone-dashboard.plist" 2>/dev/null
  sleep 3
fi

exec "$CHROME" \
  --user-data-dir="$PROFILE" \
  --kiosk \
  --window-position="$SIDECAR_POS" \
  --window-size=1366,1024 \
  --app="$URL" \
  --no-first-run --no-default-browser-check \
  --disable-infobars --noerrdialogs --disable-session-crashed-bubble \
  --disable-features=TranslateUI,Translate \
  --autoplay-policy=no-user-gesture-required
