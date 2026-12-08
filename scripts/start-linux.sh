#!/usr/bin/env bash
# ==============================================================================
# Bare-metal Linux / macOS launcher for go2rtc Home NVR
# Requires: node (20+), ffmpeg, and go2rtc binary (in ./go2rtc/go2rtc or PATH)
# ==============================================================================
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

mkdir -p logs recordings

if [ -f .env ]; then
  set -a
  # shellcheck disable=SC1091
  source .env
  set +a
fi

GO2RTC_BIN="${GO2RTC_BIN:-}"
if [ -z "$GO2RTC_BIN" ]; then
  if [ -x "$ROOT_DIR/go2rtc/go2rtc" ]; then
    GO2RTC_BIN="$ROOT_DIR/go2rtc/go2rtc"
  elif command -v go2rtc >/dev/null 2>&1; then
    GO2RTC_BIN="$(command -v go2rtc)"
  else
    echo "Error: go2rtc binary not found. Place it in ./go2rtc/go2rtc or install on PATH." >&2
    exit 1
  fi
fi

if [ ! -f "$ROOT_DIR/go2rtc/go2rtc.yaml" ]; then
  echo "Error: go2rtc/go2rtc.yaml not found. Copy config/go2rtc.yaml.example to go2rtc/go2rtc.yaml first." >&2
  exit 1
fi

PIDS=()
cleanup() {
  echo ""
  echo "Stopping go2rtc Home NVR services..."
  for pid in "${PIDS[@]:-}"; do
    kill "$pid" 2>/dev/null || true
  done
  wait 2>/dev/null || true
}
trap cleanup INT TERM EXIT

echo "Starting go2rtc..."
"$GO2RTC_BIN" -config "$ROOT_DIR/go2rtc/go2rtc.yaml" >"$ROOT_DIR/logs/go2rtc.log" 2>&1 &
PIDS+=($!)
sleep 2

echo "Starting lan-proxy.mjs (port ${PROXY_PORT:-1985})..."
node "$ROOT_DIR/server/lan-proxy.mjs" >"$ROOT_DIR/logs/lan-proxy.log" 2>&1 &
PIDS+=($!)

echo "Starting grid-stream.mjs (encoder: ${GRID_ENCODER:-hevc_nvenc})..."
node "$ROOT_DIR/server/grid-stream.mjs" >"$ROOT_DIR/logs/grid-stdout.log" 2>&1 &
PIDS+=($!)

echo "Starting backup-daemon.mjs..."
node "$ROOT_DIR/backup/backup-daemon.mjs" >"$ROOT_DIR/logs/backup.log" 2>&1 &
PIDS+=($!)

echo "All 4 services running! Open http://localhost:${PROXY_PORT:-1985}/mobile (Ctrl+C to stop)."
wait
