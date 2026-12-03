# End-to-end test

Runs the console in a headless browser against rsc-host's fake backend, with a fake screen on its serial port
and the host's fake Ollama, and checks that the console, the host and the screen agree: faces, cycling, volume,
mute, mic, ring, button light, presets, Stop all and shutdown, and since step 3 the chat (two tabs sending,
streaming, stopping, a reload and a late tab mid-answer, a dropped event, deleting), the robot's settings,
research mode, a failing model, and reconnecting after the host restarts; since step 4 files in chats (attaching a
`.md` and a `.png`, what the model is sent, the pin, download, delete, the 20 MB limit), the Research section in
Settings and the export zip; since step 6 voice (the talk button, Spoken questions, Speaking and Stop, a muted mic,
nothing heard, services down), and since step 7 the waiting routine (the lock and its line, THINKING, the rainbow, what
comes back afterwards, tabs that connect or leave mid-wait, older hosts), and since step 8 the welcome (the
window, the step bar, the lock, start to finish in two tabs, skipping, cancelling, the time limits), and one tab with a simulated robot for what is hard to cause for real. Up to four tabs are open at once,
two of them with empty browser storage. It takes about seven minutes.

```sh
tests/e2e/run.sh
```

It prints one line per check and ends with `N of N checks pass`; the exit code is 0 only when all pass.

## What it needs

- **The host** checked out next to this repo, at `../host`, on the branch to test (or set `HOST_DIR`). Since step 3
  that's a host with chat (branch `chat`), including `tests/fake_ollama.py`; since step 4 a host with files
  (branch `files`); since step 6 a host with voice (branch `voice-chat`), including `tests/fake_wyoming.py`; since step 7 a host with the waiting routine (branch `step-7-routines`); since step 8 a host with the welcome
  (branch `step-8-onboarding`).
- **Python with the host's packages** (`../host/.venv/bin/python` if it exists, else `~/reachy-env/bin/python`, else `python3`; or set `PYTHON`).
- **Puppeteer**, installed globally: `npm install -g puppeteer` (Apache-2.0). Nothing is added to this repo.
  It uses Puppeteer's own browser; set `CHROME` to use another.
- **Free ports 8798 (robot), 8124 (console), 8797 (fake Ollama), 8796 and 8795 (fake speech services)**; change them
  with `ROBOT_PORT`, `CONSOLE_PORT`, `OLLAMA_PORT`, `STT_PORT` and `TTS_PORT`.

`SHOTS=<folder>` saves screenshots of the face states and the failed shutdown. `KEEP=1` keeps the host's log.

## How it works

- `run.sh` starts the servers on fresh temporary state, runs `e2e.js`, and stops everything (SIGKILL: the
  fake backend ignores SIGTERM). It starts the host again whenever the test kills it, at once or once the
  control file `hold` is gone, so the test can check reconnecting after a short and a long outage.
- The fake Ollama is the host's own (`../host/tests/fake_ollama.py`, run with `--control ctl/ollama.json`);
  `e2e.js` rewrites that file to make it stream slowly, stall, answer 404 or be down. `ollama.py` runs it and also
  writes every question's request to `ctl/ollama_requests.jsonl`, so `e2e.js` can check what the model was sent.
- The fake speech services are the host's own too (`../host/tests/fake_wyoming.py`, run with `--control
  ctl/wyoming.json`). The fake microphone is in `harness.py`: `ctl/mic` says whether it hears a voice.
- Downloads (a file, the export zip) are caught in the page instead of saved; the zip is then read with Python's
  standard library (`zipfile`, `sqlite3`).
- `harness.py` starts the host as `python -m rsc_host` does, but first patches the fake backend so the test
  can drive it through files in a control folder: lines to send as if the screen sent them, every line the
  host writes to the screen, whether the screen answers like new firmware, and whether a shutdown is allowed,
  refused, or fails after it was scheduled. The machine's own power is never touched.
- `harness.py` also answers `show:` as the new firmware does, `ctl/welcome.json` sets the welcome's times, and `ctl/waiting.json` sets the waiting routine's times
  and which actions it plays.
- `e2e.js` drives the tabs and checks what each shows, what each sends, and what reaches the screen.
