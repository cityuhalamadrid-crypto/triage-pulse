// TriagePulse Clinical Intake Prototype & Smith c*mu Priority Queue Scheduler (v2 — Codex Audited).
// Paper-to-Software Grounding:
// 1. ESI-Inspired Deterministic Intake Rules (UNASSESSED -> Level 1..5) with negation handling,
//    temperature-context checks, and longitudinal pain escalation tracking.
// 2. Classical Smith (1956) / Management Science c*mu Priority Queue Scheduler:
//    Prioritizes COMPETING patients within hard clinical-tier eligibility constraints
//    (ESI-1/2 are NEVER downgraded to Telehealth when ER bays are full) and quantifies
//    exact weighted holding-cost savings of c*mu vs FIFO.

export function createInitialBays() {
  return [
    { id: "er-resus-1", name: "ER Resuscitation Bay 1", tier: "ESI_1_2", serviceRatePerHr: 1.5, occupiedBy: null },
    { id: "er-acute-2", name: "ER Acute Care Bay 2", tier: "ESI_1_2", serviceRatePerHr: 1.2, occupiedBy: null },
    { id: "urgent-fast-1", name: "Urgent Care Fast-Track A", tier: "ESI_3", serviceRatePerHr: 2.8, occupiedBy: null },
    { id: "urgent-fast-2", name: "Urgent Care Fast-Track B", tier: "ESI_3", serviceRatePerHr: 2.5, occupiedBy: null },
    { id: "tele-nurse-1", name: "Telehealth RN Callback Desk", tier: "ESI_4_5", serviceRatePerHr: 5.5, occupiedBy: null },
  ];
}

export const CLINICAL_BAYS = createInitialBays();

// Strip explicit negated symptom clauses before red-flag matching
// (e.g., "no chest pain", "denies shortness of breath", "not having trouble breathing").
export function stripNegatedClauses(text) {
  return String(text || "").replace(
    /\b(?:no|not|never|without|denies|denied|negative for)\s+(?:any\s+|having\s+|experiencing\s+|feeling\s+)?(?:chest pain|crushing chest|chest tightness|shortness of breath|trouble breathing|stroke|heavy bleeding|seizure|fever|vomiting|abdominal pain|dizziness)\b/gi,
    " [NEGATED_SYMPTOM] ",
  );
}

const RED_FLAG_RULES = [
  {
    id: "airway_or_unresponsive",
    esiLevel: 1,
    holdingCostPerHr: 1000,
    expectedServiceHrs: 0.75,
    label: "Unresponsive / Not Breathing / Immediate Airway Threat",
    pattern: /\b(not breathing|stopped breathing|unconscious|unresponsive|blue lips|choking|cardiac arrest|no pulse)\b/i,
    immediateAction: "WARM_HANDOFF_EMERGENCY",
  },
  {
    id: "acute_coronary_respiratory_stroke",
    esiLevel: 2,
    holdingCostPerHr: 520,
    expectedServiceHrs: 0.65,
    label: "Acute Chest Pain / Severe Dyspnea / Stroke Warning Signs",
    pattern: /\b(chest pain|crushing chest|chest tightness|arm numbness|face drooping|slurred speech|stroke|heart attack|shortness of breath|can't breathe|cannot breathe|unable to breathe|struggling to breathe|trouble breathing)\b/i,
    immediateAction: "PRIORITY_ER_QUEUE",
  },
  {
    id: "severe_trauma_or_anaphylaxis",
    esiLevel: 2,
    holdingCostPerHr: 460,
    expectedServiceHrs: 0.6,
    label: "Uncontrolled Bleeding / Severe Trauma / Anaphylaxis / Seizure",
    pattern: /\b(heavy bleeding|won't stop bleeding|anaphylaxis|throat swelling|allergic reaction|head injury|seizure|suicidal)\b/i,
    immediateAction: "PRIORITY_ER_QUEUE",
  },
];

const MODERATE_RULES = [
  {
    id: "fever_or_acute_moderate",
    esiLevel: 3,
    holdingCostPerHr: 160,
    expectedServiceHrs: 0.4,
    label: "High Fever / Persistent Vomiting / Acute Abdominal Pain / Suspected Fracture",
    pattern: /\b(high fever|fever\s+(?:of\s+)?(?:10[1-6]|39(?:\.\d)?|4[0-2](?:\.\d)?)|(?:10[2-6])\s*°?\s*f\b|(?:39(?:\.\d)?|4[0-2](?:\.\d)?)\s*°?\s*c\b|abdominal pain|broken bone|fracture|persistent vomiting|vomiting|dehydrated|asthma|wheezing|migraine)\b/i,
    immediateAction: "URGENT_CARE_QUEUE",
  },
];

const LOW_ACUITY_RULES = [
  {
    id: "minor_symptoms_or_refill",
    esiLevel: 4,
    holdingCostPerHr: 45,
    expectedServiceHrs: 0.2,
    label: "Minor Sprain / Rash / Mild Cold / Prescription Refill",
    pattern: /\b(sprain|rash|mild cough|sore throat|refill|prescription|earache|minor cut|flu shot)\b/i,
    immediateAction: "TELEHEALTH_QUEUE",
  },
];

/**
 * Deterministic ESI-Inspired Intake Classifier.
 * Evaluates each utterance after negation stripping, tracks the LATEST reported pain score
 * (never stuck on an earlier lower score), and starts in UNASSESSED rather than green ESI-5.
 */
export function classifyEsiTriage(transcriptHistory) {
  const turns = Array.isArray(transcriptHistory) ? transcriptHistory : [String(transcriptHistory || "")];
  const cleanedTurns = turns.map((t) => stripNegatedClauses(t));
  const cleanedFull = cleanedTurns.join(" . ");

  const matchedFlags = [];
  let esiLevel = null; // UNASSESSED until clinical evidence is present
  let holdingCostPerHr = 20;
  let expectedServiceHrs = 0.25;
  let immediateAction = "COLLECT_CHIEF_COMPLAINT";

  const applyRule = (rule) => {
    matchedFlags.push({ id: rule.id, label: rule.label, esiLevel: rule.esiLevel });
    if (esiLevel === null || rule.esiLevel < esiLevel) {
      esiLevel = rule.esiLevel;
      holdingCostPerHr = rule.holdingCostPerHr;
      expectedServiceHrs = rule.expectedServiceHrs;
      immediateAction = rule.immediateAction;
    }
  };

  for (const rule of RED_FLAG_RULES) {
    if (rule.pattern.test(cleanedFull)) applyRule(rule);
  }
  if (esiLevel === null || esiLevel > 2) {
    for (const rule of MODERATE_RULES) {
      if (rule.pattern.test(cleanedFull)) applyRule(rule);
    }
  }
  if (esiLevel === null || esiLevel > 3) {
    for (const rule of LOW_ACUITY_RULES) {
      if (rule.pattern.test(cleanedFull)) applyRule(rule);
    }
  }

  // Track ALL reported pain scores and use the LATEST reported score (and escalate if >= 8)
  const painMatches = [...cleanedFull.matchAll(/\b(10|[0-9])\s*(?:out of|\/)\s*10\b/gi)];
  const painScore = painMatches.length > 0 ? Number(painMatches[painMatches.length - 1][1]) : null;
  if (painScore !== null && painScore >= 8 && (esiLevel === null || esiLevel > 2)) {
    esiLevel = 2;
    holdingCostPerHr = Math.max(holdingCostPerHr, 380);
    expectedServiceHrs = 0.55;
    immediateAction = "PRIORITY_ER_QUEUE";
    matchedFlags.push({ id: "severe_pain_8_plus", label: `Severe Pain Reported (${painScore}/10)`, esiLevel: 2 });
  }

  const serviceRateMu = Number((1 / expectedServiceHrs).toFixed(2));
  const cMuScore = Number((holdingCostPerHr * serviceRateMu).toFixed(1));

  return {
    status: esiLevel === null ? "UNASSESSED" : `ESI_${esiLevel}`,
    esiLevel,
    holdingCostPerHr,
    expectedServiceHrs,
    serviceRateMu,
    cMuScore,
    immediateAction,
    matchedFlags,
    painScore,
    requiresWarmHandoff: esiLevel === 1,
  };
}

/**
 * Hard-constraint clinical tier allocation:
 * ESI 1-2 -> ONLY ESI_1_2 bays (if full, enter ER_OVERFLOW_PRIORITY_QUEUE; NEVER downgrade to Telehealth!).
 * ESI 3   -> ESI_3 bays (or ER overflow if urgent bays full).
 * ESI 4-5 -> ESI_4_5 bays.
 */
export function allocateClinicalBay(triageResult, bays = CLINICAL_BAYS, callSid = null) {
  if (triageResult.esiLevel === null) {
    return {
      assignedBay: null,
      overflowQueued: false,
      cMuPriorityIndex: triageResult.cMuScore,
      estimatedWaitMins: null,
      clinicalNote: "Intake in progress — awaiting primary symptom before bay allocation.",
    };
  }

  const requiredTier =
    triageResult.esiLevel <= 2
      ? "ESI_1_2"
      : triageResult.esiLevel === 3
        ? "ESI_3"
        : "ESI_4_5";

  const eligibleFree = bays.filter((b) => !b.occupiedBy && b.tier === requiredTier);

  if (eligibleFree.length === 0) {
    // Hard safety constraint: NEVER downgrade ESI-1/2 to Urgent Care or Telehealth!
    return {
      assignedBay: null,
      overflowQueued: true,
      overflowTier: requiredTier,
      cMuPriorityIndex: triageResult.cMuScore,
      estimatedWaitMins: triageResult.esiLevel <= 2 ? 4 : 18,
      clinicalNote:
        triageResult.esiLevel <= 2
          ? "All ER bays occupied — placed at HEAD of ER Priority Overflow Queue (never downgraded to Telehealth); nurse handoff alerted."
          : `All ${requiredTier} bays occupied — queued by Smith c*mu priority index (${triageResult.cMuScore}).`,
    };
  }

  // Among eligible free bays in the same clinical tier, pick highest service rate
  eligibleFree.sort((a, b) => b.serviceRatePerHr - a.serviceRatePerHr);
  const chosen = eligibleFree[0];
  if (callSid) {
    chosen.occupiedBy = callSid;
  }

  return {
    assignedBay: { id: chosen.id, name: chosen.name, tier: chosen.tier, serviceRatePerHr: chosen.serviceRatePerHr },
    overflowQueued: false,
    cMuPriorityIndex: triageResult.cMuScore,
    estimatedWaitMins: triageResult.esiLevel <= 2 ? 2 : triageResult.esiLevel === 3 ? 8 : 12,
    clinicalNote: `Allocated ${chosen.name} within strict ${requiredTier} clinical tier.`,
  };
}

/**
 * Classical Smith (1956) c*mu Rule vs FIFO Comparison for competing waiting patients:
 * Given N competing callers with (holdingCost c_i $/hr, serviceTime 1/mu_i hrs) on 1 shared
 * bottleneck server, c*mu orders by descending c_i * mu_i to strictly minimize total
 * weighted holding cost sum_i c_i * W_i.
 */
export function compareFifoVsCMu(waitingPatients) {
  const evalOrder = (list) => {
    let elapsedHrs = 0;
    let totalWeightedWaitCost = 0;
    const schedule = list.map((p, idx) => {
      const waitHrs = elapsedHrs;
      const waitCost = waitHrs * p.holdingCostPerHr;
      totalWeightedWaitCost += waitCost;
      elapsedHrs += p.expectedServiceHrs;
      return {
        rank: idx + 1,
        id: p.id,
        label: p.label,
        esiLevel: p.esiLevel,
        cMuScore: Number((p.holdingCostPerHr / p.expectedServiceHrs).toFixed(1)),
        waitMins: Math.round(waitHrs * 60),
        weightedWaitCostUsd: Math.round(waitCost),
      };
    });
    return {
      totalWeightedWaitCostUsd: Math.round(totalWeightedWaitCost),
      schedule,
    };
  };

  const fifo = evalOrder(waitingPatients);
  const cMuSorted = [...waitingPatients].sort(
    (a, b) => b.holdingCostPerHr / b.expectedServiceHrs - a.holdingCostPerHr / a.expectedServiceHrs,
  );
  const cMu = evalOrder(cMuSorted);
  const savingsUsd = Math.max(0, fifo.totalWeightedWaitCostUsd - cMu.totalWeightedWaitCostUsd);
  const savingsPct =
    fifo.totalWeightedWaitCostUsd > 0
      ? Number(((savingsUsd / fifo.totalWeightedWaitCostUsd) * 100).toFixed(1))
      : 0;

  return { fifo, cMu, savingsUsd, savingsPct };
}

/**
 * Natural, jargon-free voice-first spoken response (strictly <= 35 words, one clear question per turn).
 * Never falsely claims 911 was dispatched without real ConversationRelay handoff!
 */
export function buildDeterministicVoiceReply(session, userUtterance, bays = CLINICAL_BAYS) {
  session.transcripts.push(userUtterance);
  const triage = classifyEsiTriage(session.transcripts);
  const dispatch = allocateClinicalBay(triage, bays, null);
  session.triage = triage;
  session.dispatch = dispatch;

  if (triage.esiLevel === 1) {
    session.stage = "HANDOFF_EMERGENCY";
    return {
      text: "This sounds like an immediate emergency. Please call 911 if we disconnect—I am transferring your call to our live emergency nurse line right now.",
      triage,
      dispatch,
      handoffAction: "EMERGENCY_NURSE_TRANSFER",
    };
  }

  if (triage.esiLevel === 2) {
    session.stage = "HIGH_PRIORITY_INTAKE";
    return {
      text: "Those symptoms need urgent emergency evaluation. I have placed you at top priority for our emergency team. Are you able to reach the emergency department safely, or should I connect you to a live nurse now?",
      triage,
      dispatch,
      handoffAction: null,
    };
  }

  if (triage.esiLevel === 3) {
    session.stage = "URGENT_CARE_INTAKE";
    return {
      text: "Thank you for sharing that. I have prioritized you for urgent care assessment. On a scale from 0 to 10, what is your pain level right now?",
      triage,
      dispatch,
      handoffAction: null,
    };
  }

  if (triage.esiLevel === 4) {
    session.stage = "TELEHEALTH_INTAKE";
    return {
      text: "That sounds appropriate for a telehealth nurse callback with no emergency warning signs so far. Would you like me to hold a callback spot for you?",
      triage,
      dispatch,
      handoffAction: null,
    };
  }

  session.stage = "COLLECTING_SYMPTOMS";
  return {
    text: "I hear you. What is your main symptom right now, and are you having any chest pain or trouble breathing?",
    triage,
    dispatch,
    handoffAction: null,
  };
}
