#!/bin/sh
# Linux smoke test for the Arbiter runner. Needs only node and curl.
# Usage: bash scripts/linux-smoke.sh        (PORT=8080 to override)
set -eu

ROOT=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
PORT=${PORT:-17373}
BASE="http://127.0.0.1:${PORT}"
DATA_DIR=${ARBITER_HOME:-$HOME/.arbiter}
SERVER_PID=""; STARTED=0

fail() { printf 'FAIL %s\n' "$*"; exit 1; }; pass() { printf 'PASS %s\n' "$*"; }
stop_service() {
  [ "$STARTED" = 1 ] && [ -n "$SERVER_PID" ] || return 0
  kill "$SERVER_PID" 2>/dev/null || true
  wait "$SERVER_PID" 2>/dev/null || true
}
trap stop_service EXIT; trap 'exit 130' INT TERM

cd "$ROOT"; for bin in node curl; do command -v "$bin" >/dev/null 2>&1 || fail "$bin is not on PATH"; done
[ -f "$DATA_DIR/config.json" ] || node -e "import('./src/config.js').then((m) => new m.Config().load())" \
  || fail "could not create $DATA_DIR/config.json"

# The server's health probe is GET /health (there is no /api/health).
health() { curl -fsS --max-time 2 "$BASE/health" 2>/dev/null || true; }
case "$(health)" in
  *'"name":"arbiter"'*) pass "reusing running service on port $PORT" ;;
  *)
    node src/index.js --background --port "$PORT" </dev/null >/dev/null 2>&1 &
    SERVER_PID=$!; STARTED=1; n=0
    while [ "$n" -lt 60 ]; do
      case "$(health)" in *'"name":"arbiter"'*) break ;; esac
      kill -0 "$SERVER_PID" 2>/dev/null \
        || case "$(health)" in *'"name":"arbiter"'*) break ;; *) fail "service exited (port $PORT in use?)" ;; esac
      n=$((n + 1)); sleep 1
    done
    [ "$n" -lt 60 ] || fail "GET /health did not answer within 60s"
    pass "service started on port $PORT"
    ;;
esac

runner() { node scripts/arbiter-runner.js --port "$PORT" "$@"; }
n=0; until HELLO=$(runner hello 2>/dev/null); do   # WS attaches just after HTTP listen
  n=$((n + 1)); [ "$n" -lt 10 ] || fail "runner hello did not succeed within 10s"
  sleep 1
done
case "$HELLO" in
  *"proto 1.0"*) pass "hello: runner handshake" ;;
  *) fail "unexpected hello output: $HELLO" ;;
esac

OUT=$(runner exec --sync --timeout 30000 --command "printf 'arbiter-linux-ok\n'" 2>&1) \
  || fail "exec failed: $OUT"
case "$OUT" in
  *arbiter-linux-ok*) pass "exec: printed arbiter-linux-ok" ;;
  *) fail "exec output did not contain arbiter-linux-ok: $OUT" ;;
esac

pass "Linux smoke test"
