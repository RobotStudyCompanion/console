// End-to-end checks: the console in a headless browser against rsc-host's fake backend, with a fake screen.
// Run it through run.sh, which starts both and sets the environment:
//   CONSOLE_URL  the console page        ROBOT_PORT  the fake robot's port
//   CTL          the harness's control folder (harness.py, and ollama.json for the fake Ollama)
//   SHOTS        optional folder for screenshots       CHROME  optional browser to use instead of Puppeteer's own
"use strict";
const puppeteer = require("puppeteer");
const fs = require("fs");
const path = require("path");

const { CONSOLE_URL, ROBOT_PORT, CTL, SHOTS, CHROME } = process.env;
const { execFileSync } = require("child_process");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const J = JSON.stringify;

// ---- The fake screen ----
const written = () => fs.readFileSync(path.join(CTL, "written"), "utf8").split("\n").filter(Boolean);
const inject = (...lines) => fs.appendFileSync(path.join(CTL, "inject"), lines.join("\n") + "\n");
const setPower = (mode) => fs.writeFileSync(path.join(CTL, "power"), mode);
// The fake Ollama (../host/tests/fake_ollama.py) reads this on every request
const setOllama = (settings) => fs.writeFileSync(path.join(CTL, "ollama.json"), JSON.stringify(settings));
// The fake speech services (../host/tests/fake_wyoming.py) read this on every request; settings left out are normal
const setVoice = ({ stt = {}, tts = {} } = {}) => fs.writeFileSync(path.join(CTL, "wyoming.json"),
    JSON.stringify({ stt: { mode: "normal", text: SPOKEN, ...stt }, tts: { mode: "normal", seconds: 0.2, ...tts } }));
const SPOKEN = "What is photosynthesis?";
// What the fake microphone hears: quiet, talk or question (harness.py)
const setMic = (mode) => fs.writeFileSync(path.join(CTL, "mic"), mode);
// The waiting routine's times and actions from its next run on (harness.py)
const setWaiting = (settings) => fs.writeFileSync(path.join(CTL, "waiting.json"), JSON.stringify(settings));
// The welcome's times from its next run on (harness.py)
const setWelcome = (settings) => fs.writeFileSync(path.join(CTL, "welcome.json"), JSON.stringify(settings));
// Every question the robot sent the fake Ollama, oldest first (tests/e2e/ollama.py writes them)
const ollamaRequests = () => fs.readFileSync(path.join(CTL, "ollama_requests.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
// Kills the fake robot's host; run.sh starts it again at once, or after `downMs` (ctl/hold)
async function restartHost(downMs) {
    const hold = path.join(CTL, "hold");
    fs.writeFileSync(hold, "");
    try { process.kill(Number(fs.readFileSync(path.join(CTL, "host.pid"), "utf8")), "SIGKILL"); } catch {}
    await sleep(downMs);
    fs.rmSync(hold, { force: true });
}
// The fake Ollama's answer (DEFAULT_ANSWER in fake_ollama.py)
const ANSWER = "Photosynthesis is how plants turn light into food. They take in carbon dioxide and water. Light gives them the energy to make sugar and oxygen.";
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
    // Every connection the page opens, by address (step 4: the file connections)
    window.__sockets = [];
    const WS = window.WebSocket;
    window.WebSocket = class extends WS { constructor(url, protocols) {
        super(url, protocols);
        window.__sockets.push(String(url));
        // A tab with __oldHost set sees a host from before step 8 ("step7": only without the welcome), before step 7
        // ("step6"), or before that ("step1": also without robot.stop_all)
        if (!window.__oldHost) return;
        let handler = null;
        Object.defineProperty(this, "onmessage", { get: () => handler, set: (f) => { handler = f; } });
        this.addEventListener("message", (e) => {
            if (typeof e.data !== "string") { handler?.(e); return; }
            const m = JSON.parse(e.data);
            const before7 = window.__oldHost !== "step7";
            if (before7 && m.topic?.startsWith("routine.")) m.topic = "unknown";
            if (m.result?.verbs) m.result.verbs = m.result.verbs.filter((v) => !["routine.run", "routine.skip"].includes(v) && !(before7 && v === "routine.status") && !(window.__oldHost === "step1" && v === "robot.stop_all"));
            handler?.({ data: JSON.stringify(m) });
        });
    } };
    const orig = WS.prototype.send;
    WebSocket.prototype.send = function (d) {
        try { const m = JSON.parse(d); window.__sent.push({ verb: m.verb, args: m.args || {} }); } catch {}
        return orig.call(this, d);
    };
    // Files the page saves (js/files.js saveBlob), kept here instead: their name, bytes (base64) and size
    window.__saved = [];
    addEventListener("DOMContentLoaded", () => {
        window.saveBlob = (blob, name) => blob.arrayBuffer().then((buf) => {
            const b = new Uint8Array(buf);
            let s = "";
            for (let i = 0; i < b.length; i += 32768) s += String.fromCharCode(...b.subarray(i, i + 32768));
            window.__saved.push({ name, size: b.length, b64: btoa(s) });
        });
    });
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
// What a tab's Chat page shows
const chatView = () => {
    const ai = (e) => [...e.querySelectorAll("p:not(.msg-note):not(.form-err)")].map((p) => p.textContent).join("\n").trim();
    const send = document.querySelector("#chatSend"), input = document.querySelector("#chatInput");
    return {
        openId: S.chat.openId, activeId: S.chat.activeId, state: S.chat.state, list: S.chat.list.map((x) => x.id),
        title: document.querySelector("#chatTitle").textContent,
        users: [...document.querySelectorAll("#chatMsgs .msg.user")].map((e) => e.textContent.trim()),
        ais: [...document.querySelectorAll("#chatMsgs .msg.ai")].map((e) => ({ text: ai(e), live: !!e.dataset.live, status: e.dataset.status || "",
            note: e.querySelector(".msg-note, .form-err")?.textContent || "" })),
        marks: [...document.querySelectorAll("#chatSideList .robot-mark")].length,
        button: send.textContent.trim(), buttonOff: send.disabled, inputOff: input.disabled, placeholder: input.placeholder,
        err: document.querySelector("#chatErr").hidden ? "" : document.querySelector("#chatErr").textContent,
        empty: document.querySelector("#chatMsgs .chat-empty")?.textContent.trim() || "",
    };
};
// What a tab's composer shows of a voice question (step 6)
const voiceView = () => {
    const t = (s) => { const e = document.querySelector(s); return e.hidden ? "" : e.textContent.trim(); };
    const mic = document.querySelector("#micBtn"), ta = document.querySelector("#chatInput");
    return { mic: !mic.hidden, micOff: mic.disabled, micOn: mic.classList.contains("rec"), micTip: mic.title, state: t("#voiceState"), box: !ta.hidden, boxOff: ta.disabled, typed: ta.value,
        button: document.querySelector("#chatSend").textContent.trim(), buttonOff: document.querySelector("#chatSend").disabled, note: t("#chatNote"),
        noteErr: document.querySelector("#chatNote").classList.contains("form-err"), err: t("#chatErr"), msgs: document.querySelectorAll("#chatMsgs .msg").length,
        user: document.querySelector("#chatMsgs .msg.user")?.textContent.trim() || "", ai: document.querySelector("#chatMsgs .msg.ai")?.textContent.trim() || "",
        live: !!document.querySelector("#chatMsgs [data-live]") };
};
const lastAi = (v) => v.ais[v.ais.length - 1] || {};
// What the console says for a failed answer, by reason (REASONS in js/chat.js)
const REASONS_TEXT = { model_missing: "The robot's language model isn't installed." };
// The robot's own mute state, asked fresh
const robotMuted = () => send("audio.volume.get").then((a) => a?.result?.muted);

(async () => {
    const browser = await puppeteer.launch({ headless: true, args: ["--no-sandbox"], ...(CHROME ? { executablePath: CHROME } : {}) });
    const errors = [];
    // keepWindow: leave the welcome's window open. Elsewhere it is closed as a click outside would, and stays offered.
    async function open(ctx, name, before, keepWindow) {
        const p = await (ctx || browser).newPage();
        p.on("pageerror", (e) => errors.push(`${name}: ${e.message}`));
        await p.setViewport({ width: 1280, height: 860 });
        await p.evaluateOnNewDocument(hook);
        await before?.(p);
        await p.goto(CONSOLE_URL, { waitUntil: "load" });
        await p.evaluate((port) => { cfHost.value = "127.0.0.1"; cfPort.value = port; cfToken.value = "dev"; cfSubmit.click(); }, ROBOT_PORT);
        await p.waitForFunction(() => S.robot.status === true, { timeout: 8000 });
        await until(p, () => S.settings.known, 4000);
        await sleep(300);
        if (!keepWindow) await p.evaluate(() => { document.querySelector("#welcomeBg").hidden = true; });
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
    const clickSel = (p, sel) => p.evaluate((s) => document.querySelector(s).click(), sel);
    const micLabel = (p) => p.evaluate(() => document.querySelector('[data-act="quickMic"]').textContent.trim());
    // The ring as a tab shows it: its mode, and the colour it would send
    const ringOf = (p) => p.evaluate(() => ({ mode: S.ring.mode, rgb: Object.values(ringParams()) }));
    // Disconnects a tab and connects it again, as a person would (its per-robot state starts fresh)
    async function reconnectBy(p) {
        await p.evaluate(() => disconnect());
        await reconnectTab(p);
        await p.evaluate(() => { go("console"); selectPart("face"); });
    }
    const clearSent = (p) => p.evaluate(() => { window.__sent = []; });
    const shot = (p, name) => (SHOTS ? p.screenshot({ path: path.join(SHOTS, name + ".png") }) : null);
    const errLog = (p) => p.evaluate(() => LOG.filter((e) => e.kind === "err").map((e) => e.text));
    const cv = (p) => p.evaluate(chatView);
    const ask = (p, text) => p.evaluate((t) => { document.querySelector("#chatInput").value = t; document.querySelector("#composer").requestSubmit(); }, text);
    const pressStop = (p) => p.evaluate(() => document.querySelector("#composer").requestSubmit());
    const until = (p, fn, ms = 15000, ...args) => p.waitForFunction(fn, { timeout: ms, polling: 50 }, ...args).then(() => true, () => false);
    const idle = (p, ms) => until(p, () => S.chat.state === "idle" && !S.chat.turn, ms);
    const liveText = (p) => p.evaluate(() => document.querySelector("#chatMsgs [data-live]")?.innerText.trim() || "");
    // Connects a tab that is on the Connect page, as a person would
    // (tried again until the host answers, after a restart). Polled on a timer: a tab in the background gets no
    // animation frames, which waitForFunction uses by default.
    async function reconnectTab(p, keepWindow) {
        for (let i = 0; i < 15; i++) {
            await p.evaluate((port) => { S.robot.status = false; cfHost.value = "127.0.0.1"; cfPort.value = port; cfToken.value = "dev"; cfSubmit.click(); }, ROBOT_PORT);
            if (await until(p, () => C.connected && S.robot.status === true && S.chat.known, 2000)) {
                if (!keepWindow) await p.evaluate(() => { document.querySelector("#welcomeBg").hidden = true; });
                return;
            }
        }
        throw new Error("couldn't reconnect a tab");
    }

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
    const micOnLabel = await micLabel(A);
    await click(A, "quickMic");
    await sleep(500);
    lines = newLines();
    b = await B.evaluate(view);
    check("A mic off: B follows, the screen gets mic_mute:on", b.micOn === false && lines.includes("mic_mute:on"), J({ b: b.micOn, lines }));
    let micLabels = await Promise.all([A, B].map(micLabel));
    check("RV1: the mic button reads \"Mute mic\", and \"Unmute mic\" in every tab once the mic is off", micOnLabel === "Mute mic" && micLabels.every((t) => t === "Unmute mic"), J({ micOnLabel, micLabels }));
    inject("host_mic");
    await sleep(600);
    lines = newLines();
    v = await all();
    check("the screen's mic button: every tab mic on, the screen gets mic_mute:off", v.every((x) => x.micOn === true) && lines.includes("mic_mute:off"), J({ v: v.map((x) => x.micOn), lines }));
    micLabels = await Promise.all([A, B].map(micLabel));
    check("RV1: …and \"Mute mic\" again in every tab once it's on", micLabels.every((t) => t === "Mute mic"), J(micLabels));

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
    check("RV3: the Presets button is hidden; Reset everything stays",
        await A.evaluate(() => document.querySelector("#presetBtn").offsetParent === null && document.querySelector('[data-act="resetAll"]').offsetParent !== null));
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

    // ---- The ring's colour in a tab that connects later, or reconnects (RB1/RC4) ----
    const ringA = await ringOf(A);
    const ctxE = await browser.createBrowserContext();
    const E = await open(ctxE, "E");
    const ringE = await ringOf(E);
    check("ring: a tab that connects later shows the colour set in A (ring.status current_params), not its own default",
        ringE.mode === "solid" && J(ringE.rgb) === J(ringA.rgb) && (await sentBy(E)).some((s) => s.verb === "ring.status"), J({ ringA, ringE }));
    await E.close();
    await ctxE.close();
    await A.evaluate(() => send("ring.mode", { mode: "pulse", params: { rgb: [200, 100, 0], period_ms: 1500 } }));
    await sleep(500);
    let ringB = await ringOf(B);
    check("ring: a colour sent as rgb shows in B from the ring.mode event", ringB.mode === "pulse" && J(ringB.rgb) === J([200, 100, 0]), J(ringB));
    await reconnectBy(B);
    ringB = await ringOf(B);
    check("ring: B disconnected and connected again shows the robot's colour (sent as rgb), not its own default", ringB.mode === "pulse" && J(ringB.rgb) === J([200, 100, 0]), J(ringB));
    await A.evaluate(() => send("ring.off"));
    await sleep(300);
    await reconnectBy(B);
    ringB = await ringOf(B);
    check("ring: after ring.off (current_mode null) a tab connecting again shows the ring off", ringB.mode === "off", J(ringB));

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


    // ---- Chat (step 3) ----
    const toChat = (p) => p.evaluate(() => go("chat"));
    await Promise.all([A, B].map(toChat));
    await sleep(300);
    let ca = await cv(A), cb = await cv(B);
    check("chat: a robot without chats opens a blank new chat in every tab", ca.openId === null && cb.openId === null && ca.title === "New chat" && ca.empty !== "", J({ ca, cb }));
    check("chat: the attach button shows (the robot has chat.file.delete, step 4)", await A.evaluate(() => !document.querySelector('[data-act="attach"]').hidden));

    // A question from A: both tabs show it once, and the same answer streaming in, then the whole answer
    setOllama({ mode: "slow", slow_delay: 0.35 });
    await ask(A, "What is photosynthesis?");
    const streaming = await until(B, () => (document.querySelector("#chatMsgs [data-live]")?.innerText.trim().length || 0) > 0, 8000);
    ca = await cv(A); cb = await cv(B);
    check("chat: the question shows once in A and in B", J(ca.users) === J(["What is photosynthesis?"]) && J(cb.users) === J(["What is photosynthesis?"]), J({ a: ca.users, b: cb.users }));
    check("chat: B shows the answer streaming in", streaming && lastAi(cb).live && ANSWER.startsWith(lastAi(cb).text.split("\n")[0].slice(0, 20)), J(cb.ais));
    check("chat: the new chat is the robot's chat in both tabs, marked in the list", ca.openId && ca.openId === cb.openId && ca.activeId === ca.openId && ca.marks === 1 && cb.marks === 1, J({ ca, cb }));
    check("chat: B shows Stop while A's answer runs, its box disabled with \"The robot is answering\"",
        cb.button === "Stop" && !cb.buttonOff && cb.inputOff && cb.placeholder === "The robot is answering", J(cb));
    check("chat: A is blocked the same way", ca.button === "Stop" && ca.inputOff, J(ca));
    await Promise.all([idle(A), idle(B)]);
    ca = await cv(A); cb = await cv(B);
    check("chat: the answer ends with the whole text in both tabs", [ca, cb].every((v) => v.ais.length === 1 && lastAi(v).text === ANSWER && !lastAi(v).live && lastAi(v).status === "done"), J({ a: ca.ais, b: cb.ais }));
    check("chat: Send is back in both tabs", [ca, cb].every((v) => v.button === "Send" && !v.inputOff), J({ ca, cb }));
    const chat1 = ca.openId;
    await shot(A, "chat-done");

    // B stops A's answer
    await ask(A, "Tell me more");
    await until(B, () => S.chat.state === "thinking", 5000);
    await sleep(1200);
    await pressStop(B);
    const stoppedFast = await idle(B, 3000);
    await idle(A, 3000);
    ca = await cv(A); cb = await cv(B);
    check("chat: B's Stop ends A's answer at once, in both tabs", stoppedFast && [ca, cb].every((v) => lastAi(v).status === "stopped" && lastAi(v).note === "Stopped." && v.button === "Send"), J({ a: lastAi(ca), b: lastAi(cb) }));

    // Reload A mid-answer, and open tab D mid-answer: both catch up with the text so far, then the rest
    await A.evaluate(() => { localStorage.setItem("rsc.app.chats", "[]"); localStorage.setItem("rsc.app.prefs", "{}"); });
    await ask(A, "Once more, please");
    await until(A, () => (document.querySelector("#chatMsgs [data-live]")?.innerText.trim().length || 0) > 0, 8000);
    await A.reload({ waitUntil: "load" });
    check("the browser's old chats and chat settings are removed at load", await A.evaluate(() => localStorage.getItem("rsc.app.chats") === null && localStorage.getItem("rsc.app.prefs") === null));
    await reconnectTab(A);
    await toChat(A);
    const ctxD = await browser.createBrowserContext();
    const D = await open(ctxD, "D");
    await D.evaluate(() => go("chat"));
    const caught = await Promise.all([A, D].map((p) => until(p, () => (document.querySelector("#chatMsgs [data-live]")?.innerText.trim().length || 0) > 0 && S.chat.state === "thinking", 5000)));
    ca = await cv(A);
    const cd = await cv(D);
    check("chat: A reloaded mid-answer shows the robot's chat with the text so far", caught[0] && ca.openId === chat1 && ca.users.length === 3 && lastAi(ca).live, J(ca));
    check("chat: tab D opened mid-answer catches up the same way", caught[1] && cd.openId === chat1 && cd.users.length === 3 && lastAi(cd).live, J(cd));
    await Promise.all([idle(A), idle(D)]);
    ca = await cv(A);
    const cd2 = await cv(D);
    check("chat: …and both then show the rest, ending with the whole answer", [ca, cd2].every((v) => lastAi(v).text === ANSWER && lastAi(v).status === "done"), J({ a: lastAi(ca), d: lastAi(cd2) }));

    // A dropped event is recovered by reading the chat again
    await A.evaluate(() => {
        window.__origOnMessage = onMessage;
        window.__dropped = null;
        onMessage = function (e, main) {
            if (main && window.__dropped === null) {
                try { const m = JSON.parse(e.data); if (m.topic === "chat.delta" && m.data.index === 1) { window.__dropped = m.data.text; return; } } catch {}
            }
            return window.__origOnMessage(e, main);
        };
    });
    await ask(A, "And a last time");
    const recovered = await until(A, () => window.__dropped !== null && S.chat.state === "thinking" && !!S.chat.turn && turnText(S.chat.turn).includes(window.__dropped.trim()), 10000);
    await idle(A);
    ca = await cv(A);
    const resynced = await A.evaluate(() => LOG.some((e) => /reading the chat again/.test(e.text)));
    await A.evaluate(() => { onMessage = window.__origOnMessage; });
    check("chat: a dropped piece of the answer is noticed and read again before the answer ends", recovered && resynced, J({ recovered, resynced, dropped: await A.evaluate(() => window.__dropped) }));
    check("chat: …and the final text is complete, nothing doubled", lastAi(ca).text === ANSWER && ca.users.length === 4, J(lastAi(ca)));
    check("chat: the log has one line per turn, none per piece", await A.evaluate(() => !LOG.some((e) => e.text.startsWith("chat.delta"))));
    await D.close();
    await ctxD.close();

    // Browsing doesn't stop the robot; "+" then send makes a new chat that B sees
    setOllama({ mode: "normal" });
    await A.evaluate(() => ACTIONS.newChat.run());
    await ask(A, "Second chat");
    await idle(A);
    await sleep(500);
    ca = await cv(A); cb = await cv(B);
    const chat2 = ca.openId;
    check("chat: \"+\" then send makes a new chat; it appears in B's list and B follows it", chat2 && chat2 !== chat1 && cb.list.includes(chat2) && cb.openId === chat2 && ca.list.length === 2, J({ ca, cb }));
    setOllama({ mode: "slow", slow_delay: 0.25 });
    await ask(A, "Explain it slowly");
    await until(A, () => S.chat.state === "thinking", 5000);
    await sleep(600);
    await A.evaluate((id) => ACTIONS.openChat.run(id), chat1);
    await sleep(800);
    ca = await cv(A);
    check("chat: opening another chat in A doesn't stop the answer; A shows Stop there and stays", ca.openId === chat1 && ca.state === "thinking" && ca.button === "Stop", J(ca));
    await idle(B);
    cb = await cv(B);
    ca = await cv(A);
    check("chat: …the answer finishes in its own chat (seen in B), and A stays where it was", lastAi(cb).text === ANSWER && lastAi(cb).status === "done" && ca.openId === chat1, J({ b: lastAi(cb), a: ca.openId }));

    // The chat list as a sidebar (RV12, RQ4a–e): beside the chat on wide screens, a drawer on phones, resizable, remembered
    const sideOf = (p) => p.evaluate(() => {
        const page = document.querySelector("#pageChat"), side = document.querySelector("#chatSide"), main = document.querySelector(".chat-main");
        const btn = document.querySelector("#chatSideBtn"), r = side.getBoundingClientRect();
        return {
            open: page.dataset.side === "open" && !!side.offsetParent, expanded: btn.getAttribute("aria-expanded"), btn: !!btn.offsetParent,
            w: Math.round(r.width), left: Math.round(r.left), mainW: Math.round(main.getBoundingClientRect().width), pageW: page.clientWidth,
            scrim: !document.querySelector("#chatSideScrim").hidden, saved: JSON.parse(localStorage.getItem("rsc.app.ui") || "{}").chats || null,
            items: [...document.querySelectorAll("#chatSideList .chat-item")].map((b) => b.dataset.act.slice("openChat:".length)),
            groups: [...document.querySelectorAll("#chatSideList .side-label")].map((e) => e.textContent),
            marks: document.querySelectorAll("#chatSideList .robot-mark").length,
            burgerChats: document.querySelectorAll("#menu .chat-item, #menu [data-act=newChat]").length,
            pop: document.querySelectorAll("#chatPop, #chatPickBtn").length,
            plus: !!document.querySelector(".chat-head .chat-new").offsetParent,
        };
    });
    // Drags the sidebar's edge by dx with the mouse, as a person would
    async function dragEdge(p, dx) {
        await p.bringToFront();
        const [x, y] = await p.evaluate(() => { const r = document.querySelector("#chatSideGrip").getBoundingClientRect(); return [r.left + r.width / 2, r.top + 150]; });
        await p.mouse.move(x, y);
        await p.mouse.down();
        await p.mouse.move(x + dx, y, { steps: 6 });
        await p.mouse.up();
        return (await sideOf(p)).w;
    }
    let sd = await sideOf(A);
    check("sidebar: on a wide screen the chats are beside the conversation, open at first, by day, the robot's chat marked",
        sd.open && sd.expanded === "true" && sd.btn && sd.w === 260 && sd.items.length === 2 && sd.items.includes(chat1) && sd.items.includes(chat2) && sd.groups[0] === "Today" && sd.marks === 1, J(sd));
    check("sidebar: no chat dropdown, no chats in the burger menu, and no \"+\" by the name on a wide screen", sd.pop === 0 && sd.burgerChats === 0 && !sd.plus, J(sd));
    await clickSel(A, "#chatSideBtn");
    const wideClosed = await sideOf(A);
    await clickSel(A, "#chatSideBtn");
    sd = await sideOf(A);
    check("sidebar: its button closes it (the chat takes the whole width) and opens it again, on a wide screen",
        !wideClosed.open && wideClosed.expanded === "false" && wideClosed.mainW === wideClosed.pageW && sd.open && sd.expanded === "true" && sd.mainW < sd.pageW, J({ wideClosed, sd }));
    await clickSel(A, `#chatSideList [data-act="openChat:${chat2}"]`);
    await sleep(600);
    ca = await cv(A);
    sd = await sideOf(A);
    check("sidebar: picking a chat opens it; on a wide screen the sidebar stays open", ca.openId === chat2 && ca.users.length > 0 && sd.open, J({ open: ca.openId, sd }));
    await clickSel(A, '#chatSide [data-act="newChat"]');
    ca = await cv(A);
    check("sidebar: \"New chat\" shows a blank chat", ca.openId === null && ca.title === "New chat", J(ca));
    const widths = [await dragEdge(A, 100), await dragEdge(A, 400), await dragEdge(A, -600)];
    await A.evaluate(() => document.querySelector("#chatSideGrip").dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    sd = await sideOf(A);
    check("sidebar: dragging its edge resizes it within 180–480 px; double-clicking the edge goes back to 260 px",
        J(widths) === J([360, 480, 180]) && sd.w === 260 && sd.saved?.w === 260, J({ widths, sd }));

    // On a phone: a drawer over the chat, closed at first
    await A.setViewport({ width: 390, height: 760 });
    await sleep(200);
    sd = await sideOf(A);
    check("sidebar: on a phone it starts closed, its button shows, and so does the \"+\" by the name", !sd.open && sd.expanded === "false" && sd.btn && sd.plus, J(sd));
    await clickSel(A, "#chatSideBtn");
    sd = await sideOf(A);
    const btnFree = await A.evaluate(() => { const r = document.querySelector("#chatSideBtn").getBoundingClientRect(); return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest("#chatSideBtn") !== null; });
    check("sidebar: on a phone its button opens it as a drawer over the chat (the chat keeps its width), and stays reachable",
        sd.open && sd.scrim && sd.left === 0 && sd.mainW === sd.pageW && sd.w > 200 && sd.w <= sd.pageW - 48 && btnFree, J({ sd, btnFree }));
    await clickSel(A, `#chatSideList [data-act="openChat:${chat1}"]`);
    await sleep(600);
    ca = await cv(A);
    sd = await sideOf(A);
    check("sidebar: on a phone picking a chat opens it and closes the drawer", ca.openId === chat1 && !sd.open && !sd.scrim, J({ open: ca.openId, sd }));
    await clickSel(A, "#chatSideBtn");
    await A.bringToFront();
    await A.mouse.click(375, 400);
    const tapClosed = !(await sideOf(A)).open;
    await clickSel(A, "#chatSideBtn");
    await A.keyboard.press("Escape");
    const escClosed = !(await sideOf(A)).open && await A.evaluate(() => document.activeElement?.id === "chatSideBtn");
    await clickSel(A, "#chatSideBtn");
    await clickSel(A, "#chatSideBtn");
    const btnClosed = !(await sideOf(A)).open;
    check("sidebar: on a phone the drawer closes on a tap outside, on Escape, and with its button", tapClosed && escClosed && btnClosed, J({ tapClosed, escClosed, btnClosed }));
    await A.setViewport({ width: 1280, height: 860 });
    await sleep(200);
    sd = await sideOf(A);
    check("sidebar: back on a wide screen it is open again (the drawer doesn't change the wide setting)", sd.open && sd.w === 260, J(sd));

    // Closed and dragged wider, then reloaded: both kept in this browser (rsc.app.ui)
    await dragEdge(A, 50);
    await clickSel(A, "#chatSideBtn");
    await A.reload({ waitUntil: "load" });
    await reconnectTab(A);
    await toChat(A);
    const afterReload = await sideOf(A);
    await clickSel(A, "#chatSideBtn");
    sd = await sideOf(A);
    check("sidebar: closed and its width survive a reload (rsc.app.ui); opened again it has the dragged width",
        !afterReload.open && afterReload.saved?.open === false && afterReload.saved?.w === 310 && sd.open && sd.w === 310, J({ afterReload, sd }));
    await A.evaluate(() => document.querySelector("#chatSideGrip").dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    await clickSel(A, `#chatSideList [data-act="openChat:${chat1}"]`);
    await sleep(600);

    // Deleting, from the sidebar
    await clickSel(A, `#chatSideList [data-act="deleteChat:${chat1}"]`);
    check("sidebar: a chat's delete button asks first",
        await A.evaluate(() => !document.querySelector("#confirmBg").hidden && /Delete this chat/.test(document.querySelector("#confirmH").textContent)));
    await click(A, "confirmGo");
    await sleep(800);
    ca = await cv(A); cb = await cv(B);
    check("chat: a chat deleted in A disappears from B's list; A goes to a blank chat", !cb.list.includes(chat1) && cb.list.includes(chat2) && ca.openId === null, J({ ca: ca.list, cb: cb.list, open: ca.openId }));
    await A.evaluate(() => go("settings"));
    await click(A, "deleteAllChats");
    await click(A, "confirmGo");
    await sleep(800);
    cb = await cv(B);
    check("chat: Delete all chats empties B's list, and B shows a blank chat", cb.list.length === 0 && cb.openId === null && cb.activeId === null, J(cb));

    // Settings: the system prompt is saved on the robot
    await B.evaluate(() => go("settings"));
    const promptOf = (p) => p.evaluate(() => ({ draft: S.settings.draft, prompt: S.settings.prompt, def: S.settings.defaultPrompt, box: document.querySelector("#setPrompt").value }));
    let pa = await promptOf(A);
    check("settings: the system prompt box shows the robot's default", pa.def.length > 0 && pa.box === pa.def, J(pa));
    await A.evaluate(() => { const t = document.querySelector("#setPrompt"); t.value = "Answer like a pirate."; t.dispatchEvent(new Event("input", { bubbles: true })); });
    await click(A, "savePrompt");
    await sleep(700);
    let pb = await promptOf(B);
    check("settings: a prompt saved in A appears in B", pb.prompt === "Answer like a pirate." && pb.box === "Answer like a pirate.", J(pb));
    await click(B, "resetPrompt");
    await sleep(700);
    pa = await promptOf(A); pb = await promptOf(B);
    check("settings: Reset to default restores the default in both tabs", [pa, pb].every((x) => x.box === x.def && (x.prompt === "" || x.prompt === x.def)), J({ pa, pb }));
    await setInput(A, "settings.onboarding", false);
    await sleep(600);
    check("settings: the onboarding switch saves on the robot and follows in B", (await B.evaluate(() => S.settings.onboarding)) === false);
    await setInput(A, "settings.onboarding", true);

    // Research mode from the custom command: the label in every tab, and the robot's chat cleared (P2)
    setOllama({ mode: "normal" });
    await Promise.all([A, B].map(toChat));
    await ask(A, "Before the study");
    await idle(A);
    await sleep(400);
    cb = await cv(B);
    const hadChat = cb.activeId !== null && cb.openId === cb.activeId;
    await A.evaluate(() => { go("console"); selectPart("advanced"); });
    await A.evaluate(() => { document.querySelector("#c-custom-verb").value = "research.set"; document.querySelector("#c-custom-args").value = '{"measure": true, "participant": "P07"}'; });
    await click(A, "customSend");
    await sleep(800);
    const chips = await Promise.all([A, B].map((p) => p.evaluate(() => { const c = document.querySelector("#tbResearch"); return c.hidden ? "" : c.textContent; })));
    check("research: the label shows \"Research · P07\" in both tabs", chips.every((t) => t === "Research · P07"), J(chips));
    const header = [];
    for (const w of [1280, 760, 600, 521, 440, 390]) {
        await A.setViewport({ width: w, height: 860 });
        header.push(await A.evaluate((w) => {
            const box = (e) => e.getBoundingClientRect(), logo = document.querySelector(".tb-logo"), title = box(document.querySelector("#tbTitle"));
            const shown = [...document.querySelectorAll(".tb-robot > *")].filter((e) => e.offsetParent && box(e).width > 0);
            const research = document.querySelector("#tbResearch");
            return { w, research: !!research.offsetParent && box(research).top >= title.bottom - 1,
                clear: !logo.offsetParent || shown.every((e) => box(e).right <= box(logo).left) };
        }, w));
    }
    await A.setViewport({ width: 1280, height: 860 });
    check("RV4: the header chips sit on a second line under the title, clear of the logo, at every width", header.every((h) => h.research && h.clear), J(header));
    cb = await cv(B);
    check("research: a new participant clears the robot's chat; B shows a blank chat", hadChat && cb.activeId === null && cb.openId === null, J(cb));
    await A.evaluate(() => send("research.set", { measure: false, participant: "" }));
    await sleep(500);
    check("research: the label goes when measuring is off", await B.evaluate(() => document.querySelector("#tbResearch").hidden));

    // ---- Files in chats (step 4) ----
    const nf = (n) => n.toLocaleString("en-US");
    const filesView = () => ({
        picked: picked.map((f) => ({ name: f.name, state: f.state, error: f.error })),
        msgs: [...document.querySelectorAll("#chatMsgs .msg.user")].map((e) => [...e.querySelectorAll(".file-chip")].map((c) => ({ id: c.dataset.file, state: c.dataset.state, text: c.textContent.trim() }))),
        pin: document.querySelector("#chatPin").hidden ? "" : document.querySelector("#chatPin").textContent,
        sendOff: document.querySelector("#chatSend").disabled, placeholder: document.querySelector("#chatInput").placeholder,
        uploads: window.__sockets.filter((u) => u.endsWith("/files/upload")).length,
    });
    const fv = (p) => p.evaluate(filesView);
    // Picks files through the composer's own file input, as the file dialog would. Each is {name, type, text} or
    // {name, type, bytes}; {name, size} makes a file of that many zero bytes in the page.
    const pick = (p, files) => p.evaluate((files) => {
        const dt = new DataTransfer();
        for (const f of files) dt.items.add(new File([f.text != null ? f.text : f.size != null ? new Uint8Array(f.size) : new Uint8Array(f.bytes)], f.name, { type: f.type || "" }));
        const el = document.querySelector("#fileInput");
        el.files = dt.files;
        el.dispatchEvent(new Event("change", { bubbles: true }));
        // Right after picking, before any upload can have finished
        return { sendOff: document.querySelector("#chatSend").disabled, states: picked.map((x) => x.state) };
    }, files);
    const NOTES = "# Notes\n" + "Plants make sugar from light, water and carbon dioxide. ".repeat(45);
    const PLAN = "Plan: read chapter 3, then do the exercises.";
    const PNG = [137, 80, 78, 71, 13, 10, 26, 10, ...Array.from({ length: 3000 }, (_, i) => (i * 37 + 11) % 256)];
    setOllama({ mode: "normal" });
    await Promise.all([A, B].map(toChat));
    await A.evaluate(() => { ACTIONS.newChat.run(); window.__sockets = []; });

    // Over 20 MB is refused before anything is sent (F1)
    await pick(A, [{ name: "big.bin", size: 20 * 1024 * 1024 + 1 }]);
    await sleep(300);
    let fa = await fv(A);
    check("files: a file over 20 MB is refused in the console, before any upload starts",
        fa.picked.length === 1 && fa.picked[0].state === "failed" && /at most 20 MB/.test(fa.picked[0].error) && fa.uploads === 0, J(fa));
    await A.evaluate(() => document.querySelector('#fileChips [data-act^="unattach:"]')?.click());
    check("files: its × removes it", (await fv(A)).picked.length === 0);

    // A finished upload removed with × before sending is deleted from the robot at once (S4-24)
    await pick(A, [{ name: "oops.txt", type: "text/plain", text: "attached by mistake" }]);
    await until(A, () => picked.length === 1 && picked[0].state === "done", 5000);
    const oopsId = await A.evaluate(() => picked[0]?.id || null);
    await clearSent(A);
    await A.evaluate(() => document.querySelector('#fileChips [data-act^="unattach:"]')?.click());
    await sleep(500);
    const oopsSent = (await sentBy(A)).filter((x) => x.verb === "chat.file.delete").map((x) => x.args.id);
    const oopsAgain = await A.evaluate((id) => send("chat.file.delete", { id }).then((a) => a?.code || (a?.ok ? "ok" : "")), oopsId);
    check("files: × on a finished upload not sent yet deletes it from the robot (chat.file.delete; the robot then doesn't know the id)",
        !!oopsId && J(oopsSent) === J([oopsId]) && oopsAgain === "INVALID_ARGS" && (await fv(A)).picked.length === 0, J({ oopsId, oopsSent, oopsAgain }));

    // A short .txt first, read whole: it is pinned until a newer question has a readable file
    await pick(A, [{ name: "plan.txt", type: "text/plain", text: PLAN }]);
    await until(A, () => picked.length === 1 && picked[0].state === "done", 5000);
    await ask(A, "Here is my plan");
    await sleep(500);
    await idle(A);
    await sleep(400);
    const planPin = `The robot is reading plan.txt (${PLAN.length} characters)`;
    fa = await fv(A);
    check("files: a short .txt read whole: the pin line names it with its length", fa.pin === planPin, J({ pin: fa.pin, want: planPin }));
    await A.evaluate(() => { window.__sockets = []; });

    // A .md and a .png: each uploads at once; Send waits for them
    const right = await pick(A, [{ name: "notes.md", type: "text/markdown", text: NOTES }, { name: "photo.png", type: "image/png", bytes: PNG }]);
    const uploaded = await until(A, () => picked.length === 2 && picked.every((f) => f.state === "done"), 8000);
    fa = await fv(A);
    check("files: Send is disabled while the picked files upload", right.sendOff && right.states.every((x) => x === "uploading" || x === "waiting"), J(right));
    check("files: both upload over /files/upload, then Send is free; the box asks about the file",
        uploaded && fa.uploads === 2 && !fa.sendOff && fa.placeholder === "Ask something about the file", J(fa));
    await clearSent(A);
    const reqsBefore = ollamaRequests().length;
    await ask(A, "What do my notes say?");
    await sleep(500);
    await idle(A);
    await sleep(500);
    const sendArgs = (await sentBy(A)).find((x) => x.verb === "chat.send")?.args || {};
    check("files: chat.send names both uploaded files (file_ids) and the composer is empty again",
        Array.isArray(sendArgs.file_ids) && sendArgs.file_ids.length === 2 && (await fv(A)).picked.length === 0, J(sendArgs));
    fa = await fv(A);
    let fb = await fv(B);
    const chipsOk = (v) => {
        const m = v.msgs[v.msgs.length - 1] || [];
        const md = m.find((c) => c.text.startsWith("notes.md")), png = m.find((c) => c.text.startsWith("photo.png"));
        return m.length === 2 && m[0] === md && m[1] === png && /read by the robot \(first 1,500 characters\)/.test(md.text) && /not read by the robot/.test(png.text);
    };
    check("files: both files show under the question in A and in B, in the order picked: the .md read by the robot (first 1,500 characters), the .png not read",
        chipsOk(fa) && chipsOk(fb), J({ a: fa.msgs, b: fb.msgs }));
    const pinLine = `The robot is reading notes.md (first 1,500 of ${nf(NOTES.length)} characters)`;
    check("files: the pin line under the chat's header says what the robot reads, in both tabs", fa.pin === pinLine && fb.pin === pinLine, J({ a: fa.pin, b: fb.pin, want: pinLine }));
    let reqs = ollamaRequests().slice(reqsBefore);
    const r1 = reqs[reqs.length - 1]?.messages || [];
    check("files: the fake Ollama's request has the system prompt, then the file's text as its own user message, then the question",
        reqs.length >= 1 && r1[0]?.role === "system" && r1[1]?.role === "user" &&
        (r1[1]?.content || "").startsWith(`The student shared notes.md (first 1,500 of ${nf(NOTES.length)} characters):\n`) && (r1[1]?.content || "").includes(NOTES.slice(0, 300)) &&
        !(r1[1]?.content || "").includes(NOTES) && r1[r1.length - 1]?.content === "What do my notes say?", J(r1.map((m) => ({ role: m.role, content: String(m.content).slice(0, 80) }))));
    await ask(A, "And what else?");
    await sleep(500);
    await idle(A);
    reqs = ollamaRequests().slice(reqsBefore);
    const r2 = reqs[reqs.length - 1]?.messages || [];
    check("files: the next question's request starts with the same system prompt and file, byte for byte (pinned)",
        reqs.length >= 2 && J(r2.slice(0, 2)) === J(r1.slice(0, 2)) && r2[r2.length - 1]?.content === "And what else?", J(r2.map((m) => ({ role: m.role, content: String(m.content).slice(0, 80) }))));

    // Download in B: the same bytes
    const pngId = (await fv(B)).msgs.flat().find((c) => c.text.startsWith("photo.png"))?.id;
    const mdId = (await fv(B)).msgs.flat().find((c) => c.text.startsWith("notes.md"))?.id;
    await B.evaluate((id) => { window.__saved = []; document.querySelector(`[data-act="getFile:${id}"]`)?.click(); }, pngId);
    const gotFile = await until(B, () => window.__saved.length > 0, 5000);
    const dlB = await B.evaluate(() => window.__saved[0] || null);
    check("files: clicking a file in B downloads it over /files/download with the same name and bytes",
        gotFile && dlB?.name === "photo.png" && Buffer.from(dlB.b64, "base64").equals(Buffer.from(PNG)), J({ gotFile, name: dlB?.name, size: dlB?.size }));

    // Delete in A: asked first; B shows it deleted, and the pin ends
    await A.evaluate((id) => document.querySelector(`[data-act="deleteFile:${id}"]`)?.click(), mdId);
    const askedFile = await A.evaluate(() => !document.querySelector("#confirmBg").hidden && /Delete this file/.test(document.querySelector("#confirmH").textContent));
    await click(A, "confirmGo");
    await until(B, (id) => document.querySelector(`#chatMsgs [data-file="${id}"]`)?.dataset.state === "deleted", 5000, mdId);
    await sleep(400);
    fa = await fv(A); fb = await fv(B);
    const mdIn = (v) => v.msgs.flat().find((c) => c.id === mdId);
    check("files: a file deleted in A (asked first) shows \"deleted\" in B, without a download; its name stays",
        askedFile && mdIn(fb)?.state === "deleted" && /^notes\.md.*deleted$/.test(mdIn(fb)?.text || "") && !(await B.evaluate((id) => !!document.querySelector(`[data-act="getFile:${id}"]`), mdId)), J({ askedFile, b: mdIn(fb) }));
    check("files: …and the pin goes back to the older question's plan.txt, in both tabs (S4-03)", fa.pin === planPin && fb.pin === planPin, J({ a: fa.pin, b: fb.pin, want: planPin }));

    // ---- The Research section in Settings (FE1) ----
    await Promise.all([A, B].map((p) => p.evaluate(() => go("settings"))));
    const exportShown = (p) => p.evaluate(() => !document.querySelector("#exportRow").hidden && !!document.querySelector("#exportBtn").offsetParent);
    const researchOf = (p) => p.evaluate(async () => {
        const r = (await send("research.status"))?.result || {};
        return { measure: r.measure, waiting: r.waiting, participant: r.participant ?? null, sw: document.querySelector("#setMeasure").checked,
            wsw: document.querySelector("#setWaiting").checked, box: document.querySelector("#setParticipant").value, log: document.querySelector('[data-slot="researchLog"]').textContent };
    });
    check("research: the export button is hidden while research mode is off", !(await exportShown(A)) && !(await exportShown(B)));
    await setInput(A, "research.measure", true);
    await sleep(600);
    let rb = await researchOf(B);
    check("research: the measure switch in A turns measuring on; B's switch follows", rb.measure === true && rb.sw === true && /timing/i.test(rb.log), J(rb));
    await setInput(A, "research.waiting", true);
    await sleep(600);
    rb = await researchOf(B);
    check("research: the waiting switch in A turns waiting on; B's switch follows", rb.waiting === true && rb.wsw === true, J(rb));
    await clearSent(A);
    await A.evaluate(() => { const el = document.querySelector("#setParticipant"); el.value = "P 07!"; el.dispatchEvent(new Event("input", { bubbles: true })); document.querySelector('[data-act="setParticipant"]').click(); });
    await sleep(400);
    const badCode = await A.evaluate(() => ({ err: document.querySelector("#participantErr").hidden ? "" : document.querySelector("#participantErr").textContent }));
    check("research: a participant code that breaks the pattern is refused before sending", badCode.err.length > 0 && !(await sentBy(A)).some((x) => x.verb === "research.set"), J(badCode));
    await A.evaluate(() => { const el = document.querySelector("#setParticipant"); el.value = "P08"; el.dispatchEvent(new Event("input", { bubbles: true })); document.querySelector('[data-act="setParticipant"]').click(); });
    await sleep(700);
    rb = await researchOf(B);
    const chipB = await B.evaluate(() => document.querySelector("#tbResearch").textContent);
    check("research: the participant box in A sets the code; B's box and header chip follow", rb.participant === "P08" && rb.box === "P08" && chipB === "Research · P08", J({ rb, chipB }));
    check("research: with research mode on, the export button shows in both tabs", (await exportShown(A)) && (await exportShown(B)));

    // One question while measuring, so the log has a line; then the export
    await toChat(A);
    await pick(A, [{ name: "photo.png", type: "image/png", bytes: PNG }]);
    await until(A, () => picked.length === 1 && picked[0].state === "done", 5000);
    await ask(A, "A question while measuring");
    await sleep(500);
    await idle(A);
    const exportChat = (await cv(A)).openId;
    await A.evaluate(() => { go("settings"); window.__saved = []; });
    await click(A, "exportAll");
    const exported = await until(A, () => window.__saved.length > 0, 15000);
    const zip = await A.evaluate(() => ({ saved: window.__saved[0] || null, note: document.querySelector("#exportNote").textContent, err: document.querySelector("#exportErr").textContent }));
    let parts = null;
    if (zip.saved) {
        const zpath = path.join(CTL, zip.saved.name.replace(/[^\w.-]/g, "_"));
        fs.writeFileSync(zpath, Buffer.from(zip.saved.b64, "base64"));
        // Read with Python's standard library: the names in the zip, chats.json, and whether chats.db opens
        parts = JSON.parse(execFileSync("python3", ["-I", "-c", `
import json, sqlite3, sys, tempfile, zipfile, os
z = zipfile.ZipFile(sys.argv[1])
names = z.namelist()
out = {"names": names, "manifest": json.loads(z.read("manifest.json")) if "manifest.json" in names else None}
out["chats_json"] = isinstance(json.loads(z.read("chats.json")), (dict, list)) if "chats.json" in names else False
try:
    d = tempfile.mkdtemp(); p = os.path.join(d, "chats.db")
    open(p, "wb").write(z.read("chats.db"))
    out["db_tables"] = sorted(r[0] for r in sqlite3.connect(p).execute("select name from sqlite_master where type='table'"))
except Exception as exc:
    out["db_error"] = str(exc)
print(json.dumps(out))`, zpath], { encoding: "utf8" }));
    }
    const nm = parts?.names || [];
    check("export: the zip downloads, named rsc-export-s<start count>-<YYYYMMDD-HHMM>.zip",
        exported && /^rsc-export-s\d+-\d{8}-\d{4}\.zip$/.test(zip.saved?.name || "") && /Saved/.test(zip.note), J({ exported, name: zip.saved?.name, note: zip.note, err: zip.err }));
    check("export: it has the five parts: manifest.json, timing/*.jsonl, chats.db (it opens), chats.json, files/<chat id>/<name>",
        nm.includes("manifest.json") && nm.some((n) => /^timing\/.+\.jsonl$/.test(n)) && (parts?.db_tables || []).includes("files") && parts?.chats_json === true &&
        nm.includes(`files/${exportChat}/photo.png`), J(parts));

    // Research mode off again: the export button goes
    await A.evaluate(() => send("research.set", { measure: false, waiting: false, participant: "" }));
    await sleep(600);
    check("research: with measuring and waiting off again, the export button is hidden in both tabs", !(await exportShown(A)) && !(await exportShown(B)));
    check("research: …and B's switches and box follow", J(await researchOf(B).then((r) => [r.sw, r.wsw, r.box])) === J([false, false, ""]));

    // The model failing: a clear message, and the composer free again
    await A.evaluate(() => go("chat"));
    for (const [mode, how] of [["404", "model_missing"], ["down", ""]]) {
        setOllama({ mode });
        const aisBefore = (await cv(A)).ais.length;
        await ask(A, `Question with Ollama ${mode}`);
        // Its own answer must have ended: idle() alone can be true before the question's turn has started
        await until(A, (n) => { const m = document.querySelectorAll("#chatMsgs .msg.ai"); return m.length > n && !!m[m.length - 1].dataset.status; }, 12000, aisBefore);
        await idle(A, 12000);
        ca = await cv(A);
        check(`chat: with Ollama ${mode === "404" ? "missing the model (404)" : "down"}: a clear message, and Send is free again`,
            lastAi(ca).status === "failed" && lastAi(ca).note.length > 10 && (!how || lastAi(ca).note === REASONS_TEXT[how]) && ca.button === "Send" && !ca.inputOff, J(lastAi(ca)));
    }
    setOllama({ mode: "stall" });
    await ask(A, "Question with Ollama stalled");
    await until(A, () => S.chat.state === "thinking", 5000);
    await sleep(1000);
    const dots = await A.evaluate(() => !!document.querySelector("#chatMsgs .dots"));
    await pressStop(A);
    const unstalled = await idle(A, 2000);
    ca = await cv(A);
    check("chat: with Ollama stalled, the answer waits with dots and Stop ends it at once; Send is free again", dots && unstalled && lastAi(ca).status === "stopped" && ca.button === "Send", J({ dots, unstalled, ai: lastAi(ca) }));

    // ---- Stop all (RV7/RV9): a flipper, the ring, the button light and an answer, stopped from B ----
    const robotParts = (p) => p.evaluate(async () => {
        const ps = (await send("peripherals.status"))?.result || {}, rs = (await send("ring.status"))?.result || {}, vol = (await send("audio.volume.get"))?.result || {};
        return { left: ps.flippers?.left?.speed, ring: rs.current_mode, params: rs.current_params, led: ps.button_led?.mode, volume: vol.volume, muted: vol.muted };
    });
    await ask(A, "Question for Stop all");
    const asking = await until(A, () => S.chat.state === "thinking", 5000);
    await A.evaluate(() => { userSet("flip.left", 40); userSet("ring.hex", "#ff8800"); userSet("led.mode", "pulse"); });
    await B.evaluate(() => go("console"));
    await sleep(1200);
    const running = await robotParts(B);
    await clearSent(B);
    await click(B, "stopAll");
    const ended = await Promise.all([A, B].map((p) => idle(p, 3000)));
    await until(B, () => !document.querySelector("#stopAll").hasAttribute("aria-busy"), 3000);
    await sleep(800);
    const stoppedParts = await robotParts(B);
    const sentStop = (await sentBy(B)).map((s) => s.verb);
    check("Stop all: everything was running first (flipper, ring, button light, answer)",
        asking && running.left !== 0 && running.ring === "solid" && running.led === "pulse", J(running));
    check("Stop all: B sends robot.stop_all, not flipper.stop_all", sentStop.includes("robot.stop_all") && !sentStop.includes("flipper.stop_all"), J(sentStop));
    check("Stop all: on the robot the flipper, ring and button light are stopped; volume and mute unchanged",
        stoppedParts.left === 0 && stoppedParts.ring === "off" && J(stoppedParts.params) === "{}" && stoppedParts.led === "off" && stoppedParts.volume === running.volume && stoppedParts.muted === running.muted, J({ running, stoppedParts }));
    const tabsAfter = await Promise.all([A, B, C].map((p) => p.evaluate(() => ({ left: S.flip.left, right: S.flip.right, ring: S.ring.mode, led: S.led.mode, chat: S.chat.state }))));
    check("Stop all: every tab shows the flippers stopped, the ring and button light off, and no answer running",
        tabsAfter.every((t) => t.left === 0 && t.right === 0 && t.ring === "off" && t.led === "off" && t.chat === "idle"), J(tabsAfter));
    ca = await cv(A);
    check("Stop all: the answer ends as stopped (\"Stopped.\") and Send is free again", ended.every(Boolean) && lastAi(ca).status === "stopped" && lastAi(ca).note === "Stopped." && ca.button === "Send", J({ ended, ai: lastAi(ca) }));
    check("Stop all: the button is back to \"Stop all\" once the robot confirms", (await B.evaluate(() => document.querySelector("#stopAll").textContent.trim())) === "Stop all");
    await B.evaluate(() => { S.robot.verbs.delete("robot.stop_all"); render(); });
    await clearSent(B);
    await click(B, "stopAll");
    await sleep(800);
    const sentOld = (await sentBy(B)).map((s) => s.verb);
    check("Stop all on a host without robot.stop_all sends flipper.stop_all, as before", sentOld.includes("flipper.stop_all") && !sentOld.includes("robot.stop_all"), J(sentOld));
    await B.evaluate(() => { S.robot.verbs.add("robot.stop_all"); render(); });
    setOllama({ mode: "normal" });

    // ---- Voice with the robot's own code (step 6): its fake microphone and the host's fake speech services ----
    const voiceIn = (p) => p.evaluate(voiceView);
    const bothUntil = (state, ms = 8000) => Promise.all([A, B].map((p) => until(p, (s) => S.chat.state === s, ms, state)));
    const bothIdle = (ms) => Promise.all([A, B].map((p) => idle(p, ms)));
    const spokenOf = (v) => v.users.filter((t) => t.startsWith("Spoken")).length;
    const pressTalk = (p) => clickSel(p, "#micBtn");
    let va, vb;
    await Promise.all([A, B].map(toChat));
    await A.evaluate(() => ACTIONS.newChat.run());
    check("voice: the talk button shows on a robot with chat.listen", (await voiceIn(A)).mic && (await voiceIn(B)).mic);

    // A starts from a blank chat, B ends it
    setVoice({ tts: { seconds: 1.5 } });
    setOllama({ mode: "slow", slow_delay: 0.1 });
    setMic("talk");
    await pressTalk(A);
    const listening = (await bothUntil("listening")).every(Boolean);
    await sleep(1600);
    va = await voiceIn(A); vb = await voiceIn(B);
    check("voice: A's click: both tabs show Listening with the talk button active", listening && [va, vb].every((v) => v.state === "Listening…" && v.micOn && !v.micOff && v.button === "Stop"), J({ va, vb }));
    // The sound test is refused while the robot listens (V9)
    await B.evaluate(() => { go("console"); selectPart("sound"); document.querySelector('[data-act="runTest"]').click(); });
    await until(B, () => !S.sound.running, 5000);
    const testBusy = await B.evaluate(() => { const t = document.querySelector('[data-slot="testResult"]').textContent; S.sound.error = ""; go("chat"); return t; });
    check("voice: the sound test is refused while the robot listens, in words", /listening or answering/.test(testBusy) && (await voiceIn(A)).state === "Listening…", testBusy);
    await pressTalk(B);
    const speaking = (await bothUntil("speaking", 15000)).every(Boolean);
    va = await voiceIn(A); vb = await voiceIn(B);
    check("voice: B's click ends it; the answer is then spoken, shown as Speaking with Stop in both", speaking && [va, vb].every((v) => v.state === "Speaking…" && v.button === "Stop" && !v.box), J({ va, vb }));
    await bothUntil("idle", 30000);
    await bothIdle(5000);
    ca = await cv(A); cb = await cv(B);
    check("voice: the fake's text shows once in both, marked Spoken, with the whole answer", [ca, cb].every((v) => v.users.length === 1 && v.users[0] === "Spoken" + SPOKEN && v.ais.length === 1 && lastAi(v).text === ANSWER && lastAi(v).status === "done"), J({ ca, cb }));
    va = await voiceIn(A);
    check("voice: …then the composer is free, with no line left", va.box && !va.boxOff && va.button === "Send" && va.note === "" && !va.micOff, J(va));
    check("voice: a spoken question from a blank chat made a new chat, the robot's current one, in both tabs", ca.openId && ca.openId === cb.openId && ca.activeId === ca.openId, J({ a: ca.openId, b: cb.openId }));
    const voiceChat = ca.openId;

    // Silence ends it too, in the open chat
    setMic("question");
    setVoice();
    setOllama({ mode: "normal" });
    await pressTalk(A);
    await bothUntil("listening");
    const bySilence = await until(A, () => S.chat.state === "transcribing" || S.chat.state === "thinking" || S.chat.state === "speaking", 8000);
    await bothUntil("idle", 20000);
    await bothIdle(5000);
    ca = await cv(A); cb = await cv(B);
    check("voice: going quiet ends the question by itself, and it goes into the open chat", bySilence && ca.openId === voiceChat && spokenOf(ca) === 2 && spokenOf(cb) === 2, J({ ca, cb }));
    await A.reload({ waitUntil: "load" });
    await reconnectTab(A);
    await toChat(A);
    await sleep(500);
    ca = await cv(A);
    check("voice: after a reload the questions are still marked Spoken", ca.openId === voiceChat && spokenOf(ca) === 2, J(ca));

    // Nothing heard, and a cancelled one
    setMic("quiet");
    const msgsBefore = (await cv(A)).users.length;
    await pressTalk(A);
    await bothUntil("listening");
    await sleep(900);
    await pressTalk(A);
    await bothUntil("idle", 5000);
    await sleep(300);
    va = await voiceIn(A); vb = await voiceIn(B);
    check("voice: nothing heard shows its line in both tabs and adds no message", [va, vb].every((v) => v.note === "The robot didn't hear anything." && v.button === "Send") && (await cv(A)).users.length === msgsBefore, J({ va, vb }));
    setMic("talk");
    await pressTalk(A);
    await bothUntil("listening");
    check("voice: the line goes when listening starts again", (await voiceIn(A)).note === "" && (await voiceIn(B)).note === "");
    await sleep(1200);
    await pressStop(B);
    const cancelledFast = (await bothUntil("idle", 3000)).every(Boolean);
    await sleep(300);
    va = await voiceIn(A);
    check("voice: Stop while listening cancels it: no question and no line", cancelledFast && va.note === "" && va.button === "Send" && (await cv(A)).users.length === msgsBefore, J(va));

    // The microphone muted: the talk button unmutes it and listens
    await A.evaluate(() => userSet("mic.on", false));
    const mutedFirst = await until(B, () => S.mic.on === false, 3000);
    await pressTalk(A);
    const listensMuted = (await bothUntil("listening")).every(Boolean);
    const unmuted = await Promise.all([A, B].map((p) => until(p, () => S.mic.on === true, 3000)));
    await B.evaluate(() => { go("console"); selectPart("mic"); });
    const micSwitch = await B.evaluate(() => document.querySelector('[data-k="mic.on"]').checked);
    await toChat(B);
    await pressStop(A);
    await bothUntil("idle", 3000);
    check("voice: with the mic muted, the talk button listens, and every tab shows the mic on, also afterwards", mutedFirst && listensMuted && unmuted.every(Boolean) && micSwitch && (await A.evaluate(() => S.mic.on)), J({ mutedFirst, listensMuted, unmuted, micSwitch }));

    // speak_typed: off by default; on, a typed answer is spoken and keeps the composer busy past chat.done
    await ask(A, "Typed, not spoken");
    await sleep(300);
    await bothIdle(8000);
    const spokeOff = await A.evaluate(() => LOG.filter((e) => e.text.startsWith("robot_speech.started")).length);
    await Promise.all([A, B].map((p) => p.evaluate(() => go("settings"))));
    const typedOff = await A.evaluate(() => !document.querySelector("#setSpeakTyped").checked && !document.querySelector("#setSpeakTyped").disabled);
    await setInput(A, "settings.speakTyped", true);
    const typedB = await until(B, () => document.querySelector("#setSpeakTyped").checked, 3000);
    check("voice: Speak answers to typed questions is off at first, and set in A it shows in B", typedOff && typedB && spokeOff === 0, J({ typedOff, typedB, spokeOff }));
    await Promise.all([A, B].map(toChat));
    setVoice({ tts: { seconds: 1.5 } });
    await ask(A, "Typed, spoken");
    const doneFirst = await until(A, () => S.chat.state === "speaking" && !S.chat.turn && S.chat.msgs[S.chat.msgs.length - 1]?.status === "done", 8000);
    va = await voiceIn(A); vb = await voiceIn(B);
    check("voice: a typed question spoken aloud: after chat.done the composer is still busy in both tabs", doneFirst && [va, vb].every((v) => v.state === "Speaking…" && v.button === "Stop" && v.boxOff && v.micOff), J({ va, vb }));
    // A tab that connects now shows the whole answer, with Stop
    const ctxG = await browser.createBrowserContext();
    const G = await open(ctxG, "G");
    await G.evaluate(() => go("chat"));
    const gSpeaking = await until(G, () => S.chat.known && S.chat.state === "speaking" && !S.chat.turn && document.querySelectorAll("#chatMsgs .msg.ai").length > 0, 2500);
    const vg = await voiceIn(G);
    check("voice: a tab that connects while the robot speaks shows the whole answer and Stop", gSpeaking && !vg.live && vg.button === "Stop" && lastAi(await cv(G)).text === ANSWER, J(vg));
    await G.close();
    await ctxG.close();
    await pressStop(B);
    const silenced = (await bothUntil("idle", 1500)).every(Boolean);
    await sleep(300);
    va = await voiceIn(A); vb = await voiceIn(B);
    ca = await cv(A);
    check("voice: Stop in B while the robot speaks ends it in both tabs, and the written answer stays", silenced && [va, vb].every((v) => v.button === "Send" && !v.boxOff && v.state === "") && lastAi(ca).text === ANSWER, J({ silenced, va, vb, ai: lastAi(ca) }));

    // Text to speech down: the answer is written, with a note
    setVoice({ tts: { mode: "down" } });
    await ask(A, "Typed, speech down");
    await until(A, () => /Not spoken/.test(document.querySelector("#chatMsgs").textContent), 10000);
    await bothIdle(10000);
    ca = await cv(A); cb = await cv(B);
    check("voice: with text to speech down the answer is whole, and its note says why in both tabs", [ca, cb].every((v) => lastAi(v).text === ANSWER && lastAi(v).status === "done" && lastAi(v).note === "Not spoken: the robot's speech isn't running."), J({ a: lastAi(ca), b: lastAi(cb) }));
    await A.evaluate(() => send("settings.set", { speak_typed: false }));

    // Speech to text down, then failing on a recording, then back
    setVoice({ stt: { mode: "down" } });
    const usersBefore = (await cv(A)).users.length;
    await pressTalk(A);
    const told = await until(A, () => document.querySelector("#chatErr").textContent === "Speech recognition isn't running on the robot.", 5000);
    va = await voiceIn(A);
    check("voice: with speech to text down the talk button gives the reason, and is free again", told && va.button === "Send" && !va.micOff && (await A.evaluate(() => S.chat.state)) === "idle", J(va));
    setVoice({ stt: { mode: "fail" } });
    setMic("question");
    await pressTalk(A);
    const failLine = await Promise.all([A, B].map((p) => until(p, () => document.querySelector("#chatNote").textContent === "Speech recognition isn't running on the robot.", 10000)));
    await bothUntil("idle", 3000);
    check("voice: speech to text failing on a recording shows the line in both tabs and adds no message", failLine.every(Boolean) && (await cv(A)).users.length === usersBefore, J(failLine));
    setVoice();
    await pressTalk(A);
    await until(A, (n) => document.querySelectorAll("#chatMsgs .msg.user").length > n, 12000, usersBefore);
    await bothUntil("idle", 15000);
    await bothIdle(5000);
    check("voice: …and once it is back, a spoken question works again", (await cv(A)).users.length === usersBefore + 1);

    // ---- Voice, with a simulated robot (step 6) ----
    // One tab's commands are answered here and its events are handed in, so this needs no speech services and reaches
    // what is hard to cause for real (a broken microphone or speaker).
    const ctxF = await browser.createBrowserContext();
    const F = await open(ctxF, "F");
    await F.evaluate(() => {
        go("chat");
        const real = { verbs: new Set(S.robot.verbs) };
        S.robot.verbs.delete("chat.listen");
        renderComposer();
        real.hiddenWithout = document.querySelector("#micBtn").hidden;
        S.robot.verbs.add("chat.listen").add("chat.listen.stop");
        // sim.status is what chat.status says; sim.get what chat.get says; sim.ack overrides one command's answer
        window.sim = { ...real, status: { available: true, state: "idle", active_id: null }, rows: [], streaming: null, ack: {} };
        window.__sent = [];
        send = function (verb, args = {}) {
            window.__sent.push({ verb, args });
            const r = sim.ack[verb] || (verb === "chat.status" ? { ok: true, result: sim.status } : verb === "chat.list" ? { ok: true, result: { chats: [] } }
                : verb === "chat.get" ? { ok: true, result: { id: args.id, messages: JSON.parse(JSON.stringify(sim.rows)), more: false, streaming: sim.streaming, pinned: null } }
                : { ok: true, result: { stopped: true } });
            return Promise.resolve(r);
        };
        S.chat.activeId = null;
        showChat(null);
    });
    const ev = (topic, d) => F.evaluate((t, d) => applyEvent(t, d), topic, d);
    const vv = () => F.evaluate(voiceView);
    const simSent = (verb) => F.evaluate((v) => window.__sent.filter((x) => x.verb === v).map((x) => x.args), verb);
    let f = await vv();
    check("voice: the talk button is hidden without chat.listen and shows with it", (await F.evaluate(() => sim.hiddenWithout)) && f.mic && !f.micOff && f.micTip === "Talk to the robot", J(f));
    await F.evaluate(() => { document.querySelector("#chatInput").value = "half typed"; });
    await clickSel(F, "#micBtn");
    const listenArgs = await simSent("chat.listen");
    await ev("robot.state", { state: "listening", turn_id: "t1" });
    await ev("chat.listening", { turn_id: "t1", conversation_id: null, by: "console" });
    f = await vv();
    check("voice: a click from a blank \"+\" sends chat.listen without a chat", J(listenArgs) === J([{}]), J(listenArgs));
    check("voice: listening shows in place of the message box, the talk button active, Stop free", f.state === "Listening…" && !f.box && f.micOn && !f.micOff && f.button === "Stop" && !f.buttonOff, J(f));
    await F.evaluate(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); go("console"); go("chat"); ACTIONS.newChat.run(); });
    f = await vv();
    check("voice: Escape, changing page and \"New chat\" don't cancel listening", f.state === "Listening…" && (await simSent("chat.stop")).length === 0 && (await simSent("chat.listen.stop")).length === 0, J(f));
    await clickSel(F, "#micBtn");
    await ev("robot.state", { state: "transcribing", turn_id: "t1" });
    f = await vv();
    check("voice: a second click sends chat.listen.stop with the turn", J(await simSent("chat.listen.stop")) === J([{ turn_id: "t1" }]), J(await simSent("chat.listen.stop")));
    check("voice: working out what was said shows, and the talk button is off", f.state === "Working out what you said…" && f.micOff && !f.micOn && f.button === "Stop", J(f));
    await ev("chat.listen.done", { turn_id: "t1", outcome: "heard" });
    await ev("chat.turn", { turn_id: "t1", conversation_id: "sim1", text: "What is rain?", source: "voice", new_chat: true, title: "What is rain?", files: [] });
    await ev("robot.state", { state: "thinking", turn_id: "t1" });
    await ev("chat.delta", { turn_id: "t1", index: 0, text: "Water. " });
    f = await vv();
    check("voice: the question shows once, marked Spoken, and the answer streams", f.msgs === 2 && f.user === "SpokenWhat is rain?" && f.live && f.ai === "Water." && f.state === "", J(f));
    await ev("robot_speech.started", { turn_id: "t1" });
    await ev("robot.state", { state: "speaking", turn_id: "t1" });
    await ev("chat.done", { turn_id: "t1", conversation_id: "sim1", outcome: "done", text: "Water. It falls.", truncated: false });
    f = await vv();
    check("voice: after chat.done the composer stays busy with Speaking and Stop", f.state === "Speaking…" && f.button === "Stop" && !f.live && f.ai === "Water. It falls.", J(f));
    await clickSel(F, "#chatSend");
    f = await vv();
    check("voice: Stop while speaking names the turn, and reads Stopping until idle", J(await simSent("chat.stop")) === J([{ turn_id: "t1" }]) && f.button === "Stopping" && f.buttonOff, J(f));
    await ev("robot_speech.done", { turn_id: "t1", outcome: "stopped" });
    await ev("robot.state", { state: "idle" });
    f = await vv();
    check("voice: idle frees the composer, with the text typed before still there and no note", f.box && !f.boxOff && f.typed === "half typed" && f.button === "Send" && f.note === "" && f.ai === "Water. It falls.", J(f));
    await F.evaluate(() => { window.__sent = []; });
    await clickSel(F, "#micBtn");
    check("voice: a click in an open chat sends that chat", J(await simSent("chat.listen")) === J([{ conversation_id: "sim1" }]), J(await simSent("chat.listen")));

    // Listening that gives no question
    const before1 = (await vv()).msgs;
    await ev("chat.listen.done", { turn_id: "t2", outcome: "nothing" });
    f = await vv();
    check("voice: nothing heard shows its line and adds no message", f.note === "The robot didn't hear anything." && !f.noteErr && f.msgs === before1, J(f));
    await ev("chat.listening", { turn_id: "t3", conversation_id: null, by: "button" });
    const gone1 = (await vv()).note;
    await ev("chat.listen.done", { turn_id: "t3", outcome: "cancelled" });
    const cancelled = (await vv()).note;
    await ev("chat.listen.done", { turn_id: "t4", outcome: "failed", reason: "capture_failed" });
    const noMic = await vv();
    await ev("chat.listen.done", { turn_id: "t5", outcome: "failed", reason: "stt_unavailable" });
    const noStt = await vv();
    check("voice: the line goes at the next listening; a cancelled one says nothing", gone1 === "" && cancelled === "", J({ gone1, cancelled }));
    check("voice: a failed listening says why", noMic.note === "The robot's microphone isn't working." && noMic.noteErr && noStt.note === "Speech recognition isn't running on the robot.", J({ noMic, noStt }));
    await F.evaluate(() => ACTIONS.newChat.run());
    check("voice: opening another chat removes the line", (await vv()).note === "");

    // Listening refused
    const refused = async (ack, status) => {
        await F.evaluate((ack, status) => { sim.ack["chat.listen"] = ack; Object.assign(sim.status, status); document.querySelector("#micBtn").click(); }, ack, status || {});
        await sleep(100);
        const r = await vv();
        await F.evaluate(() => { delete sim.ack["chat.listen"]; });
        return r;
    };
    const rStt = await refused({ ok: false, code: "PERIPHERAL_UNAVAILABLE", message: "x" }, { voice: { stt: { ready: false, error: "stt_unavailable" }, tts: { ready: true } } });
    const rDisk = await refused({ ok: false, code: "PERIPHERAL_UNAVAILABLE", message: "storage is full" }, { voice: { stt: { ready: true }, tts: { ready: true } } });
    const rBusy = await refused({ ok: false, code: "PERIPHERAL_BUSY", message: "The robot is answering" });
    check("voice: a refused chat.listen shows its reason: speech recognition down, another reason, busy",
        rStt.err === "Speech recognition isn't running on the robot." && rDisk.err === "Not listening: storage is full" && rBusy.err === "Not listening: the robot is answering." && !rBusy.micOff, J({ rStt, rDisk, rBusy }));

    // Attached files can't go with a spoken question
    await F.evaluate(() => { picked = [{ key: 99, name: "a.txt", size: 3, state: "done", id: "f1" }]; renderComposer(); });
    const withFile = await vv();
    await ev("robot.state", { state: "listening", turn_id: "t6" });
    const endable = await vv();
    await ev("robot.state", { state: "idle" });
    await F.evaluate(() => { picked = []; renderComposer(); });
    check("voice: with a file attached the talk button is off and says why, but can still end another console's listening",
        withFile.micOff && /typed question/.test(withFile.micTip) && !endable.micOff && !(await vv()).micOff, J({ withFile, endable }));

    // An answer that couldn't be spoken
    await ev("chat.turn", { turn_id: "t7", conversation_id: "sim7", text: "Hi", source: "console", files: [] });
    await ev("robot.state", { state: "thinking", turn_id: "t7" });
    await ev("robot_speech.done", { turn_id: "t7", outcome: "failed", reason: "tts_unavailable" });
    await ev("chat.done", { turn_id: "t7", conversation_id: "sim7", outcome: "done", text: "Hello.", truncated: false });
    await ev("robot.state", { state: "idle" });
    const silent = await vv();
    check("voice: an answer that wasn't spoken says why under its text", silent.ai === "Hello.Not spoken: the robot's speech isn't running.", J(silent));
    await ev("robot_speech.started", { turn_id: "t7" });
    await ev("robot_speech.done", { turn_id: "t7", outcome: "failed", reason: "playback_failed" });
    check("voice: …and one cut off part-way says so", (await vv()).ai === "Hello.The robot couldn't finish speaking this answer: the robot's speaker isn't working.");

    // A console that connects while the robot speaks an answer that is already whole
    await F.evaluate(() => {
        Object.assign(S.chat, chatState(), { activeId: undefined, openId: "sim8" });
        sim.status = { available: true, state: "speaking", turn_id: "t8", conversation_id: "sim8", active_id: "sim8" };
        sim.rows = [{ id: 1, turn_id: "t8", role: "user", text: "Why?", source: "voice", status: "done", files: [] }, { id: 2, turn_id: "t8", role: "assistant", text: "Because.", source: "voice", status: "done", files: [] }];
        return resyncChat();
    });
    f = await vv();
    const noLabel = await F.evaluate(() => !/Read aloud/.test(document.querySelector("#chatMsgs").textContent));
    check("voice: a console that connects during Speaking shows the whole answer, not one being written, and Stop", f.state === "Speaking…" && f.button === "Stop" && !f.live && f.ai === "Because." && noLabel, J({ f, noLabel }));
    await F.evaluate(() => { sim.status = { available: true, state: "listening", turn_id: "t9", conversation_id: "sim8", active_id: "sim8" }; return resyncChat(); });
    f = await vv();
    check("voice: …and during Listening no answer bubble appears", f.state === "Listening…" && !f.live && f.msgs === 2, J(f));
    await ev("robot.state", { state: "idle" });

    // The sound test refused as busy, in words
    await F.evaluate(() => { go("console"); selectPart("sound"); sim.ack["audio.selftest"] = { ok: false, code: "PERIPHERAL_BUSY", message: "The robot is answering" }; applyEvent("robot.state", { state: "speaking", turn_id: "t10" }); document.querySelector('[data-act="runTest"]').click(); });
    await sleep(100);
    const testText = await F.evaluate(() => document.querySelector('[data-slot="testResult"]').textContent);
    check("voice: the sound test refused as busy says so in words", /listening or answering/.test(testText) && !/PERIPHERAL/.test(testText), testText);
    await ev("robot.state", { state: "idle" });

    // The speak_typed switch
    await F.evaluate(() => { go("settings"); window.__sent = []; S.settings.hasSpeakTyped = false; render(); });
    const oldHost = await F.evaluate(() => document.querySelector("#setSpeakTyped").disabled);
    await F.evaluate(() => applySettings({ speak_typed: false }));
    const isOff = await F.evaluate(() => !document.querySelector("#setSpeakTyped").disabled && !document.querySelector("#setSpeakTyped").checked);
    await setInput(F, "settings.speakTyped", true);
    await sleep(200);
    const typedSent = await simSent("settings.set");
    await F.evaluate(() => { sim.ack["settings.set"] = { ok: false, code: "INTERNAL", message: "no" }; applySettings({ speak_typed: false }); });
    await setInput(F, "settings.speakTyped", true);
    await sleep(300);
    check("voice: the speak-typed switch is off at first, sends speak_typed, goes back if refused, and is disabled on an older host",
        oldHost && isOff && J(typedSent) === J([{ speak_typed: true }]) && !(await F.evaluate(() => document.querySelector("#setSpeakTyped").checked)), J({ oldHost, isOff, typedSent }));
    await F.close();
    await ctxF.close();

    // ---- The waiting routine (step 7) ----
    // What a tab shows: the line, the lock, the face and the ring
    const waitView = (p) => p.evaluate(() => {
        drawRobot();
        const leds = [...document.querySelectorAll("#consoleRoot .rb-px")];
        return { line: document.querySelector("#routineLine").textContent.trim(), routine: !!S.routine, mood: S.face.mood, look: document.querySelector("#rbEyes .rb-face")?.getAttribute("transform") || "",
            stopOff: document.querySelector("#stopAll").disabled, fills: new Set(leds.map((e) => e.style.fill)).size, ring: { mode: S.ring.mode, r: S.ring.r, g: S.ring.g, b: S.ring.b, level: S.ring.level } };
    });
    // Every control and button of the Robot page that is disabled, by part. Leaves the page on the part it was.
    const disabledIn = (p) => p.evaluate(() => {
        go("console");
        const was = S.ui.sel, out = new Set(), tips = new Set();
        for (const s of SECTIONS) {
            selectPart(s.id);
            for (const e of document.querySelectorAll("#consoleRoot [data-k], #consoleRoot [data-act], #resetBg [data-act], #stopAll")) if (e.disabled) out.add(e.dataset.k || e.dataset.act);
            for (const e of document.querySelectorAll("#consoleRoot [data-act]:disabled, #consoleRoot [data-field].is-off")) if (e.title) tips.add(e.title);
        }
        selectPart(was);
        return { off: [...out].sort(), tips: [...tips] };
    });
    // Everything the person set: the sliders and choices as drawn, and the face
    const mySettings = (p) => p.evaluate(() => {
        go("console");
        const was = S.ui.sel;
        selectPart("light");
        const val = (k) => document.querySelector(`input[type=range][data-k="${k}"]`).value;
        const ring = ["ring.r", "ring.g", "ring.b", "ring.level"].map(val).concat(document.querySelector('[data-k="ring.mode"]:checked')?.value ?? "none");
        selectPart("led");
        const led = document.querySelector('[data-k="led.mode"]:checked')?.value ?? "none";
        selectPart("face");
        const face = [...document.querySelectorAll("[data-mood][aria-pressed=true]")].map((b) => b.dataset.mood);
        selectPart(was);
        return { ring, led, face };
    });
    const waits = (p, on, ms = 8000) => until(p, (o) => !!S.routine === o, ms, on);
    const bothWait = (on, ms) => Promise.all([A, B].map((p) => waits(p, on, ms)));
    const LINE = "The robot is thinking. Its controls are locked until it answers. Stop all still works.";
    const CORNERS = [[-20, -14], [20, -14], [20, 14], [-20, 14]];
    const endIt = async () => { await A.evaluate(() => send("chat.stop", {}, { urgent: true })); await bothIdle(6000); };
    newLines();
    await A.evaluate(() => { userSet("mic.on", true); });
    inject("host_face:HAPPY");
    await Promise.all([A, B].map((p) => p.evaluate(() => { go("console"); selectPart("light"); })));
    // A dimmed colour, set in A: B shows the same light at its own sliders
    await A.evaluate(() => { Object.assign(S.ring, { r: 255, g: 0, b: 0, level: 40, mode: "pulse" }); sendRing(); S.led.mode = "breathe"; sendLed(); render(); });
    await sleep(900);
    const free = { A: await disabledIn(A), B: await disabledIn(B) };
    const mine = { A: await mySettings(A), B: await mySettings(B) };
    check("wait: (before) a dimmed red ring in A, the same red in B, HAPPY in both", J(mine.A.ring) === J(["255", "0", "0", "40", "pulse"]) && J(mine.B.ring) === J(["102", "0", "0", "100", "pulse"]) && J([mine.A.face, mine.B.face]) === J([["HAPPY"], ["HAPPY"]]), J(mine));

    // Waiting off
    setOllama({ mode: "stall" });
    await ask(A, "Question with waiting off");
    await until(B, () => S.chat.state === "thinking", 5000);
    await sleep(800);
    let wv = await Promise.all([A, B].map(waitView));
    let dis = [await disabledIn(A), await disabledIn(B)];
    check("wait: waiting off: no line, nothing locked, the face stays", wv.every((w) => !w.line && !w.routine && w.mood === "HAPPY") && J(dis[0].off) === J(free.A.off) && J(dis[1].off) === J(free.B.off), J({ wv, dis }));
    await endIt();

    // Waiting on: both tabs lock
    await A.evaluate(() => send("research.set", { waiting: true }));
    await B.evaluate(() => { ACTIONS.savePreset.run(); document.querySelector("#presetName").value = "Mid-wait"; });
    setWaiting({ first_s: [60, 60] });
    newLines();
    await A.bringToFront();
    await ask(A, "Question with waiting on");
    const begun = await bothWait(true);
    await until(A, () => S.face.mood === "THINKING", 3000);
    // The square, seen by what A draws: 20 times a second
    const seen = await A.evaluate(() => new Promise((done) => {
        const out = [], t0 = performance.now(), from = thinkingFrom;
        const tick = setInterval(() => {
            const m = /translate\(([-\d.]+) ([-\d.]+)\)/.exec(document.querySelector("#rbEyes .rb-face")?.getAttribute("transform") || "translate(0 0)");
            out.push([Math.round(performance.now() - from), +m[1] / LOOK_SCALE, +m[2] / LOOK_SCALE]);
            if (performance.now() - t0 > 6200) { clearInterval(tick); done(out); }
        }, 50);
    }));
    // At rest in a corner: in the last half second of each 1.2 s
    const corner = (i) => seen.filter(([t]) => t > i * 1200 + 700 && t < (i + 1) * 1200 - 50);
    const corners = [0, 1, 2, 3, 4].map((i) => corner(i).length > 2 && corner(i).every(([, x, y]) => Math.abs(x - CORNERS[i % 4][0]) < 1.5 && Math.abs(y - CORNERS[i % 4][1]) < 1.5));
    wv = await Promise.all([A, B].map(waitView));
    check("wait: THINKING: the drawn eyes go clockwise from top left, 1.2 s per corner, then round again", corners.every(Boolean), J({ corners, seen: seen.filter((_, i) => i % 6 === 0) }));
    const jump = seen.filter(([t]) => t > 1200 && t < 1800).map(([t, x]) => [t - 1200, x]);
    check("wait: …and each jump takes about 0.3 s, as the screen's spring does", jump.some(([t, x]) => t < 450 && x > 18) && jump.some(([t, x]) => t < 200 && x < 15), J(jump));
    check("wait: the eyes are the normal ones", await A.evaluate(() => JSON.stringify(EYES.THINKING) === JSON.stringify(EYES.NEUTRAL)));
    const screenLines = newLines();
    check("wait: the screen got show:THINKING; no mood was sent", screenLines.includes("show:THINKING") && !screenLines.some((l) => l.startsWith("mood")), J(screenLines));
    check("wait: there is no Thinking button, none is pressed, and a preset would leave the face out", await A.evaluate(() => { selectPart("face"); const n = document.querySelectorAll('[data-mood="THINKING"], [data-act="mood:THINKING"]').length, p = document.querySelectorAll("[data-mood][aria-pressed=true]").length; selectPart("light"); return n === 0 && p === 0 && !("face" in snapshot()); }));
    check("wait: both tabs show the line, as a status message", begun.every(Boolean) && wv.every((w) => w.line === LINE && w.routine) && await A.evaluate(() => document.querySelector("#routineLine").getAttribute("role") === "status"), J(wv));
    check("wait: both show the routine's soft blue pulse", wv.every((w) => J(w.ring) === J({ mode: "pulse", r: 0, g: 40, b: 120, level: 100 })), J(wv.map((w) => w.ring)));
    dis = [await disabledIn(A), await disabledIn(B)];
    const SWATCH = await A.evaluate(() => SWATCHES.map(([, r, g, b]) => `ringColour:${r},${g},${b}`));
    const MOOD = await A.evaluate(() => MOODS.map(([m]) => `mood:${m}`));
    const LOCKED = ["flip.left", "flip.right", "flip:left:-1", "flip:left:1", "flip:right:-1", "flip:right:1", "ui.speed", "ui.dz.left", "ui.dz.right", "cal.side", "calStart", "calReset",
        "ring.mode", "ring.r", "ring.g", "ring.b", "ring.level", "ring.hex", ...SWATCH, "reset:light", ...MOOD, "blink", "face.cycle", "reset:face", "led.mode", "reset:led", "presets", "resetAll", "resetAllGo"].sort();
    const newly = dis.map((d, i) => d.off.filter((x) => !(i ? free.B : free.A).off.includes(x)));
    check("wait: exactly the agreed controls are locked, in both tabs (not Stop, Stop all, the movement reset, sound, mic)", newly.every((n) => J(n) === J(LOCKED)), J(newly.map((n) => ({ extra: n.filter((x) => !LOCKED.includes(x)), missing: LOCKED.filter((x) => !n.includes(x)) }))));
    check("wait: the reason is their tooltip", dis.every((d) => d.tips.includes("The robot is thinking. Its controls are locked until it answers.")), J(dis.map((d) => d.tips)));
    check("wait: Settings and the chat's Stop stay free", await A.evaluate(() => { go("settings"); const s = ["#setSpeakTyped", "#setWaiting", "#setPrompt"].every((x) => !document.querySelector(x).disabled); go("chat"); const b = document.querySelector("#chatSend"); const ok = s && !b.disabled && b.textContent.trim() === "Stop"; go("console"); return ok; }));
    await shot(A, "waiting");
    const presetRefused = await B.evaluate(() => { const n = PRESETS.length; document.querySelector("#presetForm").requestSubmit(); const e = document.querySelector("#presetErr"); const r = PRESETS.length === n && !e.hidden && /locked/.test(e.textContent); document.querySelector("#presetBg").hidden = true; return r; });
    check("wait: a preset form opened before the wait can't save during it", presetRefused);

    // A custom command is answered as busy
    await A.evaluate(() => { selectPart("advanced"); document.querySelector("#c-custom-verb").value = "ring.mode"; document.querySelector("#c-custom-args").value = '{"mode": "solid", "params": {"r": 9, "g": 9, "b": 9}}'; document.querySelector('[data-act="customSend"]').click(); });
    await until(A, () => /PERIPHERAL_BUSY/.test(document.querySelector("#consoleRoot [data-slot=diag]")?.textContent || ""), 3000);
    const busyText = await A.evaluate(() => document.querySelector("#consoleRoot [data-slot=diag]").textContent);
    check("wait: a custom command for the ring shows the busy reply", /PERIPHERAL_BUSY/.test(busyText) && /The robot is answering/.test(busyText), busyText);
    // A command sent just before the lock arrives is refused, and its control goes back
    await A.evaluate(() => { selectPart("light"); userSet("flip.left", 40); userSet("ring.level", 90); S.led.mode = "off"; sendLed(); setMood("SAD"); S.cal.holding = true; S.cal.heldUs = 1500; S.cal.us = 1620; CONTROLS["cal.us"].apply(); });
    await sleep(1200);
    const backTo = await A.evaluate(() => { S.cal.holding = false; return { flip: S.flip.left, led: S.led.mode, mood: S.face.mood, ring: [S.ring.r, S.ring.g, S.ring.b, S.ring.level], us: S.cal.us }; });
    check("wait: controls whose command is refused as busy go back to what the robot has", J(backTo) === J({ flip: 0, led: "breathe", mood: "THINKING", ring: [0, 40, 120, 100], us: 1500 }), J(backTo));

    // Tabs that connect mid-wait: one as usual, one that asks for less animation, one that sees an older host
    const ctxL = await browser.createBrowserContext(), ctxR = await browser.createBrowserContext(), ctxO = await browser.createBrowserContext();
    const late = await open(ctxL, "late");
    const lateV = await waitView(late), lateD = await disabledIn(late);
    check("wait: a tab that connects mid-wait is locked too and shows the line", lateV.line === LINE && LOCKED.every((x) => lateD.off.includes(x)) && lateV.mood === "THINKING" && !lateV.stopOff, J({ lateV, missing: LOCKED.filter((x) => !lateD.off.includes(x)) }));
    const calm = await open(ctxR, "calm", (p) => p.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]));
    await calm.bringToFront();
    const still = [];
    for (let i = 0; i < 9; i++) { still.push((await waitView(calm)).look); await sleep(350); }
    const topLeft = await calm.evaluate(() => `translate(${(-20 * LOOK_SCALE).toFixed(2)} ${(-14 * LOOK_SCALE).toFixed(2)})`);
    check("wait: with less animation asked for, the eyes stand still in the top left corner (S7-21)", still.every((x) => x === topLeft), J({ still, topLeft }));
    const old = await open(ctxO, "old host", (p) => p.evaluateOnNewDocument(() => { window.__oldHost = "step6"; }));
    const oldV = await waitView(old), oldD = await disabledIn(old);
    check("wait: with a host without routine.status nothing is asked, locked or shown", !oldV.line && !oldV.routine && !LOCKED.some((x) => x !== "calSave" && oldD.off.includes(x)) && !(await sentBy(old)).some((x) => x.verb === "routine.status"), J({ oldV, off: oldD.off }));
    await old.close();
    await ctxO.close();

    // Stop all frees every tab
    await B.bringToFront();
    await clickSel(B, "#stopAll");
    const freed = (await bothWait(false, 4000)).every(Boolean) && await waits(late, false, 4000);
    await bothIdle(5000);
    await sleep(800);
    wv = await Promise.all([A, B, late].map(waitView));
    dis = [await disabledIn(A), await disabledIn(B)];
    check("wait: Stop all in B frees every tab: no line, nothing locked, the answer stopped", freed && wv.every((w) => !w.line && !w.routine) && J(dis[0].off) === J(free.A.off) && J(dis[1].off) === J(free.B.off), J({ freed, wv, dis }));
    check("wait: …the ring is off, the face is back, and the ring sliders are the person's own again",
        wv.every((w) => w.ring.mode === "off" && w.mood === "HAPPY") && J((await mySettings(A)).ring.slice(0, 4)) === J(mine.A.ring.slice(0, 4)) && J((await mySettings(B)).ring.slice(0, 4)) === J(mine.B.ring.slice(0, 4)), J({ wv, a: await mySettings(A), b: await mySettings(B) }));

    // A whole wait that ends with an answer: rainbow, EXCITED, then everything as before
    await A.evaluate(() => { Object.assign(S.ring, { r: 255, g: 0, b: 0, level: 40, mode: "pulse" }); sendRing(); S.led.mode = "breathe"; sendLed(); render(); });
    await sleep(800);
    const lateMine = await mySettings(late);
    setOllama({ mode: "normal", first_delay: 9 });
    setWaiting({ first_s: [1, 1], gap_s: [4, 4], rainbow_s: 3, excited_s: 1.5, actions: ["rainbow", "excited", "wave", "flippers"] });
    await A.bringToFront();
    newLines();
    await ask(A, "Question with an answer");
    await bothWait(true);
    const rainbowOn = await Promise.all([A, B, late, calm].map((p) => until(p, () => S.ring.mode === "rainbow", 5000)));
    await sleep(150);
    const ledsOf = (p) => p.evaluate(() => { drawRobot(); return [...document.querySelectorAll("#consoleRoot .rb-px")].map((e) => e.style.fill).join("|"); });
    const rA = [await ledsOf(A)], rC = [await ledsOf(calm)];
    await sleep(400);
    rA.push(await ledsOf(A)); rC.push(await ledsOf(calm));
    wv = await Promise.all([A, calm].map(waitView));
    check("wait: the rainbow shows every LED in its own colour, turning; with less animation it stands still",
        rainbowOn.every(Boolean) && wv.every((w) => w.fills === 16) && rA[0] !== rA[1] && rC[0] === rC[1], J({ rainbowOn, fills: wv.map((w) => w.fills), moved: rA[0] !== rA[1], calmMoved: rC[0] !== rC[1] }));
    check("wait: no Pattern is selected during the rainbow", await A.evaluate(() => { selectPart("light"); return document.querySelectorAll('[data-k="ring.mode"]:checked').length === 0; }));
    await shot(A, "waiting-rainbow");
    const excited = await until(A, () => S.face.mood === "EXCITED", 6000);
    await sleep(700);
    const centred = (await waitView(A)).look;
    const thinkAgain = await until(A, () => S.face.mood === "THINKING", 4000);
    await sleep(800);
    const again = await A.evaluate(() => [look.x, look.y].map(Math.round));
    check("wait: during EXCITED the eyes stand where they were before; after it the square starts top left again (S7-20)", excited && centred === "" && thinkAgain && J(again) === J([-20, -14]), J({ excited, centred, thinkAgain, again }));
    const answered = await bothWait(false, 15000);
    await bothIdle(8000);
    await sleep(900);
    const afterWait = { A: await mySettings(A), B: await mySettings(B), late: await mySettings(late) };
    check("wait: after the answer, both tabs have the same light, sliders and face as before, a dimmed colour too", answered.every(Boolean) && J(afterWait.A) === J(mine.A) && J(afterWait.B) === J(mine.B), J({ mine, afterWait }));
    check("wait: …and so has the tab that connected mid-wait", J(afterWait.late) === J(lateMine), J({ lateMine, late: afterWait.late }));
    const centre = await waitView(A);
    check("wait: …and the drawn eyes are back in the middle, nothing is locked and the line is gone", centre.look === "" && !centre.line && J((await disabledIn(A)).off) === J(free.A.off), J(centre));
    lines = newLines();
    // THINKING is sent again only after EXCITED: the rainbow doesn't change the face (S7-50)
    check("wait: the screen got show:THINKING once at the start, nothing after the rainbow, EXCITED, THINKING, then show:off, and no mood", J(lines.filter((l) => /^(show|mood)/.test(l))) === J(["show:THINKING", "show:EXCITED", "show:THINKING", "show:off"]), J(lines));
    await calm.close();
    await ctxR.close();

    // Missing the end of a routine (the host drops events for a slow client) doesn't leave a tab locked
    await late.evaluate(() => { S.routine = { runId: "gone", locks: new Set(["ring.mode"]) }; render(); C.evSeq -= 1; return send("ring.mode", { mode: "solid", params: { r: 7, g: 8, b: 9 } }); });
    check("wait: a tab that missed routine.done finds out at the next event", await waits(late, false, 3000));
    await A.evaluate(() => { Object.assign(S.ring, { r: 255, g: 0, b: 0, level: 40, mode: "pulse" }); return sendRing(); });

    // A cycling screen: no "Cycling" label for the whole wait (S7-49)
    inject("host_cycle:on");
    await sleep(700);
    const labels = async () => (await Promise.all([A, B, late].map((p) => p.evaluate(view)))).map((x) => [x.label, x.face.cycle, x.face.mood]);
    const cycBefore = await labels();
    setOllama({ mode: "stall" });
    setWaiting({ first_s: [2, 2], gap_s: [60, 60], excited_s: 1.5, actions: ["excited"] });
    await ask(A, "Question while cycling");
    await bothWait(true);
    await until(A, () => S.face.mood === "THINKING", 3000);
    await sleep(300);
    const cycThinking = await labels();
    await until(A, () => S.face.mood === "EXCITED", 5000);
    await sleep(300);
    const cycExcited = await labels();
    const ctxN = await browser.createBrowserContext();
    const during = await open(ctxN, "during");
    const cycDuring = await during.evaluate(view);
    await ctxN.close();
    await endIt();
    await bothWait(false);
    await sleep(700);
    const cycAfter = await labels();
    const all3 = (ls, want) => ls.every((l) => J(l) === J(want));
    check("wait: with cycling on, no tab says \"Cycling\" during THINKING or EXCITED; the cycle setting stays on (S7-49)",
        all3(cycBefore, ["Cycling", true, "HAPPY"]) && all3(cycThinking, ["", true, "THINKING"]) && all3(cycExcited, ["", true, "EXCITED"]) && cycDuring.label === "" && cycDuring.face.cycle === true, J({ cycBefore, cycThinking, cycExcited, during: [cycDuring.label, cycDuring.face] }));
    check("wait: …and \"Cycling\" is back in every tab when the routine ends", all3(cycAfter, ["Cycling", true, "HAPPY"]), J(cycAfter));
    inject("host_cycle:off");
    await sleep(500);

    // ---- Closing a tab (S7-48) ----
    const speeds = () => B.evaluate(() => send("peripherals.status").then((a) => ({ left: a.result.flippers.left.speed, right: a.result.flippers.right.speed })));
    await clearSent(B);
    await late.evaluate(() => userSet("flip.left", 60));
    await B.evaluate(() => userSet("flip.right", 60));
    await sleep(400);
    const turning = await speeds();
    const lateSent = await sentBy(late);
    await late.evaluate(() => { window.__sent = []; });
    await late.goto("about:blank");
    await sleep(700);
    const afterClose = await speeds();
    check("closing a tab stops the flipper it started, and leaves the other tab's turning", turning.left > 0 && turning.right > 0 && afterClose.left === 0 && afterClose.right === turning.right, J({ turning, afterClose, lateSent: lateSent.slice(-2) }));
    await late.goto(CONSOLE_URL, { waitUntil: "load" });
    await reconnectTab(late);
    await late.evaluate(() => userSet("flip.left", 60));
    await sleep(400);
    await clearSent(late);
    await late.evaluate(() => disconnect());
    await sleep(800);
    const afterLeave = await speeds();
    const leaveSent = (await sentBy(late)).map((x) => x.verb);
    check("Disconnect does the same, and sends no stop", afterLeave.left === 0 && afterLeave.right === turning.right && leaveSent.length === 0, J({ afterLeave, leaveSent }));
    await B.evaluate(() => stopMotion());
    await sleep(300);
    // Watching tabs closed mid-wait: the routine's flipper actions go on
    setOllama({ mode: "stall" });
    setWaiting({ first_s: [4, 4], gap_s: [2.5, 2.5], actions: ["wave", "flippers"] });
    await reconnectTab(late);
    const gone = await open(ctxL, "gone");
    await ask(A, "Question with tabs closed");
    await bothWait(true);
    await gone.goto("about:blank");
    await late.evaluate(() => disconnect());
    const movedBy = () => B.evaluate(() => LOG.filter((e) => /^flipper\.(left|right)\.state/.test(e.text)).length);
    const movedBefore = await movedBy();
    const waved = await until(B, (n) => LOG.filter((e) => /^flipper\.right\.state/.test(e.text)).length > 0 && LOG.filter((e) => /^flipper\.(left|right)\.state/.test(e.text)).length >= n + 5, 9000, movedBefore);
    await until(B, () => S.flip.left === 0 && S.flip.right === 0, 4000);
    check("wait: closing or disconnecting a watching tab mid-wait leaves the routine's flipper actions on", waved, J({ movedBefore, after: await movedBy() }));
    await endIt();
    await gone.close();
    // An older host: the stop is sent as before
    const oldest = await open(ctxL, "oldest host", (p) => p.evaluateOnNewDocument(() => { window.__oldHost = "step1"; }));
    await clearSent(oldest);
    await oldest.evaluate(() => disconnect());
    await sleep(300);
    const oldSent = (await sentBy(oldest)).map((x) => x.verb);
    check("a host without robot.stop_all still gets the stop when a tab leaves", J(oldSent) === J(["flipper.stop_all", "servo.hold.stop"]), J(oldSent));
    await oldest.close();
    await late.close();
    await ctxL.close();
    await A.evaluate(() => send("research.set", { waiting: false }));
    setOllama({ mode: "normal", first_delay: 0 });
    await sleep(300);
    newLines();

    // ---- The welcome (step 8) ----
    // What a tab shows of it: the window, the bar, the page, the lock, the composer and the chats
    const wel = (p) => p.evaluate(() => {
        drawRobot();
        const shown = (s) => { const e = document.querySelector(s); return !!e && !e.hidden && getComputedStyle(e).display !== "none"; };
        const text = (s) => (shown(s) ? document.querySelector(s).textContent.trim() : "");
        const row = (id) => document.querySelector(`[data-act="openChat:${id}"]`);
        const others = S.chat.list.filter((x) => x.id !== S.chat.openId).map((x) => row(x.id)).filter(Boolean);
        return { window: shown("#welcomeBg"), err: text("#welcomeErr"), bar: shown("#welcomeBar") ? document.querySelector("#welcomeText").textContent : "", marks: document.querySelectorAll("#welcomeMarks .on").length + "/" + document.querySelectorAll("#welcomeMarks i").length,
            skip: shown("#welcomeBar") && shown("#welcomeBarSkip"), page: S.view, sel: S.ui.sel, step: S.routine?.step ?? null, name: S.routine?.name ?? null, line: document.querySelector("#routineLine").textContent.trim(),
            state: S.chat.state, voice: text("#voiceState"), box: !document.querySelector("#chatInput").hidden, send: document.querySelector("#chatSend").textContent.trim(), sendOff: document.querySelector("#chatSend").disabled, micOff: document.querySelector("#micBtn").disabled,
            title: document.querySelector("#chatTitle").textContent, openId: S.chat.openId, activeId: S.chat.activeId, ais: [...document.querySelectorAll("#chatMsgs .msg.ai")].map((e) => e.textContent.trim()),
            newOff: [...document.querySelectorAll('[data-act="newChat"]')].every((b) => b.disabled), newTip: document.querySelector('[data-act="newChat"]').title, othersOff: others.length ? others.every((b) => b.disabled) : null, othersOn: others.every((b) => !b.disabled),
            yellow: !!document.querySelector("#consoleRoot .part.is-smile"), onboarding: S.settings.onboarding, chatErr: text("#chatErr"), label: document.querySelector("#rbEyes text")?.textContent || "", mood: S.face.mood };
    });
    const bothWel = () => Promise.all([A, B].map(wel));
    const atStep = (p, n, ms = 20000) => until(p, (n) => S.routine?.name === "onboarding" && S.routine.step === n, ms, n);
    const bothStep = async (n, ms) => (await Promise.all([A, B].map((p) => atStep(p, n, ms)))).every(Boolean);
    const welOver = async (ps = [A, B], ms = 15000) => (await Promise.all(ps.map((p) => until(p, () => !S.routine && S.chat.state === "idle", ms)))).every(Boolean);
    const offer = (on = true) => B.evaluate((on) => send("settings.set", { onboarding: on }), on);
    // Connects tab p again, as a person would, and waits for the whole first read
    const freshly = async (p) => { await p.evaluate(() => { if (C.connected) disconnect(); }); await until(p, () => S.view === "connect", 4000); await reconnectTab(p, true); await sleep(400); };
    const isWindow = (p, on = true, ms = 4000) => until(p, (on) => !document.querySelector("#welcomeBg").hidden === on, ms, on);
    const startBy = async (p) => { await offer(); await sleep(200); await freshly(p); await isWindow(p); await clickSel(p, "#welcomeStart"); return atStep(p, 1, 5000); };
    const cleared = (ls) => ls.every((w) => !w.bar && !w.skip && !w.line && w.name === null && !w.yellow && !w.newOff && w.othersOn);
    const LINES = ["Hi, I am RSC, your Robot Study Companion.", "I can answer questions, explain topics and read text files you give me. I am a machine, which means I can be slow or wrong.",
        "I work without the internet. Our chats are saved automatically for next time.", "If you think I'm wrong, just tell me, and I'll try again.", "This is my light.", "And these are my flippers.",
        "Ask me anything. Type it, or press my button and speak.", "Now try to make me smile. Choose a happy face for my screen.", "You are all ready. Happy studying!"];
    const WLOCK = "The robot is welcoming a new user. Its controls are locked until the welcome ends.", WSMILE = "Choose a happy face. The other controls are locked until the welcome ends.";
    const QUICK = { first_question_s: 180, smile_s: 120, read_s: 0.5, read_char_s: 0, ring_colour_s: 0.5 };
    setVoice({ tts: { seconds: 0.5 } });
    setOllama({ mode: "normal", first_delay: 0 });
    setWelcome(QUICK);
    await A.evaluate(() => send("research.set", { waiting: true }));
    inject("host_face:NEUTRAL");
    // An older chat, so there is another one to grey out
    await Promise.all([A, B].map((p) => p.evaluate(() => { showChat(null); })));
    await ask(A, "A question from before the welcome");
    await until(A, () => answering(), 4000);
    await bothIdle(10000);
    const oldChat = (await wel(A)).openId;
    await Promise.all([A, B].map((p) => p.evaluate(() => go("console"))));

    // The window
    await offer();
    await sleep(500);
    let [wa, wb] = await bothWel();
    check("welcome: turning the Settings switch on shows no window in open consoles (S8-10)", !wa.window && !wb.window && wa.onboarding && wb.onboarding, J([wa.window, wb.window]));
    check("welcome: the Settings switch says what it does", (await A.evaluate(() => document.querySelector('label[for="setOnboarding"]').textContent.trim())) === "Offer the welcome at the next connection");
    await freshly(A);
    await freshly(B);
    [wa, wb] = await bothWel();
    const words = await A.evaluate(() => [document.querySelector("#welcomeH").textContent, document.querySelector("#welcomeBg p.dim").textContent, ...[...document.querySelectorAll("#welcomeBg .row button")].map((b) => b.textContent)]);
    check("welcome: the window opens at the next connection, with its words, and Start has the focus", wa.window && wb.window && J(words) === J(["Welcome to your Robot Study Companion", "The robot can show you around. It will take a few minutes.", "Start", "Skip"]), J({ words, w: [wa.window, wb.window] }));
    await A.bringToFront();
    await shot(A, "welcome-window");
    await clearSent(A); await clearSent(B);
    await A.evaluate(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
    await B.evaluate(() => document.querySelector("#welcomeBg").click());
    await sleep(400);
    [wa, wb] = await bothWel();
    check("welcome: Escape and a click outside only close the window; nothing is sent (S8-51)", !wa.window && !wb.window && wa.onboarding && wb.onboarding && ![...await sentBy(A), ...await sentBy(B)].some((s) => /^routine\./.test(s.verb)), J([wa.window, wb.window]));
    await freshly(A); await freshly(B);
    check("welcome: …and it comes back at the next connection", await isWindow(A) && await isWindow(B));
    await clearSent(A);
    await A.evaluate(() => document.querySelector('#welcomeBg .icon-btn').click());
    const xGone = await isWindow(A, false) && await isWindow(B, false);
    [wa, wb] = await bothWel();
    check("welcome: the x skips: the robot counts as onboarded, and B's window goes too (S8-51)", xGone && !wa.onboarding && !wb.onboarding && J(await sentBy(A)).includes("routine.skip"), J({ xGone, wa: wa.onboarding }));
    await freshly(A);
    check("welcome: no window once the robot is onboarded", !(await wel(A)).window);
    await offer();
    await sleep(200);
    await freshly(A);
    await isWindow(A);
    await A.evaluate(() => document.querySelector('#welcomeBg .row [data-act="welcomeSkip"]').click());
    check("welcome: Skip in the window does the same", await isWindow(A, false) && await until(B, () => !S.settings.onboarding, 3000));

    // The robot refuses Start: it is answering
    await offer();
    await sleep(200);
    setOllama({ mode: "stall" });
    await ask(B, "Busy while the window is open");
    await until(B, () => S.chat.state === "thinking", 4000);
    await freshly(A);
    await isWindow(A);
    await clickSel(A, "#welcomeStart");
    const startRefused = await until(A, () => !document.querySelector("#welcomeErr").hidden, 4000);
    wa = await wel(A);
    check("welcome: a refused Start leaves the window open with the robot's reason in red (S8-50)", startRefused && wa.window && wa.err === "The robot is answering." && wa.page === "console" && await A.evaluate(() => !document.querySelector("#welcomeStart").disabled), J(wa));
    await A.bringToFront();
    await shot(A, "welcome-refused");
    await B.evaluate(() => send("chat.stop", {}, { urgent: true }));
    await bothIdle(6000);
    await A.evaluate(() => disconnect());
    check("welcome: …and a closed connection closes the window", await isWindow(A, false));

    // ---- From start to finish, in two tabs ----
    setOllama({ mode: "normal", first_delay: 1 });
    await freshly(A); await freshly(B);
    await Promise.all([isWindow(A), isWindow(B)]);
    await B.evaluate((id) => { showChat(id); }, oldChat);
    await clickSel(A, "#welcomeStart");
    const s1 = await bothStep(1, 5000);
    await until(A, () => S.view === "chat" && document.querySelectorAll("#chatMsgs .msg.ai").length >= 1, 3000);
    [wa, wb] = await bothWel();
    check("welcome: Start: both windows go; A is on the Welcome chat, B stays on its page", s1 && !wa.window && !wb.window && wa.page === "chat" && wa.title === "Welcome" && wb.page === "console", J({ s1, wa, wb }));
    check("welcome: both have the bar; only A has Skip", wa.bar === "Welcome: step 1 of 5" && wb.bar === wa.bar && wa.marks === "1/5" && wa.skip && !wb.skip, J([wa.bar, wa.marks, wa.skip, wb.bar, wb.skip]));
    check("welcome: \"Welcoming a new user\" is in place of the message box in both; Send stays, disabled, and there is no Stop", [wa, wb].every((w) => w.state === "welcome" && w.voice === "Welcoming a new user" && !w.box && w.send === "Send" && w.sendOff && w.micOff), J([wa, wb]));
    check("welcome: the greeting is in the chat before anything else", wa.ais[0] === LINES[0], J(wa.ais));
    check("welcome: A's other chats and New chat are greyed with the reason; B's are free (S8-45, S8-56)", wa.newOff && wa.newTip === "The robot is welcoming a new user." && wa.othersOff === true && !wb.newOff && wb.othersOn, J([wa.newOff, wa.newTip, wa.othersOff, wb.newOff]));
    check("welcome: B has the lock's line, without \"Stop all still works\"", wb.line === WLOCK && !wb.yellow, wb.line);
    const welLocked = await disabledIn(B);
    check("welcome: …and its controls are locked with the same reason; Stop all is free", LOCKED.every((x) => welLocked.off.includes(x)) && welLocked.tips.includes(WLOCK) && !welLocked.off.includes("stopAll"), J({ missing: LOCKED.filter((x) => !welLocked.off.includes(x)), tips: welLocked.tips }));
    await A.bringToFront();
    await shot(A, "welcome-step1");
    // The sound test, and a participant code, refused
    const busyTest = await A.evaluate(() => { S.sound.error = ""; ACTIONS.runTest.run(); return new Promise((r) => setTimeout(() => r([S.chat.state, S.sound.error]), 400)); });
    check("welcome: a refused sound test has its own words (S8-56)", busyTest[0] === "welcome" && busyTest[1] === "The test can't run while the robot is welcoming a new user. Try again when it's done.", J(busyTest));
    await B.evaluate(() => { go("settings"); userSet("research.draft", "P77"); render(); document.querySelector('[data-act="setParticipant"]').click(); });
    await until(B, () => !document.querySelector("#participantErr").hidden, 3000);
    const code = await B.evaluate(() => ({ err: document.querySelector("#participantErr").textContent, box: document.querySelector("#setParticipant").value, off: document.querySelector('[data-act="setParticipant"]').disabled }));
    check("welcome: a participant code is refused after Set; the code stays and Set still works (S8-57)", J(code) === J({ err: "Wait until the welcome has ended.", box: "P77", off: false }), J(code));
    check("welcome: no bar on Settings (S8-35)", (await wel(B)).bar === "" && await B.evaluate(() => S.routine?.name === "onboarding"));
    await B.evaluate(() => { userSet("research.draft", ""); document.querySelector("#participantErr").hidden = true; go("console"); });

    // A tab opened mid-welcome
    const ctxW = await browser.createBrowserContext();
    const W = await open(ctxW, "mid-welcome", null, true);
    await bothStep(3, 30000);
    await until(A, () => S.chat.state === "idle", 10000);
    await W.evaluate(() => go("chat"));
    await sleep(400);
    let ww = await wel(W);
    check("welcome: a tab opened mid-welcome: no window, the bar without Skip, the Welcome chat with every line so far", !ww.window && ww.bar === "Welcome: step 3 of 5" && !ww.skip && ww.title === "Welcome" && J(ww.ais) === J(LINES.slice(0, 7)), J(ww));
    wa = await wel(A);
    check("welcome: in step 3 A shows the seven lines, and the message box is free", J(wa.ais) === J(LINES.slice(0, 7)) && wa.page === "chat" && wa.box && !wa.sendOff && !wa.micOff && wa.voice === "" && wa.newOff && wa.othersOff === true, J(wa));
    await A.bringToFront();
    await shot(A, "welcome-step3");
    // A question in another chat: refused, with the robot's own words
    await W.evaluate((id) => { showChat(id); }, oldChat);
    await sleep(300);
    await ask(W, "In the wrong chat");
    await until(W, () => !document.querySelector("#chatErr").hidden, 3000);
    const own = await W.evaluate((id) => send("chat.send", { text: "x", conversation_id: id }), oldChat);
    ww = await wel(W);
    const typedStays = await W.evaluate(() => document.querySelector("#chatInput").value);
    check("welcome: a question in another chat is refused with the robot's own reason, and the text stays", own.code === "PERIPHERAL_BUSY" && own.message && ww.chatErr === own.message + "." && typedStays === "In the wrong chat", J({ own, err: ww.chatErr, typedStays }));
    await clickSel(W, "#micBtn");
    await until(W, () => !document.querySelector("#chatErr").hidden && !S.chat.asking, 3000);
    check("welcome: so is talking there", (await wel(W)).chatErr === own.message + ".", J((await wel(W)).chatErr));
    await W.evaluate(() => { document.querySelector("#chatInput").value = ""; });
    // The question; cycling is on, so step 4's SAD shows over a cycling screen
    inject("host_cycle:on");
    await ask(A, "What is photosynthesis?");
    await until(A, () => S.chat.state === "thinking", 4000);
    wa = await wel(A);
    check("welcome: while its question is answered A has Stop, and the other chats stay greyed; no waiting routine", wa.send === "Stop" && !wa.sendOff && wa.newOff && wa.othersOff === true && wa.name === "onboarding", J(wa));
    const s4 = await bothStep(4, 20000);
    await until(A, () => S.view === "console", 3000);
    await until(A, () => S.face.mood === "SAD", 3000);
    await Promise.all([A, B].map((p) => p.evaluate(() => { drawRobot(); })));
    [wa, wb] = await bothWel();
    check("welcome: step 4: A goes to the Console page with the Face controls open and the yellow outline; B stays, without it (S8-53, S8-54)", s4 && wa.page === "console" && wa.sel === "face" && wa.yellow && !wb.yellow && wb.page === "console", J({ s4, wa, wb }));
    check("welcome: both say to choose a happy face", wa.line === WSMILE && wb.line === WSMILE && wa.bar === "Welcome: step 4 of 5", J([wa.line, wb.line]));
    check("welcome: the drawing doesn't say \"Cycling\" over the welcome's SAD (S8-55)", wa.mood === "SAD" && wa.label === "" && wb.label === "" && await A.evaluate(() => S.face.cycle === true), J([wa.mood, wa.label, wb.label]));
    const welFree = await disabledIn(A);
    const FACE_FREE = [...MOOD, "face.cycle", "reset:face"];
    check("welcome: the faces, cycling and the face reset are free; Blink and the rest stay locked", !FACE_FREE.some((x) => welFree.off.includes(x)) && LOCKED.filter((x) => !FACE_FREE.includes(x)).every((x) => welFree.off.includes(x)) && welFree.tips.includes(WSMILE), J(welFree));
    await A.evaluate(() => go("chat"));
    wa = await wel(A);
    check("welcome: in step 4 the chat still says \"Welcoming a new user\" in place of the message box", wa.voice === "Welcoming a new user" && !wa.box && wa.sendOff, J(wa));
    await A.evaluate(() => { go("console"); });
    await A.bringToFront();
    await shot(A, "welcome-step4");
    await until(A, (t) => S.chat.msgs.some((m) => m.text === t), 5000, LINES[7]);
    await click(A, "mood:SAD");
    await sleep(700);
    check("welcome: another face isn't a smile", (await wel(A)).step === 4);
    await click(A, "mood:HAPPY");
    const s5 = await bothStep(5, 5000);
    await until(A, () => S.view === "chat", 3000);
    [wa, wb] = await bothWel();
    check("welcome: HAPPY: step 5, A is back on the Welcome chat, B stays on its page (S8-33)", s5 && wa.page === "chat" && wa.title === "Welcome" && wb.page === "console" && wa.marks === "5/5", J({ s5, wa, wb }));
    const over = await welOver([A, B, W]);
    await sleep(600);
    [wa, wb] = await bothWel();
    check("welcome: the end: no bar, nothing locked or greyed, not offered again", over && cleared([wa, wb]) && !wa.onboarding && !wb.onboarding && wa.box && !wa.sendOff, J([wa, wb]));
    check("welcome: …A stays on the Welcome chat, the robot's current one, with all nine lines and the answer; the face stays HAPPY", wa.title === "Welcome" && wa.openId === wa.activeId && J(wa.ais) === J([...LINES.slice(0, 7), ANSWER, ...LINES.slice(7)]) && wb.mood === "HAPPY", J({ ais: wa.ais, mood: wb.mood }));
    const asked = ollamaRequests().pop().messages.map((m) => m.content).join("\n");
    check("welcome: the model was sent none of the lines", !LINES.some((l) => asked.includes(l)), asked.slice(0, 300));
    await ask(A, "And after it?");
    await until(A, () => answering(), 4000);
    await bothIdle(12000);
    check("welcome: the next question goes on in the Welcome chat (S8-06)", (await wel(A)).openId === wa.openId && (await cv(A)).users.length === 2, J((await cv(A)).users));
    await freshly(W);
    check("welcome: …and no window for the next connection", !(await wel(W)).window);
    await A.evaluate(() => send("research.set", { waiting: false }));

    // ---- Skip mid-way, and what ends it ----
    inject("host_cycle:off");
    setWelcome(QUICK);
    await startBy(A);
    await atStep(A, 2, 8000);
    const others = await B.evaluate(() => send("routine.skip"));
    check("welcome: another console can't skip it", others.code === "PERIPHERAL_BUSY" && (await wel(A)).name === "onboarding", J(others));
    await clickSel(A, "#welcomeBarSkip");
    const skipped = await welOver();
    await sleep(400);
    [wa, wb] = await bothWel();
    check("welcome: Skip in the bar ends it in both tabs, and it isn't offered again", skipped && cleared([wa, wb]) && !wa.onboarding, J({ skipped, wa, wb }));
    check("welcome: …A stays on the Welcome chat", wa.page === "chat" && wa.title === "Welcome", J(wa));

    // Close the starting tab, reload it, close a watching one, Stop all
    await startBy(W);
    await atStep(W, 2, 8000);
    await A.evaluate(() => disconnect());
    await sleep(1200);
    check("welcome: closing a watching tab changes nothing", (await wel(W)).name === "onboarding" && (await wel(B)).name === "onboarding");
    await W.goto("about:blank");
    const closed = await welOver([B], 5000);
    check("welcome: closing the tab that started it ends it, and it stays offered", closed && (await wel(B)).onboarding && !(await wel(B)).window, J(await wel(B)));
    await W.goto(CONSOLE_URL, { waitUntil: "load" });
    await reconnectTab(W, true);
    check("welcome: …the next connection gets the window", await isWindow(W));
    await reconnectTab(A);
    await clickSel(W, "#welcomeStart");
    await atStep(W, 2, 8000);
    await W.reload({ waitUntil: "load" });
    const reloaded = await welOver([A, B], 5000);
    await reconnectTab(W, true);
    check("welcome: reloading the tab that started it ends it too, and the window is back there", reloaded && await isWindow(W) && (await wel(W)).page === "console", J({ reloaded }));
    // A Wi-Fi drop: the starter reconnects by itself, as someone new, with the window
    await clickSel(W, "#welcomeStart");
    await atStep(W, 1, 5000);
    await W.evaluate(() => C.ws.close());
    const dropped = await until(W, () => C.reconnecting, 3000), comeBack = await until(W, () => C.connected && S.settings.known && S.chat.known, 8000);
    check("welcome: a lost connection ends it, and the window is back after the automatic reconnect (S8-51)", dropped && comeBack && await isWindow(W) && await welOver([A, B, W], 4000) && !(await wel(W)).skip, J(await wel(W)));
    // …also when the robot notices the drop only after the reconnect
    const lateOffer = await W.evaluate(() => {
        closeWelcome();
        S.startedRun = { runId: "r1", chatId: "c1" };
        setRoutine({ run_id: "r1", routine: "onboarding", locks: [], step: 2, of: 5 });
        onDisconnect[0]();
        S.startedRun = null;
        const during = document.querySelector("#welcomeBg").hidden && !isStarter();
        routineDone();
        return during && !document.querySelector("#welcomeBg").hidden;
    });
    check("welcome: …also when the robot notices the drop only after it", lateOffer);
    const stoppedBy = await W.evaluate(() => {
        closeWelcome();
        setRoutine({ run_id: "r2", routine: "onboarding", locks: [], step: 2, of: 5 });
        routineDone();
        return document.querySelector("#welcomeBg").hidden;
    });
    check("welcome: …but a watching tab gets no window when someone else's welcome is cancelled", stoppedBy);

    await freshly(A);
    await isWindow(A);
    await clickSel(A, "#welcomeStart");
    await atStep(A, 2, 8000);
    await B.evaluate(() => document.querySelector("#stopAll").click());
    const allStopped = await welOver([A, B], 6000);
    await sleep(400);
    [wa, wb] = await bothWel();
    check("welcome: Stop all in B ends it in both; it stays offered, without a window now", allStopped && cleared([wa, wb]) && wa.onboarding && !wa.window && !wb.window, J([wa, wb]));

    // Skip while the first question is answered stops the answer too; talking in step 3
    await freshly(A);
    await isWindow(A);
    setOllama({ mode: "stall" });
    setMic("question");
    await clickSel(A, "#welcomeStart");
    await atStep(A, 3, 30000);
    await until(A, () => S.chat.state === "idle", 8000);
    await clickSel(A, "#micBtn");
    const heard = await until(A, (t) => S.chat.state === "thinking" && S.chat.msgs.some((m) => m.role === "user" && m.text === t), 10000, SPOKEN);
    check("welcome: step 3's question can be spoken from A, into the Welcome chat", heard && (await wel(A)).title === "Welcome", J(await wel(A)));
    await clickSel(A, "#welcomeBarSkip");
    const skipAnswer = await welOver([A, B], 8000);
    await sleep(400);
    ca = await cv(A);
    check("welcome: Skip stops that answer too (S8-29)", skipAnswer && lastAi(ca).status === "stopped" && !(await wel(A)).onboarding, J(lastAi(ca)));
    setMic("quiet");

    // Both time limits: no question, no smile. A goes back to the chat for step 5 (A62)
    setOllama({ mode: "normal", first_delay: 0 });
    setWelcome({ ...QUICK, first_question_s: 2, smile_s: 2 });
    await startBy(A);
    const t4 = await atStep(A, 4, 30000);
    await until(A, () => S.view === "console", 2000);
    const at4 = await wel(A), t5 = await atStep(A, 5, 12000);
    await until(A, () => S.view === "chat", 3000);
    wa = await wel(A);
    const limits = await welOver();
    check("welcome: with no question and no smile it goes on by itself; A goes to the Console page and back to the chat", t4 && at4.page === "console" && at4.yellow && t5 && wa.page === "chat" && wa.title === "Welcome" && limits && !(await wel(A)).onboarding, J({ t4, at4: at4.page, t5, wa: wa.page, limits }));

    // Deleting the Welcome chat while it runs
    setWelcome(QUICK);
    await startBy(A);
    await atStep(A, 2, 8000);
    await B.evaluate(() => send("chat.delete", { id: S.chat.activeId }));
    const deleted = await welOver([A, B], 6000);
    await sleep(400);
    wa = await wel(A);
    check("welcome: deleting its chat ends it; A shows a blank chat and can ask again", deleted && cleared([wa]) && wa.openId === null && wa.box && wa.onboarding, J(wa));

    // On a phone: the bar, its Skip and the window fit
    await A.setViewport({ width: 360, height: 700 });
    await freshly(A);
    await isWindow(A);
    const fits = (p) => p.evaluate(() => document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll("#welcomeBg .modal, #welcomeBar, #welcomeBarSkip, #welcomeText")].filter((e) => e.offsetWidth).every((e) => { const r = e.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth + 0.5; }));
    const fitWindow = await fits(A);
    await clickSel(A, "#welcomeStart");
    await atStep(A, 1, 5000);
    await sleep(300);
    await A.bringToFront();
    await shot(A, "welcome-phone");
    check("welcome: on a phone the window, the bar and Skip fit, the bar's text on one line", fitWindow && await fits(A) && await A.evaluate(() => document.querySelector("#welcomeText").getBoundingClientRect().height < 26) && (await wel(A)).skip);
    await clickSel(A, "#welcomeBarSkip");
    await welOver();
    await A.setViewport({ width: 1280, height: 860 });

    // A host without the welcome
    await offer();
    const ctxX = await browser.createBrowserContext();
    const X = await open(ctxX, "step 7 host", (p) => p.evaluateOnNewDocument(() => { window.__oldHost = "step7"; }), true);
    await sleep(500);
    const wx = await wel(X);
    check("welcome: a host without routine.run shows no window, with the switch on", !wx.window && wx.onboarding && !wx.bar, J(wx));
    await ctxX.close();
    await offer(false);
    await ctxW.close();
    setVoice();
    await sleep(300);
    await Promise.all([A, B].map((p) => p.evaluate(() => { document.querySelector("#welcomeBg").hidden = true; })));
    newLines();

    // The host restarts: the console reconnects by itself within 30 s, or goes to the Connect page
    await Promise.all([A, B].map(toChat));
    const before = await cv(A);
    await restartHost(2500);
    const bar = await until(A, () => !document.querySelector("#reconnectBar").hidden, 3000);
    const back = await Promise.all([A, B].map((p) => until(p, () => C.connected && S.chat.known && document.querySelector("#reconnectBar").hidden, 20000)));
    ca = await cv(A);
    check("reconnect: a host restarted within 30 s shows \"Reconnecting…\", then comes back on its own", bar && back.every(Boolean) && (await A.evaluate(() => S.view)) === "chat", J({ bar, back }));
    check("reconnect: …showing the same chat", ca.openId === before.openId && ca.users.length === before.users.length, J({ before: before.openId, after: ca.openId }));
    const down = restartHost(40000);
    await sleep(25000);
    const trying = await Promise.all([A, B].map((p) => p.evaluate(() => C.reconnecting && S.view === "chat")));
    const gaveUp = await Promise.all([A, B].map((p) => until(p, () => S.view === "connect", 12000)));
    const note = await A.evaluate(() => document.querySelector("#connectNote").textContent);
    check("reconnect: a host stopped for longer: still trying at 25 s, then the Connect page", trying.every(Boolean) && gaveUp.every(Boolean) && /Lost the connection/.test(note), J({ trying, gaveUp, note }));
    await down;
    await sleep(2500);
    await Promise.all([A, B].map((p) => reconnectTab(p)));
    newLines();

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
