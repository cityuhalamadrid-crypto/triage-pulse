# One-Command Google Cloud Run Deployment (HTTPS + WSS + Gemini 2.5 Flash)

TriagePulse v8 has **zero external npm dependencies** and natively supports Google Cloud Run's automatic HTTPS/WSS (`wss://*.run.app/ws`) for Twilio ConversationRelay.

## 1. Deploy from Google Cloud Shell (`https://shell.cloud.google.com`)

```bash
git clone https://github.com/cityuhalamadrid-crypto/triage-pulse.git && cd triage-pulse

gcloud run deploy triage-pulse \
  --source . \
  --region us-central1 \
  --allow-unauthenticated \
  --timeout=3600 \
  --set-env-vars="OPENAI_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai/,OPENAI_MODEL=gemini-2.5-flash,OPENAI_API_KEY=YOUR_GEMINI_API_KEY,TWILIO_AUTH_TOKEN=YOUR_TWILIO_AUTH_TOKEN,NURSE_HANDOFF_NUMBER=+1XXXXXXXXXX,TELEMETRY_API_KEY=YOUR_OPERATOR_TOKEN"
```

## 2. Set `PUBLIC_HOST` to your new Cloud Run hostname

```bash
SERVICE_HOST=$(gcloud run services describe triage-pulse --region us-central1 --format='value(status.url)' | sed 's|https://||')
gcloud run services update triage-pulse --region us-central1 --update-env-vars="PUBLIC_HOST=${SERVICE_HOST}"
echo "Configure Twilio Voice Webhook (POST): https://${SERVICE_HOST}/twiml"
```

## 3. Attach to Your Twilio Phone Number (after claiming $25 promo code)
1. Open Twilio Console → Phone Numbers → Manage → Active Numbers → select your number.
2. Under **Voice Configuration → A call comes in**, select **Webhook**, set URL to `https://<SERVICE_HOST>/twiml` (`HTTP POST`), and save.
3. Dial the number to verify live Twilio ConversationRelay speech, barge-in interruption, DTMF `0` nurse handoff, and `<Connect action="/handoff">`.
