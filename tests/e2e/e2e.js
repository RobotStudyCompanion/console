// End-to-end checks: the console in a headless browser against rsc-host's fake backend, with a fake screen.
// Run it through run.sh, which starts both and sets the environment:
//   CONSOLE_URL  the console page        ROBOT_PORT  the fake robot's port
//   CTL          the harness's control folder (harness.py)
//   SHOTS        optional folder for screenshots       CHROME  optional browser to use instead of Puppeteer's own
"use strict";
const puppeteer = require("puppeteer");
const fs = require("fs");
const path = require("path");

const { CONSOLE_URL, ROBOT_PORT, CTL, SHOTS, CHROME } = process.env;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const J = JSON.stringify;

// ---- The fake screen ----
const written = () => fs.readFileSync(path.join(CTL, "written"), "utf8").split("\n").filter(Boolean);
const inject = (...lines) => fs.appendFileSync(path.join(CTL, "inject"), lines.join("\n") + "\n");
const setPower = (mode) => fs.writeFileSync(path.join(CTL, "power"), mode);
let wpos = 0;
// Lines the host wrote to the screen since the last call
const newLines = () => { const w = written(), n = w.slice(wpos); wpos = w.length; return n; };

// ---- Results ----
const results = [];
function check(name, ok, detail = "") {
    results.push({ name, ok: !!ok });
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "\n      " + detail}`);
}

// ---- In the page ----
// Records every command the page sends, before the console's own code loads
const hook = () => {
    window.__sent = [];
    const orig = WebSocket.prototype.send;
    WebSocket.prototype.send = function (d) {
        try { const m = JSON.parse(d); window.__sent.push({ verb: m.verb, args: m.args || {} }); } catch {}
        return orig.call(this, d);
    };
};
// What a tab shows
const view = () => {
    drawRobot();
    const eyes = document.querySelector("#rbEyes");
    return {
        face: { ...S.face },
        label: eyes?.querySelector("text")?.textContent || "",
        faded: !!eyes?.querySelector("g[opacity]"),
        pressed: [...document.querySelectorAll("[data-mood][aria-pressed=true]")].map((b) => b.dataset.mood),
        cycleSwitch: document.querySelector('[data-k="face.cycle"]')?.checked ?? null,
        sound: { volume: S.sound.volume, muted: S.sound.muted }, micOn: S.mic.on, ring: S.ring.mode, led: S.led.mode,
    };
};
// Whether the robot drawing's eyes are exactly mood m's, as the console's own eyesSVG() draws them
const eyesAre = (m) => {
    drawRobot();
    const g = document.querySelector("#rbEyes").cloneNode(true);
    g.querySelector("text")?.remove();
    const inner = g.querySelector("g[opacity]") ? g.querySelector("g[opacity]").innerHTML : g.innerHTML;
    const ref = document.createElementNS("http://www.w3.org/2000/svg", "g");
    ref.innerHTML = eyesSVG(m, "rb", "rb-face", false);
    return inner === ref.innerHTML;
};
// The robot's own mute state, asked fresh
const robotMuted = () => send("audio.volume.get").then((a) => a?.result?.muted);

(async () => {
    const browser = await puppeteer.launch({ headless: true, args: ["--no-sandbox"], ...(CHROME ? { executablePath: CHROME } : {}) });
    const errors = [];
    async function open(ctx, name) {
        const p = await (ctx || browser).newPage();
        p.on("pageerror", (e) => errors.push(`${name}: ${e.message}`));
        await p.setViewport({ width: 1280, height: 860 });
        await p.evaluateOnNewDocument(hook);
        await p.goto(CONSOLE_URL, { waitUntil: "load" });
        await p.evaluate((port) => { cfHost.value = "127.0.0.1"; cfPort.value = port; cfToken.value = "dev"; cfSubmit.click(); }, ROBOT_PORT);
        await p.waitForFunction(() => S.robot.status === true, { timeout: 8000 });
        await sleep(300);
        await p.evaluate(() => document.querySelector('[data-act="sel:face"]').click());
        return p;
    }
    const click = (p, act) => p.evaluate((a) => document.querySelector(`[data-act="${a}"]`).click(), act);
    const setInput = (p, k, v) => p.evaluate((k, v) => {
        const el = document.querySelector(`input[type=range][data-k="${k}"], input[type=checkbox][data-k="${k}"]`);
        if (el.type === "checkbox") el.checked = v; else el.value = String(v);
        el.dispatchEvent(new Event("input", { bubbles: true }));
    }, k, v);
    const sentBy = (p) => p.evaluate(() => window.__sent);
    const clearSent = (p) => p.evaluate(() => { window.__sent = []; });
    const shot = (p, name) => (SHOTS ? p.screenshot({ path: path.join(SHOTS, name + ".png") }) : null);
    const errLog = (p) => p.evaluate(() => LOG.filter((e) => e.kind === "err").map((e) => e.text));

    // ---- Start-up ----
    await sleep(1500);
    const boot = newLines();
    const at = (l) => boot.indexOf(l);
    const volPush = boot.findIndex((l) => /^vol:\d+$/.test(l));
    check("host start-up: asks vol?, pushes vol, mute and mic_mute, wakes the screen both ways, asks for a report",
        at("vol?") >= 0 && volPush > at("vol?") && ["mute:off", "mic_mute:off", "screen:on", "resume", "report"].every((l) => at(l) >= 0),
        J(boot));

    const A = await open(null, "A"), B = await open(null, "B");
    let a = await A.evaluate(view);
    check("A: face starts unknown (no report yet)", a.face.mood === null && a.face.reports === false && a.label === "Face unknown" && a.faded, J(a));
    await shot(A, "face-unknown");
    check("A: no mood button pressed while unknown", a.pressed.length === 0, J(a.pressed));
    check("connecting writes nothing to the screen", newLines().length === 0);

    // ---- A mood set in A shows in B, and in C opened later with empty storage ----
    await click(A, "mood:HAPPY");
    await sleep(500);
    check("A HAPPY: the screen gets mood_cycle:off, mood:HAPPY", J(newLines()) === J(["mood_cycle:off", "mood:HAPPY"]));
    a = await A.evaluate(view);
    let b = await B.evaluate(view);
    check("A HAPPY: shown in A", a.face.mood === "HAPPY" && J(a.pressed) === J(["HAPPY"]) && a.label === "", J(a));
    check("A HAPPY: shown in B", b.face.mood === "HAPPY" && J(b.pressed) === J(["HAPPY"]) && b.face.cycle === false, J(b));
    const ctxC = await browser.createBrowserContext();
    const C = await open(ctxC, "C");
    const c = await C.evaluate(view);
    check("tab C opened later, with empty storage: shows HAPPY", c.face.mood === "HAPPY" && J(c.pressed) === J(["HAPPY"]), J(c));
    check("no browser keeps the face (rsc.app.face)", (await A.evaluate(() => localStorage.getItem("rsc.app.face"))) === null);

    // ---- The screen reports ----
    const all = () => Promise.all([A, B, C].map((p) => p.evaluate(view)));
    inject("host_face:SAD");
    await sleep(600);
    let v = await all();
    check("host_face:SAD shows in every tab", v.every((x) => x.face.mood === "SAD" && x.face.reports === true && J(x.pressed) === J(["SAD"])), J(v.map((x) => x.face)));
    check("report lines make the host write nothing to the screen", newLines().length === 0);
    inject("host_cycle:on");
    await sleep(600);
    v = await all();
    check("host_cycle:on turns the switch on in every tab", v.every((x) => x.cycleSwitch === true && x.face.cycle === true), J(v.map((x) => x.cycleSwitch)));
    check("cycling with reports: SAD eyes with a Cycling label", v.every((x) => x.label === "Cycling" && !x.faded && J(x.pressed) === J(["SAD"])) && await A.evaluate(eyesAre, "SAD"), J(v.map((x) => [x.label, x.pressed])));
    await shot(A, "face-cycling");
    inject("host_face:ANGRY");
    await sleep(600);
    v = await all();
    check("while cycling, every tab follows each face", v.every((x) => x.face.mood === "ANGRY" && x.label === "Cycling" && J(x.pressed) === J(["ANGRY"])), J(v.map((x) => x.face)));
    inject("host_cycle:off");
    await sleep(600);
    v = await all();
    check("host_cycle:off: switch off, label gone", v.every((x) => x.cycleSwitch === false && x.label === ""), J(v.map((x) => [x.cycleSwitch, x.label])));

    for (const m of ["IDLE1", "IDLE2", "IDLE3"]) {
        inject("host_face:" + m);
        await sleep(600);
        v = await all();
        const own = await Promise.all([A, B, C].map((p) => p.evaluate(eyesAre, m)));
        const notNeutral = !(await A.evaluate(eyesAre, "NEUTRAL"));
        check(`host_face:${m}: its own eyes in every tab, no button pressed`, own.every(Boolean) && notNeutral && v.every((x) => x.pressed.length === 0 && x.label === ""), J({ own, notNeutral }));
        await shot(A, "face-" + m.toLowerCase());
    }
    check("IDLE1 and IDLE2 differ (left and right swapped)", await A.evaluate(() => eyesSVG("IDLE1", "x", "c", false) !== eyesSVG("IDLE2", "x", "c", false)));

    inject("host_face:CUSTOM");
    await sleep(600);
    v = await all();
    check("host_face:CUSTOM: neutral eyes labelled Custom face, no button", v.every((x) => x.label === "Custom face" && !x.faded && x.pressed.length === 0) && await A.evaluate(eyesAre, "NEUTRAL"), J(v.map((x) => [x.label, x.pressed])));
    await shot(A, "face-custom");
    check("a preset saved during a custom face leaves the face out", (await A.evaluate(() => "face" in snapshot())) === false);

    // ---- The cycle switch and moods from a console ----
    await setInput(A, "face.cycle", true);
    await sleep(600);
    check("A cycle switch on: the screen gets mood_cycle:on", J(newLines()) === J(["mood_cycle:on"]));
    b = await B.evaluate(view);
    check("A cycle on: B's switch follows", b.cycleSwitch === true, J(b));
    await click(B, "mood:QUESTIONING");
    await sleep(600);
    check("B mood while cycling: the screen gets mood_cycle:off, then mood:QUESTIONING", J(newLines()) === J(["mood_cycle:off", "mood:QUESTIONING"]));
    v = await all();
    check("B mood: every tab shows QUESTIONING, cycling off", v.every((x) => x.face.mood === "QUESTIONING" && x.face.cycle === false && J(x.pressed) === J(["QUESTIONING"])), J(v.map((x) => x.face)));
    await click(A, "blink");
    await sleep(400);
    check("blink: the screen gets blink", J(newLines()) === J(["blink"]));

    // ---- Sound and mic follow, both ways ----
    await click(A, "sel:sound");
    await setInput(A, "sound.volume", 63);
    await sleep(700);
    let lines = newLines();
    b = await B.evaluate(view);
    check("A volume 63: B follows", b.sound.volume === 63, J(b.sound));
    check("A volume 63: pushed to the screen as vol:63", lines.includes("vol:63"), J(lines));
    await click(A, "quickMute");
    await sleep(500);
    lines = newLines();
    b = await B.evaluate(view);
    check("A mute: B muted, the screen gets mute:on", b.sound.muted === true && lines.includes("mute:on"), J({ b: b.sound, lines }));
    inject("host_mute");
    await sleep(600);
    lines = newLines();
    v = await all();
    check("the screen's mute button: every tab unmuted, the screen gets mute:off", v.every((x) => x.sound.muted === false) && lines.includes("mute:off"), J({ v: v.map((x) => x.sound), lines }));
    inject("host_vol:70");
    await sleep(700);
    lines = newLines();
    v = await all();
    check("the screen's slider, host_vol:70: every tab at 70", v.every((x) => x.sound.volume === 70), J(v.map((x) => x.sound)));
    check("nothing the host writes back is a host_* line", !lines.some((l) => l.startsWith("host_")), J(lines));
    await click(A, "quickMic");
    await sleep(500);
    lines = newLines();
    b = await B.evaluate(view);
    check("A mic off: B follows, the screen gets mic_mute:on", b.micOn === false && lines.includes("mic_mute:on"), J({ b: b.micOn, lines }));
    inject("host_mic");
    await sleep(600);
    lines = newLines();
    v = await all();
    check("the screen's mic button: every tab mic on, the screen gets mic_mute:off", v.every((x) => x.micOn === true) && lines.includes("mic_mute:off"), J({ v: v.map((x) => x.micOn), lines }));

    // ---- Mute sticks (review C1) ----
    await sleep(2000);
    await A.evaluate(() => userSet("sound.muted", true));
    await click(A, "sel:mic");
    await clearSent(A);
    await setInput(A, "mic.capture", 30);
    await sleep(2200);
    const saved = (await sentBy(A)).filter((s) => s.verb === "audio.volume");
    check("autosave after a mixer change sends audio.volume with unmute: false", saved.length > 0 && saved.every((s) => s.args.persist === true && s.args.unmute === false), J(saved));
    v = await all();
    check("mute, move a mixer slider, wait 2 s: still muted, in every tab and on the robot",
        v.every((x) => x.sound.muted === true) && (await A.evaluate(robotMuted)) === true, J({ v: v.map((x) => x.sound), robot: await A.evaluate(robotMuted) }));
    await A.evaluate(() => userSet("sound.muted", true));
    await sleep(500);
    await A.evaluate(() => { ACTIONS.savePreset.run(); $("#presetName").value = "Muted"; $("#presetForm").requestSubmit(); });
    check("the preset was saved muted", await A.evaluate(() => PRESETS.find((p) => p.name === "Muted")?.snap.sound.muted === true));
    await A.evaluate(() => userSet("sound.muted", false));
    await sleep(2200);
    check("(unmuted again before applying the preset)", (await A.evaluate(robotMuted)) === false);
    await A.evaluate(() => { const i = PRESETS.findIndex((p) => p.name === "Muted"); ACTIONS.applyPreset.run(String(i)); });
    await sleep(2500);
    v = await all();
    check("a preset saved muted is applied muted, and stays muted after its autosave",
        v.every((x) => x.sound.muted === true) && (await A.evaluate(robotMuted)) === true, J({ v: v.map((x) => x.sound), robot: await A.evaluate(robotMuted) }));
    await A.evaluate(() => userSet("sound.muted", false));
    await sleep(2000);
    newLines();

    // ---- Ring and button light ----
    await click(A, "sel:light");
    await click(A, "ringColour:0,255,40");
    await click(A, "sel:led");
    await A.evaluate(() => { const el = document.querySelector('[data-k="led.mode"][value="pulse"]'); el.checked = true; el.dispatchEvent(new Event("input", { bubbles: true })); });
    await sleep(600);
    b = await B.evaluate(view);
    check("ring and button light follow in B", b.ring === "solid" && b.led === "pulse", J(b));

    // ---- The screen restarts ----
    await click(A, "sel:face");
    newLines();
    inject("host_ready", "host_face:NEUTRAL", "host_cycle:off", "host_bright:60", "host_auto_bright:on");
    await sleep(800);
    lines = newLines();
    v = await all();
    check("host_ready: the host pushes vol, mute and mic_mute again", ["vol:70", "mute:off", "mic_mute:off"].every((l) => lines.includes(l)), J(lines));
    check("host_ready + report: every tab shows NEUTRAL", v.every((x) => x.face.mood === "NEUTRAL" && J(x.pressed) === J(["NEUTRAL"])), J(v.map((x) => x.face)));

    // ---- Reset everything still sets the face ----
    await click(A, "resetAll");
    await click(A, "resetAllGo");
    await sleep(800);
    lines = newLines();
    v = await all();
    check("Reset everything: the screen gets mood_cycle:off, mood:HAPPY; every tab HAPPY", J(lines.filter((l) => l.startsWith("mood"))) === J(["mood_cycle:off", "mood:HAPPY"]) && v.every((x) => x.face.mood === "HAPPY"), J({ lines, v: v.map((x) => x.face) }));
    await sleep(2000); // its autosave goes first
    newLines();

    // ---- A stop whose socket closes before the ack (review C3) ----
    const stopBtn = () => A.evaluate(() => { const b = document.querySelector('[data-act="stopAll"]'); return { text: b.textContent.trim(), busy: b.hasAttribute("aria-busy") }; });
    const hasCtl = await A.evaluate(() => !!C.ctl);
    await A.evaluate(() => { C.ctl.send = () => {}; }); // the stop never reaches the robot, so no ack comes
    await click(A, "stopAll");
    await sleep(200);
    const spinning = await stopBtn();
    await A.evaluate(() => C.ctl.close());
    await sleep(1200);
    const after = await stopBtn();
    check("Stop all whose stop socket closes before the ack: back to \"Stop all\", not stuck on \"Stopping\"",
        hasCtl && spinning.busy && after.text === "Stop all" && !after.busy, J({ hasCtl, spinning, after }));
    check("…and the closed stop socket is dropped, the main connection stays", await A.evaluate(() => C.ctl === null && C.connected));

    // ---- Power ----
    setPower("refuse");
    await clearSent(A);
    await A.evaluate(() => powerAction("poweroff"));
    await sleep(800);
    lines = newLines();
    check("refused shutdown: nothing written to the screen", lines.length === 0, J(lines));
    check("refused shutdown: the console sends only system.poweroff", J((await sentBy(A)).map((s) => s.verb)) === J(["system.poweroff"]), J(await sentBy(A)));
    check("refused shutdown: still connected, nothing expected to close", await A.evaluate(() => C.connected && C.expectClose === ""));

    setPower("fail");
    await A.evaluate(() => powerAction("poweroff"));
    await sleep(1500);
    lines = newLines();
    const reasons = await Promise.all([A, B].map(errLog));
    check("shutdown that fails after scheduling: every tab logs the reason",
        reasons.every((r) => r.some((t) => t.includes("refused by the test harness") && t.includes("after all"))), J(reasons.map((r) => r.slice(-2))));
    check("…and no tab expects the robot to go away", (await Promise.all([A, B].map((p) => p.evaluate(() => C.connected && C.expectClose === "")))).every(Boolean));
    check("…and the host wakes the screen again after blanking it", lines.indexOf("screen:on") > lines.indexOf("screen:off") && lines.includes("screen:off"), J(lines));
    if (SHOTS) { await A.evaluate(() => revealLog()); await shot(A, "power-failed"); }

    setPower("allow");
    await clearSent(B);
    await B.evaluate(() => powerAction("poweroff"));
    await sleep(800);
    lines = newLines();
    check("allowed shutdown: the host blanks the screen with screen:off", lines.includes("screen:off") && !lines.some((l) => ["pause", "clear"].includes(l)), J(lines));
    check("allowed shutdown: the console sends only system.poweroff", J((await sentBy(B)).map((s) => s.verb)) === J(["system.poweroff"]), J(await sentBy(B)));
    check("allowed shutdown: the console expects the robot to go away", await B.evaluate(() => C.expectClose !== ""));

    // ---- Over the whole run ----
    const raw = (await Promise.all([A, B, C].map(sentBy))).flat().filter((s) => s.verb === "cyd.raw");
    check("no tab ever sent cyd.raw (resume, pause, clear)", raw.length === 0, J(raw));
    // The host's wake is screen:on then resume, so old and new firmware both light up; nothing else sends these
    const later = written().slice(boot.length);
    const stray = later.filter((l, i) => ["pause", "clear"].includes(l) || (l === "resume" && later[i - 1] !== "screen:on"));
    check("after start-up, the screen never got pause or clear, and resume only in the host's wake (after screen:on)", stray.length === 0, J(stray));
    check("no JavaScript errors in any tab", errors.length === 0, J(errors));

    const passed = results.filter((r) => r.ok).length;
    console.log(`\n${passed} of ${results.length} checks pass`);
    await browser.close();
    process.exit(passed === results.length ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(2); });
