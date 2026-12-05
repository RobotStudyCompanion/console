// RSC Console · The Chat page: the robot's own chats (step 3), and the chat settings and deletes on the Settings page.
"use strict";

// ---- How the chat works ----
// The chats live on the robot. This console reads the list (chat.list) and the chat it shows (chat.get, paged), and
// follows the robot's events: chat.turn (a question), chat.delta (the next piece of the answer, numbered from 0),
// chat.done (the whole final answer, which replaces what was drawn), chat.updated (the list changed), chat.active
// (the robot's current chat) and robot.state. Nothing about the chats is kept in the browser. The contract is
// ../plans/step-3-chat.md §1.
// Which chat is shown (Kevin, 18 Nov): after connecting, the robot's current chat, or a blank new chat if it has
// none (so after a new participant code nobody sees the previous participant's chat). A console that shows the
// robot's current chat or a blank chat follows the robot to the chat that gets the next question; one where
// someone opened another chat stays there. Nothing a console opens moves the robot's current chat (D5).
// A missed event (a seq or delta index that skips), connecting, and every 10 s while an answer runs, the console
// reads everything again (resyncChat, S3-44).

const CHAT_PAGE = 50; // messages per chat.get (S3-10's default)
const hasChat = () => supports("chat.send");
const isUser = (m) => m.role === "user";
// A blank chat or the robot's current one follows the robot; one opened by hand stays
const following = () => S.chat.openId === null || S.chat.openId === S.chat.activeId;
// Busy: nobody can ask. In the welcome there is nothing to stop either: no turn.
const answering = () => S.chat.state !== "idle";
const inTurn = () => answering() && S.chat.state !== "welcome";
const chatTitle = (t) => (t.length > 40 ? t.slice(0, 40) + "…" : t);
// The chat list's times may be seconds or milliseconds since 1970, or ISO text
function toMs(v) {
    if (typeof v === "number") return v < 1e12 ? v * 1000 : v;
    const n = Date.parse(v);
    return Number.isNaN(n) ? 0 : n;
}
// What an answer that didn't end normally says, by chat.done's reason (S3-20)
const REASONS = {
    stopped_by_user: "Stopped.",
    deleted: "Stopped: the chat was deleted.",
    restart: "Stopped: the robot restarted or shut down.",
    llm_unavailable: "The robot's language model isn't answering. Check that Ollama is running on the robot.",
    model_missing: "The robot's language model isn't installed.",
    storage_full: "The robot's storage is full, so it can't save the answer.",
    timeout: "The answer took too long and was stopped.",
    error: "Something went wrong on the robot. Its own log has the details.",
};
// Voice (step 6). Why listening ended without a question (chat.listen.done), and why an answer wasn't spoken
// (robot_speech.done failed)
const STT_DOWN = "Speech recognition isn't running on the robot.";
const LISTEN_REASONS = { stt_unavailable: STT_DOWN, capture_failed: "The robot's microphone isn't working.",
    storage_full: "The robot's storage is full, so it couldn't save the question.", error: "Something went wrong on the robot, so the question was lost. Its own log has the details." };
const SPEECH_REASONS = { tts_unavailable: "the robot's speech isn't running.", playback_failed: "the robot's speaker isn't working." };
const reasonText = (outcome, reason) => REASONS[reason] || (outcome === "stopped" ? "Stopped." : "The robot couldn't answer.");

// ---- The answer being written ----
// base is the text the robot had saved when this console last read the chat, up to piece baseNext; pieces holds
// every chat.delta since, by index. The text shown is base plus the pieces that follow it without a gap.
const newTurn = (turnId, conversationId) => ({ turn_id: turnId, conversation_id: conversationId || null, base: "", baseNext: 0, pieces: new Map() });
function turnEnd(t) {
    let i = t.baseNext;
    while (t.pieces.has(i)) i++;
    return i;
}
function turnText(t) {
    let s = t.base;
    for (let i = t.baseNext; t.pieces.has(i); i++) s += t.pieces.get(i);
    return s;
}
// A piece after a gap means one was missed: read the chat again. Only for the chat on screen, and not while it's
// being read anyway.
function checkGap() {
    const c = S.chat, t = c.turn;
    if (!t || t.conversation_id !== c.openId || c.loading) return;
    if (Math.max(-1, ...t.pieces.keys()) >= turnEnd(t)) askResync("a piece of the answer was missed");
}

// ---- Events ----
function chatTurn(d) {
    const c = S.chat, follow = following();
    c.turn = newTurn(d.turn_id, d.conversation_id);
    // A stop sent while a spoken question was still being worked out stays a stop
    if (d.turn_id !== c.turnId) c.stopping = false;
    c.note = null;
    let item = c.list.find((x) => x.id === d.conversation_id);
    if (item) c.list = [item, ...c.list.filter((x) => x !== item)];
    else c.list.unshift(item = { id: d.conversation_id, title: d.title || chatTitle(d.text || ""), messages: 0 });
    item.last_at = Date.now();
    // A turn makes its chat the robot's current one (D5); chat.active says so too
    c.activeId = d.conversation_id;
    if (follow && c.openId !== d.conversation_id) showChat(d.conversation_id);
    if (c.openId === d.conversation_id && !c.msgs.some((m) => isUser(m) && m.turn_id === d.turn_id)) {
        c.msgs.push({ turn_id: d.turn_id, role: "user", text: d.text || "", source: d.source, files: Array.isArray(d.files) ? d.files : [], local: true });
    }
    // A question with files can change what the robot reads (FA2a): its pin line is read again
    if (c.openId === d.conversation_id && Array.isArray(d.files) && d.files.length) loadOpen({ quiet: true });
    chatChanged();
}
function chatDelta(d) {
    const c = S.chat, t = c.turn;
    if (!t || t.turn_id !== d.turn_id) {
        if (!c.done.has(d.turn_id)) askResync("an answer this console didn't know about");
        return;
    }
    if (typeof d.index !== "number" || d.index < t.baseNext) return;
    t.pieces.set(d.index, d.text || "");
    checkGap();
    if (t.conversation_id === c.openId) chatChanged();
}
function chatDone(d) {
    const c = S.chat;
    c.done.set(d.turn_id, d);
    if (c.done.size > 20) c.done.delete(c.done.keys().next().value);
    if (c.turn?.turn_id === d.turn_id) c.turn = null;
    // The writing ended; the robot may still be speaking, so the composer waits for robot.state idle (§2.1)
    if (c.openId === d.conversation_id) applyDone(c.msgs, d);
    chatChanged();
}
// A line of the robot's welcome (step 8): an answer without a question
function chatSaid(d) {
    const c = S.chat;
    if (c.openId !== d.conversation_id || c.msgs.some((m) => m.turn_id === d.turn_id)) return;
    c.msgs.push({ turn_id: d.turn_id, role: "assistant", text: d.text || "", source: "routine", status: "done", local: true });
    chatChanged();
}
// The same from a row of chat.get, for an answer whose chat.done came before this console connected
function chatEnded(row, conversationId) {
    const c = S.chat;
    c.done.set(row.turn_id, { turn_id: row.turn_id, conversation_id: conversationId, outcome: row.status, reason: row.reason || "", text: row.text || "", truncated: !!row.truncated });
    c.turn = null;
}
// The final answer replaces what was drawn: the row is updated, or added if this console never had it
function applyDone(msgs, d) {
    const fields = { text: d.text || "", status: d.outcome, reason: d.reason || "", truncated: !!d.truncated };
    const row = msgs.find((m) => !isUser(m) && m.turn_id === d.turn_id);
    if (row) Object.assign(row, fields);
    else msgs.push(Object.assign({ turn_id: d.turn_id, role: "assistant", local: true }, fields));
}
function chatUpdated(d) {
    const c = S.chat;
    if (d.deleted) {
        const gone = d.conversation_id ? [d.conversation_id] : c.list.map((x) => x.id);
        c.list = c.list.filter((x) => !gone.includes(x.id));
        if (gone.includes(c.openId) || (!d.conversation_id && c.openId)) showChat(null);
    }
    refreshList();
    chatChanged();
}
// The robot's current chat moved (chat.active). A tab that follows goes with it; a tab that was offline when it
// moved (activeId undefined after a reconnect) just notes it.
function setActive(id) {
    const c = S.chat, follow = c.activeId !== undefined && id !== c.activeId && following();
    c.activeId = id;
    if (follow && c.openId !== id) showChat(id);
    chatChanged();
}
function robotStateEvent(d) {
    const c = S.chat;
    c.state = d.state || "idle";
    c.turnId = inTurn() ? d.turn_id || null : null;
    if (!inTurn()) {
        c.stopping = false;
        // Idle (or welcome) comes after chat.done. A turn still open here ended without this console seeing it: read it again.
        if (c.turn) { c.turn = null; loadOpen({ quiet: true }); }
    }
    chatChanged();
}
// ---- Voice events (step 6, ../plans/step-6-voice.md §2.3) ----
function chatListening() {
    S.chat.note = null;
    chatChanged();
}
// Only nothing and failed say something: heard is followed by chat.turn, cancelled was someone's Stop. The line is
// above the message box in every console until the next question or listening, or until another chat is opened there
// (Kevin, 2 Dec).
function chatListenDone(d) {
    const c = S.chat;
    if (d.outcome === "nothing") c.note = { text: "The robot didn't hear anything." };
    else if (d.outcome === "failed") c.note = { text: LISTEN_REASONS[d.reason] || "The robot couldn't listen.", failed: true };
    chatChanged();
}
// An answer that couldn't be spoken says so under its text; not saved, so it goes with a reload (Kevin, 2 Dec)
function robotSpeechDone(d) {
    const c = S.chat;
    if (d.outcome !== "failed") return;
    const why = SPEECH_REASONS[d.reason] || "something went wrong with the robot's speech.";
    c.unspoken.set(d.turn_id, (c.speechOf === d.turn_id ? "The robot couldn't finish speaking this answer: " : "Not spoken: ") + why);
    if (c.unspoken.size > 20) c.unspoken.delete(c.unspoken.keys().next().value);
    chatChanged();
}
function onEventGap() {
    if (!hasChat()) return;
    log("info", "missed some events from the robot; reading the chat again");
    resyncChat();
}
function askResync(why) {
    log("info", `${why}; reading the chat again`);
    resyncChat();
}

// ---- Reading the robot's chats ----
// Moves this console to chat id (null: a blank new chat) without reading it
function moveTo(id) {
    const c = S.chat;
    Object.assign(c, { openId: id, msgs: [], more: false, error: "", loading: false, paging: false, pinned: null, note: null });
}
function showChat(id) {
    moveTo(id);
    if (id) loadOpen();
    chatChanged();
}
function applyStatus(r) {
    const c = S.chat;
    c.available = r.available !== false;
    c.reason = r.reason || "";
    c.state = r.state || "idle";
    c.turnId = inTurn() ? r.turn_id || null : null;
    // Only thinking and speaking can have an answer being written. While speaking it may be finished already: then
    // loadOpen() finds its row ended.
    const writing = c.state === "thinking" || c.state === "speaking";
    if (writing && r.turn_id && !c.done.has(r.turn_id)) {
        if (c.turn?.turn_id !== r.turn_id) c.turn = newTurn(r.turn_id, r.conversation_id);
    } else if (!writing) c.turn = null;
    if (!inTurn()) c.stopping = false;
    if ("active_id" in r) applyActive(r.active_id ?? null);
}
function applyList(r) {
    const c = S.chat;
    c.list = Array.isArray(r.chats) ? r.chats : [];
    if ("active_id" in r) applyActive(r.active_id ?? null);
}
// The robot's current chat, read rather than announced: follow it only if it moved, without reading the chat twice.
// So a blank chat ("+") stays blank on a re-read, and after connecting the robot's chat opens (activeId starts null).
function applyActive(id) {
    const c = S.chat, follow = c.activeId !== undefined && id !== c.activeId && following();
    c.activeId = id;
    if (follow && c.openId !== id) moveTo(id);
}
let resyncing = null, resyncAgain = false;
async function resyncChat(opts = {}) {
    if (!C.connected || !hasChat()) { chatChanged(); return; }
    if (resyncing) { resyncAgain = true; return resyncing; }
    const c = S.chat;
    resyncing = (async () => {
        const st = await send("chat.status", {}, opts);
        if (S.chat !== c) return;
        if (st?.ok && st.result) applyStatus(st.result);
        const ls = await send("chat.list", {}, opts);
        if (S.chat !== c) return;
        if (ls?.ok && ls.result) applyList(ls.result);
        c.known = true;
        if (c.openId) await loadOpen(opts);
        chatChanged();
    })();
    try { await resyncing; } finally { resyncing = null; }
    if (resyncAgain) { resyncAgain = false; await resyncChat(opts); }
}
// Every 10 s while an answer runs: covers a lost chat.done (S3-44)
setInterval(() => {
    if (C.connected && S.chat.known && (answering() || S.chat.turn)) resyncChat({ quiet: true });
}, 10000);
let listing = false;
async function refreshList() {
    if (listing) return;
    listing = true;
    const c = S.chat, a = await send("chat.list", {}, { quiet: true });
    listing = false;
    if (S.chat !== c || !a?.ok || !a.result) return;
    applyList(a.result);
    chatChanged();
}
// Reads the newest messages of the chat on screen. Rows this console added from events and the robot's reply
// didn't have yet are kept; answers that ended while it was read are applied again.
async function loadOpen(opts = {}) {
    const c = S.chat, id = c.openId;
    if (!id) return;
    c.loading = true;
    const a = await send("chat.get", { id, limit: CHAT_PAGE }, opts);
    if (S.chat !== c || c.openId !== id) return;
    c.loading = false;
    if (!a) return;
    if (!a.ok) {
        // An unknown chat: deleted while this console wasn't looking (but not the one being answered in)
        if (a.code === "INVALID_ARGS" && c.turn?.conversation_id !== id) { c.list = c.list.filter((x) => x.id !== id); showChat(null); }
        return;
    }
    const r = a.result || {}, rows = (r.messages || []).slice().sort((x, y) => x.id - y.id);
    const has = (m) => rows.some((x) => x.turn_id === m.turn_id && isUser(x) === isUser(m));
    c.msgs = rows.concat(c.msgs.filter((m) => m.local && !has(m)));
    c.more = !!r.more;
    c.pinned = r.pinned && typeof r.pinned === "object" ? r.pinned : null;
    for (const d of c.done.values()) if (d.conversation_id === id) applyDone(c.msgs, d);
    const st = r.streaming;
    // A turn this console took for running whose answer is already whole (it is being spoken)
    const ended = c.turn && st?.turn_id !== c.turn.turn_id && rows.find((m) => !isUser(m) && m.turn_id === c.turn.turn_id && m.status !== "streaming");
    if (ended) chatEnded(ended, id);
    if (st && st.turn_id && !c.done.has(st.turn_id)) {
        if (c.turn?.turn_id !== st.turn_id) c.turn = newTurn(st.turn_id, id);
        const row = rows.find((m) => !isUser(m) && m.turn_id === st.turn_id);
        Object.assign(c.turn, { conversation_id: id, base: row?.text || "", baseNext: st.next_index || 0 });
    }
    checkGap();
    chatChanged();
}
// Older messages, when the chat is scrolled to the top
async function loadOlder() {
    const c = S.chat, id = c.openId;
    if (!id || !c.more || c.paging || c.loading) return;
    const ids = c.msgs.map((m) => m.id).filter((n) => typeof n === "number");
    if (!ids.length) return;
    c.paging = true;
    const a = await send("chat.get", { id, before: Math.min(...ids), limit: CHAT_PAGE });
    if (S.chat !== c || c.openId !== id) return;
    c.paging = false;
    if (!a?.ok || !a.result) return;
    const rows = (a.result.messages || []).filter((m) => !c.msgs.some((x) => x.id === m.id)).sort((x, y) => x.id - y.id);
    c.msgs = rows.concat(c.msgs);
    c.more = !!a.result.more;
    renderChat({ keepPlace: true });
}

// ---- Drawing ----
const fmtSize = (b) => b < 1024 ? `${b} B` : b < 1048576 ? `${Math.round(b / 1024)} KB` : `${(b / 1048576).toFixed(1)} MB`;
const via = (icon, text) => `<span class="via"><svg class="ic"><use href="#${icon}"/></svg>${text}</span>`;
const DOTS = '<span class="dots" aria-label="Thinking"><i></i><i></i><i></i></span>';

function md(t) {
    const inline = (s) => s.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
    let html = "", list = null;
    for (const ln of esc(t).split("\n")) {
        let m;
        if ((m = ln.match(/^\d+\. (.*)/))) { if (list !== "ol") { html += (list ? `</${list}>` : "") + "<ol>"; list = "ol"; } html += `<li>${inline(m[1])}</li>`; }
        else if ((m = ln.match(/^- (.*)/))) { if (list !== "ul") { html += (list ? `</${list}>` : "") + "<ul>"; list = "ul"; } html += `<li>${inline(m[1])}</li>`; }
        else { if (list) { html += `</${list}>`; list = null; } if (ln.trim()) html += `<p>${inline(ln)}</p>`; }
    }
    return html + (list ? `</${list}>` : "");
}
// An answer: live while it's being written, then its final text with a note when it ended early or was shortened
function replyHTML(m, live) {
    const t = S.chat.turn;
    if (live) {
        const text = turnText(t);
        // The cursor goes at the end of the last paragraph, not on a line of its own
        const body = text ? md(text).replace(/(<\/(?:p|li)>(?:<\/[ou]l>)?)$/, (end) => '<span class="cursor"></span>' + end) : DOTS;
        return `<div class="msg ai" data-turn="${esc(t.turn_id)}" data-live="1">${body}${unspokenHTML(t.turn_id)}</div>`;
    }
    const ended = m.status === "failed" || m.status === "stopped";
    const note = ended ? `<p class="${m.status === "failed" ? "form-err" : "msg-note"}">${esc(reasonText(m.status, m.reason))}</p>`
        : m.truncated ? '<p class="msg-note" title="The answer reached its length limit, so its unfinished last sentence was left out">Shortened</p>' : "";
    return `<div class="msg ai" data-turn="${esc(m.turn_id || "")}" data-status="${esc(m.status || "")}">${md(m.text || "")}${note}${unspokenHTML(m.turn_id)}</div>`;
}
const unspokenHTML = (turnId) => (S.chat.unspoken.has(turnId) ? `<p class="msg-note">${esc(S.chat.unspoken.get(turnId))}</p>` : "");
function msgHTML(m) {
    if (isUser(m)) return `<div class="msg user" data-turn="${esc(m.turn_id || "")}">${m.source === "voice" ? via("i-mic", "Spoken") : ""}${filesHTML(m)}<p>${esc(m.text || "").replace(/\n/g, "<br>")}</p></div>`;
    const t = S.chat.turn;
    return replyHTML(m, !!t && m.turn_id === t.turn_id);
}
function messagesHTML() {
    const c = S.chat;
    if (C.connected && S.robot.verbs.size && !hasChat()) return `<div class="chat-empty"><p><strong>This robot's software has no chat yet.</strong></p><p>Its rsc-host needs the chat from step 3.</p></div>`;
    if (c.known && !c.available) return `<div class="chat-empty"><p><strong>Chat isn't available on this robot.</strong></p>${c.reason ? `<p>${esc(c.reason)}</p>` : ""}</div>`;
    if (!c.openId) return `<div class="chat-empty"><p>Ask the robot something. The chat is saved on the robot, and every console connected to it sees it.</p></div>`;
    let html = c.more ? `<p class="chat-more">${c.paging ? "Loading earlier messages…" : "Scroll up for earlier messages"}</p>` : "";
    html += c.msgs.map(msgHTML).join("");
    // The answer being written in this chat, before this console has a row for it
    const t = c.turn;
    if (t && t.conversation_id === c.openId && !c.msgs.some((m) => !isUser(m) && m.turn_id === t.turn_id)) html += replyHTML(null, true);
    if (!c.msgs.length && !t && c.loading) html += `<div class="msg ai">${DOTS}</div>`;
    return html;
}
// Grouped by day in the robot's own order (newest first, by message, not by clock: CH13)
function chatGroup(at) {
    const day = (d) => new Date(d).setHours(0, 0, 0, 0);
    const days = Math.round((day(Date.now()) - day(at)) / 86400000);
    return days <= 0 ? "Today" : days === 1 ? "Yesterday" : days < 7 ? "Previous 7 days" : "Older";
}
function chatListHTML() {
    const c = S.chat;
    let html = "", group = "";
    for (const x of c.list) {
        const g = chatGroup(toMs(x.last_at ?? x.created_at));
        if (g !== group) { html += `<p class="side-label">${g}</p>`; group = g; }
        const title = x.title || "Chat", robots = x.id === c.activeId;
        html += `<div class="chat-row"><button type="button" class="chat-item" data-act="openChat:${esc(x.id)}"${x.id === c.openId ? ' aria-current="page"' : ""} title="${esc(title)}"><span class="ct">${esc(title)}</span>${robots ? '<span class="robot-mark" title="The robot\'s current chat">Robot\'s chat</span>' : ""}</button>` +
            `<button type="button" class="icon-btn sm chat-del" data-act="deleteChat:${esc(x.id)}" aria-label="Delete ${esc(title)}" title="Delete this chat"><svg class="ic"><use href="#i-trash"/></svg></button></div>`;
    }
    return html;
}
function renderChatLists() {
    const html = chatListHTML(), el = $("#chatSideList");
    if (el._html !== html) { el._html = html; el.innerHTML = html; }
}

// ---- The chat list: a sidebar on every width (RV12, RQ4a–e, Kevin 21 Nov) ----
// Its button sits at the left of the chat's header. On wide screens it is a column beside the conversation, open at
// first; open or closed and its width are remembered in this browser (S.ui.chats, rsc.app.ui). On phones it is a
// drawer over the chat, closed at every start, that closes again after picking a chat or tapping outside. The burger
// menu has no chats (RV11); the "+" by the chat's name shows only on phones (RV10).
let chatDrawer = false;
const chatSideOpen = () => (phone.matches ? chatDrawer : S.ui.chats.open);
function applyChatSide() {
    const open = chatSideOpen(), page = $("#pageChat"), b = $("#chatSideBtn"), label = open ? "Hide the chat list" : "Show the chat list";
    page.dataset.side = open ? "open" : "closed";
    page.style.setProperty("--side-w", S.ui.chats.w + "px");
    $("#chatSide").inert = !open;
    $("#chatSideScrim").hidden = !(open && phone.matches);
    b.setAttribute("aria-expanded", String(open));
    b.setAttribute("aria-label", label);
    b.title = label;
    $("#chatSideGrip").setAttribute("aria-valuenow", String(S.ui.chats.w));
}
function setChatSide(open) {
    if (phone.matches) chatDrawer = open;
    else { S.ui.chats.open = open; saveUI(); }
    applyChatSide();
}
// After picking a chat on a phone, the drawer gets out of the way
const closeChatDrawer = () => { if (chatDrawer) { chatDrawer = false; applyChatSide(); } };
function setChatSideWidth(w, save) {
    S.ui.chats.w = Math.round(clamp(w, CHAT_SIDE.min, CHAT_SIDE.max));
    applyChatSide();
    if (save) saveUI();
}
phone.addEventListener("change", () => { chatDrawer = false; applyChatSide(); });
// Drag its edge to resize it; double-click the edge for the usual width; the arrow keys work too
const sideGrip = $("#chatSideGrip");
sideGrip.setAttribute("aria-valuemin", String(CHAT_SIDE.min));
sideGrip.setAttribute("aria-valuemax", String(CHAT_SIDE.max));
sideGrip.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const sx = e.clientX, sw = S.ui.chats.w;
    sideGrip.setPointerCapture(e.pointerId);
    const move = (ev) => setChatSideWidth(sw + (ev.clientX - sx), false);
    const up = () => {
        sideGrip.removeEventListener("pointermove", move);
        sideGrip.removeEventListener("pointerup", up);
        sideGrip.removeEventListener("pointercancel", up);
        saveUI();
    };
    sideGrip.addEventListener("pointermove", move);
    sideGrip.addEventListener("pointerup", up);
    sideGrip.addEventListener("pointercancel", up);
});
sideGrip.addEventListener("dblclick", () => setChatSideWidth(CHAT_SIDE.def, true));
sideGrip.addEventListener("keydown", (e) => {
    const d = { ArrowLeft: -24, ArrowRight: 24 }[e.key];
    if (!d) return;
    e.preventDefault();
    setChatSideWidth(S.ui.chats.w + d, true);
});
applyChatSide();
// Redraws the open chat. It stays scrolled to the bottom if it was there; keepPlace keeps what you were reading
// when older messages are added above.
function renderChat(opts = {}) {
    renderChatLists();
    renderComposer();
    if (S.view !== "chat") return;
    const c = S.chat, sc = $("#chatScroll"), box = $("#chatMsgs");
    const atBottom = sc.scrollHeight - sc.scrollTop - sc.clientHeight < 60, fromBottom = sc.scrollHeight - sc.scrollTop;
    $("#chatTitle").textContent = c.openId ? c.list.find((x) => x.id === c.openId)?.title || "Chat" : "New chat";
    renderPin();
    const html = messagesHTML();
    if (box._html !== html) { box._html = html; box.innerHTML = html; }
    if (opts.keepPlace) sc.scrollTop = sc.scrollHeight - fromBottom;
    else if (atBottom || opts.bottom) sc.scrollTop = sc.scrollHeight;
    render();
}
const chatChanged = () => renderChat();
$("#chatScroll").addEventListener("scroll", () => { if ($("#chatScroll").scrollTop < 40) loadOlder(); });

// ---- The composer ----
// Send and Stop follow the robot, not this console's own request: while the robot answers, every console shows Stop
// and can stop it, and nobody can send (C1, C4, S3-49). The talk and attach buttons stay hidden until the robot has
// their verbs: chat.listen (step 6); files (js/files.js) with chat.file.delete (step 4). Send waits while a picked
// file is still uploading.
// While the robot listens, works out what was said or speaks, that shows in place of the message box in every
// console, whichever chat is open (Kevin, 2 Dec); what was typed there stays. So does the welcome, which has nothing to
// stop: Send stays, disabled (S8-35).
const VOICE_STATES = { listening: "Listening…", transcribing: "Working out what you said…", speaking: "Speaking…", welcome: "Welcoming a new user" };
function renderComposer() {
    const c = S.chat, b = $("#chatSend"), ta = $("#chatInput"), listening = c.state === "listening", voice = VOICE_STATES[c.state] || "";
    const can = C.connected && hasChat() && c.available, busy = answering(), stop = inTurn();
    b.innerHTML = stop ? `<svg class="ic"><use href="#i-stop"/></svg><span>${c.stopping ? "Stopping" : "Stop"}</span>` : '<svg class="ic"><use href="#i-send"/></svg><span>Send</span>';
    b.classList.toggle("primary", !stop);
    b.disabled = !can || (stop ? !supports("chat.stop") || c.stopping : busy || c.sending || uploading());
    b.title = listening || c.state === "transcribing" ? "Cancel the question" : stop ? "Stop the robot's answer" : !busy && uploading() ? "Waiting for the files to upload" : "";
    ta.disabled = !can || busy;
    ta.placeholder = C.connected && S.robot.verbs.size && !hasChat() ? "This robot's software has no chat yet"
        : c.known && !c.available ? "Chat isn't available on this robot" : busy ? "The robot is answering"
        : picked.length ? "Ask something about the file" : "Ask your study companion…";
    ta.hidden = !!voice;
    $("#chatErr").textContent = c.error;
    $("#chatErr").hidden = !c.error;
    const note = $("#chatNote");
    note.textContent = c.note?.text || "";
    note.hidden = !c.note;
    note.classList.toggle("form-err", !!c.note?.failed);
    const vs = $("#voiceState");
    vs.hidden = !voice;
    vs.dataset.state = voice ? c.state : "";
    $("#voiceText").textContent = voice;
    const mic = $("#micBtn");
    mic.hidden = !S.robot.verbs.has("chat.listen");
    mic.classList.toggle("rec", listening);
    // Any console's click ends listening; starting needs an idle robot and no attached files, which chat.listen can't
    // carry (Kevin, 2 Dec)
    mic.disabled = !can || (listening ? c.ending || c.stopping : busy || c.asking || c.sending || picked.length > 0);
    mic.setAttribute("aria-pressed", String(listening));
    const label = listening ? "Stop listening and send" : !busy && picked.length ? "Files go with a typed question. Send or remove them to talk." : "Talk to the robot";
    mic.setAttribute("aria-label", label);
    mic.title = label;
    const clip = $('[data-act="attach"]');
    clip.hidden = !hasFiles();
    clip.disabled = !can || busy || picked.length >= FILES_PER_QUESTION;
    renderFiles();
}
// The question shows when the robot's chat.turn arrives, in every console including this one (S3-48). If the
// robot refuses it, the text stays in the box.
async function sendChat() {
    const c = S.chat, ta = $("#chatInput"), text = ta.value.trim();
    if (!text || answering() || c.sending || c.asking || uploading()) return;
    c.sending = true;
    c.error = "";
    renderComposer();
    const args = { text }, fileIds = picked.filter((f) => f.state === "done").map((f) => f.id);
    if (c.openId) args.conversation_id = c.openId;
    if (fileIds.length) args.file_ids = fileIds;
    const a = await send("chat.send", args);
    if (S.chat !== c) return;
    c.sending = false;
    if (a?.ok) {
        if (ta.value.trim() === text) { ta.value = ""; ta.style.height = "auto"; }
        sentFiles(fileIds);
        // "+" then send: the new chat is this console's, even if its chat.turn hasn't arrived yet
        const id = a.result?.conversation_id;
        if (!c.openId && id) moveTo(id);
    } else {
        c.error = !a ? "Not sent: the connection to the robot closed."
            : a.code === "PERIPHERAL_BUSY" ? (welcoming() ? robotSays(a) : "Not sent: the robot is answering.")
            : a.code === "BAD_FILE" ? "Not sent: the robot doesn't have one of the attached files any more. Remove it and attach it again."
            : `Not sent: ${a.message || a.code}`;
    }
    chatChanged();
}
function stopAnswer() {
    const c = S.chat;
    c.stopping = true;
    renderComposer();
    const turnId = c.turnId || c.turn?.turn_id;
    send("chat.stop", turnId ? { turn_id: turnId } : {}, { urgent: true }).then((a) => {
        if (S.chat !== c) return;
        // Not stopped (it had already ended, or the connection closed): Stop is free again; robot.state settles it
        if (!a?.ok || a.result?.stopped === false) { c.stopping = false; renderComposer(); }
    });
}
$("#composer").addEventListener("submit", (e) => {
    e.preventDefault();
    if (inTurn()) stopAnswer();
    else sendChat();
});
$("#chatInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (!answering()) $("#composer").requestSubmit(); }
});
$("#chatInput").addEventListener("input", (e) => { const t = e.target; t.style.height = "auto"; t.style.height = Math.min(t.scrollHeight, 140) + "px"; });

// ---- Voice (step 6) ----
// The robot listens with its own microphone: this console only asks it to (chat.listen) and, on a second click from
// any console, to end the question (chat.listen.stop). Everything after that comes as events, as for the robot's own
// button. The question goes into the open chat, or a new one from a blank "+" (V7). Only Stop cancels (Kevin, 2 Dec);
// opening chats, changing page and Escape don't disturb the robot.
const listenOnRobot = (conversationId) => send("chat.listen", conversationId ? { conversation_id: conversationId } : {});
async function startListening() {
    const c = S.chat;
    if (answering() || c.asking || c.sending || picked.length) return;
    c.asking = true;
    c.error = "";
    renderComposer();
    const a = await listenOnRobot(c.openId);
    if (S.chat !== c) return;
    const why = a?.ok ? "" : await listenError(a);
    if (S.chat !== c) return;
    c.asking = false;
    c.error = why;
    chatChanged();
}
// Why the robot refused to listen. Speech recognition being down has its own message (DT5); the robot's other
// reasons share its error code, so chat.status says which it is.
async function listenError(a) {
    if (!a) return "Not listening: the connection to the robot closed.";
    if (a.code === "PERIPHERAL_BUSY") return welcoming() ? robotSays(a) : "Not listening: the robot is answering.";
    if (a.code === "PERIPHERAL_UNAVAILABLE") {
        const st = await send("chat.status", {}, { quiet: true });
        if (st?.result?.voice?.stt?.ready === false) return STT_DOWN;
    }
    return `Not listening: ${a.message || a.code}`;
}
async function endListening() {
    const c = S.chat;
    if (c.ending) return;
    c.ending = true;
    renderComposer();
    await send("chat.listen.stop", c.turnId ? { turn_id: c.turnId } : {}, { urgent: true });
    c.ending = false;
    if (S.chat === c) chatChanged();
}
onDisconnect.push(() => renderComposer());

// ---- Asking before deleting ----
let confirmRun = null;
function askFirst({ title, body, go, run }) {
    $("#confirmH").textContent = title;
    $("#confirmBody").textContent = body;
    $("#confirmGo").textContent = go;
    confirmRun = run;
    openModal("#confirmBg", '[data-act="closeConfirm"]');
}

// ---- Chat settings (Settings page, S3-50) ----
// The prompt shown when the robot uses its default is the default itself; saving the default text saves "",
// which means "use the default", so a later change to the default still applies.
const shownPrompt = () => S.settings.prompt || S.settings.defaultPrompt;
const promptIsDefault = () => !S.settings.prompt || S.settings.prompt === S.settings.defaultPrompt;
function promptError(msg) {
    $("#promptErr").textContent = msg;
    $("#promptErr").hidden = !msg;
}
async function savePrompt(el) {
    const st = S.settings, text = st.draft.trim() === st.defaultPrompt.trim() ? "" : st.draft;
    promptError("");
    const a = await send("settings.set", { system_prompt: text });
    if (a?.ok) { if (a.result) applySettings(a.result); flash(el, "Saved"); }
    else promptError(a ? `Not saved: ${a.message || a.code}` : "Not saved: the connection to the robot closed.");
    render();
}
async function resetPrompt(el) {
    const st = S.settings;
    promptError("");
    if (!promptIsDefault()) {
        const a = await send("settings.set", { system_prompt: "" });
        if (!a?.ok) { promptError(a ? `Not reset: ${a.message || a.code}` : "Not reset: the connection to the robot closed."); return; }
        if (a.result) applySettings(a.result);
    }
    st.draft = st.defaultPrompt;
    flash(el, "Default");
    render();
}

Object.assign(ACTIONS, {
    chatSide: { run: (arg) => setChatSide(arg === "close" ? false : !chatSideOpen()) },
    // In the welcome, questions go only into its own chat: the console that started it greys the rest (S8-45)
    openChat: { off: (id) => isStarter() && id !== S.startedRun.chatId && WELCOME_CHATS, run: (id) => { closeChatDrawer(); if (id !== S.chat.openId) showChat(id); else renderChat({ bottom: true }); } },
    // "+" stays in this console until the first question makes the chat on the robot (C8, S3-06)
    newChat: { verb: "chat.send", off: () => isStarter() && WELCOME_CHATS, run: () => { closeChatDrawer(); showChat(null); $("#chatInput").focus(); } },
    deleteChat: {
        verb: "chat.delete",
        run: (id) => {
            const title = S.chat.list.find((x) => x.id === id)?.title || "this chat";
            askFirst({
                title: "Delete this chat?", go: "Delete chat",
                body: `"${title}" is deleted from the robot, for every console. If the robot is answering in it, the answer stops. This can't be undone.`,
                run: () => send("chat.delete", { id }).then((a) => { if (a?.ok) chatUpdated({ conversation_id: id, deleted: true }); }),
            });
        },
    },
    deleteAllChats: {
        verb: "chat.delete_all",
        run: () => askFirst({
            title: "Delete all chats on the robot?", go: "Delete all chats",
            body: "Every chat saved on the robot is deleted, for every console, and an answer being written stops. This can't be undone.",
            run: () => send("chat.delete_all", { confirm: true }).then((a) => { if (a?.ok) chatUpdated({ deleted: true }); }),
        }),
    },
    confirmGo: { run: () => { $("#confirmBg").hidden = true; const f = confirmRun; confirmRun = null; f?.(); } },
    closeConfirm: { run: () => { $("#confirmBg").hidden = true; confirmRun = null; } },
    savePrompt: { verb: "settings.set", off: () => !S.settings.known || S.settings.draft === shownPrompt(), run: (arg, el) => savePrompt(el) },
    resetPrompt: { verb: "settings.set", off: () => !S.settings.known || (promptIsDefault() && S.settings.draft === S.settings.defaultPrompt), run: (arg, el) => resetPrompt(el) },
    voice: { run: () => (S.chat.state === "listening" ? endListening() : startListening()) },
});
