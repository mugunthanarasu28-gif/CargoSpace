#!/usr/bin/env bash
# Runs the server, opens the app on an iPhone simulator signed out and signed in, and checks it reached the server.
set -euo pipefail
cd "$(dirname "$0")/../.."
mkdir -p test-results
DB="$(mktemp -d)/t.db"
DB_PATH="$DB" SEED_DEMO=1 node --no-warnings src/server.js > test-results/server.log 2>&1 &
trap 'kill %1' EXIT
APP=app.cargospace.mobile
ID=$(xcrun simctl list devices available -j | node -e 'const d=Object.values(JSON.parse(require("fs").readFileSync(0)).devices).flat();console.log(d.find((x)=>x.name==="iPhone 17").udid)')
xcrun simctl boot "$ID"
xcrun simctl bootstatus "$ID" -b
xcrun simctl install "$ID" build/Build/Products/Debug-iphonesimulator/App.app
xcrun simctl launch "$ID" "$APP"
sleep 25
xcrun simctl io "$ID" screenshot test-results/1-home.png
swift mobile/test/read-screen.swift test-results/1-home.png CargoSpace "Register" "trader"
xcrun simctl terminate "$ID" "$APP"

# Sign in by storing a session the way the app stores it, then check the app opens it and connects live.
TOKEN=$(curl -sf -H 'Content-Type: application/json' -H 'X-Client: app' -d '{"email":"trader@demo.in","password":"demo123"}' http://localhost:3000/api/auth/login | node -pe 'JSON.parse(require("fs").readFileSync(0)).token')
xcrun simctl spawn "$ID" defaults write "$APP" CapacitorStorage.token -string "$TOKEN"
xcrun simctl launch "$ID" "$APP"
sleep 15
xcrun simctl io "$ID" screenshot test-results/2-find-space.png
swift mobile/test/read-screen.swift test-results/2-find-space.png CargoSpace "Available container" Live "My bookings" Account "Tiruppur"
lsof -nP -iTCP:3000 -sTCP:ESTABLISHED | tee test-results/connections.txt
grep -vq '^node' <(tail -n +2 test-results/connections.txt) || { echo 'The app did not connect to the server'; exit 1; }
echo 'iPhone app opens, connects and shows listings'
