// TriagePulse Real-Time Twilio ConversationRelay Server + Live Web Telemetry Console (v2 — Codex Audited).
// Key hardening:
//   - Buffers partial ConversationRelay `prompt` chunks until `last !== false`
//   - TwiML includes `reportInputDuringAgentSpeech="any"` and `<Connect action="/handoff">`
//   - Real ConversationRelay `{ type: "end", handoffData }` -> POST /handoff -> `<Dial>` nurse transfer
//   - ESI-1 and ESI-2 strictly bypass unconstrained LLM generation
//   - Zero session leaks (cleans up placeholder & call sessions on close)
//   - Protected /api/outbound-call (requires OUTBOUND_API_KEY) + masked caller IDs on /telemetry
//   - POST /api/surge-demo for live 3-caller FIFO vs Smith c*mu queue optimization proof

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LiteWebSocketServer as WebSocketServer } from "./ws-lite.js";

import {
  buildDeterministicVoiceReply,
  compareFifoVsCMu,
  createInitialBays,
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

async function streamLlmOrDeterministic(session, userPrompt, bays, onToken, signal) {
  const det = buildDeterministicVoiceReply(session, userPrompt, bays);
  const apiKey = process.env.OPENAI_API_KEY || "";

  // Hard safety invariant: ESI-1 AND ESI-2 NEVER use unconstrained LLM generation!
  if (!apiKey || det.triage.esiLevel === 1 || det.triage.esiLevel === 2) {
    const words = det.text.split(" ");
    for (let i = 0; i < words.length; i += 1) {
      if (signal?.aborted) return { aborted: true, ...det };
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
      if (signal?.aborted) {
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
          onToken("", true);
          return { aborted: false, ...det, text: full || det.text };
        }
        try {
          const parsed = JSON.parse(raw);
          const delta = parsed.choices?.[0]?.delta?.content;
          if (delta) {
            full += delta;
            onToken(delta, false);
          }
        } catch {
          // ignore partial SSE JSON
        }
      }
    }
    onToken("", true);
    return { aborted: false, ...det, text: full || det.text };
  } catch (err) {
    if (signal?.aborted || err?.name === "AbortError") {
      return { aborted: true, ...det };
    }
    onToken(det.text, true);
    return { aborted: false, ...det };
  }
}

export function createTriagePulseServer() {
  const sessions = new Map();
  const telemetryClients = new Set();
  const bays = createInitialBays();

  function broadcastTelemetry(event) {
    const payload = JSON.stringify({ ...event, ts: new Date().toISOString() });
    for (const client of telemetryClients) {
      if (client.readyState === 1) {
        client.send(payload);
      }
    }
  }

  function createSession(callSid, from = "Caller") {
    const session = {
      callSid,
      from: maskPhone(from),
      stage: "CONNECTED",
      transcripts: [],
      promptBuffer: "",
      triage: { status: "UNASSESSED", esiLevel: null, holdingCostPerHr: 20, matchedFlags: [] },
      dispatch: null,
      interruptCount: 0,
      lastTtftMs: 0,
      abortController: null,
    };
    sessions.set(callSid, session);
    return session;
  }

  function validateTwilioWebhook(req, rawBody) {
    if (!process.env.TWILIO_AUTH_TOKEN) return true;
    const params = Object.fromEntries(new URLSearchParams(rawBody));
    const sig = req.headers["x-twilio-signature"];
    const proto = req.headers["x-forwarded-proto"] || "https";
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
          service: "TriagePulse ConversationRelay v2",
          activeCalls: sessions.size,
          bays: bays.length,
        }),
      );
      return;
    }

    // Twilio Voice Webhook -> ConversationRelay TwiML (POST only when TWILIO_AUTH_TOKEN is set)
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
      const nurseNumber = process.env.NURSE_HANDOFF_NUMBER || "";
      const twiml = nurseNumber
        ? `<?xml version="1.0" encoding="UTF-8"?>\n<Response><Say>Connecting you to the on-call triage nurse now.</Say><Dial>${escapeXml(nurseNumber)}</Dial></Response>`
        : `<?xml version="1.0" encoding="UTF-8"?>\n<Response><Say>Your high-priority intake summary has been logged. If this is a life-threatening emergency, please hang up and dial 911 immediately.</Say></Response>`;
      res.writeHead(200, { "Content-Type": "text/xml; charset=utf-8" });
      res.end(twiml);
      return;
    }

    // Isolated Browser Simulator (forced SIM- prefix so it can never collide with live CA... calls)
    if (req.method === "POST" && url.pathname === "/api/simulate") {
      let body = "";
      for await (const chunk of req) body += chunk;
      try {
        const parsed = JSON.parse(body || "{}");
        const rawId = String(parsed.callSid || "001").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 24);
        const callSid = rawId.startsWith("SIM-") ? rawId : `SIM-${rawId}`;
        const utterance = String(parsed.utterance || "").trim();
        if (!utterance) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "utterance is required" }));
          return;
        }
        const session = sessions.get(callSid) || createSession(callSid, "Web Simulator");
        const t0 = performance.now();
        const reply = buildDeterministicVoiceReply(session, utterance, bays);
        const ttftMs = Math.max(1, Math.round(performance.now() - t0));
        session.lastTtftMs = ttftMs;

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
        });

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, callSid, ttftMs, stage: session.stage, ...reply }));
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: err?.message || "Invalid JSON" }));
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/reset-sim") {
      sessions.delete("SIM-001");
      broadcastTelemetry({ type: "reset", callSid: "SIM-001" });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    // Live 3-Caller Surge Queue Proof: FIFO vs Smith c*mu weighted waiting cost
    if (req.method === "POST" && url.pathname === "/api/surge-demo") {
      const surgeCallers = [
        { id: "CALL-A", label: "Mild Rash / Refill (Arrived 1st)", esiLevel: 4, holdingCostPerHr: 45, expectedServiceHrs: 0.2 },
        { id: "CALL-B", label: "High Fever 103F + Vomiting (Arrived 2nd)", esiLevel: 3, holdingCostPerHr: 160, expectedServiceHrs: 0.4 },
        { id: "CALL-C", label: "Crushing Chest Pain + Dyspnea (Arrived 3rd)", esiLevel: 2, holdingCostPerHr: 520, expectedServiceHrs: 0.65 },
      ];
      const comparison = compareFifoVsCMu(surgeCallers);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, ...comparison }));
      return;
    }

    // Protected Judge Outbound Call Trigger (requires OUTBOUND_API_KEY to prevent toll fraud)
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
      wssRelay.handleUpgrade(req, socket, head, (ws) => wssRelay.emit("connection", ws, req));
    } else if (url.pathname === "/telemetry") {
      wssTelemetry.handleUpgrade(req, socket, head, (ws) => wssTelemetry.emit("connection", ws, req));
    } else {
      socket.destroy();
    }
  });

  wssTelemetry.on("connection", (ws) => {
    telemetryClients.add(ws);
    ws.send(JSON.stringify({ type: "connected", bays: bays.length, activeCalls: sessions.size }));
    ws.on("close", () => telemetryClients.delete(ws));
  });

  wssRelay.on("connection", (ws) => {
    let activeCallSid = null;
    let session = null;

    const ensureSession = (callSid, from) => {
      if (activeCallSid && activeCallSid !== callSid) {
        sessions.delete(activeCallSid);
      }
      activeCallSid = callSid;
      session = createSession(callSid, from);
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
        broadcastTelemetry({ type: "call_setup", callSid: activeCallSid, from: session.from });
        return;
      }

      if (!session) {
        ensureSession(`CR-${Date.now()}`, "Twilio Caller");
      }

      if (msg.type === "interrupt") {
        session.interruptCount += 1;
        session.promptBuffer = "";
        if (session.abortController) {
          session.abortController.abort();
          session.abortController = null;
        }
        broadcastTelemetry({
          type: "barge_in_interrupt",
          callSid: activeCallSid,
          interruptCount: session.interruptCount,
        });
        return;
      }

      if (msg.type === "dtmf") {
        if (msg.digit === "0") {
          ws.send(JSON.stringify({ type: "text", token: "Transferring you to an on-call nurse now.", last: true }));
          ws.send(
            JSON.stringify({
              type: "end",
              handoffData: JSON.stringify({ reason: "DTMF_0_NURSE_REQUEST", callSid: activeCallSid }),
            }),
          );
          broadcastTelemetry({ type: "dtmf_escalate", callSid: activeCallSid, digit: msg.digit });
        }
        return;
      }

      if (msg.type === "prompt") {
        const piece = String(msg.voicePrompt || "").trim();
        if (piece) {
          session.promptBuffer = session.promptBuffer ? `${session.promptBuffer} ${piece}` : piece;
        }
        // Wait for final prompt chunk (ConversationRelay sends last: false on partial utterances)
        if (msg.last === false) {
          return;
        }
        const userText = session.promptBuffer.trim();
        session.promptBuffer = "";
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
          bays,
          (token, last) => {
            if (ac.signal.aborted || ws.readyState !== 1) return;
            if (!firstTokenLogged) {
              firstTokenLogged = true;
              session.lastTtftMs = Math.max(1, Math.round(performance.now() - t0));
            }
            assembled += token;
            ws.send(JSON.stringify({ type: "text", token, last }));
          },
          ac.signal,
        );

        if (!result.aborted) {
          if (result.handoffAction && ws.readyState === 1) {
            // Real ConversationRelay closed-loop handoff to <Connect action="/handoff">
            ws.send(
              JSON.stringify({
                type: "end",
                handoffData: JSON.stringify({
                  action: result.handoffAction,
                  esiLevel: result.triage.esiLevel,
                  flags: result.triage.matchedFlags.map((f) => f.id),
                }),
              }),
            );
          }
          broadcastTelemetry({
            type: "turn",
            source: "phone",
            callSid: activeCallSid,
            callerUtterance: userText,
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
        sessions.delete(activeCallSid);
        broadcastTelemetry({ type: "call_ended", callSid: activeCallSid });
      }
    });
  });

  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 3000);
  const server = createTriagePulseServer();
  server.listen(port, () => {
    console.log(`TriagePulse ConversationRelay v2 listening on http://127.0.0.1:${port}`);
  });
}
