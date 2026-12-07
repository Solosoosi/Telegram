#!/usr/bin/env bash
# Run the web app privately on this computer (macOS/Linux): http://127.0.0.1:8765
# Only this computer can open it. Press Ctrl+C to stop.
set -e
cd "$(dirname "$0")/web"
if ! command -v npm >/dev/null 2>&1; then
  echo "Node.js is needed (one-time install): https://nodejs.org  - choose the LTS version."
  exit 1
fi
# Install on the first run, and again whenever an update changed the dependencies.
if [ ! -d node_modules ] || ! cmp -s package-lock.json node_modules/.installed-lock.json; then
  echo "Installing the web app (first run or after an update)..."
  npm ci
  cp package-lock.json node_modules/.installed-lock.json
fi
echo "Starting at http://127.0.0.1:8765 - your browser will open. Press Ctrl+C to stop."
exec npm start
