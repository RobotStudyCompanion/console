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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const J = JSON.stringify;

// ---- The fake screen ----
const written = () => fs.readFileSync(path.join(CTL, "written"), "utf8").split("\n").filter(Boolean);
const inject = (...lines) => fs.appendFileSync(path.join(CTL, "inject"), lines.join("\n") + "\n");
const setPower = (mode) => fs.writeFileSync(path.join(CTL, "power"), mode);
// The fake Ollama (../host/tests/fake_ollama.py) reads this on every request
const setOllama = (settings) => fs.writeFileSync(path.join(CTL, "ollama.json"), JSON.stringify(settings));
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
const lastAi = (v) => v.ais[v.ais.length - 1] || {};
// What the console says for a failed answer, by reason (REASONS in js/chat.js)
const REASONS_TEXT = { model_missing: "The robot's language model isn't installed." };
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
    const cv = (p) => p.evaluate(chatView);
    const ask = (p, text) => p.evaluate((t) => { document.querySelector("#chatInput").value = t; document.querySelector("#composer").requestSubmit(); }, text);
    const pressStop = (p) => p.evaluate(() => document.querySelector("#composer").requestSubmit());
    const until = (p, fn, ms = 15000, ...args) => p.waitForFunction(fn, { timeout: ms, polling: 50 }, ...args).then(() => true, () => false);
    const idle = (p, ms) => until(p, () => S.chat.state === "idle" && !S.chat.turn, ms);
    const liveText = (p) => p.evaluate(() => document.querySelector("#chatMsgs [data-live]")?.innerText.trim() || "");
    // Connects a tab that is on the Connect page, as a person would
    // (tried again until the host answers, after a restart). Polled on a timer: a tab in the background gets no
    // animation frames, which waitForFunction uses by default.
    async function reconnectTab(p) {
        for (let i = 0; i < 15; i++) {
            await p.evaluate((port) => { S.robot.status = false; cfHost.value = "127.0.0.1"; cfPort.value = port; cfToken.value = "dev"; cfSubmit.click(); }, ROBOT_PORT);
            if (await until(p, () => C.connected && S.robot.status === true && S.chat.known, 2000)) return;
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


    // ---- Chat (step 3) ----
    const toChat = (p) => p.evaluate(() => go("chat"));
    await Promise.all([A, B].map(toChat));
    await sleep(300);
    let ca = await cv(A), cb = await cv(B);
    check("chat: a robot without chats opens a blank new chat in every tab", ca.openId === null && cb.openId === null && ca.title === "New chat" && ca.empty !== "", J({ ca, cb }));
    check("chat: the mic and attach buttons are hidden", await A.evaluate(() => document.querySelector("#micBtn").hidden && document.querySelector('[data-act="attach"]').hidden));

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

    // Deleting
    await A.evaluate((id) => ACTIONS.deleteChat.run(id), chat1);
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
    cb = await cv(B);
    check("research: a new participant clears the robot's chat; B shows a blank chat", hadChat && cb.activeId === null && cb.openId === null, J(cb));
    await A.evaluate(() => send("research.set", { measure: false, participant: "" }));
    await sleep(500);
    check("research: the label goes when measuring is off", await B.evaluate(() => document.querySelector("#tbResearch").hidden));

    // The model failing: a clear message, and the composer free again
    await A.evaluate(() => go("chat"));
    for (const [mode, how] of [["404", "model_missing"], ["down", ""]]) {
        setOllama({ mode });
        await ask(A, `Question with Ollama ${mode}`);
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
    setOllama({ mode: "normal" });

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
    await Promise.all([A, B].map(reconnectTab));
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
