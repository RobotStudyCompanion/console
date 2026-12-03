// RSC Console · The Research section on the Settings page (FE1, step 4): research mode, the participant code, the
// log's state, and the one-click export of everything on the robot (EX0–EX4).
"use strict";

// ---- How it works ----
// Research mode is the robot's (research.set, research.status, research.changed, S3-14): measuring writes the
// timing log, waiting turns on the waiting feedback (step 7). Every console follows research.changed, and the
// "Research · …" chip in the top bar stays (js/sync.js). The participant code is sent only with Set, because a new
// code clears the robot's current chat (P2). The export button shows only while measuring or waiting is on (EX2);
// the robot refuses an export otherwise too (FE2). It arrives over /files/download as one zip (js/files.js).

const PARTICIPANT = /^[A-Za-z0-9_-]{1,16}$/; // P1, as the robot checks it
const researchOn = () => S.research.known && (S.research.measure || S.research.waiting);

function researchError(id, msg) {
    const el = $(id);
    el.textContent = msg;
    el.hidden = !msg;
}
// One research.set; its result is the new research.status. Refused: say why, and read the robot's state again so
// the switches show what it really has.
async function setResearch(args, errId) {
    researchError(errId, "");
    const a = await send("research.set", args);
    if (a?.ok) { if (a.result) applyResearch(a.result); return true; }
    researchError(errId, !a ? "Not changed: the connection to the robot closed."
        : a.code === "PERIPHERAL_BUSY" && welcoming() ? robotSays(a)
        : a.code === "PERIPHERAL_BUSY" ? "Not changed: the robot is answering. Try again when it's done."
        : `Not changed: ${a.message || a.code}`);
    const r = await send("research.status", {}, { quiet: true });
    if (r?.ok && r.result) applyResearch(r.result);
    render();
    return false;
}
Object.assign(CONTROLS, {
    "research.measure": { verb: "research.set", off: () => !S.research.known, apply: () => setResearch({ measure: S.research.measure }, "#researchErr") },
    "research.waiting": { verb: "research.set", off: () => !S.research.known, apply: () => setResearch({ waiting: S.research.waiting }, "#researchErr") },
    "research.draft": { verb: "research.set", off: () => !S.research.known },
});

// The participant code: checked here before it's sent (P1); empty clears it
async function setParticipant(el) {
    const r = S.research, code = r.draft.trim();
    researchError("#participantErr", "");
    if (code && !PARTICIPANT.test(code)) {
        researchError("#participantErr", "Use 1 to 16 letters, digits, - or _, or leave it empty to clear the code.");
        return;
    }
    if (await setResearch({ participant: code }, "#participantErr")) {
        r.draft = r.participant;
        flash(el, code ? "Set" : "Cleared");
    }
    render();
}
$("#setParticipant").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); const b = $('[data-act="setParticipant"]'); if (!b.disabled) b.click(); }
});

// ---- The log's state, from research.status ----
SLOTS.researchLog = () => {
    const r = S.research;
    if (!r.known) return "";
    if (!r.measure) return "Not measuring: the robot writes no timings.";
    if (!r.logOk) return `<span class="form-err">The robot can't write its log${r.logError ? `: ${esc(r.logError)}` : ""}. Chat carries on.</span>`;
    const free = typeof r.freeMb === "number" ? ` · ${nf(r.freeMb)} MB free` : "";
    return r.logFile ? `Writing timings to <code>${esc(String(r.logFile).split("/").pop())}</code>${free}`
        : `Measuring. The log file starts with the first timing${free}.`;
};

// ---- The export (EX0–EX4, FE2–FE4) ----
// state: "" (nothing yet), "building" (the robot is making the zip), "downloading", "saved", "failed"
let exportCtrl = {};
const exp = { state: "", got: 0, size: 0, name: "", error: "" };
function renderExport() {
    const row = $("#exportRow"), on = researchOn();
    row.hidden = !on;
    const busy = exp.state === "building" || exp.state === "downloading";
    $("#exportBtn").disabled = !on || busy || !C.connected;
    $("#exportBtn").toggleAttribute("aria-busy", busy);
    const bar = $("#exportBar");
    bar.hidden = exp.state !== "downloading";
    if (exp.size) { bar.max = exp.size; bar.value = exp.got; }
    const note = exp.state === "building" ? "The robot is putting the export together…"
        : exp.state === "downloading" ? `Downloading ${fmtSize(exp.got)} of ${fmtSize(exp.size)}`
        : exp.state === "saved" ? `Saved ${exp.name}` : "";
    $("#exportNote").textContent = note;
    $("#exportNote").hidden = !note;
    researchError("#exportErr", exp.state === "failed" ? exp.error : "");
}
async function exportAll() {
    if (exp.state === "building" || exp.state === "downloading") return;
    Object.assign(exp, { state: "building", got: 0, size: 0, name: "", error: "" });
    renderExport();
    try {
        const { blob, name } = await fetchFromRobot({ export: true }, (got, size) => {
            Object.assign(exp, { state: "downloading", got, size });
            renderExport();
        }, exportCtrl);
        Object.assign(exp, { state: "saved", name });
        saveBlob(blob, name);
        log("info", `export saved: ${name} (${fmtSize(blob.size)})`);
    } catch (exc) {
        Object.assign(exp, { state: "failed", error: `Export failed: ${exc.message}` });
        log("err", `export: ${exc.message}`);
    }
    renderExport();
}

Object.assign(ACTIONS, {
    setParticipant: {
        verb: "research.set",
        off: () => !S.research.known || S.research.draft.trim() === S.research.participant,
        run: (arg, el) => setParticipant(el),
    },
    exportAll: { run: () => exportAll() },
});
