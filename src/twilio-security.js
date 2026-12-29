// Twilio Webhook HMAC-SHA1 Request Signature Validation (X-Twilio-Signature).
// Reference: https://www.twilio.com/docs/usage/security#validating-requests

import crypto from "node:crypto";

export function computeTwilioSignature(authToken, url, params = {}) {
  const keys = Object.keys(params).sort();
  let data = String(url);
  for (const k of keys) {
    data += k + String(params[k] ?? "");
  }
  return crypto.createHmac("sha1", authToken).update(data, "utf8").digest("base64");
}

export function verifyTwilioSignature(authToken, url, params, headerSignature) {
  if (!authToken || !headerSignature) return false;
  const expected = computeTwilioSignature(authToken, url, params);
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(String(headerSignature), "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}
