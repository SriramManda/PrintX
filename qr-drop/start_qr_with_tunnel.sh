#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
PORT=8095
TUNNEL_LOG="$(mktemp -t printx_cf_tunnel.XXXXXX.log)"
SERVER_PID=""
TUNNEL_PID=""

cleanup() {
  echo ""
  echo "Stopping PrintX QR Drop tunnel..."
  if [[ -n "$TUNNEL_PID" ]] && kill -0 "$TUNNEL_PID" 2>/dev/null; then
    kill "$TUNNEL_PID" 2>/dev/null || true
  fi
  if [[ -n "$SERVER_PID" ]] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
  fi
  rm -f "$TUNNEL_LOG"
}
trap cleanup EXIT INT TERM

# 1. Start local QR Drop server if not already running
if ! curl -fsS "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then
  echo "Starting PrintX QR Drop server on port ${PORT}..."
  python3 "$ROOT/server.py" &
  SERVER_PID=$!
  for _ in {1..20}; do
    if curl -fsS "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then
      break
    fi
    sleep 0.25
  done
else
  echo "PrintX QR Drop server is already running on port ${PORT}."
fi

# 2. Check cloudflared
if ! command -v cloudflared >/dev/null 2>&1; then
  echo "Error: cloudflared not found. Install with: brew install cloudflared"
  exit 1
fi

# 3. Start Cloudflare Quick Tunnel and capture live HTTPS URL
echo "Starting Cloudflare 4G/5G HTTPS tunnel..."
cloudflared tunnel --url "http://localhost:${PORT}" >"$TUNNEL_LOG" 2>&1 &
TUNNEL_PID=$!

TUNNEL_URL=""
for _ in {1..40}; do
  TUNNEL_URL="$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "$TUNNEL_LOG" | head -n 1 || true)"
  if [[ -n "$TUNNEL_URL" ]]; then
    break
  fi
  sleep 0.5
done

if [[ -z "$TUNNEL_URL" ]]; then
  echo "Error: Could not get tunnel URL. Log:"
  cat "$TUNNEL_LOG"
  exit 1
fi

# 4. Auto-save live tunnel URL into PrintX QR Drop SQLite settings
curl -fsS -X POST -H "Content-Type: application/json" \
  -d "{\"public_relay_url\":\"${TUNNEL_URL}\"}" \
  "http://127.0.0.1:${PORT}/api/settings" >/dev/null

SHOP_ID="$(curl -fsS "http://127.0.0.1:${PORT}/api/health" | python3 -c "import sys,json; print(json.load(sys.stdin)['shop_id'])")"

echo ""
echo "PrintX QR Drop 4G/5G Tunnel Ready"
echo "  Owner Kiosk (local only) : http://localhost:${PORT}/"
echo "  Customer Scan (4G/5G)    : ${TUNNEL_URL}/scan?shop=${SHOP_ID}"
echo ""
echo "Press Ctrl+C to stop."

wait "$TUNNEL_PID"
