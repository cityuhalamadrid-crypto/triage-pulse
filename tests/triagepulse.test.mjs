import test from "node:test";
import assert from "node:assert/strict";

import {
  allocateClinicalBay,
  classifyEsiTriage,
  ClinicalBayScheduler,
  compareFifoVsCMu,
  createInitialBays,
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

test("ESI-inspired classifier handles negations, cannot breathe, age=40, and escalating pain", () => {
  assert.equal(classifyEsiTriage(["I cannot breathe"]).esiLevel, 2);
  assert.equal(classifyEsiTriage(["No chest pain, just checking in"]).esiLevel, null);
  assert.equal(classifyEsiTriage(["I am 40 years old"]).esiLevel, null);
  assert.equal(classifyEsiTriage(["My pain is 2/10", "Now it is 9/10"]).esiLevel, 2);
  assert.equal(classifyEsiTriage(["He is unresponsive and stopped breathing"]).esiLevel, 1);
});

test("Stateful ClinicalBayScheduler concurrency invariant: 100 simultaneous ESI-2 callers against 2 ER bays -> max 2 occupied, 98 queued, 0 duplicates", () => {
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

  assert.equal(reservedBays.length, 2, "Only 2 ER bays can be occupied simultaneously");
  assert.equal(new Set(reservedBays).size, 2, "Zero duplicate bay reservations");
  assert.equal(queuedCount, 98, "Remaining 98 callers queued in ER overflow (never downgraded)");

  // Releasing 1st caller automatically promotes next waiting caller into the freed ER bay
  const rel = sched.releaseCall("CA_0", 20000);
  assert.ok(rel.releasedBayId);
  assert.ok(rel.promoted && rel.promoted.callSid);
  assert.equal(sched.getSnapshot().totalOccupied, 2);
  assert.equal(sched.getSnapshot().queueDepths.ESI_1_2, 97);
});

test("Van Mieghem (1995) Generalized Gc*mu strictly beats FIFO and exhibits real dynamic priority crossover", () => {
  const res = simulateVanMieghemSurge();
  assert.ok(res.vanMieghemGcMu.totalConvexHarm < res.fifo.totalConvexHarm);
  assert.ok(res.vanMieghemGcMu.totalConvexHarm <= res.staticCMu.totalConvexHarm);
  assert.ok(res.harmSavedVsFifoPct > 25);
  assert.ok(res.crossoverEvent, "Must demonstrate dynamic priority crossover between CALL-B and CALL-D");
  assert.equal(res.crossoverEvent.promotedCallerId, "CALL-B");
  assert.ok(res.crossoverEvent.minute > 0 && res.crossoverEvent.minute <= 60);

  // Also verify legacy Smith c*mu comparison
  const smith = compareFifoVsCMu([
    { id: "A", label: "Refill", esiLevel: 4, holdingCostPerHr: 45, expectedServiceHrs: 0.2 },
    { id: "B", label: "Fever", esiLevel: 3, holdingCostPerHr: 160, expectedServiceHrs: 0.4 },
    { id: "C", label: "Chest Pain", esiLevel: 2, holdingCostPerHr: 520, expectedServiceHrs: 0.65 },
  ]);
  assert.ok(smith.cMu.totalWeightedWaitCostUsd < smith.fifo.totalWeightedWaitCostUsd);
});

test("ConversationRelay /twiml, partial prompt overwrite, DTMF 0 terminal lock (0 post-end tokens), and simulator reset", async () => {
  const server = createTriagePulseServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    // 1. Simulator turn + reset releases bay cleanly (fixes SIM-CALL-001 mismatch)
    const sim1 = await (
      await fetch(`http://127.0.0.1:${port}/api/simulate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ callSid: "SIM-CALL-001", utterance: "I have crushing chest pain" }),
      })
    ).json();
    assert.equal(sim1.ok, true);
    assert.equal(sim1.baysSnapshot.totalOccupied, 1);

    const resetRes = await (
      await fetch(`http://127.0.0.1:${port}/api/reset-sim`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ callSid: "SIM-CALL-001" }),
      })
    ).json();
    assert.equal(resetRes.baysSnapshot.totalOccupied, 0, "Reset must release reserved simulator bay");

    // 2. Live WebSocket: partial prompt + DTMF 0 terminal transition -> 0 post-end frames
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", reject, { once: true });
    });

    const received = [];
    ws.addEventListener("message", (ev) => {
      received.push(JSON.parse(String(ev.data)));
    });

    ws.send(JSON.stringify({ type: "setup", callSid: "CA_LIVE_DTMF", from: "+85212345678" }));
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "I have a fever", last: false }));
    ws.send(JSON.stringify({ type: "dtmf", digit: "0" }));
    // Subsequent prompt after DTMF 0 MUST be ignored (0 post-end tokens!)
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "Hello are you there", last: true }));
    ws.send(JSON.stringify({ type: "dtmf", digit: "0" }));

    await new Promise((r) => setTimeout(r, 60));
    const endFrames = received.filter((m) => m.type === "end");
    assert.equal(endFrames.length, 1, "Must emit exactly one terminal end frame");
    const endIdx = received.findIndex((m) => m.type === "end");
    assert.equal(endIdx, received.length - 1, "Zero frames allowed after terminal end frame");

    ws.close();
    await new Promise((r) => setTimeout(r, 40));

    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.equal(health.activeCalls, 0, "Live session & bay cleaned up on close");
    assert.equal(health.liveBays.totalOccupied, 0);
  } finally {
    server.close();
  }
});
