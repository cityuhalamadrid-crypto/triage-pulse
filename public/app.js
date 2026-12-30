const byId = (id) => document.getElementById(id);
const SIM_CALL_SID = `SIM-${Math.random().toString(36).slice(2, 10).toUpperCase()}`;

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
  byId("btn-surge-demo")?.addEventListener("click", async () => {
    const res = await fetch("/api/surge-demo", { method: "POST" });
    const d = await res.json();
    if (d.ok) {
      const xover = d.crossoverEvent ? ` | Crossover: ${d.crossoverEvent.explanation}` : "";
      byId("surge-box").textContent =
        `Convex Clinical Harm C(w)=a·w^p — FIFO: ${d.fifo.totalConvexHarm} -> Static Smith cμ: ${d.staticCMu.totalConvexHarm} -> Van Mieghem Gcμ: ${d.vanMieghemGcMu.totalConvexHarm} (-${d.harmSavedVsFifoPct}% vs FIFO!)${xover}`;
    }
  });
});
