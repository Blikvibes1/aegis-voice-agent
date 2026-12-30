import {
  addToWaitlist,
  listActiveWaitlist,
  markWaitlistOffered,
  markWaitlistBooked,
  resetWaitlistOffer,
  cancelWaitlist,
  findWaitlistById,
} from "../db/waitlist.js";
import { sendSmsRaw } from "./messaging.js";
import { audit } from "../db/audit.js";
import { loadBusiness } from "./business.js";
import { logger } from "../lib/logger.js";

export function joinWaitlist(params: {
  contact_name: string;
  contact_phone: string;
  contact_email?: string;
  contact_id?: string;
  service_id: string;
  location_id?: string;
  preferred_window_start?: string;
  preferred_window_end?: string;
  notes?: string;
}) {
  const entry = addToWaitlist(params);
  audit("waitlist.joined", { waitlist_id: entry.id, service_id: params.service_id });
  return { ok: true as const, entry };
}

export function leaveWaitlist(waitlist_id: string) {
  const entry = cancelWaitlist(waitlist_id);
  if (!entry) return { ok: false as const, error: "not_found" };
  audit("waitlist.canceled", { waitlist_id });
  return { ok: true as const, entry };
}

/** When a slot opens (e.g. cancel), offer to next waitlisted contact */
export async function offerOpenSlot(params: {
  service_id: string;
  start_iso: string;
  location_id?: string;
}): Promise<{ offered: number }> {
  const business = loadBusiness();
  const name = business.business.name;
  const candidates = listActiveWaitlist({
    service_id: params.service_id,
    location_id: params.location_id,
    limit: 3,
  });
  let offered = 0;
  for (const c of candidates) {
    // Reserve the offer before sending so overlapping workers cannot
    // promise the same opening to several people.
    if (!markWaitlistOffered(c.id)) continue;
    const body = name + ": A " + params.service_id + " opening appeared at " +
      params.start_iso + ". Reply YES to claim or STOP to leave the waitlist.";
    const result = await sendSmsRaw(c.contact_phone, body);
    if (!result.ok) {
      resetWaitlistOffer(c.id);
      logger.warn("waitlist offer delivery failed", { waitlist_id: c.id, error: result.error });
      continue;
    }
    audit("waitlist.offered", {
      waitlist_id: c.id,
      start_iso: params.start_iso,
      sms_mode: result.mode,
    });
    offered = 1;
    logger.info("waitlist offer sent", { waitlist_id: c.id });
    break;
  }
  return { offered };
}

export function claimWaitlist(waitlist_id: string) {
  const entry = findWaitlistById(waitlist_id);
  if (!entry) return { ok: false as const, error: "not_found" };
  if (!markWaitlistBooked(waitlist_id)) {
    return { ok: false as const, error: "offer_not_claimable" };
  }
  return { ok: true as const, entry: findWaitlistById(waitlist_id)! };
}

export function listWaitlist(service_id?: string) {
  return { ok: true as const, entries: listActiveWaitlist({ service_id }) };
}
