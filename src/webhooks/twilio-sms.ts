import type { Context } from "hono";
import { handleInboundSms } from "../services/sms-inbound.js";
import { logger } from "../lib/logger.js";

/** Twilio Messaging webhook — form-encoded From + Body */
export async function twilioSmsInbound(c: Context) {
  try {
    const form = await c.req.parseBody();
    const from = String(form.From || form.from || "");
    const body = String(form.Body || form.body || "");
    if (!from || !body) {
      return c.text("<Response></Response>", 200, {
        "Content-Type": "text/xml",
      });
    }
    const result = await handleInboundSms({ from, body });
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Message>${escapeXml(result.reply)}</Message>
</Response>`;
    return c.text(xml, 200, { "Content-Type": "text/xml" });
  } catch (err) {
    logger.error("twilio sms webhook failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return c.text("<Response></Response>", 200, {
      "Content-Type": "text/xml",
    });
  }
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
