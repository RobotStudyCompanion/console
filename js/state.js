// RSC Console · The single state object S, its path helpers, and the flipper dead-zone mapping.
"use strict";

// ---- State ----
const ringLook = ({ r, g, b, level }) => ({ r, g, b, level });
// Everything this console knows about one robot. Made fresh on every connect, so nothing carries over
// from the robot before; syncFromRobot() then fills in what the robot reports.
function robotState(host = "", port = 8765) {
    return {
        robot: { host, port, version: "", backend: "", simulated: false, verbs: new Set(), missing: [], status: false, powerAllowed: false, powerReason: "", powerFix: "", noUnmuteArg: false, startupCount: null },
        flip: { left: 0, right: 0 },
        ring: clone(DEFAULTS.ring),
        // The ring's colour and brightness as last agreed with the robot outside a routine. A routine's light changes
        // S.ring; these bring the sliders back afterwards.
        ringOwn: ringLook(DEFAULTS.ring),
        led: clone(DEFAULTS.led),
        // What the screen shows, as the host reports it (cyd.state); null: not known. reports: false means the screen's
        // firmware doesn't report, so these are only what was last sent to it.
        face: { mood: null, cycle: null, reports: false },
        diag: {},
        sound: Object.assign(clone(DEFAULTS.sound), { running: false, device: "", result: null, error: "" }),
        // The mixer values are shown until the robot's own are read
        mic: Object.assign(clone(DEFAULTS.mic), { boostL: 2, boostR: 2, capture: 28, missing: new Set() }),
        // heldUs: the pulse the robot last accepted, for when a change is refused
        cal: { side: "left", holding: false, us: 1500, heldUs: 1500, stored: { left: null, right: null } },
        // The routine the robot is running (js/routine.js), null for none; and the welcome this console started
        // (js/welcome.js)
        routine: null,
        startedRun: null,
        chat: chatState(),
        // The robot's settings (settings.get). draft is the system prompt as typed here, saved only with Save.
        // hasSpeakTyped: the robot has the "speak typed answers" setting (a host with voice, step 6).
        settings: { known: false, prompt: "", defaultPrompt: "", draft: "", onboarding: true, speakTyped: false, hasSpeakTyped: false },
        // Research mode (js/research.js). draft is the participant code as typed here, sent only with Set.
        research: { known: false, measure: false, waiting: false, participant: "", draft: "", logOk: true, logError: "", logFile: null, freeMb: null },
    };
}
// The robot's chats as this console knows them (js/chat.js). openId is the chat shown, null for a new blank chat
// ("+"); state is the robot's (robot.state); turn is the answer being written, if this console knows it.
function chatState() {
    return {
        known: false, available: true, reason: "", list: [], activeId: null,
        openId: null, msgs: [], more: false, loading: false,
        state: "idle", turn: null, done: new Map(), error: "", sending: false, stopping: false, paging: false,
        // Voice (step 6): the turn the robot is busy with (robot.state's turn_id); asking or ending while a click on the
        // talk button waits for its ack; note, what a listening that heard nothing or failed says; unspoken, why an
        // answer wasn't spoken, by turn; speechOf, the turn whose first sound came last.
        turnId: null, asking: false, ending: false, note: null, unspoken: new Map(), speechOf: null,
        // What the robot reads in the chat on screen (chat.get's pinned, FA2d): {file_ids, read_chars, total_chars}
        pinned: null,
    };
}
// The rest is this browser's own: the page and the layout
const S = Object.assign({
    view: "connect",
    ui: Object.assign({ sel: "movement", theme: "auto", adv: {}, speed: "medium", dz: {} }, store.get(K.ui, {})),
    dock: Object.assign({ state: "open", w: 380, h: 240, filter: "all" }, store.get(K.log, {})),
}, robotState());
OLD_KEYS.forEach((k) => store.del(k));
if (!S.ui.adv || typeof S.ui.adv !== "object") S.ui.adv = {};
// Dead zone per flipper, in percent of full speed: below it the servo doesn't turn (left span 100 µs → 25 % is 25 µs)
S.ui.dz = Object.assign({ left: 25, right: 25 }, S.ui.dz);
if (!SPEEDS[S.ui.speed]) S.ui.speed = "medium";
// The chat list beside the conversation: open or closed on wide screens, and its width (RQ4c, RQ4e)
S.ui.chats = Object.assign({ open: true, w: CHAT_SIDE.def }, S.ui.chats);
S.ui.chats.open = S.ui.chats.open !== false;
S.ui.chats.w = Math.round(clamp(Number(S.ui.chats.w) || CHAT_SIDE.def, CHAT_SIDE.min, CHAT_SIDE.max));
if (S.dock.state !== "closed") S.dock.state = "open";
S.dock.w = clamp(Number(S.dock.w) || 380, 280, 640);
S.dock.h = clamp(Number(S.dock.h) || 240, 140, 600);
let logBodyOpen = false, logExpanded = false;
// A control's key is its path in S, like "sound.volume"
const getPath = (k) => k.split(".").reduce((o, p) => o[p], S);
const setPath = (k, v) => { const ps = k.split("."); const last = ps.pop(); ps.reduce((o, p) => o[p], S)[last] = v; };
const saveUI = () => store.set(K.ui, S.ui);

// Flipper sliders cover only the range where the servo actually turns: 1 % on the slider is just past the dead zone.
// The robot reports raw speeds; anything inside the dead zone shows as stopped, because the flipper is.
function toRobot(id, v) {
    if (!v) return 0;
    const dz = S.ui.dz[id];
    return Math.sign(v) * +((dz + Math.abs(v) * (100 - dz) / 100) / 100).toFixed(3);
}
function fromRobot(id, speed) {
    const p = Math.abs(speed) * 100, dz = S.ui.dz[id];
    if (p <= dz) return 0;
    return Math.sign(speed) * Math.round((p - dz) / (100 - dz) * 100);
}
// The mood whose button is pressed: none while the screen cycles without reporting which mood it shows
const shownMood = () => (S.face.cycle && !S.face.reports ? null : S.face.mood);
