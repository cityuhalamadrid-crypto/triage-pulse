// TriagePulse Clinical Intake Prototype & Explicit Dialogue State Machine (v3 — Van Mieghem Gc*mu).
// Paper-to-Software Grounding:
// 1. ESI-Inspired Deterministic Intake Rules (UNASSESSED -> Level 1..5) with negation handling,
//    temperature-context checks, and longitudinal pain escalation tracking.
// 2. Explicit Dialogue State Machine (COLLECTING_COMPLAINT -> AWAITING_PAIN_SCORE /
//    AWAITING_TRANSFER_CONFIRMATION / AWAITING_CALLBACK_CONSENT -> QUEUED / HANDOFF_REQUESTED / CLOSED).
// 3. Connected to Stateful ClinicalBayScheduler + Van Mieghem (1995) Generalized Gc*mu Engine.

import {
  ClinicalBayScheduler,
  createInitialBays,
  simulateVanMieghemSurge,
} from "./scheduler.js";

export { ClinicalBayScheduler, createInitialBays, simulateVanMieghemSurge };
export const CLINICAL_BAYS = createInitialBays();

function normalizeClinicalText(text) {
  return String(text || "")
    .replace(/[\u2018\u2019\u201B\u02BC]/g, "'")
    .replace(/[\u201C\u201D]/g, '"');
}

const NEGATABLE_SYMPTOM =
  "(?:chest pain|crushing chest|chest tightness|shortness of breath|trouble breathing|stroke|heavy bleeding|seizure|fever|vomiting|abdominal pain|dizziness)";

export function stripNegatedClauses(text) {
  const norm = normalizeClinicalText(text);
  const re = new RegExp(
    `\\b(?:no|not|never|without|denies|denied|negative for)\\s+(?:any\\s+|having\\s+|experiencing\\s+|feeling\\s+)?${NEGATABLE_SYMPTOM}(?:\\s+(?:or|and|nor)\\s+(?:any\\s+)?${NEGATABLE_SYMPTOM})*\\b`,
    "gi",
  );
  return norm.replace(re, " [NEGATED_SYMPTOM] ");
}

const RED_FLAG_RULES = [
  {
    id: "airway_or_unresponsive",
    esiLevel: 1,
    holdingCostPerHr: 1000,
    convexityP: 2.2,
    expectedServiceHrs: 0.75,
    label: "Unresponsive / Not Breathing / Immediate Airway Threat",
    pattern: /\b(not breathing|isn't breathing|is not breathing|stopped breathing|unconscious|unresponsive|blue lips|choking|cardiac arrest|no pulse)\b/i,
    immediateAction: "WARM_HANDOFF_EMERGENCY",
  },
  {
    id: "acute_coronary_respiratory_stroke",
    esiLevel: 2,
    holdingCostPerHr: 520,
    convexityP: 2.0,
    expectedServiceHrs: 0.65,
    label: "Acute Chest Pain / Severe Dyspnea / Stroke Warning Signs",
    pattern: /\b(chest pain|crushing chest|chest tightness|arm numbness|face drooping|slurred speech|stroke|heart attack|shortness of breath|can't breathe|cannot breathe|unable to breathe|struggling to breathe|trouble breathing)\b/i,
    immediateAction: "PRIORITY_ER_QUEUE",
  },
  {
    id: "severe_trauma_or_anaphylaxis",
    esiLevel: 2,
    holdingCostPerHr: 460,
    convexityP: 2.0,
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
    convexityP: 1.8,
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
    convexityP: 1.2,
    expectedServiceHrs: 0.2,
    label: "Minor Sprain / Rash / Mild Cold / Prescription Refill",
    pattern: /\b(sprain|rash|mild cough|sore throat|refill|prescription|earache|minor cut|flu shot)\b/i,
    immediateAction: "TELEHEALTH_QUEUE",
  },
];

const NURSE_REQUEST_RE = /\b(transfer me|connect me|speak to a nurse|talk to a nurse|live nurse|human nurse|yes.*nurse|yes.*connect|yes.*transfer)\b/i;
const AFFIRMATIVE_RE = /\b(yes|yeah|yep|please|sure|okay|ok|hold.*spot)\b/i;

export function classifyEsiTriage(transcriptHistory) {
  const turns = Array.isArray(transcriptHistory) ? transcriptHistory : [String(transcriptHistory || "")];
  const cleanedTurns = turns.map((t) => stripNegatedClauses(t));
  const cleanedFull = cleanedTurns.join(" . ");

  const matchedFlags = [];
  let esiLevel = null;
  let holdingCostPerHr = 20;
  let convexityP = 1.2;
  let expectedServiceHrs = 0.25;
  let immediateAction = "COLLECT_CHIEF_COMPLAINT";

  const applyRule = (rule) => {
    matchedFlags.push({ id: rule.id, label: rule.label, esiLevel: rule.esiLevel });
    if (esiLevel === null || rule.esiLevel < esiLevel) {
      esiLevel = rule.esiLevel;
      holdingCostPerHr = rule.holdingCostPerHr;
      convexityP = rule.convexityP;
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

  const painMatches = [...cleanedFull.matchAll(/\b(10|[0-9])\s*(?:out of|\/)\s*10\b/gi)];
  const allPainScores = painMatches.map((m) => Number(m[1]));
  const painScore = allPainScores.length > 0 ? allPainScores[allPainScores.length - 1] : null;
  const maxPainScore = allPainScores.length > 0 ? Math.max(...allPainScores) : null;
  // High-water-mark clinical safety invariant: once severe pain (>=8/10) is reported,
  // never auto-downgrade out of ESI-2 without live clinician evaluation!
  if (maxPainScore !== null && maxPainScore >= 8 && (esiLevel === null || esiLevel > 2)) {
    esiLevel = 2;
    holdingCostPerHr = Math.max(holdingCostPerHr, 380);
    convexityP = 2.0;
    expectedServiceHrs = 0.55;
    immediateAction = "PRIORITY_ER_QUEUE";
    matchedFlags.push({ id: "severe_pain_8_plus", label: `Severe Pain Reported (Peak ${maxPainScore}/10)`, esiLevel: 2 });
  }

  const serviceRateMu = Number((1 / expectedServiceHrs).toFixed(2));
  const cMuScore = Number((holdingCostPerHr * serviceRateMu).toFixed(1));

  return {
    status: esiLevel === null ? "UNASSESSED" : `ESI_${esiLevel}`,
    esiLevel,
    holdingCostPerHr,
    convexityP,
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
 * Legacy-compatible single-call helper wrapping ClinicalBayScheduler for stateless tests.
 */
export function allocateClinicalBay(triageResult, bays = CLINICAL_BAYS, callSid = "ANON") {
  const sched = new ClinicalBayScheduler(bays);
  const res = sched.allocateOrQueue(callSid || "ANON", triageResult);
  // Sync bay occupancy back if caller passed an array
  for (let i = 0; i < bays.length; i += 1) {
    bays[i].occupiedBy = sched.bays[i].occupiedBy;
  }
  return res;
}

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
 * Natural, jargon-free voice-first spoken response driven by an explicit dialogue state machine
 * and connected to the live stateful ClinicalBayScheduler (passes real session.callSid!).
 */
export function buildDeterministicVoiceReply(session, userUtterance, scheduler) {
  const prevStage = session.stage;
  let recordedUtterance = normalizeClinicalText(userUtterance).trim();
  // If we just asked for a 0-10 pain score and caller answered with a bare number (e.g. "9" or "it's 7"),
  // normalize it to "<N>/10" so the deterministic classifier & audit log capture it cleanly.
  if (prevStage === "AWAITING_PAIN_SCORE") {
    const bareNum = recordedUtterance.match(/^(?:about\s+|around\s+|it'?s\s+(?:a\s+)?)?(10|[0-9])(?:\s*\.?\s*)?$/i);
    if (bareNum) {
      recordedUtterance = `${bareNum[1]}/10`;
    }
  }
  session.transcripts.push(recordedUtterance);
  const triage = classifyEsiTriage(session.transcripts);
  const dispatch =
    scheduler instanceof ClinicalBayScheduler
      ? scheduler.allocateOrQueue(session.callSid, triage)
      : allocateClinicalBay(triage, scheduler || CLINICAL_BAYS, session.callSid);

  session.triage = triage;
  session.dispatch = dispatch;

  // 1. Immediate ESI-1 emergency handoff
  if (triage.esiLevel === 1) {
    session.stage = "HANDOFF_REQUESTED";
    return {
      text: "This sounds like an immediate emergency. Please call 911 if we disconnect—I am transferring your call to our live emergency nurse line right now.",
      triage,
      dispatch,
      handoffAction: "EMERGENCY_NURSE_TRANSFER",
    };
  }

  // 2. Spoken live-nurse transfer request (explicitly during transfer confirmation or anytime)
  if (
    NURSE_REQUEST_RE.test(recordedUtterance) ||
    (prevStage === "AWAITING_TRANSFER_CONFIRMATION" && AFFIRMATIVE_RE.test(recordedUtterance))
  ) {
    session.stage = "HANDOFF_REQUESTED";
    return {
      text: "Understood. I am transferring you directly to our on-call triage nurse right now with your intake summary.",
      triage,
      dispatch,
      handoffAction: "LIVE_NURSE_TRANSFER",
    };
  }

  // 3. ESI-2 MUST ALWAYS preempt routine callback consent (e.g. "Rash" -> "Yes, I have chest pain")!
  if (triage.esiLevel === 2) {
    session.stage = "AWAITING_TRANSFER_CONFIRMATION";
    return {
      text: dispatch.overflowQueued
        ? "Those symptoms need urgent emergency evaluation. This is a clinical intake prototype—I have flagged your case at top priority in the queue. Should I transfer your call to our live operator now?"
        : "Those symptoms need urgent emergency evaluation. This is a clinical intake prototype—I have logged a priority urgent summary for you. Should I transfer your call to a live operator now?",
      triage,
      dispatch,
      handoffAction: null,
    };
  }

  // 4. Callback consent confirmation ONLY when still low-acuity (ESI-4)
  if (prevStage === "AWAITING_CALLBACK_CONSENT" && AFFIRMATIVE_RE.test(recordedUtterance)) {
    session.stage = "QUEUED";
    return {
      text: "Thank you. Your simulated telehealth callback request has been logged in our intake queue. Press 0 anytime to request a live operator.",
      triage,
      dispatch,
      handoffAction: null,
    };
  }

  if (triage.esiLevel === 3) {
    if (triage.painScore !== null) {
      session.stage = "QUEUED";
      return {
        text: `Thank you, I logged your pain at ${triage.painScore} out of 10 and held your urgent care priority spot. Press 0 if you need a nurse immediately.`,
        triage,
        dispatch,
        handoffAction: null,
      };
    }
    session.stage = "AWAITING_PAIN_SCORE";
    return {
      text: "Thank you for sharing that. I have prioritized you for urgent care assessment. On a scale from 0 to 10, what is your pain level right now?",
      triage,
      dispatch,
      handoffAction: null,
    };
  }

  if (triage.esiLevel === 4) {
    session.stage = "AWAITING_CALLBACK_CONSENT";
    return {
      text: "That sounds appropriate for a telehealth nurse callback with no emergency warning signs so far. Would you like me to hold a callback spot for you?",
      triage,
      dispatch,
      handoffAction: null,
    };
  }

  session.stage = "COLLECTING_COMPLAINT";
  return {
    text: "I hear you. What is your main symptom right now, and are you having any chest pain or trouble breathing?",
    triage,
    dispatch,
    handoffAction: null,
  };
}
