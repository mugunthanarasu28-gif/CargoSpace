#!/usr/bin/env bash
# Runs the server, installs the app on the connected emulator and uses it like a trader would.
set -euo pipefail
cd "$(dirname "$0")/../.."
mkdir -p test-results
DB_PATH="$(mktemp -d)/t.db" SEED_DEMO=1 node --no-warnings src/server.js > test-results/server.log 2>&1 &
trap 'kill %1' EXIT
adb reverse tcp:3000 tcp:3000
adb shell settings put secure show_ime_with_hard_keyboard 1
adb install -r mobile/android/app/build/outputs/apk/debug/app-debug.apk
adb shell am start -W -n app.cargospace.mobile/.MainActivity
node mobile/test/android.mjs || { adb exec-out screencap -p > test-results/failure.png; adb logcat -d | tail -400 > test-results/logcat.txt; exit 1; }
