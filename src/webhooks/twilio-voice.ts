/**
 * Twilio Voice webhook — returns TwiML and bridges speech to the agent.
 * Configure Twilio voice URL: POST /webhook/twilio/voice
 * Gather speech → POST /webhook/twilio/gather
 */
import type { Context } from "hono";
import { createHmac, timingSafeEqual } from "node:crypto";
import { getEnv } from "../config/env.js";
import { runSessionTurn } from "../agent/runtime.js";
import { loadBusiness } from "../services/business.js";
import { logger } from "../lib/logger.js";
import { beginCallConsent, decideCallConsent, getCallConsent } from "../services/call-consent.js";
import { recordingConsentPrompt } from "../services/compliance.js";

function twiml(body: string): Response {
  return new Response(`<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`, {
    headers: { "Content-Type": "text/xml" },
  });
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Basic Twilio request signature validation */
export function verifyTwilioSignature(
  url: string,
  params: Record<string, string>,
  signature: string | undefined
): boolean {
  const token = getEnv().TWILIO_AUTH_TOKEN;
  if (!token) {
    return getEnv().NODE_ENV !== "production";
  }
  if (!signature) return false;
  const data =
    url +
    Object.keys(params)
      .sort()
      .map((k) => k + params[k])
      .join("");
  const expected = createHmac("sha1", token).update(data, "utf8").digest("base64");
  try {
    const a = Buffer.from(expected);
    const b = Buffer.from(signature);
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

async function parseForm(c: Context): Promise<Record<string, string>> {
  const contentType = c.req.header("content-type") || "";
  if (contentType.includes("application/x-www-form-urlencoded")) {
    const text = await c.req.text();
    const params: Record<string, string> = {};
    for (const part of text.split("&")) {
      const [k, v] = part.split("=");
      if (k) params[decodeURIComponent(k)] = decodeURIComponent((v || "").replace(/\+/g, " "));
    }
    return params;
  }
  const json = await c.req.json().catch(() => ({}));
  return json as Record<string, string>;
}

export function verifyTwilioRequest(
  c: Context,
  params: Record<string, string>
): boolean {
  const incoming = new URL(c.req.url);
  const configured = new URL(getEnv().PUBLIC_BASE_URL);
  const canonicalUrl = `${configured.origin}${incoming.pathname}${incoming.search}`;
  return verifyTwilioSignature(
    canonicalUrl,
    params,
    c.req.header("x-twilio-signature")
  );
}

export async function twilioVoiceInbound(c: Context) {
  const params = await parseForm(c);
  if (!verifyTwilioRequest(c, params)) {
    return c.text("Invalid Twilio signature", 401);
  }
  const business = loadBusiness();
  const base = getEnv().PUBLIC_BASE_URL.replace(/\/$/, "");
  const gatherUrl = `${base}/webhook/twilio/gather`;
  const callSid = params.CallSid || params.call_sid || "";

  if (business.compliance?.recording_notice) {
    if (!callSid) return c.text("Missing Twilio CallSid", 400);
    const consent = beginCallConsent({ sessionId: callSid, provider: "twilio" });
    if (consent.status === "denied" || consent.status === "expired") {
      return twiml("<Say>We cannot continue this call without your consent. Goodbye.</Say><Hangup/>");
    }
    if (consent.status !== "granted") {
      const notice = escapeXml(recordingConsentPrompt());
      return twiml(
        `<Gather input="dtmf" numDigits="1" action="${escapeXml(gatherUrl)}" method="POST" timeout="8">
          <Say voice="Polly.Joanna">${notice}</Say>
        </Gather>
        <Say voice="Polly.Joanna">No consent was received. Goodbye.</Say><Hangup/>`
      );
    }
  }

  const say = escapeXml(business.business.greeting);
  return twiml(
    `<Gather input="speech" action="${escapeXml(gatherUrl)}" method="POST" speechTimeout="auto" language="en-US">
      <Say voice="Polly.Joanna">${say}</Say>
    </Gather>
    <Say voice="Polly.Joanna">I did not catch that. Goodbye.</Say>`
  );
}

export async function twilioGather(c: Context) {
  const params = await parseForm(c);
  if (!verifyTwilioRequest(c, params)) {
    return c.text("Invalid Twilio signature", 401);
  }
  const callSid = params.CallSid || params.call_sid || "";
  if (!callSid) return c.text("Missing Twilio CallSid", 400);
  const speech = (params.SpeechResult || params.speech_result || "").trim();
  const base = getEnv().PUBLIC_BASE_URL.replace(/\/$/, "");
  const gatherUrl = `${base}/webhook/twilio/gather`;
  const business = loadBusiness();

  if (business.compliance?.recording_notice) {
    const consent = getCallConsent(callSid, "twilio") ?? beginCallConsent({ sessionId: callSid, provider: "twilio" });
    if (!consent || consent.status === "pending" || consent.status === "expired") {
      const digits = params.Digits || params.digits || "";
      if (consent?.status === "pending" && digits === "1") {
        const decided = decideCallConsent({ sessionId: callSid, provider: "twilio", accepted: true });
        if (!decided) return twiml("<Say>We could not confirm your consent. Goodbye.</Say><Hangup/>");
        return twiml(
          `<Gather input="speech" action="${escapeXml(gatherUrl)}" method="POST" speechTimeout="auto" language="en-US">
            <Say voice="Polly.Joanna">${escapeXml(business.business.greeting)}</Say>
          </Gather>
          <Say voice="Polly.Joanna">I did not catch that. Goodbye.</Say>`
        );
      }
      if (consent?.status === "pending" && digits === "2") {
        decideCallConsent({ sessionId: callSid, provider: "twilio", accepted: false });
        return twiml("<Say>Thank you. We will not continue this call. Goodbye.</Say><Hangup/>");
      }
      if (consent?.status === "denied" || consent?.status === "expired") {
        return twiml("<Say>We cannot continue this call without your consent. Goodbye.</Say><Hangup/>");
      }
      const notice = escapeXml(recordingConsentPrompt());
      return twiml(
        `<Gather input="dtmf" numDigits="1" action="${escapeXml(gatherUrl)}" method="POST" timeout="8">
          <Say voice="Polly.Joanna">${notice} Press 1 to agree and continue. Press 2 to decline.</Say>
        </Gather>
        <Say voice="Polly.Joanna">No consent was received. Goodbye.</Say><Hangup/>`
      );
    }
    if (consent.status === "denied") {
      return twiml("<Say>We cannot continue this call without your consent. Goodbye.</Say><Hangup/>");
    }
  }

  if (!speech) {
    return twiml(
      `<Gather input="speech" action="${escapeXml(gatherUrl)}" method="POST" speechTimeout="auto">
        <Say voice="Polly.Joanna">Sorry, I did not hear you. How can I help?</Say>
      </Gather>`
    );
  }

  try {
    const result = await runSessionTurn(callSid, speech, { callerPhone: params.From || params.Caller || undefined });
    const reply = escapeXml(result.assistantText || "How else can I help?");

    if (result.ended) {
      return twiml(`<Say voice="Polly.Joanna">${reply}</Say><Hangup/>`);
    }

    return twiml(
      `<Gather input="speech" action="${escapeXml(gatherUrl)}" method="POST" speechTimeout="auto" language="en-US">
        <Say voice="Polly.Joanna">${reply}</Say>
      </Gather>
      <Say voice="Polly.Joanna">Goodbye.</Say>`
    );
  } catch (err) {
    logger.error("twilio gather failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return twiml(
      `<Say voice="Polly.Joanna">I am having trouble right now. Please try again later.</Say><Hangup/>`
    );
  }
}
