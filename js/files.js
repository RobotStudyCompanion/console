// RSC Console · Files in chats (step 4): attaching, the file chips, downloads, deleting a file, the pin line.
"use strict";

// ---- How files work ----
// A picked file uploads at once over its own connection, /files/upload, and is attached to a question by naming
// its id in chat.send (file_ids, FB1). The robot keeps it in the chat; every console sees it in chat.get's and
// chat.turn's `files`. A click downloads it over /files/download (FB7, no previews). The robot reads only short
// text files (FA1, FA3) and keeps the newest one pinned under the system prompt (FA2); the line under the chat's
// header says which (FA2d). The contract is ../plans/step-4-files.md §1.

const FILE_MAX = 20 * 1024 * 1024; // F1: at most 20 MB per file, as the robot checks it
const FILE_SLICE = 256 * 1024; // one binary frame of an upload (§1.2)
const FILES_PER_QUESTION = 5; // FB3
const UPLOADS_AT_ONCE = 2; // the robot takes at most 2 uploads at once (§1.2); more wait here
const hasFiles = () => S.robot.verbs.has("chat.file.delete");
const nf = (n) => Number(n || 0).toLocaleString("en-US");

// ---- The robot's file connections ----
// Both carry the token in the bearer subprotocol, as the main connection does
function fileSocket(path) {
    const ws = new WebSocket(`ws://${login.host}:${login.port}${path}`, ["bearer", login.token]);
    ws.binaryType = "arraybuffer";
    return ws;
}
// What an upload's or download's error code means (§1.2)
const FILE_ERRORS = {
    too_large: "Too big: a file can be at most 20 MB.",
    storage_low: "The robot's storage is too full.",
    busy: "The robot is already taking two uploads. Remove this one and attach it again in a moment.",
    not_found: "The robot no longer has this file.",
    not_research: "Research mode is off on the robot, so it doesn't export.",
    chat_unavailable: "Chat isn't available on this robot.",
    timeout: "The upload stalled for 30 s, so the robot stopped it. Remove it and attach it again.",
    bad_header: "The robot didn't accept this file's name or size.",
};
const fileError = (e) => FILE_ERRORS[e?.code] || `The robot refused it${e?.code ? ` (${e.code}${e.message ? `: ${e.message}` : ""})` : ""}.`;

// Downloads what the robot sends after `request` (one text frame): its header {ok, name, mime, size}, then
// binary frames up to size. onProgress(got, size) while it arrives. Resolves with {blob, name}; rejects with an
// Error whose text can be shown. abort() closes it.
function fetchFromRobot(request, onProgress, ctrl = {}) {
    return new Promise((resolve, reject) => {
        let head = null, got = 0, done = false;
        const parts = [], ws = fileSocket("/files/download");
        const finish = (err, value) => {
            if (done) return;
            done = true;
            ctrl.abort = null;
            try { ws.close(); } catch {}
            err ? reject(new Error(err)) : resolve(value);
        };
        ctrl.abort = () => finish("Cancelled.");
        ws.onopen = () => ws.send(JSON.stringify(request));
        ws.onerror = () => {};
        ws.onclose = () => finish(head ? "The connection closed before the whole file arrived." : "Couldn't reach the robot's file connection.");
        ws.onmessage = (e) => {
            if (typeof e.data === "string") {
                let m;
                try { m = JSON.parse(e.data); } catch { finish("The robot sent something unreadable."); return; }
                if (!m.ok) { finish(fileError(m.error)); return; }
                head = m;
            } else if (head) {
                parts.push(e.data);
                got += e.data.byteLength;
                onProgress?.(got, head.size);
            }
            if (head && got >= head.size) finish(null, { blob: new Blob(parts, { type: head.mime || "application/octet-stream" }), name: head.name || "download" });
        };
    });
}
// Saves a downloaded file in the browser's downloads (the end-to-end test replaces this to read it)
function saveBlob(blob, name) {
    const url = URL.createObjectURL(blob), a = document.createElement("a");
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
}

// ---- Attaching (the composer) ----
// picked: the files in the composer, in order. Each is {key, file, name, size, state, sent, id, error, ws}, state
// "waiting" (for a free upload), "uploading", "done" or "failed". They stay through a reconnect (the robot keeps
// unsent files for an hour), not through Disconnect.
let picked = [], pickKey = 0;
const uploading = () => picked.some((f) => f.state === "waiting" || f.state === "uploading");
function pickFiles(list) {
    let note = "";
    for (const file of list) {
        if (picked.length >= FILES_PER_QUESTION) { note = `At most ${FILES_PER_QUESTION} files per question.`; break; }
        const f = { key: ++pickKey, file, name: file.name, size: file.size, state: "waiting", sent: 0, id: null, error: "", ws: null };
        // Refused here, before anything is sent (F1)
        if (file.size > FILE_MAX) Object.assign(f, { state: "failed", error: FILE_ERRORS.too_large });
        picked.push(f);
    }
    S.chat.error = note;
    nextUploads();
    renderComposer();
}
function nextUploads() {
    while (picked.filter((f) => f.state === "uploading").length < UPLOADS_AT_ONCE) {
        const f = picked.find((x) => x.state === "waiting");
        if (!f) break;
        upload(f);
    }
}
function uploadEnded(f, fields) {
    if (f.state !== "uploading") return;
    Object.assign(f, fields, { ws: null });
    clearInterval(f.timer);
    try { f.wsClose?.(); } catch {}
    nextUploads();
    renderFiles();
    renderComposer();
}
// The header frame, then 256 KiB slices, never more than about 1 MB waiting in the browser. The robot answers once,
// at the end or as soon as it refuses.
function upload(f) {
    f.state = "uploading";
    let ws;
    try { ws = fileSocket("/files/upload"); } catch (exc) { uploadEnded(f, { state: "failed", error: `Couldn't upload: ${exc.message}` }); return; }
    f.ws = ws;
    f.wsClose = () => ws.close();
    let handed = 0;
    f.timer = setInterval(() => { f.sent = Math.max(0, handed - ws.bufferedAmount); renderFiles(); }, 150);
    ws.onerror = () => {};
    ws.onopen = async () => {
        ws.send(JSON.stringify({ name: f.name, mime: f.file.type || "application/octet-stream", size: f.size }));
        for (let at = 0; at < f.size && f.ws === ws; at += FILE_SLICE) {
            const buf = await f.file.slice(at, at + FILE_SLICE).arrayBuffer();
            while (f.ws === ws && ws.readyState === WebSocket.OPEN && ws.bufferedAmount > 4 * FILE_SLICE) await new Promise((r) => setTimeout(r, 20));
            if (f.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
            ws.send(buf);
            handed += buf.byteLength;
        }
    };
    ws.onmessage = (e) => {
        let m = null;
        try { m = JSON.parse(e.data); } catch {}
        if (m?.ok && m.file?.id) uploadEnded(f, { state: "done", id: m.file.id, sent: f.size, readable: !!m.file.readable });
        else uploadEnded(f, { state: "failed", error: fileError(m?.error) });
    };
    ws.onclose = () => uploadEnded(f, { state: "failed", error: "The connection closed before the robot had the file." });
}
// The ×: an upload still running is closed, so the robot stores nothing (§1.2); a finished one, not sent yet, is
// deleted from the robot at once rather than after the hour (S4-24, Kevin 21 Nov)
function unpick(key) {
    const f = picked.find((x) => String(x.key) === String(key));
    if (!f) return;
    picked = picked.filter((x) => x !== f);
    if (f.state === "done" && f.id) send("chat.file.delete", { id: f.id }, { quiet: true });
    if (f.state === "uploading") { const ws = f.ws; f.state = "failed"; f.ws = null; clearInterval(f.timer); try { ws.close(); } catch {} }
    nextUploads();
    renderFiles();
    renderComposer();
}
// After a question was sent with them, they belong to the chat
function sentFiles(ids) {
    picked = picked.filter((f) => !ids.includes(f.id));
    renderFiles();
}
function dropPicked() {
    for (const f of picked) if (f.ws) { const ws = f.ws; f.ws = null; clearInterval(f.timer); try { ws.close(); } catch {} }
    picked = [];
    renderFiles();
}
onDisconnect.push((note, intended) => {
    // Uploads that were running can't finish; on Disconnect the picked files go too
    for (const f of picked) if (f.state === "uploading" || f.state === "waiting") {
        const ws = f.ws;
        Object.assign(f, { state: "failed", error: "The connection to the robot closed.", ws: null });
        clearInterval(f.timer);
        try { ws?.close(); } catch {}
    }
    if (intended) dropPicked();
    for (const d of downloads.values()) d.ctrl.abort?.();
    exportCtrl.abort?.();
    renderFiles();
});

// ---- The chips ----
const pct = (a, b) => (b ? Math.floor(a / b * 100) : 100);
function pickedChip(f) {
    const ic = '<svg class="ic"><use href="#i-file"/></svg>';
    const state = f.state === "failed" ? `<small class="fc-err">${esc(f.error)}</small>`
        : f.state === "done" ? `<small>${fmtSize(f.size)}</small>`
        : f.state === "waiting" ? `<small>${fmtSize(f.size)} · waiting</small>`
        : `<small>${pct(f.sent, f.size)} %</small>`;
    const bar = f.state === "uploading" ? `<span class="fc-bar" style="--p:${pct(f.sent, f.size)}%"></span>` : "";
    const label = f.state === "uploading" || f.state === "waiting" ? `Cancel uploading ${f.name}` : `Remove ${f.name}`;
    return `<span class="file-chip" data-state="${f.state}" data-key="${f.key}">${bar}${ic}<span class="fn">${esc(f.name)}</span>${state}` +
        `<button type="button" class="icon-btn sm" data-act="unattach:${f.key}" aria-label="${esc(label)}" title="${esc(label)}"><svg class="ic"><use href="#i-x"/></svg></button></span>`;
}
function renderFiles() {
    const box = $("#fileChips"), html = picked.map(pickedChip).join("");
    box.hidden = picked.length === 0;
    if (box._html !== html) { box._html = html; box.innerHTML = html; }
}
// What the robot did with a file in a message (D14, FA3)
const readNote = (f) => (f.deleted ? "deleted" : f.read_chars > 0 ? `read by the robot (first ${nf(f.read_chars)} characters)` : "not read by the robot");
function sentChip(f) {
    const dl = downloads.get(f.id), size = fmtSize(f.size || 0);
    const note = dl?.error ? `<small class="fc-err">${esc(dl.error)}</small>` : dl ? `<small>downloading ${pct(dl.got, dl.size)} %</small>` : `<small>${size} · ${esc(readNote(f))}</small>`;
    if (f.deleted) return `<span class="file-chip" data-state="deleted" data-file="${esc(f.id)}"><svg class="ic"><use href="#i-file"/></svg><span class="fn">${esc(f.name)}</span>${note}</span>`;
    const name = `<button type="button" class="fc-open" data-act="getFile:${esc(f.id)}" title="Download ${esc(f.name)}"${dl && !dl.error ? " aria-busy=\"true\"" : ""}><svg class="ic"><use href="#i-file"/></svg><span class="fn">${esc(f.name)}</span>${note}</button>`;
    return `<span class="file-chip sent" data-state="sent" data-file="${esc(f.id)}">${name}<button type="button" class="icon-btn sm" data-act="deleteFile:${esc(f.id)}" aria-label="Delete ${esc(f.name)}" title="Delete this file from the robot"><svg class="ic"><use href="#i-x"/></svg></button></span>`;
}
const filesHTML = (m) => (Array.isArray(m.files) && m.files.length ? `<div class="att">${m.files.map(sentChip).join("")}</div>` : "");

// ---- Downloading a sent file ----
const downloads = new Map(); // id → {got, size, error, ctrl}
async function getFile(id) {
    const old = downloads.get(id);
    if (old && !old.error) return;
    const d = { got: 0, size: 0, error: "", ctrl: {} };
    downloads.set(id, d);
    chatChanged();
    try {
        const { blob, name } = await fetchFromRobot({ id }, (got, size) => { Object.assign(d, { got, size }); chatChanged(); }, d.ctrl);
        downloads.delete(id);
        saveBlob(blob, name);
    } catch (exc) {
        d.error = `Couldn't download: ${exc.message}`;
        log("err", `file download: ${exc.message}`);
        setTimeout(() => { if (downloads.get(id) === d) { downloads.delete(id); chatChanged(); } }, 6000);
    }
    chatChanged();
}

// ---- Deleting a sent file (FB6) ----
function findFile(id) {
    for (const m of S.chat.msgs) for (const f of m.files || []) if (f.id === id) return f;
    return null;
}
// chat.file.deleted, or this console's own delete: the message keeps the name and size and says "deleted". A file
// that was never sent (conversation_id null) is in no chat. Deleting the pinned file can pin an older one (S4-03),
// so the chat on screen is read again for its pin line.
function fileDeleted(d) {
    if (d.conversation_id === null && d.message_id === null) return;
    const c = S.chat, f = findFile(d.id);
    if (f) f.deleted = true;
    // A deleted pinned file ends the pin; the robot works out what it reads now
    if (c.openId && (c.pinned?.file_ids || []).includes(d.id)) c.pinned = null;
    if (c.openId && (!d.conversation_id || d.conversation_id === c.openId)) loadOpen({ quiet: true });
    chatChanged();
}

// ---- The pin line (FA2d) ----
// From chat.get's `pinned` for the chat on screen: "The robot is reading notes.md (first 1,500 of 9,200 characters)"
function pinText(p) {
    if (!p || !Array.isArray(p.file_ids) || !p.file_ids.length) return "";
    const names = p.file_ids.map((id) => findFile(id)?.name).filter(Boolean);
    const what = !names.length ? (p.file_ids.length > 1 ? "files" : "a file") : names.length === 1 ? names[0] : names.slice(0, -1).join(", ") + " and " + names[names.length - 1];
    const read = Number(p.read_chars) || 0, total = Number(p.total_chars) || read;
    return `The robot is reading ${what} (${read < total ? `first ${nf(read)} of ${nf(total)}` : nf(total)} characters)`;
}
function renderPin() {
    const el = $("#chatPin"), t = S.chat.openId ? pinText(S.chat.pinned) : "";
    el.hidden = !t;
    el.textContent = t;
    el.title = t ? "Its text sits under the robot's instructions in every question of this chat, so fewer earlier messages fit" : "";
}

$("#fileInput").addEventListener("change", (e) => {
    pickFiles([...e.target.files]);
    e.target.value = "";
    $("#chatInput").focus();
});

Object.assign(ACTIONS, {
    // Shown and disabled by renderComposer() (js/chat.js)
    attach: { run: () => $("#fileInput").click() },
    unattach: { run: (key) => unpick(key) },
    getFile: { run: (id) => getFile(id) },
    deleteFile: {
        verb: "chat.file.delete",
        run: (id) => {
            const name = findFile(id)?.name || "this file";
            askFirst({
                title: "Delete this file?", go: "Delete file",
                body: `"${name}" is deleted from the robot, for every console. Its message stays and shows that the file was deleted. If the robot is reading it, it stops. This can't be undone.`,
                run: () => send("chat.file.delete", { id }).then((a) => { if (a?.ok) fileDeleted({ id, conversation_id: S.chat.openId }); }),
            });
        },
    },
});
