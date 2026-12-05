// RSC Console · The routine the robot is running (step 7): the controls it locks, its line on the Robot page, and
// reading the robot again when it ends.
"use strict";

// S.routine is null, or {runId, name, locks, step, of}; step and of only in the welcome (js/welcome.js). `locks` are the verbs the robot refuses until the routine ends (S7-09);
// routine.started names them, so the console greys out exactly those (S7-12).
const ROUTINE_WHY = "The robot is thinking. Its controls are locked until it answers.";
// Why something that sends one of these verbs can't be used now, or "" when it can
const routineWhy = () => (!welcoming() ? ROUTINE_WHY : inSmileStep() ? SMILE_WHY : WELCOME_WHY);
const lockedBy = (...verbs) => (S.routine && verbs.some((v) => S.routine.locks.has(v)) ? routineWhy() : "");
const routineLine = () => (S.routine ? `<p>${routineWhy()}${welcoming() ? "" : " Stop all still works."}</p>` : "");

let routineEvents = 0;
function setRoutine(d) {
    const step = S.routine?.step || 0;
    S.routine = { runId: d.run_id, name: d.routine, locks: new Set(d.locks || []), step: d.step || 0, of: d.of || 0 };
    if (welcoming()) closeWelcome();
    render();
    if (S.routine.step !== step) welcomeStep(S.routine.step);
}
function routineStarted(d) {
    routineEvents++;
    setRoutine(d);
}
// The welcome's next step, with what is locked in it
function routineStep(d) {
    routineEvents++;
    setRoutine(d);
}
function routineDone() {
    const runId = S.routine?.runId;
    routineEvents++;
    S.routine = null;
    render();
    rereadParts();
    welcomeOver(runId);
}
// For a console that connects mid-wait, or that missed some events. An event that came while asking is newer than
// the reply.
async function readRoutine() {
    if (!supports("routine.status")) return;
    const n = routineEvents, a = await send("routine.status", {}, { quiet: true });
    if (!a?.ok || n !== routineEvents) return;
    const d = a.result?.routine;
    if (d) setRoutine(d);
    else if (S.routine) routineDone();
}
onDisconnect.push(() => { S.routine = null; render(); });

// ---- Reading the parts again: after a routine, and after a command a routine refused ----
// The flippers, the ring, the button light and the face as the robot has them. A control changed while asking is
// newer than the reply, so then it asks again.
let rereading = false, rereadAgain = false;
async function rereadParts() {
    if (rereading) { rereadAgain = true; return; }
    rereading = true;
    do {
        rereadAgain = false;
        const ws = C.ws, t0 = performance.now();
        const ps = await send("peripherals.status", {}, { quiet: true });
        const rs = supports("ring.status") ? await send("ring.status", {}, { quiet: true }) : null;
        if (!ws || C.ws !== ws) break;
        if (Object.values(touched).some((t) => t > t0)) {
            await new Promise((r) => setTimeout(r, 300));
            rereadAgain = C.ws === ws;
            continue;
        }
        if (ps?.ok && ps.result) applyPeripherals(ps.result);
        if (rs?.ok && rs.result) {
            applyRingStatus(rs.result);
            // The ring is off and has no colour: the sliders go back to what they were before the routine
            if (!S.routine && !ringColourOf(rs.result.current_params)) Object.assign(S.ring, S.ringOwn);
        }
    } while (rereadAgain);
    rereading = false;
    render();
}
// A command can be refused before routine.started arrives here, so this goes by the verb, not by S.routine
const LOCKABLE = /^(flipper\.|servo\.|ring\.|button_led$|cyd\.)/;
function refusedBusy(verb) {
    if (LOCKABLE.test(verb)) rereadParts();
}
