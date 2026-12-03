// RSC Console · What each control sends to the robot (CONTROLS); autosave, resets and presets.
"use strict";

// ---- Commands ----
const ringParams = ({ r, g, b, level } = S.ring) => {
    const k = level / 100;
    return { r: Math.round(r * k), g: Math.round(g * k), b: Math.round(b * k) };
};
function sendRing() {
    const own = ringLook(S.ring);
    return send("ring.mode", S.ring.mode === "off" ? { mode: "off" } : { mode: S.ring.mode, params: Object.assign(ringParams(), { period_ms: 1500 }) })
        .then((ack) => { if (ack?.ok) S.ringOwn = own; return ack; });
}
// Changing the colour while the ring is off turns it on, so you see the colour you picked
function sendRingColour() {
    if (S.ring.mode === "off") S.ring.mode = "solid";
    sendRing();
}
const sendLed = () => send("button_led", S.led.mode in LED_PERIOD ? { mode: S.led.mode, params: { period_ms: LED_PERIOD[S.led.mode] } } : { mode: S.led.mode });
function sendFlip(id) {
    touched["flip." + id] = performance.now();
    return send("flipper." + id, { speed: toRobot(id, S.flip[id]) });
}
// Shown at once; the host's cyd.state then confirms it, or corrects it
function setMood(m) {
    // A new mood doesn't stop the screen cycling, and an older screen can't say whether it is (cycling is its
    // default, saved on the screen). Turn it off every time, or the mood would last only until the next switch.
    send("cyd.mood_cycle", { value: "off" });
    S.face.cycle = false;
    S.face.mood = m;
    return send("cyd.mood", { value: m });
}
const sendTune = () => send("audio.capture.tune", Object.assign({ stream_rate: S.mic.rate, channel_mode: S.mic.channel }, S.mic.hpfOn ? { hpf_hz: 80 } : { hpf_mode: "off" }));
const setMixer = (key) => (S.mic.missing.has(key) ? null : send("audio.mixer.set", { name: MIXER[key], value: String(S.mic[key]) }));
// The robot knows its shipped mixer values; read them back rather than guess
const resetMixer = () => send("audio.mixer.reset").then(() => readMixer()).then(render);
// Stops both flippers on the stop socket, and lets go of this console's calibration hold
function stopMotion() {
    if (S.cal.holding) { S.cal.holding = false; send("servo.hold.stop", {}, { urgent: true }); }
    S.flip.left = 0;
    S.flip.right = 0;
    return send("flipper.stop_all", {}, { urgent: true });
}
// Stop all (RV7/RV9, Kevin 20 Nov): robot.stop_all stops everything that moves, lights, plays, records or answers,
// and each part's own event (flipper state, ring.mode off, button_led.state, chat.done) then updates every console.
// A robot whose rsc-host doesn't have it stops only the flippers, as before. Volume and mute stay as they are.
const hasStopAll = () => supports("robot.stop_all");
function stopEverything() {
    if (!hasStopAll()) return stopMotion();
    S.cal.holding = false;
    S.flip.left = 0;
    S.flip.right = 0;
    return send("robot.stop_all", {}, { urgent: true });
}

// ---- Controls ----
// One entry per control, keyed by its path in S (the data-k of its inputs). Every field is optional:
//   verb     the verb it needs; without it the control is disabled
//   apply()  what happens after its value changes, usually a command
//   keep     the robot keeps the value through a restart, so save it there (autosave)
//   group    changes in one group share a throttle and count as "touched" together (default: the key)
//   snap     a slider within this distance of 0 snaps to 0
//   get/set  for a control that isn't a plain path in S
//   off()    why it's unavailable right now: a reason for its tooltip, true for none, or false/"" when it's available
// A new flipper speed or dead zone sends a flipper command while one turns, so a routine locks them too (S7-12)
const flippersLocked = () => lockedBy("flipper.left", "flipper.right");
const ringColour = { verb: "ring.mode", group: "ring", apply: sendRingColour };
const mixerControl = (key) => ({ verb: "audio.mixer.set", keep: true, apply: () => setMixer(key), off: () => S.mic.missing.has(key) && "This robot's sound card has no such mixer control" });
const CONTROLS = {
    "flip.left": { verb: "flipper.left", snap: 4, apply: () => sendFlip("left") },
    "flip.right": { verb: "flipper.right", snap: 4, apply: () => sendFlip("right") },
    // A new flipper speed applies straight away to a flipper that is already turning
    "ui.speed": {
        off: flippersLocked,
        apply: () => {
            saveUI();
            for (const id of ["left", "right"]) {
                if (!S.flip[id]) continue;
                S.flip[id] = Math.sign(S.flip[id]) * SPEEDS[S.ui.speed];
                sendFlip(id);
            }
        },
    },
    "ui.dz.left": { off: flippersLocked, apply: () => { saveUI(); if (S.flip.left) sendFlip("left"); } },
    "ui.dz.right": { off: flippersLocked, apply: () => { saveUI(); if (S.flip.right) sendFlip("right"); } },
    "cal.side": { verb: "servo.hold", off: () => S.cal.holding },
    "cal.us": {
        verb: "servo.hold",
        off: () => !S.cal.holding,
        apply: () => {
            if (!S.cal.holding) return;
            const us = S.cal.us;
            send("servo.hold", { id: S.cal.side, us }).then((ack) => {
                if (ack?.ok) S.cal.heldUs = us;
                else if (ack?.code === "PERIPHERAL_BUSY") robotSet("cal.us", S.cal.heldUs);
            });
        },
    },
    "ring.mode": { verb: "ring.mode", group: "ring", apply: sendRing },
    "ring.r": ringColour,
    "ring.g": ringColour,
    "ring.b": ringColour,
    "ring.level": ringColour,
    "ring.hex": {
        ...ringColour,
        get: ringHex,
        set: (hex) => { const n = parseInt(hex.slice(1), 16); Object.assign(S.ring, { r: n >> 16 & 255, g: n >> 8 & 255, b: n & 255 }); },
    },
    "face.cycle": { verb: "cyd.mood_cycle", apply: () => send("cyd.mood_cycle", { value: S.face.cycle ? "on" : "off" }) },
    "led.mode": { verb: "button_led", apply: sendLed },
    "sound.volume": { verb: "audio.volume", keep: true, apply: () => send("audio.volume", { percent: S.sound.volume }) },
    "sound.muted": { verb: "audio.mute", apply: () => send("audio.mute", { muted: S.sound.muted }) },
    "sound.playback": { verb: "audio.selftest" },
    "sound.normalise": { verb: "audio.selftest", off: () => !S.sound.playback },
    "mic.on": { verb: "audio.mic_mute", apply: () => send("audio.mic_mute", { muted: !S.mic.on }) },
    "mic.rate": { verb: "audio.capture.tune", apply: () => send("audio.capture.tune", { stream_rate: S.mic.rate }) },
    "mic.channel": { verb: "audio.capture.tune", apply: () => send("audio.capture.tune", { channel_mode: S.mic.channel }) },
    "mic.hpfOn": { verb: "audio.capture.tune", apply: () => send("audio.capture.tune", S.mic.hpfOn ? { hpf_hz: 80 } : { hpf_mode: "off" }) },
    "mic.boostL": mixerControl("boostL"),
    "mic.boostR": mixerControl("boostR"),
    "mic.capture": mixerControl("capture"),
    // Settings page. The theme is this browser's; the rest is saved on the robot, for every console (S3-50).
    // The system prompt is sent only with Save (js/chat.js), because each save changes the robot for everyone.
    "ui.theme": { apply: () => { saveUI(); applyTheme(); } },
    "settings.draft": { verb: "settings.set", off: () => !S.settings.known },
    // Whether typed questions are answered aloud (D6); spoken ones always are. Refused: the switch goes back.
    "settings.speakTyped": {
        verb: "settings.set",
        off: () => !S.settings.known || (!S.settings.hasSpeakTyped && "This robot's rsc-host can't speak answers yet"),
        apply: () => {
            const want = S.settings.speakTyped;
            send("settings.set", { speak_typed: want }).then((a) => { if (!a?.ok) robotSet("settings.speakTyped", !want); });
        },
    },
    "settings.onboarding": { verb: "settings.set", off: () => !S.settings.known, apply: () => send("settings.set", { onboarding: S.settings.onboarding }) },
};

// Sets the volume without touching mute (plain audio.volume unmutes). A daemon from before `unmute` existed
// ignores the arg, so mute doesn't stick there; one that refuses it gets the plain command again.
async function sendVolumeKeepMute(extra = {}) {
    const args = Object.assign({ percent: S.sound.volume }, extra);
    if (S.robot.noUnmuteArg) return send("audio.volume", args);
    const ack = await send("audio.volume", Object.assign({ unmute: false }, args));
    if (ack?.code !== "INVALID_ARGS") return ack;
    S.robot.noUnmuteArg = true;
    return send("audio.volume", args);
}

// ---- Saving, resets, presets ----
// What the robot can keep through a restart is saved automatically, a moment after the last change
let saveT = null;
function autosave() {
    clearTimeout(saveT);
    saveT = setTimeout(() => {
        if (!C.connected) return;
        if (supports("audio.volume")) sendVolumeKeepMute({ persist: true });
        if (supports("audio.mixer.store")) send("audio.mixer.store");
    }, 1500);
}
onDisconnect.push(() => clearTimeout(saveT));

// A preset holds one entry per part in DEFAULTS, plus the mixer values. Each part is sent by its APPLY,
// which gets the part as it was saved; the mic resets the mixer to the robot's own values when that has none.
const APPLY = {
    ring: sendRing,
    led: sendLed,
    face: () => { if (S.face.mood) setMood(S.face.mood); },
    sound: () => {
        // Mute after the volume, so a volume resent without `unmute` can't undo it
        sendVolumeKeepMute().then(() => send("audio.mute", { muted: S.sound.muted }));
        autosave();
    },
    mic: (saved) => {
        send("audio.mic_mute", { muted: !S.mic.on });
        sendTune();
        if (Object.keys(MIXER).some((k) => k in saved)) Object.keys(MIXER).forEach(setMixer);
        else resetMixer();
        autosave();
    },
};
function snapshot() {
    const snap = Object.fromEntries(Object.entries(DEFAULTS).map(([part, d]) => [part, Object.fromEntries(Object.keys(d).map((k) => [k, S[part][k]]))]));
    for (const k of Object.keys(MIXER)) snap.mic[k] = S.mic[k];
    // A face the console has no button for (not known, a custom face, an idle one) isn't saved, so the preset leaves the face alone
    if (!MOODS.some(([v]) => v === S.face.mood)) delete snap.face;
    return snap;
}
// Fields a saved part lacks (older presets) come from DEFAULTS
function applySnap(snap) {
    for (const part of Object.keys(DEFAULTS)) {
        if (!snap[part]) continue;
        Object.assign(S[part], DEFAULTS[part], snap[part]);
        APPLY[part](snap[part]);
    }
}
const resetTo = (part) => () => applySnap({ [part]: clone(DEFAULTS[part]) });
// One reset per console section
const RESET = { movement: stopMotion, light: resetTo("ring"), face: resetTo("face"), led: resetTo("led"), sound: resetTo("sound"), mic: resetTo("mic") };
// The verbs that lock a section's reset, and with any of them presets and Reset everything, while a routine runs
// (S7-12). The other resets are never locked.
const RESET_VERB = { light: "ring.mode", face: "cyd.mood", led: "button_led" };
const presetsLocked = () => lockedBy(...Object.values(RESET_VERB));
// Reset everything is the Default preset with the flippers stopped
function resetAll() {
    stopMotion();
    applySnap(clone(DEFAULTS));
}

let PRESETS = store.get(K.presets, []);
if (!Array.isArray(PRESETS)) PRESETS = [];
const presetMenuHTML = () => `<button type="button" class="pop-item" role="menuitem" data-act="applyPreset:default">Default</button>
    ${PRESETS.map((p, i) => `<button type="button" class="pop-item" role="menuitem" data-act="applyPreset:${i}">${esc(p.name)}</button>`).join("")}
    <div class="menu-sep"></div>
    <button type="button" class="pop-item" role="menuitem" data-act="savePreset"><svg class="ic"><use href="#i-plus"/></svg>Save current settings as a preset…</button>`;
function setPresetMenu(open) {
    const pop = $("#presetPop"), b = $("#presetBtn");
    if (!pop) return;
    if (open) pop.innerHTML = presetMenuHTML();
    pop.hidden = !open;
    if (open) render();
    b.setAttribute("aria-expanded", String(open));
}
Object.assign(ACTIONS, {
    presets: { off: presetsLocked, run: () => setPresetMenu($("#presetPop").hidden) },
    applyPreset: {
        off: presetsLocked,
        run: (arg) => {
            const p = arg === "default" ? { name: "Default", snap: clone(DEFAULTS) } : PRESETS[Number(arg)];
            setPresetMenu(false);
            if (!p) return;
            applySnap(p.snap);
            render();
            flash($("#presetBtn"), p.name);
        },
    },
    savePreset: {
        off: presetsLocked,
        run: () => {
            $("#presetName").value = "";
            $("#presetErr").hidden = true;
            openModal("#presetBg", "#presetName");
        },
    },
    closePreset: { run: () => { $("#presetBg").hidden = true; } },
});
$("#presetForm").addEventListener("submit", (e) => {
    e.preventDefault();
    // Opened before the routine started: its light and face can't end up in a preset
    const locked = presetsLocked();
    if (locked) { $("#presetErr").textContent = locked; $("#presetErr").hidden = false; return; }
    const name = $("#presetName").value.trim();
    if (!name) { $("#presetErr").textContent = "Give the preset a name."; $("#presetErr").hidden = false; $("#presetName").focus(); return; }
    const at = PRESETS.findIndex((p) => p.name.toLowerCase() === name.toLowerCase());
    const p = { name, snap: snapshot() };
    if (at >= 0) PRESETS[at] = p; else PRESETS.push(p);
    store.set(K.presets, PRESETS);
    $("#presetBg").hidden = true;
    flash($("#presetBtn"), at >= 0 ? `Updated "${name}"` : `Saved "${name}"`);
});
