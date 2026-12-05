// RSC Console · The robot's welcome (step 8): the window that offers it, the step bar, and what the console that
// pressed Start does.
"use strict";

// ---- How it works ----
// The robot runs the welcome (routine.run, ../plans/step-8-onboarding.md). "Onboarded" is settings.onboarding turned off.
// S.routine (js/routine.js) holds the running welcome: name "onboarding", step, of. Every console shows the step bar and
// the robot's lines (chat.said); only the one that pressed Start changes page, can skip, and has the other chats greyed.
// The robot ties the welcome to this console's main connection, so routine.run and routine.skip go over that one.
const welcoming = () => S.routine?.name === "onboarding";
// This console pressed Start. S.startedRun is {runId, chatId}, kept after the welcome has ended.
const isStarter = () => welcoming() && !!S.startedRun && S.routine.runId === S.startedRun.runId;
const inSmileStep = () => welcoming() && S.routine.step === SMILE_STEP;
const SMILE_STEP = 4, FINISH_STEP = 5;
// The face the welcome shows in a step, on top of the screen's own
const welcomeFace = (mood) => welcoming() && { 1: "HAPPY", [SMILE_STEP]: "SAD" }[S.routine.step] === mood;
const WELCOME_WHY = "The robot is welcoming a new user. Its controls are locked until the welcome ends.";
const SMILE_WHY = "Choose a happy face. The other controls are locked until the welcome ends.";
const WELCOME_CHATS = "The robot is welcoming a new user.";
// The robot's own reason, as a sentence
const robotSays = (a) => { const t = String(a.message || a.code || ""); return /[.!?]$/.test(t) ? t : t + "."; };

// ---- The window (S8-50 to S8-52) ----
// Only on connecting, an automatic reconnect included. Skip and the x mark the robot as onboarded; Escape and a click
// outside only close it (js/actions.js), so it comes back at the next connection.
let welcomeAsking = false;
function offerWelcome() {
    if (!S.robot.verbs.has("routine.run") || !S.settings.known || !S.settings.onboarding || welcoming()) return;
    welcomeError("");
    openModal("#welcomeBg", "#welcomeStart");
}
function closeWelcome() {
    $("#welcomeBg").hidden = true;
    welcomeError("");
}
function welcomeError(msg) {
    $("#welcomeErr").textContent = msg;
    $("#welcomeErr").hidden = !msg;
}
// Sends one command for the window or the bar. A dropped connection closes the window (onDisconnect), so null says nothing.
async function welcomeAsk(verb, args) {
    welcomeAsking = true;
    welcomeError("");
    render();
    const chat = S.chat, a = await send(verb, args);
    welcomeAsking = false;
    const same = S.chat === chat;
    if (same && a && !a.ok) welcomeError(robotSays(a));
    render();
    return same && a?.ok ? a.result || {} : null;
}
async function startWelcome() {
    const r = await welcomeAsk("routine.run", { routine: "onboarding" });
    if (!r) return;
    S.startedRun = { runId: r.run_id, chatId: r.conversation_id };
    closeWelcome();
    showWelcomeChat();
    render();
}
async function skipWelcome() {
    if (await welcomeAsk("routine.skip", {})) closeWelcome();
}
function showWelcomeChat() {
    const { chatId } = S.startedRun;
    go("chat");
    if (chatId && S.chat.openId !== chatId) showChat(chatId);
}

// ---- The steps ----
// routine.step, or routine.status for a console that missed it: the starter's page follows (S8-19, S8-33, S8-53)
function welcomeStep(step) {
    if (!isStarter()) return;
    if (step === SMILE_STEP) { go("console"); selectPart("face"); }
    if (step === FINISH_STEP) showWelcomeChat();
}
function renderWelcome() {
    const on = welcoming() && S.routine.step > 0, bar = $("#welcomeBar");
    bar.hidden = !on;
    $("#welcomeText").textContent = on ? `Welcome: step ${S.routine.step} of ${S.routine.of}` : "";
    const marks = on ? Array.from({ length: S.routine.of }, (_, i) => `<i${i < S.routine.step ? ' class="on"' : ""}></i>`).join("") : "", el = $("#welcomeMarks");
    if (el._html !== marks) { el._html = marks; el.innerHTML = marks; }
    $("#welcomeBarSkip").hidden = !isStarter();
}

// ---- A connection lost during a welcome this console started ----
// The robot cancels it, but after a Wi-Fi drop it can notice later than this console reconnects. Then the window comes
// when the cancel does (OB8, S8-51).
let droppedRun = null;
onDisconnect.unshift(() => {
    if (isStarter()) droppedRun = S.startedRun.runId;
    welcomeAsking = false;
    closeWelcome();
});
function welcomeOver(runId) {
    if (runId && runId === droppedRun) { droppedRun = null; offerWelcome(); }
}

Object.assign(ACTIONS, {
    welcomeStart: { off: () => welcomeAsking, run: () => startWelcome() },
    welcomeSkip: { off: () => welcomeAsking, run: () => skipWelcome() },
});
