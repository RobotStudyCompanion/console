"""Runs rsc-host's fake backend with a fake screen the test can drive.

usage: python harness.py HOST_DIR CTL_DIR   (env as for `python -m rsc_host`: RSC_HOST_PORT, RSC_HOST_TOKEN, ...)

CTL_DIR is how the test talks to it:
  inject        lines appended here reach the host as if the screen sent them
  written       every line the host writes to the screen, one per line
  host.pid      this process, so the test can kill it to check reconnecting (run.sh starts it again). Both
                files above carry on across restarts: lines injected before a restart aren't sent again
  answer_vol    if it exists, the screen answers `vol?` with `vol:   NN`, like firmware that can show host state
  mic           what the microphone hears while it is open: "quiet" (default, room noise), "talk" (a voice from 0.6 s on,
                for as long as it is open) or "question" (a voice from 0.6 to 1.6 s, then quiet)
  waiting.json  the waiting routine's times for its next run ({"first_s": [4, 4], "gap_s": ..., "excited_s": ...,
                "rainbow_s": ...}), and "actions": which it plays, in order. Without it: the host's own times and shuffle
  welcome.json  the welcome's times for its next run ({"first_question_s": 180, "smile_s": 120, ...})
  power         "allow" (default), "refuse" (power status says no), or "fail" (the request is scheduled,
                then the system refuses it after all). The machine's own power is never touched: the fake
                backend's FakePower only logs.
"""
import asyncio
import inspect
import json
import math
import os
import random
import struct
import sys

host_dir, ctl = sys.argv[1], sys.argv[2]
sys.path.insert(0, host_dir)
os.makedirs(ctl, exist_ok=True)
for name in ("inject", "written"):
    open(os.path.join(ctl, name), "a").close()
with open(os.path.join(ctl, "host.pid"), "w") as f:
    f.write(str(os.getpid()))

from rsc_host import power  # noqa: E402
from rsc_host.hal import fake  # noqa: E402


def ctl_file(name: str) -> str:
    try:
        with open(os.path.join(ctl, name)) as f:
            return f.read().strip()
    except FileNotFoundError:
        return ""


# ---- The screen ----
screens = []
orig_init = fake.FakeSerial.__init__
orig_write = fake.FakeSerial.write_line
last_vol = {"v": 40}


def init(self, *a, **k):
    orig_init(self, *a, **k)
    screens.append(self)


# Faces shown with show: (step 7), as the firmware does it: on top of the face underneath, which comes back
face = {"under": "NEUTRAL", "show": None}


async def show(self, line):
    cmd, _, value = line.partition(":")
    if cmd == "show" and value != "off":
        face["show"] = value
        await self.inject(f"host_face:{value}")
    elif cmd == "show" and face["show"]:
        face["show"] = None
        await self.inject(f"host_face:{face['under']}")
    elif cmd == "mood":
        face.update(under=value, show=None)
    elif cmd == "host_face" and not face["show"]:
        face["under"] = value


async def write_line(self, line):
    await orig_write(self, line)
    with open(os.path.join(ctl, "written"), "a") as f:
        f.write(line + "\n")
    if line.startswith("vol:"):
        try:
            last_vol["v"] = int(line[4:])
        except ValueError:
            pass
    await show(self, line)
    if line == "vol?" and os.path.exists(os.path.join(ctl, "answer_vol")):
        await self.inject(f"vol:   {last_vol['v']}")


fake.FakeSerial.__init__ = init
fake.FakeSerial.write_line = write_line


# ---- The microphone ----
# Real frames in real time while a capture is open (step 6): 20 ms of 48 kHz mono, as the voice code records
RATE, FRAME = 48000, 960
TONE = struct.pack(f"<{FRAME}h", *(int(5000 * math.sin(2 * math.pi * 250 * i / RATE)) for i in range(FRAME)))
ROOM = struct.pack(f"<{FRAME}h", *(random.Random(6).randint(-60, 60) for _ in range(FRAME)))
orig_capture = fake.FakeAudio.start_capture


async def start_capture(self, callback):
    await orig_capture(self, callback)

    async def hear():
        mode, n, loop = ctl_file("mic") or "quiet", 0, asyncio.get_running_loop()
        began = loop.time()
        while self._capture_callback is callback:
            at = n * FRAME / RATE
            voice = at >= 0.6 and (mode == "talk" or (mode == "question" and at < 1.6))
            self.emit_capture(TONE if voice else ROOM)
            n += 1
            await asyncio.sleep(max(0, began + n * FRAME / RATE - loop.time()))
    asyncio.get_running_loop().create_task(hear())


fake.FakeAudio.start_capture = start_capture


# ---- Power ----
orig_status = power.FakePower.status
orig_request = power.FakePower.request


async def status(self):
    if ctl_file("power") == "refuse":
        return {"can_power_off": "no", "can_reboot": "no", "allowed": False, "reason": "refused by the test harness"}
    return await orig_status(self)


async def request(self, action, *args, **kwargs):
    if ctl_file("power") == "refuse":
        return {"scheduled": False, **(await status(self))}
    on_failure = kwargs.pop("on_failure", None)
    result = await orig_request(self, action, *args, **kwargs)
    if ctl_file("power") == "fail" and on_failure is not None:
        async def fail_later():
            await asyncio.sleep(0.5)
            r = on_failure("refused by the test harness")
            if inspect.isawaitable(r):
                await r
        asyncio.get_running_loop().create_task(fail_later())
    return result


power.FakePower.status = status
power.FakePower.request = request


# ---- The waiting routine's times ----
from rsc_host.routines import waiting  # noqa: E402

orig_play = waiting.Waiting.play


async def play(self, run):
    settings = json.loads(ctl_file("waiting.json") or "{}")
    if "actions" in settings:
        self.pool._left = list(settings.pop("actions"))
    for k, v in settings.items():
        setattr(self, k, tuple(v) if isinstance(v, list) else v)
    await orig_play(self, run)


waiting.Waiting.play = play

# ---- The welcome's times (step 8) ----
from rsc_host.routines import onboarding  # noqa: E402

orig_welcome = onboarding.Onboarding.play


async def play_welcome(self, run):
    for k, v in json.loads(ctl_file("welcome.json") or "{}").items():
        setattr(self, k, tuple(v) if isinstance(v, list) else v)
    await orig_welcome(self, run)


onboarding.Onboarding.play = play_welcome


# ---- Lines from the screen ----
async def pump():
    path = os.path.join(ctl, "inject")
    pos = os.path.getsize(path)
    while True:
        await asyncio.sleep(0.05)
        with open(path, "rb") as f:
            f.seek(pos)
            data = f.read()
        if not data.endswith(b"\n"):
            continue
        pos += len(data)
        for line in data.decode().splitlines():
            if line and screens:
                await show(screens[-1], line)
                await screens[-1].inject(line)


from rsc_host import __main__ as m  # noqa: E402

orig_run = m._run


async def run(config):
    asyncio.get_running_loop().create_task(pump())
    await orig_run(config)


m._run = run
sys.exit(m.main())
