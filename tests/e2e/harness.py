"""Runs rsc-host's fake backend with a fake screen the test can drive.

usage: python harness.py HOST_DIR CTL_DIR   (env as for `python -m rsc_host`: RSC_HOST_PORT, RSC_HOST_TOKEN, ...)

CTL_DIR is how the test talks to it:
  inject        lines appended here reach the host as if the screen sent them
  written       every line the host writes to the screen, one per line
  host.pid      this process, so the test can kill it to check reconnecting (run.sh starts it again). Both
                files above carry on across restarts: lines injected before a restart aren't sent again
  answer_vol    if it exists, the screen answers `vol?` with `vol:   NN`, like firmware that can show host state
  power         "allow" (default), "refuse" (power status says no), or "fail" (the request is scheduled,
                then the system refuses it after all). The machine's own power is never touched: the fake
                backend's FakePower only logs.
"""
import asyncio
import inspect
import os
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


async def write_line(self, line):
    await orig_write(self, line)
    with open(os.path.join(ctl, "written"), "a") as f:
        f.write(line + "\n")
    if line.startswith("vol:"):
        try:
            last_vol["v"] = int(line[4:])
        except ValueError:
            pass
    if line == "vol?" and os.path.exists(os.path.join(ctl, "answer_vol")):
        await self.inject(f"vol:   {last_vol['v']}")


fake.FakeSerial.__init__ = init
fake.FakeSerial.write_line = write_line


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
                await screens[-1].inject(line)


from rsc_host import __main__ as m  # noqa: E402

orig_run = m._run


async def run(config):
    asyncio.get_running_loop().create_task(pump())
    await orig_run(config)


m._run = run
sys.exit(m.main())
