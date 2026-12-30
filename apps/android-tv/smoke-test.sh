#!/usr/bin/env bash
# Installs the app on the attached TV or emulator, signs in to a server with remote keys alone,
# opens Home and a title, plays it, and saves a picture of each step.
#
#   ./smoke-test.sh [folder for the pictures]
#
# STRATA_SERVER is the server as the device reaches it (default: apps/demo on this computer, from
# an emulator). It signs the app's saved profiles out first: the app's data is cleared.
set -euo pipefail
cd "$(dirname "$0")"
OUT="${1:-build/smoke-test}"
SERVER="${STRATA_SERVER:-10.0.2.2:8460}"
LOGIN="${STRATA_TEST_LOGIN:-demo}"
PASSWORD="${STRATA_TEST_PASSWORD:-strata-demo}"
# How long to wait for each screen, in seconds: more for an emulator without acceleration.
PATIENCE="${PATIENCE:-60}"
APK=app/build/outputs/apk/debug/app-debug.apk
APP=com.sehalsein.strata.tv
mkdir -p "$OUT"

key() { for k in "$@"; do adb shell input keyevent "KEYCODE_$k"; sleep 0.5; done; }
shot() { adb exec-out screencap -p > "$OUT/$1.png"; echo "✓ $1"; }
screen() { adb exec-out uiautomator dump /dev/tty 2>/dev/null || true; }
# Waits until something on screen matches.
see() {
  local until=$((SECONDS + PATIENCE))
  until screen | grep -qE "$1"; do
    if ! adb shell pidof "$APP" > /dev/null; then echo "✗ The app isn't running (waiting for: $1)"; fail; fi
    if [ "$SECONDS" -gt "$until" ]; then echo "✗ Didn't see: $1"; fail; fi
    sleep 1
  done
}
fail() {
  shot failed || true
  screen > "$OUT/failed.xml"
  adb logcat -d -t 400 > "$OUT/logcat.txt"
  grep -A25 "FATAL EXCEPTION" "$OUT/logcat.txt" || true
  exit 1
}

adb wait-for-device
adb install -r "$APK"
adb shell pm clear "$APP" > /dev/null
adb shell am start -W -a android.intent.action.MAIN -c android.intent.category.LEANBACK_LAUNCHER -n "$APP/.MainActivity"

see "Connect to Strata"; shot 1-connect
key DPAD_DOWN DPAD_CENTER
see "Enter the server"
adb shell input text "$SERVER"
key ENTER
see "Use Password Instead"; shot 2-code
key DPAD_CENTER
see "Username or email"
adb shell input text "$LOGIN"
key DPAD_DOWN
adb shell input text "$PASSWORD"
key ENTER
see "Continue Watching"; sleep 3; shot 3-home
key DPAD_DOWN DPAD_DOWN DPAD_RIGHT; sleep 2; shot 4-rails
key DPAD_CENTER
see "Sources"; sleep 3; shot 5-title
key DPAD_CENTER; sleep 10
key DPAD_UP; sleep 1; shot 6-playing
key BACK BACK
see "Sources"
echo "The app installed, signed in, browsed and opened the player. Look at $OUT/6-playing.png for the picture itself."
