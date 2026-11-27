import * as calendar from "../services/calendar.js";
import * as crm from "../services/crm.js";
import * as messaging from "../services/messaging.js";
import * as callControl from "../services/call-control.js";
import * as waitlist from "../services/waitlist.js";
import * as payments from "../services/payments.js";
import * as routing from "../services/routing.js";
import { saveIntake } from "../db/intake.js";
import { searchFaq as faqSearch } from "../db/faq.js";
import { createTicket } from "../db/tickets.js";
import { upsertContact, findContactById } from "../db/contacts.js";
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

export async function handleTool(
  name: string,
  args: unknown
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
        const result = await calendar.bookAppointment(a);
        if (result.ok) {
          await emitEvent("appointment.booked", {
            appointment_id: result.appointment.id,
          });
        }
        return result;
      }
      case "lookup_appointment": {
        const a = lookupAppointment.parse(args);
        return calendar.lookupAppointment(a);
      }
      case "reschedule_appointment": {
        const a = rescheduleAppointment.parse(args);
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
        return crm.findContact(a);
      }
      case "upsert_contact": {
        const a = upsertContactSchema.parse(args);
        return crm.upsertContactService(a);
      }
      case "score_lead": {
        const a = scoreLead.parse(args);
        return crm.scoreLead(a);
      }
      case "update_crm": {
        const a = updateCrm.parse(args);
        const result = crm.updateCrm(a);
        if (a.outcome === "qualified_unbooked") {
          await emitEvent("lead.qualified", { contact_id: a.contact_id });
        }
        return result;
      }
      case "send_confirmation": {
        const a = sendConfirmation.parse(args);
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
        const result = waitlist.joinWaitlist(a);
        await emitEvent("waitlist.joined", { waitlist_id: result.entry.id });
        return result;
      }
      case "leave_waitlist": {
        const a = leaveWaitlist.parse(args);
        return waitlist.leaveWaitlist(a.waitlist_id);
      }
      case "list_waitlist": {
        const a = listWaitlist.parse(args ?? {});
        return waitlist.listWaitlist(a.service_id);
      }
      case "capture_intake": {
        const a = captureIntake.parse(args ?? {});
        const record = saveIntake(a);
        audit("intake.captured", { intake_id: record.id });
        return { ok: true, intake: record };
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
        return payments.createDepositLink(a.appointment_id);
      }
      case "create_ticket": {
        const a = createTicketSchema.parse(args);
        const ticket = createTicket(a);
        await emitEvent("ticket.created", { ticket_id: ticket.id });
        audit("ticket.created", { ticket_id: ticket.id });
        return { ok: true, ticket };
      }
      case "set_language": {
        const a = setLanguage.parse(args);
        if (a.contact_id) {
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
