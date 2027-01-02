import * as calendar from "../services/calendar.js";
import * as crm from "../services/crm.js";
import * as messaging from "../services/messaging.js";
import * as callControl from "../services/call-control.js";
import * as waitlist from "../services/waitlist.js";
import * as payments from "../services/payments.js";
import * as routing from "../services/routing.js";
import { searchFaq as faqSearch } from "../db/faq.js";
import { createTicket } from "../db/tickets.js";
import { findWaitlistById } from "../db/waitlist.js";
import { upsertContact, findContactById } from "../db/contacts.js";
import { findAppointmentById } from "../db/appointments.js";
import { emitEvent } from "../services/events.js";
import { audit } from "../db/audit.js";
import {
  listServices,
  checkAvailability,
  bookAppointment,
  lookupAppointment,
  rescheduleAppointment,
  cancelAppointment,
  findContact,
  upsertContact as upsertContactSchema,
  scoreLead,
  updateCrm,
  sendConfirmation,
  transferCall,
  endCall,
} from "./schemas.js";
import {
  joinWaitlist,
  leaveWaitlist,
  listWaitlist,
  captureIntake,
  searchFaq,
  listLocations,
  createDepositLink,
  createTicket as createTicketSchema,
  setLanguage,
  resolveTransfer,
} from "./extra-schemas.js";
import { logger } from "../lib/logger.js";

export type ToolContext = { callerPhone?: string; callerVerified?: boolean; trusted?: boolean };

function hasCallerIdentity(context: ToolContext): boolean {
  return Boolean(context.callerPhone && context.callerPhone.replace(/\D/g, "").length >= 7);
}

function phoneMatches(a: string, b: string): boolean {
  const left = a.replace(/\D/g, "");
  const right = b.replace(/\D/g, "");
  // Compare the full normalized number. Last-10-digit matching can conflate
  // different countries and is unsafe for identity authorization.
  return left.length >= 7 && right.length >= 7 && left === right;
}

function canAccessAppointment(id: string, context: ToolContext): boolean {
  if (context.trusted) return true;
  // A provider-signed webhook authenticates the provider, not the caller.
  // Caller ID alone is spoofable and is not sufficient for record access.
  if (!context.callerVerified || !context.callerPhone) return false;
  const appointment = findAppointmentById(id);
  return Boolean(appointment && phoneMatches(appointment.contact_phone, context.callerPhone));
}

function canAccessContact(id: string, context: ToolContext): boolean {
  if (context.trusted) return true;
  if (!context.callerVerified || !context.callerPhone) return false;
  const contact = findContactById(id);
  return Boolean(contact && phoneMatches(contact.phone, context.callerPhone));
}

export async function handleTool(
  name: string,
  args: unknown,
  context: ToolContext = {}
): Promise<unknown> {
  const log = logger.child({ tool: name });
  try {
    switch (name) {
      case "list_services": {
        listServices.parse(args ?? {});
        return { services: calendar.servicesList() };
      }
      case "check_availability": {
        const a = checkAvailability.parse(args);
        return calendar.checkAvailability(a);
      }
      case "book_appointment": {
        const a = bookAppointment.parse(args);
        if (!context.trusted && !hasCallerIdentity(context)) return { ok: false, error: "caller_identity_unverified" };
        const booking = context.callerPhone ? { ...a, contact: { ...a.contact, phone: context.callerPhone } } : a;
        const result = await calendar.bookAppointment(booking);
        if (result.ok) {
          await emitEvent(result.deposit_status === "pending" ? "appointment.deposit_pending" : "appointment.booked", {
            appointment_id: result.appointment.id,
          });
        }
        return result;
      }
      case "lookup_appointment": {
        const a = lookupAppointment.parse(args);
        if (!context.trusted && (!context.callerVerified || !hasCallerIdentity(context))) return { ok: false, error: "caller_identity_unverified" };
        return calendar.lookupAppointment({ ...a, phone: context.callerPhone || a.phone });
      }
      case "reschedule_appointment": {
        const a = rescheduleAppointment.parse(args);
        if (!canAccessAppointment(a.appointment_id, context)) return { ok: false, error: context.callerPhone ? "not_found" : "caller_identity_unverified" };
        const result = await calendar.rescheduleAppointment(a);
        if (result.ok) {
          await emitEvent("appointment.rescheduled", {
            appointment_id: result.appointment.id,
          });
        }
        return result;
      }
      case "cancel_appointment": {
        const a = cancelAppointment.parse(args);
        if (!canAccessAppointment(a.appointment_id, context)) return { ok: false, error: context.callerPhone ? "not_found" : "caller_identity_unverified" };
        const result = await calendar.cancelAppointment(a);
        if (result.ok) {
          await emitEvent("appointment.canceled", {
            appointment_id: result.appointment.id,
          });
          // Offer waitlist fill
          void waitlist.offerOpenSlot({
            service_id: result.appointment.service_id,
            start_iso: result.appointment.start_iso,
            location_id: result.appointment.location_id ?? undefined,
          });
        }
        return result;
      }
      case "find_contact": {
        const a = findContact.parse(args);
        if (!context.trusted && (!context.callerVerified || !hasCallerIdentity(context))) return { ok: false, error: "caller_identity_unverified" };
        return crm.findContact({ ...a, phone: context.callerPhone || a.phone });
      }
      case "upsert_contact": {
        const a = upsertContactSchema.parse(args);
        if (!context.trusted && (!context.callerVerified || !hasCallerIdentity(context))) return { ok: false, error: "caller_identity_unverified" };
        return crm.upsertContactService({ ...a, phone: context.callerPhone || a.phone });
      }
      case "score_lead": {
        const a = scoreLead.parse(args);
        if (!canAccessContact(a.contact_id, context)) return { ok: false, error: context.callerPhone ? "not_found" : "caller_identity_unverified" };
        return crm.scoreLead(a);
      }
      case "update_crm": {
        const a = updateCrm.parse(args);
        if (!canAccessContact(a.contact_id, context)) return { ok: false, error: context.callerPhone ? "not_found" : "caller_identity_unverified" };
        const result = crm.updateCrm(a);
        if (a.outcome === "qualified_unbooked") {
          await emitEvent("lead.qualified", { contact_id: a.contact_id });
        }
        return result;
      }
      case "send_confirmation": {
        const a = sendConfirmation.parse(args);
        if (!canAccessAppointment(a.appointment_id, context)) return { ok: false, error: context.callerPhone ? "not_found" : "caller_identity_unverified" };
        return messaging.sendConfirmation(a);
      }
      case "transfer_call": {
        const a = transferCall.parse(args);
        return callControl.transferCall(a);
      }
      case "end_call": {
        const a = endCall.parse(args);
        const result = callControl.endCall(a);
        await emitEvent("call.ended", { reason: a.reason });
        return result;
      }
      case "join_waitlist": {
        const a = joinWaitlist.parse(args);
        if (!context.trusted && !hasCallerIdentity(context)) return { ok: false, error: "caller_identity_unverified" };
        const result = waitlist.joinWaitlist({ ...a, contact_phone: context.callerPhone || a.contact_phone });
        await emitEvent("waitlist.joined", { waitlist_id: result.entry.id });
        return result;
      }
      case "leave_waitlist": {
        const a = leaveWaitlist.parse(args);
        if (!context.trusted && (!context.callerVerified || !hasCallerIdentity(context))) {
          return { ok: false, error: "caller_identity_unverified" };
        }
        const entry = findWaitlistById(a.waitlist_id);
        if (!entry || (!context.trusted && !phoneMatches(entry.contact_phone, context.callerPhone!))) {
          return { ok: false, error: "not_found" };
        }
        return waitlist.leaveWaitlist(a.waitlist_id);
      }
      case "list_waitlist": {
        const a = listWaitlist.parse(args ?? {});
        if (!context.trusted) return { ok: false, error: "forbidden" };
        return waitlist.listWaitlist(a.service_id);
      }
      case "capture_intake": {
        const a = captureIntake.parse(args ?? {});
        if (!context.trusted && !hasCallerIdentity(context)) {
          return { ok: false, error: "caller_identity_unverified" };
        }
        // Intake fields can contain health, insurance, and other sensitive data.
        // Although field-level encryption now covers intake_records, PHI writes
        // remain disabled until production migration, protected retention and
        // consent controls have been independently verified.
        void a;
        return { ok: false, error: "phi_storage_not_supported" };
      }
      case "search_faq": {
        const a = searchFaq.parse(args);
        const hits = faqSearch(a.query, a.language ?? "en");
        return { ok: true, results: hits };
      }
      case "list_locations": {
        listLocations.parse(args ?? {});
        return { ok: true, locations: routing.listLocations() };
      }
      case "create_deposit_link": {
        const a = createDepositLink.parse(args);
        if (!canAccessAppointment(a.appointment_id, context)) return { ok: false, error: context.callerPhone ? "not_found" : "caller_identity_unverified" };
        return payments.createDepositLink(a.appointment_id);
      }
      case "create_ticket": {
        const a = createTicketSchema.parse(args);
        if (!context.trusted && !hasCallerIdentity(context)) {
          return { ok: false, error: "caller_identity_unverified" };
        }
        if (!context.trusted && a.contact_id && !canAccessContact(a.contact_id, context)) {
          return { ok: false, error: "not_found" };
        }
        const ticket = createTicket(context.trusted ? a : {
          ...a,
          contact_phone: context.callerPhone,
          contact_id: a.contact_id,
        });
        await emitEvent("ticket.created", { ticket_id: ticket.id });
        audit("ticket.created", { ticket_id: ticket.id });
        return { ok: true, ticket };
      }
      case "set_language": {
        const a = setLanguage.parse(args);
        if (a.contact_id) {
          if (!canAccessContact(a.contact_id, context)) return { ok: false, error: context.callerPhone ? "not_found" : "caller_identity_unverified" };
          const c = findContactById(a.contact_id);
          if (c) {
            upsertContact({
              phone: c.phone,
              name: c.name,
              fields: { preferred_language: a.language },
            });
          }
        }
        audit("call.language", { language: a.language });
        return {
          ok: true,
          language: a.language,
          instruction:
            a.language === "es"
              ? "Continue the conversation in Spanish."
              : "Continue the conversation in English.",
        };
      }
      case "resolve_transfer": {
        const a = resolveTransfer.parse(args);
        const target = routing.resolveTransferTarget(a);
        if (!target.ok) return target;
        return callControl.transferCall({
          staff_id: target.staff.id,
          summary: a.summary,
        });
      }
      default:
        log.warn("unknown tool");
        return { ok: false, error: `unknown_tool:${name}` };
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.error("tool failed", { error: message });
    if (err && typeof err === "object" && "issues" in err) {
      return { ok: false, error: "invalid_arguments", details: message };
    }
    return { ok: false, error: message };
  }
}
