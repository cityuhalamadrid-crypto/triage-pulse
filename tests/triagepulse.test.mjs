import test from "node:test";
import assert from "node:assert/strict";

import {
  allocateClinicalBay,
  classifyEsiTriage,
  compareFifoVsCMu,
  createInitialBays,
} from "../src/triage-engine.js";
import { computeTwilioSignature, verifyTwilioSignature } from "../src/twilio-security.js";
import { createTriagePulseServer } from "../src/server.js";

test("Twilio HMAC-SHA1 X-Twilio-Signature verification passes valid and rejects tampered requests", () => {
  const token = "test_auth_token_12345";
  const url = "https://triagepulse.example.com/twiml";
  const params = { CallSid: "CA123", From: "+85212345678" };
  const sig = computeTwilioSignature(token, url, params);
  assert.equal(verifyTwilioSignature(token, url, params, sig), true);
  assert.equal(verifyTwilioSignature(token, url, { ...params, From: "+10000000000" }, sig), false);
});

test("ESI-inspired classifier handles negations, cannot breathe, age=40, and escalating pain (Codex regressions)", () => {
  assert.equal(classifyEsiTriage(["I cannot breathe"]).esiLevel, 2);
  assert.equal(classifyEsiTriage(["No chest pain, just checking in"]).esiLevel, null);
  assert.equal(classifyEsiTriage(["I am 40 years old"]).esiLevel, null);
  assert.equal(classifyEsiTriage(["My pain is 2/10", "Now it is 9/10"]).esiLevel, 2);
  assert.equal(classifyEsiTriage(["He is unresponsive and stopped breathing"]).esiLevel, 1);
});

test("Hard clinical tier constraint NEVER downgrades ESI-1/2 to Telehealth when ER bays are full", () => {
  const fullBays = createInitialBays();
  for (const b of fullBays) {
    if (b.tier === "ESI_1_2") b.occupiedBy = "OTHER_CALL";
  }
  const esi1 = classifyEsiTriage(["unresponsive and not breathing"]);
  const alloc = allocateClinicalBay(esi1, fullBays, "CA_NEW");
  assert.equal(alloc.assignedBay, null);
  assert.equal(alloc.overflowQueued, true);
  assert.equal(alloc.overflowTier, "ESI_1_2");
});

test("Smith c*mu rule strictly beats FIFO on competing 3-caller clinical surge", () => {
  const res = compareFifoVsCMu([
    { id: "A", label: "Refill", esiLevel: 4, holdingCostPerHr: 45, expectedServiceHrs: 0.2 },
    { id: "B", label: "Fever", esiLevel: 3, holdingCostPerHr: 160, expectedServiceHrs: 0.4 },
    { id: "C", label: "Chest Pain", esiLevel: 2, holdingCostPerHr: 520, expectedServiceHrs: 0.65 },
  ]);
  assert.ok(res.cMu.totalWeightedWaitCostUsd < res.fifo.totalWeightedWaitCostUsd);
  assert.equal(res.cMu.schedule[0].id, "C");
  assert.ok(res.savingsPct > 40);
});

test("ConversationRelay /twiml, partial prompt buffering, ESI-1 end handoff, and zero session leak", async () => {
  const server = createTriagePulseServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const twimlRes = await fetch(`http://127.0.0.1:${port}/twiml`, { method: "POST" });
    assert.equal(twimlRes.status, 200);
    const xml = await twimlRes.text();
    assert.ok(xml.includes("reportInputDuringAgentSpeech=\"any\""));
    assert.ok(xml.includes("/handoff"));

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", reject, { once: true });
    });

    const received = [];
    const endPromise = new Promise((resolve) => {
      ws.addEventListener("message", (ev) => {
        const msg = JSON.parse(String(ev.data));
        received.push(msg);
        if (msg.type === "end") resolve(msg);
      });
    });

    ws.send(JSON.stringify({ type: "setup", callSid: "CA_LIVE_999", from: "+85212345678" }));
    // Partial chunk must NOT trigger a reply yet
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "He is unresponsive and", last: false }));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(received.length, 0, "Partial prompt (last:false) must be buffered");

    // Final chunk triggers ESI-1 deterministic reply + real `end` handoff
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "stopped breathing", last: true }));
    const endMsg = await endPromise;
    assert.equal(endMsg.type, "end");
    assert.ok(endMsg.handoffData.includes("EMERGENCY_NURSE_TRANSFER"));

    ws.close();
    await new Promise((r) => setTimeout(r, 40));

    // Verify zero session leak on /health
    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.equal(health.activeCalls, 0, "Disconnected call session must be cleaned up");
  } finally {
    server.close();
  }
});
