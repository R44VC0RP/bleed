#!/usr/bin/env bash
# Start, restart, or stop the pure-Blood server on 127.0.0.1.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT="${BD_PORT:-48913}"
BIN="${BD_BIN:-$ROOT/target/blood-design}"
DIST="${BD_DIST:-$ROOT/dist}"
PID_FILE="$ROOT/.blood/server.pid"
LOG_FILE="$ROOT/.blood/server.log"

mkdir -p "$ROOT/.blood"

# Stops the recorded server. The pid may have been reused since the file was
# written, so only signal a process that still runs this server command.
stop_server() {
  [ -f "$PID_FILE" ] || return 0
  local pid cmd
  pid="$(cat "$PID_FILE")"
  rm -f "$PID_FILE"
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 0
  cmd="$(ps -ww -o command= -p "$pid" 2>/dev/null || true)"
  case "$cmd" in
    *" serve --host 127.0.0.1 --port "*" --dist "*)
      kill "$pid" 2>/dev/null || true
      sleep 0.3
      ;;
  esac
}

if [ "${1:-}" = "stop" ]; then
  stop_server
  echo "stopped"
  exit 0
fi

if [ ! -x "$BIN" ]; then
  echo "error: $BIN not built yet (run ./scripts/build.sh)" >&2
  exit 1
fi

stop_server

nohup "$BIN" serve --host 127.0.0.1 --port "$PORT" --dist "$DIST" >"$LOG_FILE" 2>&1 </dev/null &
echo $! > "$PID_FILE"

for _ in $(seq 1 30); do
  if curl -sf "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1; then
    break
  fi
  sleep 0.1
done
curl -sf "http://127.0.0.1:$PORT/healthz" && echo ""
