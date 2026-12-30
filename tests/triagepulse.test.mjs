import test from "node:test";
import assert from "node:assert/strict";

import {
  buildDeterministicVoiceReply,
  classifyEsiTriage,
  ClinicalBayScheduler,
  compareFifoVsCMu,
  simulateVanMieghemSurge,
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

test("ESI classifier handles curly apostrophes, isn't breathing, compound negations, high-water pain, and ESI-2 preemption", () => {
  assert.equal(classifyEsiTriage(["I need a refill but I can\u2019t breathe"]).esiLevel, 2);
  assert.equal(classifyEsiTriage(["He isn\u2019t breathing"]).esiLevel, 1);
  assert.equal(classifyEsiTriage(["no chest pain or trouble breathing"]).esiLevel, null);
  assert.equal(classifyEsiTriage(["I am 40 years old"]).esiLevel, null);
  // High-water-mark pain: 9/10 -> 2/10 NEVER auto-downgrades out of ESI-2
  assert.equal(classifyEsiTriage(["rash and 9/10", "now 2/10"]).esiLevel, 2);

  // ESI-2 preemption over AWAITING_CALLBACK_CONSENT ("Rash" -> "Yes, I have chest pain")
  const sched = new ClinicalBayScheduler();
  const s = { callSid: "CA_PREEMPT", stage: "COLLECTING_COMPLAINT", transcripts: [] };
  buildDeterministicVoiceReply(s, "I have a mild rash", sched);
  assert.equal(s.stage, "AWAITING_CALLBACK_CONSENT");
  buildDeterministicVoiceReply(s, "Yes, I have chest pain", sched);
  assert.equal(s.triage.esiLevel, 2);
  assert.equal(s.stage, "AWAITING_TRANSFER_CONFIRMATION");

  // Bare numeric pain answer ("9") during AWAITING_PAIN_SCORE escalates cleanly instead of repeating question
  const s2 = { callSid: "CA_PAIN", stage: "COLLECTING_COMPLAINT", transcripts: [] };
  buildDeterministicVoiceReply(s2, "I have a high fever of 103", sched);
  assert.equal(s2.stage, "AWAITING_PAIN_SCORE");
  buildDeterministicVoiceReply(s2, "9", sched);
  assert.equal(s2.triage.esiLevel, 2);
  assert.equal(s2.stage, "AWAITING_TRANSFER_CONFIRMATION");
});

test("Stateful ClinicalBayScheduler concurrency invariant & preserved queue arrival timestamp", () => {
  const sched = new ClinicalBayScheduler();
  const esi2 = classifyEsiTriage(["crushing chest pain and shortness of breath"]);
  const reservedBays = [];
  let queuedCount = 0;

  for (let i = 0; i < 100; i += 1) {
    const res = sched.allocateOrQueue(`CA_${i}`, esi2, 1000 + i * 10);
    if (res.assignedBay) {
      reservedBays.push(res.assignedBay.id);
      assert.equal(res.assignedBay.tier, "ESI_1_2");
    } else {
      assert.equal(res.overflowQueued, true);
      assert.equal(res.overflowTier, "ESI_1_2");
      queuedCount += 1;
    }
  }

  assert.equal(reservedBays.length, 2);
  assert.equal(new Set(reservedBays).size, 2);
  assert.equal(queuedCount, 98);

  // Repeated turn for already-queued caller CA_2 preserves its original arrivedAtMs
  const origTs = sched.waitQueues.ESI_1_2.find((q) => q.callSid === "CA_2").arrivedAtMs;
  sched.allocateOrQueue("CA_2", esi2, 999999);
  const afterTs = sched.waitQueues.ESI_1_2.find((q) => q.callSid === "CA_2").arrivedAtMs;
  assert.equal(afterTs, origTs, "Repeated turn must not reset queue arrival age");

  const rel = sched.releaseCall("CA_0", 20000);
  assert.ok(rel.releasedBayId && rel.promoted?.callSid);
  assert.equal(sched.getSnapshot().totalOccupied, 2);
  assert.equal(sched.getSnapshot().queueDepths.ESI_1_2, 97);
});

test("Van Mieghem (1995) Generalized Gc*mu beats FIFO & static c*mu with valid post-arrival priority crossover", () => {
  const res = simulateVanMieghemSurge();
  assert.ok(res.vanMieghemGcMu.totalConvexHarm < res.fifo.totalConvexHarm);
  assert.ok(res.vanMieghemGcMu.totalConvexHarm <= res.staticCMu.totalConvexHarm);
  assert.ok(res.harmSavedVsFifoPct > 25);
  assert.ok(res.crossoverEvent, "Must demonstrate dynamic priority crossover");
  assert.equal(res.crossoverEvent.promotedCallerId, "CALL-B");
  // Arrival eligibility check: CALL-D arrives at 15m, so crossover MUST occur strictly after 15m!
  assert.ok(res.crossoverEvent.minute > 15, `Crossover at ${res.crossoverEvent.minute}m must be after CALL-D arrival (15m)`);

  const smith = compareFifoVsCMu([
    { id: "A", label: "Refill", esiLevel: 4, holdingCostPerHr: 45, expectedServiceHrs: 0.2 },
    { id: "B", label: "Fever", esiLevel: 3, holdingCostPerHr: 160, expectedServiceHrs: 0.4 },
    { id: "C", label: "Chest Pain", esiLevel: 2, holdingCostPerHr: 520, expectedServiceHrs: 0.65 },
  ]);
  assert.ok(smith.cMu.totalWeightedWaitCostUsd < smith.fifo.totalWeightedWaitCostUsd);
});

test("Fail-closed /ws & /handoff auth, pending-handoff validation, DTMF 0 terminal lock, and simulator reset", async () => {
  const prevAllow = process.env.ALLOW_INSECURE_LOCAL_DEV;
  const prevToken = process.env.TWILIO_AUTH_TOKEN;
  const prevNurse = process.env.NURSE_HANDOFF_NUMBER;
  delete process.env.TWILIO_AUTH_TOKEN;
  delete process.env.ALLOW_INSECURE_LOCAL_DEV;
  process.env.NURSE_HANDOFF_NUMBER = "+15551234567";

  const server = createTriagePulseServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    // 1. Fail-closed when TWILIO_AUTH_TOKEN is unset and ALLOW_INSECURE_LOCAL_DEV !== "1"
    const deniedTwiml = await fetch(`http://127.0.0.1:${port}/twiml`, { method: "POST" });
    assert.equal(deniedTwiml.status, 403, "Must fail closed without TWILIO_AUTH_TOKEN");

    // 2. Enable local dev mode for integration verification
    process.env.ALLOW_INSECURE_LOCAL_DEV = "1";

    const twimlXml = await (await fetch(`http://127.0.0.1:${port}/twiml`, { method: "POST" })).text();
    assert.ok(twimlXml.includes('partialPrompts="true"'));

    // /handoff without a pending handoff must return <Hangup/>, NEVER <Dial>
    const spuriousHandoff = await (
      await fetch(`http://127.0.0.1:${port}/handoff`, {
        method: "POST",
        body: "CallSid=CA_NONE&SessionStatus=ended",
      })
    ).text();
    assert.ok(spuriousHandoff.includes("<Hangup/>") && !spuriousHandoff.includes("<Dial>"));

    // 3. Simulator turn + reset releases bay cleanly
    const sim1 = await (
      await fetch(`http://127.0.0.1:${port}/api/simulate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ callSid: "SIM-TAB-42", utterance: "I have crushing chest pain" }),
      })
    ).json();
    assert.equal(sim1.ok, true);
    assert.equal(sim1.baysSnapshot.totalOccupied, 1);

    const resetRes = await (
      await fetch(`http://127.0.0.1:${port}/api/reset-sim`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ callSid: "SIM-TAB-42" }),
      })
    ).json();
    assert.equal(resetRes.baysSnapshot.totalOccupied, 0);

    // 4. Live WS: revised interim denial MUST NOT concatenate discarded interim assertion, then DTMF 0 terminal lock
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", reject, { once: true });
    });

    const received = [];
    ws.addEventListener("message", (ev) => received.push(JSON.parse(String(ev.data))));

    ws.send(JSON.stringify({ type: "setup", callSid: "CA_LIVE_DTMF", from: "+85212345678" }));
    // Interim says "I have chest pain" -> final revises to "I have no chest pain" -> MUST NOT escalate to ESI-2!
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "I have chest pain", last: false }));
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "I have no chest pain", last: true }));
    await new Promise((r) => setTimeout(r, 40));
    const replyText = received.filter((m) => m.type === "text").map((m) => m.token).join("");
    assert.ok(!replyText.includes("emergency evaluation"), "Revised interim denial must not trigger ESI-2");

    ws.send(JSON.stringify({ type: "dtmf", digit: "0" }));
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "Hello are you there", last: true }));

    await new Promise((r) => setTimeout(r, 60));
    const endFrames = received.filter((m) => m.type === "end");
    assert.equal(endFrames.length, 1);
    assert.equal(received.findIndex((m) => m.type === "end"), received.length - 1);

    // Now /handoff for CA_LIVE_DTMF has a valid pending handoff -> emits <Dial>
    const validHandoff = await (
      await fetch(`http://127.0.0.1:${port}/handoff`, {
        method: "POST",
        body: "CallSid=CA_LIVE_DTMF&SessionStatus=ended",
      })
    ).text();
    assert.ok(validHandoff.includes("<Dial>+15551234567</Dial>"));

    ws.close();
    await new Promise((r) => setTimeout(r, 40));

    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.equal(health.activeCalls, 0);
    assert.equal(health.liveBays, undefined, "Public /health must never leak live bay call IDs");
  } finally {
    server.close();
    if (prevAllow === undefined) delete process.env.ALLOW_INSECURE_LOCAL_DEV;
    else process.env.ALLOW_INSECURE_LOCAL_DEV = prevAllow;
    if (prevToken === undefined) delete process.env.TWILIO_AUTH_TOKEN;
    else process.env.TWILIO_AUTH_TOKEN = prevToken;
    if (prevNurse === undefined) delete process.env.NURSE_HANDOFF_NUMBER;
    else process.env.NURSE_HANDOFF_NUMBER = prevNurse;
  }
});
