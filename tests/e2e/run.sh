#!/usr/bin/env bash
# Runs the end-to-end checks: rsc-host's fake backend (from ../host) with a fake screen, the host's fake Ollama
# (../host/tests/fake_ollama.py, through ollama.py), this console on a local server, and e2e.js in a headless browser. Exit code 0
# when every check passes.
#
#   tests/e2e/run.sh                 # host from ../host, ports 8798 (robot), 8124 (console), 8797 (fake Ollama)
#   SHOTS=/some/dir tests/e2e/run.sh # also save screenshots there
#
# Settings (environment): HOST_DIR, PYTHON (needs the host's packages), ROBOT_PORT, CONSOLE_PORT, OLLAMA_PORT, STT_PORT, TTS_PORT, CHROME.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
CONSOLE_DIR="$(cd "$HERE/../.." && pwd)"
HOST_DIR="${HOST_DIR:-$(cd "$CONSOLE_DIR/../host" && pwd)}"
ROBOT_PORT="${ROBOT_PORT:-8798}"
CONSOLE_PORT="${CONSOLE_PORT:-8124}"
OLLAMA_PORT="${OLLAMA_PORT:-8797}"
STT_PORT="${STT_PORT:-8796}"
TTS_PORT="${TTS_PORT:-8795}"
if [ -z "${PYTHON:-}" ]; then
    # The host's own packages (its .venv has wyoming, which its voice code needs since step 6)
    if [ -x "$HOST_DIR/.venv/bin/python" ]; then PYTHON="$HOST_DIR/.venv/bin/python"; elif [ -x "$HOME/reachy-env/bin/python" ]; then PYTHON="$HOME/reachy-env/bin/python"; else PYTHON=python3; fi
fi

for port in "$ROBOT_PORT" "$CONSOLE_PORT" "$OLLAMA_PORT" "$STT_PORT" "$TTS_PORT"; do
    if ss -ltn | grep -q ":$port "; then echo "port $port is already in use" >&2; exit 2; fi
done

RUN="$(mktemp -d -t rsc-e2e.XXXXXX)"
mkdir -p "$RUN/ctl" "$RUN/state"
touch "$RUN/ctl/answer_vol"
echo '{"mode": "normal"}' > "$RUN/ctl/ollama.json"
pids=()
cleanup() {
    # The fake backend ignores SIGTERM, so stop everything with SIGKILL: the loop that restarts the host first
    for pid in "${pids[@]}"; do kill -9 "$pid" 2>/dev/null || true; done
    [ -s "$RUN/ctl/host.pid" ] && kill -9 "$(cat "$RUN/ctl/host.pid")" 2>/dev/null || true
    # Waited for quietly, so bash doesn't print the killed loop's whole command
    for pid in "${pids[@]}"; do wait "$pid" 2>/dev/null || true; done
    if [ "${KEEP:-}" != 1 ]; then rm -rf -- "$RUN"; else echo "logs kept in $RUN"; fi
}
trap cleanup EXIT

# The fake Ollama the host's chat talks to; e2e.js changes its mode through ctl/ollama.json and reads the requests it
# got in ctl/ollama_requests.jsonl (ollama.py)
touch "$RUN/ctl/ollama_requests.jsonl"
PYTHONDONTWRITEBYTECODE=1 "$PYTHON" "$HERE/ollama.py" "$HOST_DIR" "$RUN/ctl/ollama_requests.jsonl" --port "$OLLAMA_PORT" --control "$RUN/ctl/ollama.json" > "$RUN/ollama.log" 2>&1 &
pids+=($!)
# The host's fake speech services (step 6); e2e.js changes them through ctl/wyoming.json
echo '{}' > "$RUN/ctl/wyoming.json"
PYTHONDONTWRITEBYTECODE=1 "$PYTHON" "$HOST_DIR/tests/fake_wyoming.py" --stt-port "$STT_PORT" --tts-port "$TTS_PORT" --control "$RUN/ctl/wyoming.json" > "$RUN/wyoming.log" 2>&1 &
pids+=($!)
# The host. When e2e.js kills it (to check reconnecting), it starts again at once, or once ctl/hold is removed.
# It keeps its state folder, so its chats survive, as on the robot.
(cd "$HOST_DIR" && while :; do
    while [ -e "$RUN/ctl/hold" ]; do sleep 0.2; done
    RSC_HOST_TOKEN=dev RSC_HOST_ADVERTISE=false RSC_HOST_BACKEND=fake RSC_HOST_PORT="$ROBOT_PORT" \
        RSC_HOST_STT_URI="tcp://127.0.0.1:$STT_PORT" RSC_HOST_TTS_URI="tcp://127.0.0.1:$TTS_PORT" \
        RSC_HOST_OLLAMA_URL="http://127.0.0.1:$OLLAMA_PORT" RSC_HOST_STATE_DIR="$RUN/state" PYTHONDONTWRITEBYTECODE=1 \
        "$PYTHON" "$HERE/harness.py" "$HOST_DIR" "$RUN/ctl" >> "$RUN/host.log" 2>&1 &
    echo $! > "$RUN/ctl/host.pid"
    wait $! || true
done) 2>> "$RUN/host.log" &
pids+=($!)
(cd "$CONSOLE_DIR" && exec python3 -c "
import http.server as h, sys
h.SimpleHTTPRequestHandler.end_headers = (lambda f: lambda s: (s.send_header('Cache-Control', 'no-store'), f(s)))(h.SimpleHTTPRequestHandler.end_headers)
h.SimpleHTTPRequestHandler.log_message = lambda *a: None
h.test(HandlerClass=h.SimpleHTTPRequestHandler, port=int(sys.argv[1]), bind='127.0.0.1')" "$CONSOLE_PORT") > "$RUN/http.log" 2>&1 &
pids+=($!)

for _ in $(seq 75); do
    if ss -ltn | grep -q ":$ROBOT_PORT " && ss -ltn | grep -q ":$CONSOLE_PORT " && ss -ltn | grep -q ":$OLLAMA_PORT " && ss -ltn | grep -q ":$STT_PORT " && ss -ltn | grep -q ":$TTS_PORT "; then break; fi
    sleep 0.2
done
if ! ss -ltn | grep -q ":$ROBOT_PORT "; then echo "the fake robot didn't start:" >&2; tail -20 "$RUN/host.log" >&2; exit 2; fi

# Puppeteer from the global npm install (nvm's, if there is one)
[ -s "$HOME/.nvm/nvm.sh" ] && source "$HOME/.nvm/nvm.sh" >/dev/null
[ -n "${SHOTS:-}" ] && mkdir -p "$SHOTS"
NODE_PATH="$(npm root -g)" CONSOLE_URL="http://127.0.0.1:$CONSOLE_PORT/app.html" ROBOT_PORT="$ROBOT_PORT" CTL="$RUN/ctl" \
    SHOTS="${SHOTS:-}" CHROME="${CHROME:-}" node "$HERE/e2e.js"
