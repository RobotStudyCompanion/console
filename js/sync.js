// RSC Console · Reading the robot after connecting, and following its events.
"use strict";

// ---- Reading the robot's state after connecting ----
async function syncFromRobot() {
    const st = await send("status");
    if (st?.ok) {
        S.robot.version = st.result?.version || "";
        S.robot.verbs = new Set(st.result?.verbs || []);
        S.robot.startupCount = st.result?.startup_count ?? null;
    }
    // Before the ring: a routine's light isn't the user's own colour
    await readRoutine();
    const ps = await send("peripherals.status");
    if (ps?.ok && ps.result) applyPeripherals(ps.result);
    if (supports("ring.status")) {
        const rs = await send("ring.status");
        if (rs?.ok && rs.result) applyRingStatus(rs.result);
    }
    S.robot.status = true;
    if (!S.robot.simulated && supports("system.power_status")) {
        const pw = await send("system.power_status");
        S.robot.powerAllowed = !!(pw?.ok && pw.result?.allowed);
        S.robot.powerReason = pw?.result?.reason || "";
        S.robot.powerFix = pw?.result?.fix || "";
    }
    if (supports("audio.volume.get")) {
        const v = await send("audio.volume.get");
        if (v?.ok && v.result) applyVolume(v.result);
    }
    if (supports("audio.mixer.get")) await readMixer();
    if (supports("audio.devices")) {
        const d = await send("audio.devices");
        if (d?.ok) S.sound.device = deviceName(d.result);
    }
    if (supports("settings.get")) {
        const g = await send("settings.get");
        if (g?.ok && g.result) { applySettings(g.result); offerWelcome(); }
    }
    if (supports("research.status")) {
        const r = await send("research.status");
        if (r?.ok && r.result) applyResearch(r.result);
    }
    renderRobotInfo();
    refreshPanel();
    await resyncChat();
}
function applyPeripherals(p) {
    S.robot.backend = p.backend || "";
    S.robot.simulated = p.backend === "fake";
    for (const id of ["left", "right"]) {
        const f = p.flippers?.[id];
        if (f && typeof f.speed === "number") S.flip[id] = fromRobot(id, f.speed);
        const c = p.servo_calibration?.[id];
        if (c && typeof c.null_us === "number") S.cal.stored[id] = c.null_us;
    }
    S.ring.mode = p.ring?.current_mode || "off";
    S.led.mode = p.button_led?.mode || "off";
    if (p.audio?.capture && !p.audio.capture.error) applyCapture(p.audio.capture);
    if (p.cyd?.state) applyScreen(p.cyd.state);
    const missing = [];
    if (!(p.ring && p.ring.available)) missing.push("light ring");
    if (!(p.cyd && p.cyd.available)) missing.push("screen");
    if (!(p.state && p.state.available)) missing.push("saved settings");
    S.robot.missing = missing;
}
// The ring's colour from params as they were sent to ring.mode: r, g, b or rgb (rgb wins, as on the robot).
// null when they hold no whole colour, e.g. {} while the ring is off.
function ringColourOf(p) {
    if (!p || typeof p !== "object") return null;
    const c = Array.isArray(p.rgb) && p.rgb.length === 3 ? p.rgb : [p.r, p.g, p.b];
    return c.every((x) => typeof x === "number" && Number.isFinite(x)) ? c.map((x) => clamp(Math.round(x), 0, 255)) : null;
}
// A colour the robot has that this console didn't send: shown as it is, at full brightness. The user's own colour
// coming back after a routine is shown with the user's own brightness.
function showRingColour(p) {
    const c = ringColourOf(p);
    if (!c) return;
    const makes = (look) => Object.values(ringParams(look)).every((v, i) => v === c[i]);
    if (!makes(S.ring)) Object.assign(S.ring, makes(S.ringOwn) ? S.ringOwn : { r: c[0], g: c[1], b: c[2], level: 100 });
    if (!S.routine) S.ringOwn = ringLook(S.ring);
}
// ring.status after connecting (RB1/RC4): the colour too, so a console that connects later shows the robot's
// colour, not its own default. current_mode is null after ring.off and "off" after ring.mode off; an older host
// has no current_params, and then only the mode is known.
function applyRingStatus(r) {
    if ("current_mode" in r) S.ring.mode = r.current_mode || "off";
    showRingColour(r.current_params);
}
// The screen's face as the host knows it (its cyd.state event): the screen reports it, or an older screen gets what
// was last sent to it. null means not known.
function applyScreen(d) {
    // The square starts now, not at every cyd.state that still says THINKING
    if (d.mood === "THINKING" && S.face.mood !== "THINKING") thinkingFrom = performance.now();
    robotSet("face.mood", typeof d.mood === "string" ? d.mood : null);
    robotSet("face.cycle", typeof d.cycle === "boolean" ? d.cycle : null);
    robotSet("face.reports", d.reports === true);
}
function applyCapture(c) {
    if (typeof c.stream_rate === "number") S.mic.rate = c.stream_rate;
    if (c.channel_mode) S.mic.channel = c.channel_mode;
    if ("hpf_mode" in c) S.mic.hpfOn = c.hpf_mode !== "off" && !!c.hpf_hz;
}
function applyVolume(r) {
    if (typeof r.volume === "number") S.sound.volume = r.volume;
    if (typeof r.muted === "boolean") S.sound.muted = r.muted;
}
async function readMixer() {
    const r = await send("audio.mixer.get");
    if (!r?.ok || !r.result) return;
    const c = r.result.controls || r.result;
    S.mic.missing = new Set();
    for (const [key, name] of Object.entries(MIXER)) {
        const n = parseInt(c[name], 10);
        if (Number.isFinite(n)) S.mic[key] = n;
        else S.mic.missing.add(key);
    }
}
function deviceName(r) {
    if (!r) return "";
    const first = (v) => Array.isArray(v) ? v[0] : v;
    const d = first(r.playback) || first(r.output) || first(r.devices);
    if (!d) return "";
    return typeof d === "string" ? d : d.name || d.description || JSON.stringify(d);
}
function renderRobotInfo() {
    const r = S.robot;
    $("#tbName").textContent = r.host ? `${r.host}:${r.port}` : "";
    $("#setHost").textContent = r.host || "—";
    $("#setPort").textContent = String(r.port || "—");
    $("#setVersion").textContent = r.version ? `rsc-host ${r.version}` : "unknown";
    $("#setBackend").textContent = !r.backend ? "unknown" : r.simulated ? "Simulated (rsc-host's fake backend)" : "Real robot";
    renderResearch();
    const stop = $("#stopAll");
    stop._tip = stop.title = hasStopAll() ? "Stop everything that moves, lights, plays, records or answers" : "Stop the flippers";
    const chip = $("#tbReady");
    if (!r.status) { chip.className = "chip"; chip.textContent = "connecting"; chip.title = ""; }
    else if (r.simulated) { chip.className = "chip sim"; chip.textContent = "simulated"; chip.title = "rsc-host's fake backend: every command is answered, but no hardware moves"; }
    else if (r.missing.length) { chip.className = "chip warn"; chip.textContent = `no ${r.missing.join(", ")}`; chip.title = `Not available on this robot: ${r.missing.join(", ")}`; }
    else { chip.className = "chip ok"; chip.textContent = "ready"; chip.title = "Light ring, screen and saved settings all available"; }
}

// The robot's settings (settings.get, settings.changed). The prompt box follows the robot unless it holds
// changes not saved yet. An empty system_prompt means the robot uses its default.
function applySettings(d) {
    const st = S.settings, shown = st.prompt || st.defaultPrompt, edited = st.known && st.draft !== shown;
    if (typeof d.default_system_prompt === "string") st.defaultPrompt = d.default_system_prompt;
    if (typeof d.system_prompt === "string") st.prompt = d.system_prompt;
    if (typeof d.onboarding === "boolean") st.onboarding = d.onboarding;
    if (typeof d.speak_typed === "boolean") { st.speakTyped = d.speak_typed; st.hasSpeakTyped = true; }
    if (!edited) st.draft = st.prompt || st.defaultPrompt;
    st.known = true;
    // Started and finished, or skipped, in another console
    if (!st.onboarding) closeWelcome();
    render();
}
// Research mode (research.status, research.changed) and its label in the top bar (L6, S3-52)
// The participant box (Settings, js/research.js) follows the robot unless it holds a code not set yet.
function applyResearch(d) {
    const r = S.research, edited = r.known && r.draft.trim() !== r.participant;
    if (typeof d.measure === "boolean") r.measure = d.measure;
    if (typeof d.waiting === "boolean") r.waiting = d.waiting;
    if ("participant" in d) r.participant = d.participant || "";
    if (typeof d.log_ok === "boolean") r.logOk = d.log_ok;
    r.logError = d.log_error || "";
    if ("log_file" in d) r.logFile = d.log_file || null;
    if ("free_mb" in d) r.freeMb = typeof d.free_mb === "number" ? d.free_mb : null;
    if (!edited) r.draft = r.participant;
    r.known = true;
    renderResearch();
    render();
}
function renderResearch() {
    const r = S.research, chip = $("#tbResearch");
    chip.hidden = !(r.known && (r.measure || r.waiting));
    const stopped = r.measure && !r.logOk;
    chip.className = "chip research" + (stopped ? " err" : "");
    chip.textContent = `Research · ${stopped ? "log stopped" : r.participant || "no participant"}`;
    chip.title = stopped ? `Research mode is on, but the robot can't write its log${r.logError ? `: ${r.logError}` : ""}`
        : `Research mode: ${[r.measure && "measuring", r.waiting && "waiting feedback on"].filter(Boolean).join(", ")}`;
    renderExport();
}

// ---- Events from the robot ----
// Controls follow the robot, but not while you are dragging them yourself
const touched = {};
const fresh = (k) => performance.now() - (touched[k] || 0) < 700;
const flipEvent = (id) => (d) => {
    const k = "flip." + id;
    if (!fresh(k) && typeof d.speed === "number") robotSet(k, fromRobot(id, d.speed));
};
function volumeEvent(d) {
    if (!fresh("sound.volume") && typeof d.volume === "number") S.sound.volume = d.volume;
    if (typeof d.muted === "boolean") S.sound.muted = d.muted;
    render();
}
const powerEvent = (action) => (d) => {
    if (d.pending) C.expectClose = powerNote(action);
    else if (d.scheduled === false) C.expectClose = "";
    // It was scheduled, then the robot's system refused: the robot stays up and wakes its screen
    if (d.failed) {
        log("err", `the robot didn't ${action === "reboot" ? "restart" : "shut down"} after all${d.reason ? `: ${d.reason}` : ""}`);
        revealLog();
    }
};
const ON_EVENT = {
    "flipper.left.state": flipEvent("left"),
    "flipper.right.state": flipEvent("right"),
    "ring.mode": (d) => {
        S.ring.mode = d.mode || "off";
        // A colour someone else set, or the routine's
        if (S.routine || !fresh("ring")) showRingColour(d.params);
        render();
    },
    "button_led.state": (d) => robotSet("led.mode", d.mode || "off"),
    "audio.volume": volumeEvent,
    "audio.mute": volumeEvent,
    "audio.mic_mute": (d) => { if (typeof d.mic_muted === "boolean") robotSet("mic.on", !d.mic_muted); },
    "cyd.state": applyScreen,
    "system.reboot": powerEvent("reboot"),
    "system.poweroff": powerEvent("poweroff"),
    "settings.changed": applySettings,
    "research.changed": applyResearch,
    "routine.started": (d) => routineStarted(d),
    "routine.step": (d) => routineStep(d),
    "routine.done": () => routineDone(),
    // The chat's events (js/chat.js)
    "chat.turn": (d) => chatTurn(d),
    "chat.delta": (d) => chatDelta(d),
    "chat.done": (d) => chatDone(d),
    "chat.said": (d) => chatSaid(d),
    "chat.updated": (d) => chatUpdated(d),
    "chat.active": (d) => setActive(d.conversation_id ?? null),
    "chat.file.deleted": (d) => fileDeleted(d),
    "robot.state": (d) => robotStateEvent(d),
    "chat.listening": () => chatListening(),
    "chat.listen.done": (d) => chatListenDone(d),
    "robot_speech.started": (d) => { S.chat.speechOf = d.turn_id; },
    "robot_speech.done": (d) => robotSpeechDone(d),
};
const applyEvent = (topic, d) => ON_EVENT[topic]?.(d);
