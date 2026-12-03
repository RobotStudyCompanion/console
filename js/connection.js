// RSC Console · Sockets to the robot: opening them, commands and acks, the stop socket, disconnect.
"use strict";

// ---- Connection ----
// evSeq: the seq of the last event received. The host numbers every event it publishes, so a jump means this
// console missed some (the host drops events for a slow client); the chat then reads itself again (S3-44).
const C = { ws: null, ctl: null, seq: 0, evSeq: null, pending: new Map(), connected: false, expectClose: "", reconnecting: false };
const supports = (verb) => !S.robot.verbs.size || S.robot.verbs.has(verb);
// Run when the main connection closes, with the note to show and whether the close was intended (Disconnect,
// a restart or shutdown); each feature adds its own clean-up
const onDisconnect = [];

// Resolves with an open socket, or rejects. The browser can't tell a wrong
// token from an unreachable robot: both arrive as a plain close (host.md §2.1).
function openSocket(host, port, token, ms = 6000) {
    return new Promise((resolve, reject) => {
        let ws;
        try { ws = new WebSocket(`ws://${host}:${port}/`, ["bearer", token]); }
        catch (exc) { reject(exc); return; }
        const t = setTimeout(() => { try { ws.close(); } catch {} reject(new Error("timed out")); }, ms);
        ws.onerror = () => {};
        ws.onclose = () => { clearTimeout(t); reject(new Error("closed")); };
        ws.onopen = () => { clearTimeout(t); ws.onclose = null; resolve(ws); };
    });
}

// Sends a command and resolves with its ack, or with null if the connection is gone.
// `urgent` uses the stop socket when it is open. `quiet` logs only a failure, for the chat's regular re-read.
function send(verb, args = {}, opts = {}) {
    const ws = opts.urgent && C.ctl && C.ctl.readyState === WebSocket.OPEN ? C.ctl : C.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) { if (!opts.quiet) log("err", `not connected (${verb})`); return Promise.resolve(null); }
    const id = "c" + (++C.seq);
    const msg = { type: "cmd", id, verb, args };
    if (!opts.quiet) log("sent", verb + (Object.keys(args).length ? " " + JSON.stringify(args) : ""), msg);
    ws.send(JSON.stringify(msg));
    return new Promise((resolve) => C.pending.set(id, { verb, resolve, ws, quiet: !!opts.quiet }));
}

function onMessage(e, main) {
    let msg;
    try { msg = JSON.parse(e.data); }
    catch { log("err", `unreadable message from the robot: ${String(e.data).slice(0, 120)}`); return; }
    if (msg.type === "ack") {
        const p = C.pending.get(msg.id);
        C.pending.delete(msg.id);
        const verb = p ? p.verb : msg.id || "?";
        if (msg.ok) { if (!p?.quiet) log("ack", `${verb} ok`, msg); }
        else log("err", `${verb}: ${msg.code}${msg.message ? " · " + msg.message : ""}`, msg);
        if (msg.code === "PERIPHERAL_BUSY") refusedBusy(verb);
        if (p) p.resolve(msg);
    } else if (msg.type === "event") {
        // Every socket receives every event; handle them once, from the main socket
        if (!main) return;
        // One log line per turn (chat.turn, chat.done), not one per piece of the answer (S3-53)
        if (msg.topic !== "chat.delta") log("event", `${msg.topic} ${JSON.stringify(msg.data ?? {})}`, msg);
        const gap = typeof msg.seq === "number" && C.evSeq != null && msg.seq !== C.evSeq + 1;
        if (typeof msg.seq === "number") C.evSeq = msg.seq;
        applyEvent(msg.topic, msg.data || {});
        if (gap) { onEventGap(); readRoutine(); }
    } else {
        log("info", `unknown message: ${String(e.data).slice(0, 200)}`);
    }
}

// Opens the main socket and makes it this console's connection. Rejects if the robot can't be reached.
async function openRobot(host, port, token, ms) {
    log("info", `opening ws://${host}:${port}/`);
    const ws = await openSocket(host, port, token, ms);
    Object.assign(C, { ws, connected: true, expectClose: "", evSeq: null });
    ws.onmessage = (e) => onMessage(e, true);
    ws.onclose = onMainClose;
    log("info", `connected (subprotocol: ${ws.protocol})`);
}

// The second socket only ever carries stop commands, so they never wait behind a slow verb
async function openStopSocket(host, port, token) {
    try {
        const ctl = await openSocket(host, port, token);
        if (!C.connected) { ctl.close(); return; }
        C.ctl = ctl;
        ctl.onmessage = (e) => onMessage(e, false);
        ctl.onclose = () => {
            if (C.ctl === ctl) C.ctl = null;
            // A stop sent on this socket gets no ack now: answer it with null, or "Stopping" would spin for good
            settlePending(ctl);
        };
    } catch {
        log("info", "stop channel unavailable; stop commands share the main connection");
    }
}

// Resolves with null the commands still waiting for an ack: those sent on socket `ws`, or all of them
function settlePending(ws) {
    for (const [id, p] of C.pending) {
        if (ws && p.ws !== ws) continue;
        C.pending.delete(id);
        p.resolve(null);
    }
}
function onMainClose(e) {
    const intended = !!C.expectClose;
    const note = C.expectClose || `Lost the connection to ${S.robot.host}${e.code ? ` (code ${e.code})` : ""}.`;
    log("info", `connection closed (code ${e.code}${e.reason ? ", " + e.reason : ""})`);
    C.connected = false;
    settlePending();
    for (const k of ["ctl", "ws"]) {
        const w = C[k];
        C[k] = null;
        if (w) { w.onclose = null; w.onmessage = null; try { w.close(); } catch {} }
    }
    onDisconnect.forEach((f) => f(note, intended));
}
function disconnect() {
    const host = S.robot.host;
    if (C.reconnecting) { stopReconnecting(`Disconnected from ${host}.`); return; }
    stopRobotQuietly();
    C.expectClose = `Disconnected from ${host}.`;
    log("info", "disconnected");
    const ws = C.ws;
    setTimeout(() => { try { ws && ws.close(); } catch {} }, 150);
}
// Before leaving. A host with robot.stop_all stops what this connection started by itself, so nothing is sent there:
// a stop from here would stop every console's flippers, and the waiting routine's (S7-48). An older host, or one whose
// verbs aren't known yet, gets flippers stopped and holds released, without waiting for replies.
function stopRobotQuietly() {
    if (S.robot.verbs.has("robot.stop_all")) return;
    send("flipper.stop_all", {}, { urgent: true });
    send("servo.hold.stop", {}, { urgent: true });
}
addEventListener("pagehide", () => { if (C.connected) stopRobotQuietly(); });

// What the connect page says after the robot was told to restart or shut down
const powerNote = (action) => action === "reboot"
    ? `${S.robot.host} is restarting. It should be back in about a minute.`
    : `${S.robot.host} is shutting down. Someone has to reach its power supply to start it again.`;
