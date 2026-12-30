// TriagePulse v3 Stateful Clinical Bay Scheduler + Van Mieghem (1995) Generalized Gc*mu Engine.
// Paper-to-Software Grounding:
//   - J. A. Van Mieghem (1995), "Dynamic Scheduling with Convex Delay Costs: The Generalized c*mu Rule",
//     Annals of Applied Probability, 5(3), 809-833.
//   - Convex clinical deterioration cost C_i(w) = a_i * w^(p_i), p_i >= 1
//   - Marginal delay cost rate C_i'(w) = a_i * p_i * w^(p_i - 1)
//   - Dynamic priority index I_i(w) = C_i'(w) * mu_i (asymptotically optimal in heavy traffic;
//     strictly prevents starvation of waiting deteriorating patients via priority crossover).

export function createInitialBays() {
  return [
    { id: "er-resus-1", name: "ER Resuscitation Bay 1", tier: "ESI_1_2", serviceRatePerHr: 1.5, occupiedBy: null },
    { id: "er-acute-2", name: "ER Acute Care Bay 2", tier: "ESI_1_2", serviceRatePerHr: 1.2, occupiedBy: null },
    { id: "urgent-fast-1", name: "Urgent Care Fast-Track A", tier: "ESI_3", serviceRatePerHr: 2.8, occupiedBy: null },
    { id: "urgent-fast-2", name: "Urgent Care Fast-Track B", tier: "ESI_3", serviceRatePerHr: 2.5, occupiedBy: null },
    { id: "tele-nurse-1", name: "Telehealth RN Callback Desk", tier: "ESI_4_5", serviceRatePerHr: 5.5, occupiedBy: null },
  ];
}

export function requiredTierForEsi(esiLevel) {
  if (esiLevel === null || esiLevel === undefined) return null;
  if (esiLevel <= 2) return "ESI_1_2";
  if (esiLevel === 3) return "ESI_3";
  return "ESI_4_5";
}

/**
 * Compute Van Mieghem (1995) smooth shifted convex delay cost:
 *   C_i(w)  = a_i * ((1 + w)^p_i - 1)   (C_i(0) = 0, strictly convex on [0, inf) for p_i > 1)
 *   C_i'(w) = a_i * p_i * (1 + w)^(p_i - 1)
 *   I_i(w)  = C_i'(w) * mu_i
 */
export function computeConvexCost(a, p, waitHrs) {
  const w = Math.max(0, waitHrs);
  return a * (Math.pow(1 + w, p) - 1);
}

export function computeGcMuIndex(a, p, mu, waitHrs) {
  const w = Math.max(0, waitHrs);
  return a * p * Math.pow(1 + w, p - 1) * mu;
}

/**
 * Stateful single-owner clinical bay scheduler with strict tier invariants:
 * - Each bay is held by at most 1 callSid.
 * - Each callSid holds at most 1 bay across all tiers.
 * - ESI-1/2 are NEVER downgraded to Urgent Care or Telehealth.
 * - On release, the highest Gc*mu priority waiting caller in that tier is promoted.
 */
export class ClinicalBayScheduler {
  constructor(initialBays = createInitialBays()) {
    this.bays = initialBays.map((b) => ({ ...b, occupiedBy: b.occupiedBy || null }));
    this.waitQueues = {
      ESI_1_2: [],
      ESI_3: [],
      ESI_4_5: [],
    };
  }

  getBayHeldBy(callSid) {
    return this.bays.find((b) => b.occupiedBy === callSid) || null;
  }

  removeFromAllQueues(callSid) {
    for (const tier of Object.keys(this.waitQueues)) {
      this.waitQueues[tier] = this.waitQueues[tier].filter((q) => q.callSid !== callSid);
    }
  }

  allocateOrQueue(callSid, triageResult, nowMs = Date.now()) {
    if (!callSid || triageResult.esiLevel === null || triageResult.esiLevel === undefined) {
      return {
        assignedBay: null,
        overflowQueued: false,
        overflowTier: null,
        queuePosition: null,
        cMuPriorityIndex: triageResult.cMuScore,
        gcMuPriorityIndex: triageResult.cMuScore,
        estimatedWaitMins: null,
        clinicalNote: "Intake in progress — awaiting primary symptom before bay allocation.",
      };
    }

    const requiredTier = requiredTierForEsi(triageResult.esiLevel);
    const heldBay = this.getBayHeldBy(callSid);

    // Idempotent if caller already holds a bay in the exact required tier
    if (heldBay && heldBay.tier === requiredTier) {
      return {
        assignedBay: {
          id: heldBay.id,
          name: heldBay.name,
          tier: heldBay.tier,
          serviceRatePerHr: heldBay.serviceRatePerHr,
        },
        overflowQueued: false,
        overflowTier: null,
        queuePosition: 0,
        cMuPriorityIndex: triageResult.cMuScore,
        gcMuPriorityIndex: triageResult.cMuScore,
        estimatedWaitMins: triageResult.esiLevel <= 2 ? 2 : triageResult.esiLevel === 3 ? 8 : 12,
        clinicalNote: `Retaining ${heldBay.name} within strict ${requiredTier} clinical tier.`,
      };
    }

    // If caller escalated/changed tier, release previous bay first
    if (heldBay && heldBay.tier !== requiredTier) {
      heldBay.occupiedBy = null;
      this.promoteNextFromTier(heldBay.tier, nowMs);
    }

    // Preserve original queue arrival timestamp if caller is already waiting in this tier
    const existingEntry = this.waitQueues[requiredTier].find((q) => q.callSid === callSid);
    const preservedArrivedAtMs = existingEntry ? existingEntry.arrivedAtMs : nowMs;
    this.removeFromAllQueues(callSid);

    const eligibleFree = this.bays.filter((b) => !b.occupiedBy && b.tier === requiredTier);
    if (eligibleFree.length > 0) {
      eligibleFree.sort((a, b) => b.serviceRatePerHr - a.serviceRatePerHr);
      const chosen = eligibleFree[0];
      chosen.occupiedBy = callSid;
      return {
        assignedBay: {
          id: chosen.id,
          name: chosen.name,
          tier: chosen.tier,
          serviceRatePerHr: chosen.serviceRatePerHr,
        },
        overflowQueued: false,
        overflowTier: null,
        queuePosition: 0,
        cMuPriorityIndex: triageResult.cMuScore,
        gcMuPriorityIndex: triageResult.cMuScore,
        estimatedWaitMins: triageResult.esiLevel <= 2 ? 2 : triageResult.esiLevel === 3 ? 8 : 12,
        clinicalNote: `Reserved ${chosen.name} within strict ${requiredTier} clinical tier.`,
      };
    }

    // Hard safety constraint: NEVER downgrade ESI-1/2 to Urgent Care or Telehealth!
    const queue = this.waitQueues[requiredTier];
    const entry = {
      callSid,
      esiLevel: triageResult.esiLevel,
      a: triageResult.holdingCostPerHr,
      p: triageResult.convexityP ?? (triageResult.esiLevel <= 2 ? 2.0 : triageResult.esiLevel === 3 ? 1.8 : 1.2),
      mu: triageResult.serviceRateMu,
      cMuScore: triageResult.cMuScore,
      arrivedAtMs: preservedArrivedAtMs,
    };
    queue.push(entry);
    this.sortTierQueue(requiredTier, nowMs);
    const pos = queue.findIndex((q) => q.callSid === callSid) + 1;
    const gcMuNow = Number(computeGcMuIndex(entry.a, entry.p, entry.mu, 1 / 60).toFixed(1));

    return {
      assignedBay: null,
      overflowQueued: true,
      overflowTier: requiredTier,
      queuePosition: pos,
      cMuPriorityIndex: triageResult.cMuScore,
      gcMuPriorityIndex: gcMuNow,
      estimatedWaitMins: triageResult.esiLevel <= 2 ? 4 * pos : 12 * pos,
      clinicalNote:
        triageResult.esiLevel <= 2
          ? `All ER bays occupied — queued #${pos} in ER Priority Overflow Queue (never downgraded to Telehealth).`
          : `All ${requiredTier} bays occupied — queued #${pos} by Van Mieghem Gcμ index (${gcMuNow}).`,
    };
  }

  sortTierQueue(tier, nowMs = Date.now()) {
    const queue = this.waitQueues[tier];
    queue.sort((x, y) => {
      const wx = Math.max(1 / 60, (nowMs - x.arrivedAtMs) / 3600000);
      const wy = Math.max(1 / 60, (nowMs - y.arrivedAtMs) / 3600000);
      const ix = computeGcMuIndex(x.a, x.p, x.mu, wx);
      const iy = computeGcMuIndex(y.a, y.p, y.mu, wy);
      if (Math.abs(iy - ix) > 1e-6) return iy - ix;
      return x.arrivedAtMs - y.arrivedAtMs;
    });
  }

  promoteNextFromTier(tier, nowMs = Date.now()) {
    const freeBay = this.bays.find((b) => !b.occupiedBy && b.tier === tier);
    if (!freeBay) return null;
    this.sortTierQueue(tier, nowMs);
    const next = this.waitQueues[tier].shift();
    if (!next) return null;
    freeBay.occupiedBy = next.callSid;
    return { callSid: next.callSid, bay: { ...freeBay } };
  }

  releaseCall(callSid, nowMs = Date.now()) {
    this.removeFromAllQueues(callSid);
    const heldBay = this.getBayHeldBy(callSid);
    if (!heldBay) return { releasedBayId: null, promoted: null };
    const tier = heldBay.tier;
    heldBay.occupiedBy = null;
    const promoted = this.promoteNextFromTier(tier, nowMs);
    return { releasedBayId: heldBay.id, promoted };
  }

  getSnapshot() {
    return {
      bays: this.bays.map((b) => ({
        id: b.id,
        name: b.name,
        tier: b.tier,
        serviceRatePerHr: b.serviceRatePerHr,
        occupied: Boolean(b.occupiedBy),
        occupiedBy: b.occupiedBy,
      })),
      queueDepths: {
        ESI_1_2: this.waitQueues.ESI_1_2.length,
        ESI_3: this.waitQueues.ESI_3.length,
        ESI_4_5: this.waitQueues.ESI_4_5.length,
      },
      totalOccupied: this.bays.filter((b) => Boolean(b.occupiedBy)).length,
      totalQueued:
        this.waitQueues.ESI_1_2.length +
        this.waitQueues.ESI_3.length +
        this.waitQueues.ESI_4_5.length,
    };
  }
}

/**
 * Discrete-Event Surge Comparison: FIFO vs Static Smith (1956) c*mu vs Van Mieghem (1995) Generalized Gc*mu.
 * Demonstrates exact convex clinical harm reduction AND a real dynamic priority crossover
 * where a waiting deteriorating ESI-3 patient overtakes a newer higher-static-c*mu arrival.
 */
export function simulateVanMieghemSurge(customCallers = null) {
  // 4-caller heavy-traffic surge on 1 shared acute triage server (times in hours)
  const callers = customCallers || [
    {
      id: "CALL-A",
      label: "Mild Rash / Refill (Arrived 1st, t=0m)",
      esiLevel: 4,
      arrivalHrs: 0.0,
      serviceHrs: 0.35,
      a: 45,
      p: 1.15,
    },
    {
      id: "CALL-B",
      label: "High Fever 103F + Dehydration (Arrived 2nd, deteriorating p=2.6)",
      esiLevel: 3,
      arrivalHrs: 0.0,
      serviceHrs: 0.4,
      a: 260,
      p: 2.6,
    },
    {
      id: "CALL-C",
      label: "Acute Chest Pain + Dyspnea (Arrived 3rd, ESI-2)",
      esiLevel: 2,
      arrivalHrs: 0.0,
      serviceHrs: 0.55,
      a: 780,
      p: 2.0,
    },
    {
      id: "CALL-D",
      label: "Moderate Migraine / Sprain (Arrived t=15m, quick service)",
      esiLevel: 3,
      arrivalHrs: 0.25,
      serviceHrs: 0.16,
      a: 380,
      p: 1.15,
    },
  ];

  function runPolicy(policy) {
    const remaining = callers.map((c) => ({ ...c, mu: 1 / c.serviceHrs }));
    let clockHrs = 0;
    const schedule = [];
    let totalLinearCost = 0;
    let totalConvexCost = 0;

    while (remaining.length > 0) {
      let available = remaining.filter((c) => c.arrivalHrs <= clockHrs + 1e-9);
      if (available.length === 0) {
        clockHrs = Math.min(...remaining.map((c) => c.arrivalHrs));
        available = remaining.filter((c) => c.arrivalHrs <= clockHrs + 1e-9);
      }

      available.sort((x, y) => {
        if (policy === "FIFO") return x.arrivalHrs - y.arrivalHrs;
        if (policy === "CMU") {
          return y.a * y.mu - x.a * x.mu;
        }
        // Van Mieghem Generalized Gc*mu: dynamic marginal cost C_i'(w) * mu_i
        const wx = Math.max(1 / 60, clockHrs - x.arrivalHrs);
        const wy = Math.max(1 / 60, clockHrs - y.arrivalHrs);
        return computeGcMuIndex(y.a, y.p, y.mu, wy) - computeGcMuIndex(x.a, x.p, x.mu, wx);
      });

      const chosen = available[0];
      const idx = remaining.findIndex((c) => c.id === chosen.id);
      remaining.splice(idx, 1);

      const waitHrs = Math.max(0, clockHrs - chosen.arrivalHrs);
      const linCost = chosen.a * waitHrs;
      const convCost = computeConvexCost(chosen.a, chosen.p, waitHrs);
      totalLinearCost += linCost;
      totalConvexCost += convCost;

      const gcMuAtStart = computeGcMuIndex(chosen.a, chosen.p, chosen.mu, waitHrs);
      schedule.push({
        rank: schedule.length + 1,
        id: chosen.id,
        label: chosen.label,
        esiLevel: chosen.esiLevel,
        arrivalMins: Math.round(chosen.arrivalHrs * 60),
        startMins: Math.round(clockHrs * 60),
        waitMins: Math.round(waitHrs * 60),
        staticCMu: Number((chosen.a * chosen.mu).toFixed(1)),
        gcMuAtStart: Number(gcMuAtStart.toFixed(1)),
        linearCost: Math.round(linCost),
        convexHarm: Math.round(convCost),
      });

      clockHrs += chosen.serviceHrs;
    }

    return {
      policy,
      totalLinearCost: Math.round(totalLinearCost),
      totalConvexHarm: Math.round(totalConvexCost),
      schedule,
    };
  }

  const fifo = runPolicy("FIFO");
  const staticCMu = runPolicy("CMU");
  const vanMieghemGcMu = runPolicy("GCMU");

  // Compute exact priority crossover curve ONLY for minutes when BOTH CALL-B and CALL-D have arrived!
  const callerB = callers.find((c) => c.id === "CALL-B");
  const callerD = callers.find((c) => c.id === "CALL-D");
  const timeline = [];
  let crossoverMinute = null;
  if (callerB && callerD) {
    const startMin = Math.ceil(Math.max(callerB.arrivalHrs, callerD.arrivalHrs) * 60);
    let sawDBeforeB = false;
    for (let m = startMin; m <= 90; m += 3) {
      const tHrs = m / 60;
      const wB = tHrs - callerB.arrivalHrs;
      const wD = tHrs - callerD.arrivalHrs;
      const idxB = Number(computeGcMuIndex(callerB.a, callerB.p, 1 / callerB.serviceHrs, wB).toFixed(1));
      const idxD = Number(computeGcMuIndex(callerD.a, callerD.p, 1 / callerD.serviceHrs, wD).toFixed(1));
      if (idxD >= idxB) sawDBeforeB = true;
      if (crossoverMinute === null && sawDBeforeB && idxB > idxD) {
        crossoverMinute = m;
      }
      timeline.push({ minute: m, callerB_gcMu: idxB, callerD_gcMu: idxD });
    }
  }

  const harmSavedVsFifo = Math.max(0, fifo.totalConvexHarm - vanMieghemGcMu.totalConvexHarm);
  const harmSavedVsFifoPct =
    fifo.totalConvexHarm > 0 ? Number(((harmSavedVsFifo / fifo.totalConvexHarm) * 100).toFixed(1)) : 0;
  const harmSavedVsStatic = Math.max(0, staticCMu.totalConvexHarm - vanMieghemGcMu.totalConvexHarm);

  return {
    fifo,
    staticCMu,
    vanMieghemGcMu,
    harmSavedVsFifo,
    harmSavedVsFifoPct,
    harmSavedVsStatic,
    crossoverEvent: crossoverMinute !== null
      ? {
          minute: crossoverMinute,
          promotedCallerId: "CALL-B",
          overtakenCallerId: "CALL-D",
          explanation: `At wait t=${crossoverMinute}m, CALL-B's convex marginal harm C'(w)μ overtakes static-higher CALL-D, preventing starvation under Van Mieghem (1995) Gcμ.`,
        }
      : null,
    timeline,
  };
}
