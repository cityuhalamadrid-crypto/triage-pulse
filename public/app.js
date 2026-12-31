const byId = (id) => document.getElementById(id);
const SIM_CALL_SID = `SIM-${Math.random().toString(36).slice(2, 10).toUpperCase()}`;
let ttsEnabled = true;
let localBargeIns = 0;

function speakAgentReply(text) {
  if (!ttsEnabled || typeof window === "undefined" || !("speechSynthesis" in window)) return;
  try {
    window.speechSynthesis.cancel();
    const utt = new SpeechSynthesisUtterance(text);
    utt.rate = 1.05;
    window.speechSynthesis.speak(utt);
  } catch {
    // ignore speech synthesis restrictions
  }
}

function renderCrossoverSvg(d) {
  const wrap = byId("crossover-svg");
  if (!wrap || !d?.timeline?.length) return;
  const pts = d.timeline;
  const W = 520;
  const H = 165;
  const padL = 44;
  const padR = 16;
  const padT = 18;
  const padB = 26;
  const innerW = W - padL - padR;
  const innerH = H - padT - padB;
  const maxY = Math.max(100, ...pts.flatMap((p) => [p.callerB_gcMu, p.callerD_gcMu])) * 1.08;
  const minM = pts[0].minute;
  const maxM = pts[pts.length - 1].minute;
  const xAt = (m) => padL + ((m - minM) / Math.max(1, maxM - minM)) * innerW;
  const yAt = (v) => padT + (1 - v / maxY) * innerH;

  const polyB = pts.map((p) => `${xAt(p.minute).toFixed(1)},${yAt(p.callerB_gcMu).toFixed(1)}`).join(" ");
  const polyD = pts.map((p) => `${xAt(p.minute).toFixed(1)},${yAt(p.callerD_gcMu).toFixed(1)}`).join(" ");
  const xover = d.crossoverEvent;
  const xCross = xover ? xAt(xover.minute).toFixed(1) : null;
  const ptCross = xover ? pts.find((p) => p.minute === xover.minute) : null;
  const yCross = ptCross ? yAt(ptCross.callerB_gcMu).toFixed(1) : null;

  wrap.innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Van Mieghem Gc-mu Priority Crossover Chart">
      <rect x="0" y="0" width="${W}" height="${H}" rx="8" fill="#070d19" />
      <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${H - padB}" stroke="#334155" stroke-width="1" />
      <line x1="${padL}" y1="${H - padB}" x2="${W - padR}" y2="${H - padB}" stroke="#334155" stroke-width="1" />
      <polyline fill="none" stroke="#f43f5e" stroke-width="2.6" points="${polyB}" />
      <polyline fill="none" stroke="#38bdf8" stroke-width="2.2" stroke-dasharray="5 3" points="${polyD}" />
      ${xCross && yCross ? `
        <line x1="${xCross}" y1="${padT}" x2="${xCross}" y2="${H - padB}" stroke="#fbbf24" stroke-dasharray="3 3" stroke-width="1.2" />
        <circle cx="${xCross}" cy="${yCross}" r="5" fill="#fbbf24" stroke="#070d19" stroke-width="1.5" />
        <text x="${Math.min(W - 115, Number(xCross) + 6)}" y="${Math.max(padT + 12, Number(yCross) - 6)}" fill="#fbbf24" font-size="10" font-weight="700">Crossover t=${xover.minute}m</text>
      ` : ""}
      <text x="${padL + 6}" y="${padT + 10}" fill="#fda4af" font-size="10" font-weight="700">— CALL-B (Deteriorating ESI-3, p=2.6)</text>
      <text x="${padL + 6}" y="${padT + 23}" fill="#7dd3fc" font-size="10">- - CALL-D (Quick ESI-3, arrived t=15m)</text>
      <text x="${padL}" y="${H - 7}" fill="#94a3b8" font-size="10">t=${minM}m</text>
      <text x="${W - padR - 30}" y="${H - 7}" fill="#94a3b8" font-size="10">t=${maxM}m</text>
      <text x="4" y="${padT + 8}" fill="#94a3b8" font-size="9">${Math.round(maxY)}</text>
      <text x="4" y="${H - padB}" fill="#94a3b8" font-size="9">0</text>
    </svg>`;
}

function appendMessage(role, text) {
  const log = byId("transcript-log");
  const div = document.createElement("div");
  div.className = `msg ${role}`;
  const strong = document.createElement("strong");
  strong.textContent = role === "caller" ? "Caller: " : "TriagePulse: ";
  div.append(strong, document.createTextNode(text));
  log.append(div);
  log.scrollTop = log.scrollHeight;
}

function updateTelemetryUI(data) {
  if (data.ttftMs !== undefined) {
    byId("ttft-pill").textContent = `TTFT: ${data.ttftMs} ms`;
  }
  if (data.interruptCount !== undefined) {
    byId("barge-pill").textContent = `Barge-Ins: ${data.interruptCount}`;
  }
  if (data.triage) {
    const lvl = data.triage.esiLevel;
    const badge = byId("esi-badge");
    badge.textContent = lvl === null || lvl === undefined ? "UNASSESSED" : `ESI LEVEL ${lvl}`;
    badge.className = `esi-badge ${lvl === null || lvl === undefined ? "esi-unassessed" : `esi-${lvl}`}`;
    const flags = data.triage.matchedFlags || [];
    byId("flags-box").textContent =
      flags.length > 0
        ? flags.map((f) => `[ESI-${f.esiLevel}] ${f.label}`).join(" | ")
        : "No red-flag symptoms detected yet.";
  }
  if (data.dispatch) {
    byId("m-bay").textContent = data.dispatch.assignedBay?.name || (data.dispatch.overflowQueued ? `ER Overflow Queue (${data.dispatch.overflowTier})` : "Awaiting Intake");
    byId("m-cmu").textContent = String(data.dispatch.cMuPriorityIndex ?? "—");
    byId("m-wait").textContent = data.dispatch.estimatedWaitMins !== null ? `${data.dispatch.estimatedWaitMins} min` : "— min";
  }
  if (data.stage) {
    byId("m-stage").textContent = data.stage;
  }
  if (data.handoffAction || data.stage === "HANDOFF_REQUESTED") {
    const card = byId("handoff-card");
    const ackBtn = byId("btn-ack-handoff");
    if (card) {
      const flags = (data.triage?.matchedFlags || []).map((f) => f.label).join("; ") || "Caller requested live operator";
      card.textContent =
        `[HANDOFF PACKET · ${new Date().toISOString()}] Action: ${data.handoffAction || "LIVE_NURSE_TRANSFER"} | ` +
        `ESI: ${data.triage?.esiLevel ?? "UNASSESSED"} | Peak Pain: ${data.triage?.painScore ?? "N/A"}/10 | ` +
        `Reason: ${flags} | Status: AWAITING OPERATOR ACK`;
    }
    if (ackBtn) ackBtn.hidden = false;
  }
  if (data.baysSnapshot) {
    const s = data.baysSnapshot;
    const summary = s.bays
      .map((b) => `${b.name}: ${b.occupied ? `RESERVED (${b.occupiedBy})` : "OPEN"}`)
      .join(" | ");
    const el = byId("bays-box");
    if (el) el.textContent = `[Occupied: ${s.totalOccupied}/${s.bays.length} · Queued: ${s.totalQueued}] ${summary}`;
  }
}

async function sendTurn(utterance) {
  appendMessage("caller", utterance);
  const res = await fetch("/api/simulate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ callSid: SIM_CALL_SID, utterance }),
  });
  const data = await res.json();
  if (data.ok) {
    appendMessage("agent", data.text);
    updateTelemetryUI(data);
    speakAgentReply(data.text);
  }
}

function connectTelemetryWs() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${proto}://${location.host}/telemetry`);
  ws.addEventListener("open", () => {
    byId("ws-status").textContent = "Telemetry WS: LIVE";
  });
  ws.addEventListener("message", (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.type === "turn") {
        if (msg.source === "phone") {
          appendMessage("caller", msg.callerUtterance);
          appendMessage("agent", msg.agentReply);
        }
        updateTelemetryUI(msg);
      } else if (msg.type === "barge_in_interrupt") {
        byId("barge-pill").textContent = `Barge-Ins: ${msg.interruptCount}`;
      }
    } catch {
      // ignore malformed frame
    }
  });
  ws.addEventListener("close", () => {
    byId("ws-status").textContent = "Telemetry WS: Reconnecting...";
    setTimeout(connectTelemetryWs, 2000);
  });
}

document.addEventListener("DOMContentLoaded", () => {
  connectTelemetryWs();
  byId("sim-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = byId("sim-input");
    const val = input.value.trim();
    if (!val) return;
    input.value = "";
    await sendTurn(val);
  });
  document.querySelectorAll(".btn-chip").forEach((btn) => {
    btn.addEventListener("click", () => sendTurn(btn.dataset.text));
  });
  byId("btn-ack-handoff")?.addEventListener("click", (e) => {
    const card = byId("handoff-card");
    if (card && !card.textContent.includes("ACKNOWLEDGED")) {
      card.textContent = card.textContent.replace("AWAITING OPERATOR ACK", `ACKNOWLEDGED BY OPERATOR @ ${new Date().toISOString()}`);
    }
    e.currentTarget.hidden = true;
  });

  byId("btn-reset").addEventListener("click", async () => {
    const res = await fetch("/api/reset-sim", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ callSid: SIM_CALL_SID }),
    });
    const d = await res.json();
    byId("transcript-log").innerHTML =
      `<div class="msg agent"><strong>TriagePulse:</strong> Hello, this is TriagePulse Clinical Intake. Please tell me your main symptom so I can route you to the fastest safe care.</div>`;
    byId("m-bay").textContent = "Awaiting Intake";
    byId("m-cmu").textContent = "—";
    byId("m-wait").textContent = "— min";
    byId("m-stage").textContent = "COLLECTING_COMPLAINT";
    byId("esi-badge").textContent = "UNASSESSED";
    byId("esi-badge").className = "esi-badge esi-unassessed";
    byId("ttft-pill").textContent = "TTFT: — ms";
    byId("barge-pill").textContent = "Barge-Ins: 0";
    byId("flags-box").textContent = "No red-flag symptoms detected yet.";
    if (d.baysSnapshot) updateTelemetryUI({ baysSnapshot: d.baysSnapshot });
  });
  byId("btn-tts-toggle")?.addEventListener("click", (e) => {
    ttsEnabled = !ttsEnabled;
    if (!ttsEnabled && "speechSynthesis" in window) window.speechSynthesis.cancel();
    e.currentTarget.textContent = ttsEnabled ? "🔊 Voice Reply: ON" : "🔇 Voice Reply: OFF";
  });

  byId("btn-barge-in")?.addEventListener("click", () => {
    if ("speechSynthesis" in window) window.speechSynthesis.cancel();
    localBargeIns += 1;
    byId("barge-pill").textContent = `Barge-Ins: ${localBargeIns}`;
    appendMessage("caller", "[⚡ BARGE-IN INTERRUPT — Agent TTS aborted mid-sentence]");
  });

  byId("btn-mic")?.addEventListener("click", (e) => {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) {
      appendMessage("agent", "Browser SpeechRecognition is unavailable here — type or click a preset chip above.");
      return;
    }
    if ("speechSynthesis" in window) window.speechSynthesis.cancel();
    const rec = new SpeechRec();
    rec.lang = "en-US";
    rec.interimResults = false;
    const btn = e.currentTarget;
    btn.textContent = "🎙️ Listening...";
    rec.onresult = async (ev) => {
      const spoken = ev.results?.[0]?.[0]?.transcript || "";
      btn.textContent = "🎙️ Speak as Caller";
      if (spoken.trim()) await sendTurn(spoken.trim());
    };
    rec.onerror = () => {
      btn.textContent = "🎙️ Speak as Caller";
    };
    rec.onend = () => {
      btn.textContent = "🎙️ Speak as Caller";
    };
    rec.start();
  });

  byId("btn-surge-demo")?.addEventListener("click", async () => {
    const res = await fetch("/api/surge-demo", { method: "POST" });
    const d = await res.json();
    if (d.ok) {
      const xover = d.crossoverEvent ? ` | Crossover: ${d.crossoverEvent.explanation}` : "";
      byId("surge-box").textContent =
        `Convex Clinical Harm C(w)=a·((1+w)^p−1) — FIFO: ${d.fifo.totalConvexHarm} -> Static Smith cμ: ${d.staticCMu.totalConvexHarm} -> Van Mieghem Gcμ: ${d.vanMieghemGcMu.totalConvexHarm} (-${d.harmSavedVsFifoPct}% vs FIFO!)${xover}`;
      renderCrossoverSvg(d);
    }
  });
});
