# TriagePulse — Real-Time Twilio ConversationRelay Clinical Intake & cμ-Rule Dispatch

**Twilio Voice AI Hackathon — Track 1: The Voice AI Agent**

**TriagePulse** is a real-time, interruptible phone AI intake agent built on **Twilio ConversationRelay** (`<Connect><ConversationRelay interruptible="true" dtmfDetection="true" /></Connect>`). It separates **conversational fluency** (streaming WebSocket voice + instant barge-in cancellation) from **safety-critical deterministic Operations Research code**:

1. **Emergency Severity Index (ESI v5) Deterministic State Machine (`src/triage-engine.js`)**: Detects life-threatening Level 1/2 red flags (airway, cardiac, stroke FAST, severe trauma, pain ≥ 8/10) deterministically in code—never leaving emergency escalation to LLM hallucination.
2. **Smith (1956) / *Management Science* $c\mu$-Rule Priority Queue Dispatch**: Allocates ER Resuscitation, ER Acute, Urgent Care Fast-Track, and Telehealth RN bays by maximizing expected holding-cost reduction rate $c_i \mu_i$.
3. **Real-Time WebSocket Telemetry & Zero-Credential Judge Simulator (`public/index.html`)**: Watch live TTFT latency (ms), barge-in interrupt counts, ESI transitions, and $c\mu$ dispatch rankings as calls happen.

## Quickstart

```bash
npm install
npm test
npm start
# Open http://127.0.0.1:3000 for the live telemetry console & simulator
# Point Twilio Voice webhook to https://<PUBLIC_HOST>/twiml
```

## License

MIT License — see [LICENSE](LICENSE).
