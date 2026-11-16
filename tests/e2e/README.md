# End-to-end test

Runs the console in a headless browser against rsc-host's fake backend, with a fake screen on its serial port,
and checks that the console, the host and the screen agree: faces, cycling, volume, mute, mic, ring, button
light, presets, Stop all and shutdown. Three tabs are open at once, one of them with empty browser storage.

```sh
tests/e2e/run.sh
```

It prints one line per check and ends with `N of N checks pass`; the exit code is 0 only when all pass.

## What it needs

- **The host** checked out next to this repo, at `../host`, on the branch to test (or set `HOST_DIR`).
- **Python with the host's packages** (`~/reachy-env/bin/python` if it exists, else `python3`; or set `PYTHON`).
- **Puppeteer**, installed globally: `npm install -g puppeteer` (Apache-2.0). Nothing is added to this repo.
  It uses Puppeteer's own browser; set `CHROME` to use another.
- **Free ports 8798 (robot) and 8124 (console)**; change them with `ROBOT_PORT` and `CONSOLE_PORT`.

`SHOTS=<folder>` saves screenshots of the face states and the failed shutdown. `KEEP=1` keeps the host's log.

## How it works

- `run.sh` starts both servers on fresh temporary state, runs `e2e.js`, and stops everything (SIGKILL: the
  fake backend ignores SIGTERM).
- `harness.py` starts the host as `python -m rsc_host` does, but first patches the fake backend so the test
  can drive it through files in a control folder: lines to send as if the screen sent them, every line the
  host writes to the screen, whether the screen answers like new firmware, and whether a shutdown is allowed,
  refused, or fails after it was scheduled. The machine's own power is never touched.
- `e2e.js` drives the tabs and checks what each shows, what each sends, and what reaches the screen.
