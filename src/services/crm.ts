import {
  findContactByPhone,
  findContactByEmail,
  upsertContact,
  setLeadScore,
  mergeFields,
  type Contact,
} from "../db/contacts.js";
import { recordCrmEvent } from "../db/crm.js";
import { audit } from "../db/audit.js";

export function findContact(params: {
  phone?: string;
  email?: string;
}): { ok: true; contact: Contact | null } {
  const contact = params.phone
    ? findContactByPhone(params.phone)
    : params.email
      ? findContactByEmail(params.email)
      : null;
  return { ok: true, contact };
}

export function upsertContactService(params: {
  phone: string;
  name: string;
  email?: string;
  tags?: string[];
  fields?: Record<string, string>;
}): { ok: true; contact: Contact } {
  const contact = upsertContact(params);
  audit("crm.upsert_contact", { contact_id: contact.id });
  return { ok: true, contact };
}

export function scoreLead(params: {
  contact_id: string;
  answers: Record<string, string>;
  intent: string;
}):
  | { ok: true; contact_id: string; score: number }
  | { ok: false; error: string } {
  let score = 40;
  const intent = params.intent.toLowerCase();
  if (intent.includes("book") || intent.includes("appoint")) score += 30;
  if (Object.keys(params.answers).length >= 2) score += 15;
  if (params.answers.insurance || params.answers.payer) score += 10;
  if (params.answers.urgency === "high") score += 5;
  score = Math.min(100, Math.max(0, score));

  const contact = setLeadScore(params.contact_id, score);
  if (!contact) return { ok: false, error: "not_found" };

  mergeFields(params.contact_id, {
    ...params.answers,
    intent: params.intent,
  });

  audit("crm.score_lead", { contact_id: params.contact_id, score });
  return { ok: true, contact_id: params.contact_id, score };
}

export function updateCrm(params: {
  contact_id: string;
  outcome: string;
  summary: string;
  next_action?: string;
}):
  | { ok: true; event_id: string }
  | { ok: false; error: string } {
  try {
    const event = recordCrmEvent(params);
    audit("crm.update", {
      contact_id: params.contact_id,
      outcome: params.outcome,
    });
    return { ok: true, event_id: event.id };
  } catch {
    return { ok: false, error: "not_found" };
  }
}
