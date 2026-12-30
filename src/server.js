// TriagePulse Real-Time Twilio ConversationRelay Server + Live Telemetry Console (v3 — Codex R2 Hardened).
// Key v3 upgrades:
//   - Stateful ClinicalBayScheduler with single-owner bay reservations, escalation release, and Van Mieghem (1995) Gc*mu promotion
//   - Single terminal transition helper `terminateCall()` shared by ESI-1, spoken nurse transfer, and DTMF 0 (zero post-`end` tokens)
//   - WebSocket `/ws` upgrade validates `X-Twilio-Signature` when `TWILIO_AUTH_TOKEN` is configured
//   - Strictly isolated Simulator (`simSessions` + `simScheduler`) vs Live Phone (`liveSessions` + `liveScheduler`)
//   - Clean interim/partial prompt buffering (overwrites cumulative interim, commits final once)
//   - Socket ownership check on disconnect (prevents reconnect race)

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LiteWebSocketServer as WebSocketServer } from "./ws-lite.js";

import {
  buildDeterministicVoiceReply,
  ClinicalBayScheduler,
  simulateVanMieghemSurge,
} from "./triage-engine.js";
import { verifyTwilioSignature } from "./twilio-security.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, "../public");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

function escapeXml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function maskPhone(raw) {
  const s = String(raw || "Caller");
  if (s.length <= 4) return s;
  return `***${s.slice(-4)}`;
}

async function streamLlmOrDeterministic(session, userPrompt, scheduler, onToken, signal) {
  const det = buildDeterministicVoiceReply(session, userPrompt, scheduler);
  const apiKey = process.env.OPENAI_API_KEY || "";

  // Hard safety invariant: ESI-1, ESI-2, and handoffs NEVER use unconstrained LLM generation!
  if (!apiKey || det.triage.esiLevel === 1 || det.triage.esiLevel === 2 || det.handoffAction) {
    const words = det.text.split(" ");
    for (let i = 0; i < words.length; i += 1) {
      if (signal?.aborted || session.isTerminal) return { aborted: true, ...det };
      onToken(words[i] + (i < words.length - 1 ? " " : ""), i === words.length - 1);
    }
    return { aborted: false, ...det };
  }

  try {
    const baseUrl = (process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "");
    const model = process.env.OPENAI_MODEL || "gpt-4o-mini";
    const systemPrompt =
      `You are TriagePulse, a calm clinical intake phone assistant. ` +
      `Ask only ONE short clarifying question in <= 30 words, zero markdown, no medical diagnoses, no math jargon. ` +
      `Deterministic guidance: ${det.text}`;

    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        stream: true,
        max_tokens: 75,
        temperature: 0.2,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
      }),
      signal,
    });

    if (!res.ok || !res.body) throw new Error(`LLM HTTP ${res.status}`);

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let full = "";

    while (true) {
      if (signal?.aborted || session.isTerminal) {
        reader.cancel().catch(() => {});
        return { aborted: true, ...det };
      }
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) {
        if (!line.startsWith("data: ")) continue;
        const raw = line.slice(6).trim();
        if (raw === "[DONE]") {
          if (!signal?.aborted && !session.isTerminal) {
            if (!full.trim()) onToken(det.text, true);
            else onToken("", true);
          }
          return { aborted: false, ...det, text: full.trim() ? full : det.text };
        }
        try {
          const parsed = JSON.parse(raw);
          const delta = parsed.choices?.[0]?.delta?.content;
          if (delta && !signal?.aborted && !session.isTerminal) {
            full += delta;
            onToken(delta, false);
          }
        } catch {
          // ignore partial SSE JSON
        }
      }
    }
    if (!signal?.aborted && !session.isTerminal) {
      if (!full.trim()) onToken(det.text, true);
      else onToken("", true);
    }
    return { aborted: false, ...det, text: full.trim() ? full : det.text };
  } catch (err) {
    if (signal?.aborted || session.isTerminal || err?.name === "AbortError") {
      return { aborted: true, ...det };
    }
    onToken(det.text, true);
    return { aborted: false, ...det };
  }
}

export function createTriagePulseServer() {
  // Strict separation: live phone sessions/bays vs browser simulator sessions/bays
  const liveSessions = new Map();
  const simSessions = new Map();
  const pendingHandoffs = new Map();
  const liveScheduler = new ClinicalBayScheduler();
  const simScheduler = new ClinicalBayScheduler();
  const telemetryClients = new Map(); // ws -> { authorizedLive: boolean }

  function broadcastTelemetry(event) {
    const isLivePhone = event.source === "phone";
    const payload = JSON.stringify({ ...event, ts: new Date().toISOString() });
    for (const [client, meta] of telemetryClients.entries()) {
      if (client.readyState !== 1) continue;
      // Strict privacy boundary: unauthenticated public telemetry NEVER receives live phone clinical events
      if (isLivePhone && !meta.authorizedLive) continue;
      client.send(payload);
    }
  }

  function createSession(store, callSid, from = "Caller", socket = null) {
    const session = {
      callSid,
      from: maskPhone(from),
      socket,
      stage: "COLLECTING_COMPLAINT",
      isTerminal: false,
      transcripts: [],
      promptFragments: [],
      lastPartialPrompt: "",
      triage: { status: "UNASSESSED", esiLevel: null, holdingCostPerHr: 20, matchedFlags: [] },
      dispatch: null,
      interruptCount: 0,
      lastTtftMs: 0,
      abortController: null,
    };
    store.set(callSid, session);
    return session;
  }

  /**
   * Single terminal transition helper shared by ESI-1, spoken nurse transfer, and DTMF 0.
   * Guarantees: active stream aborted immediately, zero post-`end` tokens, at most one `end` frame.
   */
  function terminateCall(ws, session, reason, spokenText, handoffPayload) {
    if (!session || session.isTerminal) return false;
    session.isTerminal = true;
    session.stage = "HANDOFF_REQUESTED";
    pendingHandoffs.set(session.callSid, { reason, createdAt: Date.now(), ...handoffPayload });

    if (session.abortController) {
      session.abortController.abort();
      session.abortController = null;
    }

    if (ws && ws.readyState === 1) {
      if (spokenText) {
        ws.send(JSON.stringify({ type: "text", token: spokenText, last: true }));
      }
      ws.send(
        JSON.stringify({
          type: "end",
          handoffData: JSON.stringify({ reason, callSid: session.callSid, ...handoffPayload }),
        }),
      );
    }
    return true;
  }

  function validateTwilioWebhook(req, rawBody = "", protoOverride = null) {
    if (!process.env.TWILIO_AUTH_TOKEN) {
      // Fail closed by default unless explicit local-dev/test flag is enabled
      return process.env.ALLOW_INSECURE_LOCAL_DEV === "1";
    }
    const params = rawBody ? Object.fromEntries(new URLSearchParams(rawBody)) : {};
    const sig = req.headers["x-twilio-signature"];
    const proto = protoOverride || req.headers["x-forwarded-proto"] || "https";
    const fullUrl = `${proto}://${process.env.PUBLIC_HOST || req.headers.host}${req.url}`;
    return verifyTwilioSignature(process.env.TWILIO_AUTH_TOKEN, fullUrl, params, sig);
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

    if (req.method === "GET" && url.pathname === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: "ok",
          service: "TriagePulse ConversationRelay v3",
          activeCalls: liveSessions.size,
          activeSimSessions: simSessions.size,
          liveBays: liveScheduler.getSnapshot(),
        }),
      );
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/bays") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, simBays: simScheduler.getSnapshot() }));
      return;
    }

    // Twilio Voice Webhook -> ConversationRelay TwiML
    if (url.pathname === "/twiml" && (req.method === "POST" || (req.method === "GET" && !process.env.TWILIO_AUTH_TOKEN))) {
      let rawBody = "";
      if (req.method === "POST") {
        for await (const chunk of req) rawBody += chunk;
        if (!validateTwilioWebhook(req, rawBody)) {
          res.writeHead(403, { "Content-Type": "text/plain" });
          res.end("Invalid Twilio signature");
          return;
        }
      }
      const host = process.env.PUBLIC_HOST || req.headers.host || "localhost:3000";
      const wsProto = host.startsWith("localhost") || host.startsWith("127.0.0.1") ? "ws" : "wss";
      const httpProto = wsProto === "wss" ? "https" : "http";
      const wsUrl = `${wsProto}://${host}/ws`;
      const handoffUrl = `${httpProto}://${host}/handoff`;
      const welcome =
        "Hello, this is TriagePulse Clinical Intake. Please tell me your main symptom so I can help route your care.";
      const twiml =
        `<?xml version="1.0" encoding="UTF-8"?>\n` +
        `<Response>\n` +
        `  <Connect action="${escapeXml(handoffUrl)}">\n` +
        `    <ConversationRelay url="${escapeXml(wsUrl)}" welcomeGreeting="${escapeXml(welcome)}" dtmfDetection="true" interruptible="true" reportInputDuringAgentSpeech="any" />\n` +
        `  </Connect>\n` +
        `</Response>`;
      res.writeHead(200, { "Content-Type": "text/xml; charset=utf-8" });
      res.end(twiml);
      return;
    }

    // Closed-loop ConversationRelay handoff target (<Connect action="/handoff">)
    if (req.method === "POST" && url.pathname === "/handoff") {
      let rawBody = "";
      for await (const chunk of req) rawBody += chunk;
      if (!validateTwilioWebhook(req, rawBody)) {
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end("Invalid Twilio signature");
        return;
      }
      const params = Object.fromEntries(new URLSearchParams(rawBody));
      const callSid = params.CallSid || "";
      const sessionStatus = String(params.SessionStatus || "").toLowerCase();
      const pending = callSid ? pendingHandoffs.get(callSid) : null;
      if (callSid) pendingHandoffs.delete(callSid);

      // Only dial nurse when a genuine pending handoff was requested (never on failed/normal-ended sessions)
      if (!pending || sessionStatus === "failed") {
        const endXml = `<?xml version="1.0" encoding="UTF-8"?>\n<Response><Hangup/></Response>`;
        res.writeHead(200, { "Content-Type": "text/xml; charset=utf-8" });
        res.end(endXml);
        return;
      }

      const nurseNumber = process.env.NURSE_HANDOFF_NUMBER || "";
      const twiml = nurseNumber
        ? `<?xml version="1.0" encoding="UTF-8"?>\n<Response><Say>Connecting you to the on-call triage nurse now.</Say><Dial>${escapeXml(nurseNumber)}</Dial></Response>`
        : `<?xml version="1.0" encoding="UTF-8"?>\n<Response><Say>Your high-priority intake summary has been logged. If this is a life-threatening emergency, please hang up and dial 911 immediately.</Say></Response>`;
      res.writeHead(200, { "Content-Type": "text/xml; charset=utf-8" });
      res.end(twiml);
      return;
    }

    // Isolated Browser Simulator (uses simSessions + simScheduler only)
    if (req.method === "POST" && url.pathname === "/api/simulate") {
      let body = "";
      for await (const chunk of req) body += chunk;
      try {
        const parsed = JSON.parse(body || "{}");
        const rawId = String(parsed.callSid || "CALL-001").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 24);
        const callSid = rawId.startsWith("SIM-") ? rawId : `SIM-${rawId}`;
        const utterance = String(parsed.utterance || "").trim();
        if (!utterance) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "utterance is required" }));
          return;
        }
        const session = simSessions.get(callSid) || createSession(simSessions, callSid, "Web Simulator");
        const t0 = performance.now();
        const reply = buildDeterministicVoiceReply(session, utterance, simScheduler);
        const ttftMs = Math.max(1, Math.round(performance.now() - t0));
        session.lastTtftMs = ttftMs;
        const baysSnapshot = simScheduler.getSnapshot();

        broadcastTelemetry({
          type: "turn",
          source: "simulator",
          callSid,
          callerUtterance: utterance,
          agentReply: reply.text,
          ttftMs,
          triage: reply.triage,
          dispatch: reply.dispatch,
          stage: session.stage,
          interruptCount: session.interruptCount,
          baysSnapshot,
        });

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, callSid, ttftMs, stage: session.stage, baysSnapshot, ...reply }));
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: err?.message || "Invalid JSON" }));
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/reset-sim") {
      let body = "";
      for await (const chunk of req) body += chunk;
      let targetSid = null;
      try {
        const parsed = body ? JSON.parse(body) : {};
        if (parsed.callSid) targetSid = String(parsed.callSid);
      } catch {
        // ignore empty body
      }
      if (targetSid) {
        simSessions.delete(targetSid);
        simScheduler.releaseCall(targetSid);
      } else {
        for (const sid of [...simSessions.keys()]) {
          simSessions.delete(sid);
          simScheduler.releaseCall(sid);
        }
      }
      const baysSnapshot = simScheduler.getSnapshot();
      broadcastTelemetry({ type: "reset", callSid: targetSid || "ALL_SIM", baysSnapshot });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, baysSnapshot }));
      return;
    }

    // Live 4-Caller Heavy-Traffic Surge Proof: FIFO vs Static Smith c*mu vs Van Mieghem (1995) Gc*mu
    if (req.method === "POST" && url.pathname === "/api/surge-demo") {
      const comparison = simulateVanMieghemSurge();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, ...comparison }));
      return;
    }

    // Protected Judge Outbound Call Trigger (requires OUTBOUND_API_KEY)
    if (req.method === "POST" && url.pathname === "/api/outbound-call") {
      const requiredKey = process.env.OUTBOUND_API_KEY;
      if (!requiredKey || req.headers["x-outbound-api-key"] !== requiredKey) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Forbidden: valid x-outbound-api-key required." }));
        return;
      }
      let body = "";
      for await (const chunk of req) body += chunk;
      try {
        const parsed = JSON.parse(body || "{}");
        const to = String(parsed.to || "").trim();
        if (!/^\+[1-9]\d{7,14}$/.test(to)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Phone number must be E.164 format." }));
          return;
        }
        const sid = process.env.TWILIO_ACCOUNT_SID;
        const token = process.env.TWILIO_AUTH_TOKEN;
        const from = process.env.TWILIO_PHONE_NUMBER;
        const pubHost = process.env.PUBLIC_HOST;
        if (!sid || !token || !from || !pubHost) {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Twilio outbound credentials not configured." }));
          return;
        }
        const form = new URLSearchParams({ To: to, From: from, Url: `https://${pubHost}/twiml` });
        const auth = Buffer.from(`${sid}:${token}`).toString("base64");
        const twRes = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Calls.json`, {
          method: "POST",
          headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/x-www-form-urlencoded" },
          body: form.toString(),
        });
        const twJson = await twRes.json();
        res.writeHead(twRes.ok ? 200 : 502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: twRes.ok, callSid: twJson.sid, status: twJson.status }));
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: err?.message || "Invalid request" }));
      }
      return;
    }

    const relPath = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
    const safePath = path.normalize(path.join(PUBLIC_DIR, relPath));
    if (safePath.startsWith(PUBLIC_DIR) && fs.existsSync(safePath) && fs.statSync(safePath).isFile()) {
      const ext = path.extname(safePath);
      res.writeHead(200, { "Content-Type": MIME_TYPES[ext] || "application/octet-stream" });
      fs.createReadStream(safePath).pipe(res);
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });

  const wssRelay = new WebSocketServer();
  const wssTelemetry = new WebSocketServer();

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    if (url.pathname === "/ws") {
      // Validate X-Twilio-Signature on WebSocket upgrade when TWILIO_AUTH_TOKEN is configured
      const wsProto = (req.headers["x-forwarded-proto"] === "https" || process.env.PUBLIC_HOST) ? "wss" : "ws";
      if (!validateTwilioWebhook(req, "", wsProto)) {
        socket.write("HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nInvalid Twilio signature");
        socket.destroy();
        return;
      }
      wssRelay.handleUpgrade(req, socket, head, (ws) => wssRelay.emit("connection", ws, req));
    } else if (url.pathname === "/telemetry") {
      const telKey = process.env.TELEMETRY_API_KEY;
      const authorizedLive = Boolean(telKey && url.searchParams.get("token") === telKey);
      wssTelemetry.handleUpgrade(req, socket, head, (ws) => {
        ws._authorizedLive = authorizedLive;
        wssTelemetry.emit("connection", ws, req);
      });
    } else {
      socket.destroy();
    }
  });

  wssTelemetry.on("connection", (ws) => {
    telemetryClients.set(ws, { authorizedLive: Boolean(ws._authorizedLive) });
    ws.send(
      JSON.stringify({
        type: "connected",
        baysSnapshot: simScheduler.getSnapshot(),
        activeCalls: liveSessions.size,
      }),
    );
    ws.on("close", () => telemetryClients.delete(ws));
  });

  wssRelay.on("connection", (ws) => {
    let activeCallSid = null;
    let session = null;

    const ensureSession = (callSid, from) => {
      if (activeCallSid && activeCallSid !== callSid) {
        const prev = liveSessions.get(activeCallSid);
        if (prev?.socket === ws) {
          liveSessions.delete(activeCallSid);
          liveScheduler.releaseCall(activeCallSid);
        }
      }
      activeCallSid = callSid;
      session = createSession(liveSessions, callSid, from, ws);
      return session;
    };

    ws.on("message", async (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }

      if (msg.type === "setup") {
        ensureSession(msg.callSid || `CR-${Date.now()}`, msg.from || "Twilio Caller");
        broadcastTelemetry({
          type: "call_setup",
          source: "phone",
          callSid: activeCallSid,
          from: session.from,
        });
        return;
      }

      if (!session) {
        ensureSession(`CR-${Date.now()}`, "Twilio Caller");
      }

      // Ignore any further events once session has reached terminal handoff
      if (session.isTerminal) return;

      if (msg.type === "interrupt") {
        session.interruptCount += 1;
        session.promptFragments = [];
        session.lastPartialPrompt = "";
        if (session.abortController) {
          session.abortController.abort();
          session.abortController = null;
        }
        broadcastTelemetry({
          type: "barge_in_interrupt",
          source: "phone",
          callSid: activeCallSid,
          interruptCount: session.interruptCount,
        });
        return;
      }

      if (msg.type === "dtmf") {
        if (msg.digit === "0") {
          terminateCall(
            ws,
            session,
            "DTMF_0_NURSE_REQUEST",
            "Transferring you to an on-call nurse now.",
            { esiLevel: session.triage?.esiLevel ?? null },
          );
          broadcastTelemetry({
            type: "dtmf_escalate",
            source: "phone",
            callSid: activeCallSid,
            digit: msg.digit,
            stage: session.stage,
          });
        }
        return;
      }

      if (msg.type === "prompt") {
        const piece = String(msg.voicePrompt || "").trim();
        if (msg.last === false) {
          // Handle both cumulative interim updates (overwrite) and incremental fragments
          if (piece) {
            if (session.lastPartialPrompt && piece.toLowerCase().startsWith(session.lastPartialPrompt.toLowerCase())) {
              session.lastPartialPrompt = piece;
            } else if (session.lastPartialPrompt) {
              session.lastPartialPrompt = `${session.lastPartialPrompt} ${piece}`;
            } else {
              session.lastPartialPrompt = piece;
            }
          }
          return;
        }

        // Final prompt chunk: combine cleanly without duplicating cumulative prefix
        let userText = "";
        if (piece && session.lastPartialPrompt) {
          userText = piece.toLowerCase().startsWith(session.lastPartialPrompt.toLowerCase())
            ? piece
            : `${session.lastPartialPrompt} ${piece}`;
        } else {
          userText = piece || session.lastPartialPrompt;
        }
        session.lastPartialPrompt = "";
        userText = userText.trim();
        if (!userText) return;

        if (session.abortController) session.abortController.abort();
        const ac = new AbortController();
        session.abortController = ac;

        const t0 = performance.now();
        let firstTokenLogged = false;
        let assembled = "";

        const result = await streamLlmOrDeterministic(
          session,
          userText,
          liveScheduler,
          (token, last) => {
            if (ac.signal.aborted || session.isTerminal || ws.readyState !== 1) return;
            if (!firstTokenLogged) {
              firstTokenLogged = true;
              session.lastTtftMs = Math.max(1, Math.round(performance.now() - t0));
            }
            assembled += token;
            ws.send(JSON.stringify({ type: "text", token, last }));
          },
          ac.signal,
        );

        if (!result.aborted && !session.isTerminal) {
          if (result.handoffAction) {
            // Single terminal transition: spoken text already streamed, send single `end` frame
            terminateCall(ws, session, result.handoffAction, null, {
              action: result.handoffAction,
              esiLevel: result.triage.esiLevel,
              flags: result.triage.matchedFlags.map((f) => f.id),
            });
          }
          // Mask clinical transcript in public telemetry if TELEMETRY_API_KEY is not enforcing auth
          const safeUtterance = process.env.TELEMETRY_API_KEY ? userText : "[LIVE CALLER AUDIO - REDACTED]";
          broadcastTelemetry({
            type: "turn",
            source: "phone",
            callSid: activeCallSid,
            callerUtterance: safeUtterance,
            agentReply: assembled || result.text,
            ttftMs: session.lastTtftMs,
            triage: result.triage,
            dispatch: result.dispatch,
            stage: session.stage,
            interruptCount: session.interruptCount,
          });
        }
      }
    });

    ws.on("close", () => {
      if (session?.abortController) session.abortController.abort();
      if (activeCallSid) {
        const current = liveSessions.get(activeCallSid);
        if (current && current.socket === ws) {
          current.stage = "CLOSED";
          liveSessions.delete(activeCallSid);
          liveScheduler.releaseCall(activeCallSid);
          broadcastTelemetry({ type: "call_ended", source: "phone", callSid: activeCallSid });
        }
      }
    });
  });

  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 3000);
  const server = createTriagePulseServer();
  server.listen(port, () => {
    console.log(`TriagePulse ConversationRelay v3 listening on http://127.0.0.1:${port}`);
  });
}
