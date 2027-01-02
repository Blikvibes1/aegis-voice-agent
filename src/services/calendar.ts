import {
  createAppointment,
  hasConflict,
  lookupByPhone,
  reschedule,
  cancel,
  findAppointmentById,
  listAppointments as listAppts,
  setExternalEventId,
  markDepositExpiredIfPending,
  ConflictError,
  NotFoundError,
  type Appointment,
} from "../db/appointments.js";
import { upsertContact } from "../db/contacts.js";
import {
  getService,
  listServices,
  loadBusiness,
  type ServiceDef,
  type BusinessConfig,
} from "./business.js";
import { audit } from "../db/audit.js";
import { logger } from "../lib/logger.js";
import { getEnv } from "../config/env.js";
import { createDepositLink, expireDepositSession } from "./payments.js";
import { generateOpenSlots, parseHoursConfig, isWithinBusinessHours } from "../lib/hours.js";
import { overlapsBusy } from "./google-calendar.js";
import { getLocation, type StaffMember, type LocationDef } from "./routing.js";
import {
  externalCalendarEnabled,
  fetchExternalBusy,
  createExternalEvent,
  updateExternalEvent,
  deleteExternalEvent,
} from "./calendar-adapters.js";

function addMinutes(iso: string, mins: number): string {
  return new Date(new Date(iso).getTime() + mins * 60_000).toISOString();
}

export async function checkAvailability(params: {
  service_id: string;
  window_start: string;
  window_end: string;
  tz?: string;
  location_id?: string;
  provider_id?: string;
}): Promise<
  | { ok: true; service_id: string; slots: string[]; timezone: string }
  | { ok: false; error: string }
> {
  const svc = getService(params.service_id);
  if (!svc) return { ok: false, error: "unknown_service" };

  const business = loadBusiness() as Omit<BusinessConfig, "staff"> & {
    staff?: StaffMember[];
    locations?: LocationDef[];
  };
  const configuredLocations = (business.locations || []) as Array<{ id: string }>;
  if (configuredLocations.length > 1 && !params.location_id) {
    return { ok: false, error: "location_required" };
  }
  const location = params.location_id
    ? getLocation(params.location_id)
    : configuredLocations.length === 1
      ? getLocation(configuredLocations[0]!.id)
      : null;
  if (params.location_id && !location) return { ok: false, error: "unknown_location" };
  const provider = params.provider_id
    ? business.staff?.find((staff) => staff.id === params.provider_id)
    : undefined;
  if (params.provider_id && !provider) return { ok: false, error: "unknown_provider" };
  if (provider?.services && !provider.services.includes(params.service_id)) {
    return { ok: false, error: "provider_unavailable" };
  }
  if (provider?.locations && params.location_id && !provider.locations.includes(params.location_id)) {
    return { ok: false, error: "provider_unavailable" };
  }
  const timeZone = location?.timezone || business.business.timezone || params.tz || "UTC";
  const start = new Date(params.window_start);
  const end = new Date(params.window_end);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
    return { ok: false, error: "invalid_window" };
  }
  if (end <= start) return { ok: false, error: "invalid_window" };

  const hours = parseHoursConfig(location?.hours || business.business.hours || {});
  let busy: Awaited<ReturnType<typeof fetchExternalBusy>> = [];
  if (externalCalendarEnabled()) {
    try {
      busy = await fetchExternalBusy(params.window_start, params.window_end);
    } catch (err) {
      logger.error("calendar availability unavailable", { error: err instanceof Error ? err.message : String(err) });
      return { ok: false, error: "calendar_unavailable" };
    }
  }

  const slots = generateOpenSlots({
    timeZone,
    hours,
    windowStart: start,
    windowEnd: end,
    intervalMin: 30,
    durationMin: svc.duration_min,
    bufferMin: svc.buffer_min,
    maxSlots: 12,
    isFree: (s, e) => {
      if (hasConflict(s, e, undefined, { location_id: params.location_id, provider_id: params.provider_id })) return false;
      if (busy.length && overlapsBusy(s, e, busy)) return false;
      return true;
    },
  });

  return { ok: true, service_id: svc.id, slots, timezone: timeZone };
}

export async function bookAppointment(params: {
  service_id: string;
  start_iso: string;
  location_id?: string;
  provider_id?: string;
  contact: {
    name: string;
    phone: string;
    email?: string;
    returning: boolean;
  };
  notes?: string;
}): Promise<
  | { ok: true; appointment: Appointment; payment_url?: string; deposit_status?: string }
  | { ok: false; error: string }
> {
  const svc = getService(params.service_id);
  if (!svc) return { ok: false, error: "unknown_service" };

  const start = new Date(params.start_iso);
  if (Number.isNaN(start.getTime())) return { ok: false, error: "invalid_start" };
  if (start.getTime() <= Date.now()) return { ok: false, error: "start_in_past" };

  const endIso = addMinutes(params.start_iso, svc.duration_min);
  const business = loadBusiness() as Omit<BusinessConfig, "staff"> & {
    staff?: StaffMember[];
    locations?: LocationDef[];
  };
  const depositRequired = Boolean(business.policy.deposit_required);
  if (depositRequired && (!getEnv().STRIPE_SECRET_KEY || !getEnv().STRIPE_WEBHOOK_SECRET)) {
    return { ok: false, error: "payment_webhook_not_configured" };
  }
  const configuredLocations = (business.locations || []) as Array<{ id: string }>;
  if (configuredLocations.length > 1 && !params.location_id) {
    return { ok: false, error: "location_required" };
  }
  const location = params.location_id
    ? getLocation(params.location_id)
    : configuredLocations.length === 1
      ? getLocation(configuredLocations[0]!.id)
      : null;
  if (params.location_id && !location) return { ok: false, error: "unknown_location" };
  const provider = params.provider_id
    ? business.staff?.find((staff) => staff.id === params.provider_id)
    : undefined;
  if (params.provider_id && !provider) return { ok: false, error: "unknown_provider" };
  if (provider?.services && !provider.services.includes(params.service_id)) {
    return { ok: false, error: "provider_unavailable" };
  }
  if (provider?.locations && params.location_id && !provider.locations.includes(params.location_id)) {
    return { ok: false, error: "provider_unavailable" };
  }
  const timeZone = location?.timezone || business.business.timezone || "UTC";
  const hours = parseHoursConfig(location?.hours || business.business.hours || {});
  const occupiedEnd = new Date(start.getTime() + (svc.duration_min + svc.buffer_min) * 60_000);
  if (
    !isWithinBusinessHours(start, timeZone, hours) ||
    !isWithinBusinessHours(new Date(occupiedEnd.getTime() - 1), timeZone, hours)
  ) {
    return { ok: false, error: "outside_business_hours" };
  }

  // Re-check the external calendar at booking time; fail closed if it is unavailable.
  if (externalCalendarEnabled()) {
    try {
      const busy = await fetchExternalBusy(params.start_iso, occupiedEnd.toISOString());
      if (overlapsBusy(params.start_iso, occupiedEnd.toISOString(), busy)) {
        return { ok: false, error: "slot_taken" };
      }
    } catch (err) {
      logger.error("calendar booking check unavailable", { error: err instanceof Error ? err.message : String(err) });
      return { ok: false, error: "calendar_unavailable" };
    }
  }

  let pendingAppointmentId: string | null = null;
  let pendingDepositSessionId: string | null = null;
  let pendingExternalEventId: string | null = null;
  try {
    const contact = upsertContact({
      phone: params.contact.phone,
      name: params.contact.name,
      email: params.contact.email,
      tags: params.contact.returning ? ["returning"] : ["new"],
    });

    const appointment = createAppointment({
      service_id: params.service_id,
      start_iso: params.start_iso,
      end_iso: endIso,
      contact_id: contact.id,
      contact_name: params.contact.name,
      contact_phone: params.contact.phone,
      contact_email: params.contact.email,
      notes: params.notes,
      location_id: params.location_id,
      provider_id: params.provider_id,
      deposit_required: depositRequired,
    });
    pendingAppointmentId = appointment.id;

    let depositLink: { url: string; session_id?: string } | null = null;
    if (depositRequired) {
      const payment = await createDepositLink(appointment.id);
      if (!payment.ok) {
        cancel(appointment.id, "deposit_link_failed");
        return { ok: false, error: payment.error };
      }
      depositLink = { url: payment.url, session_id: payment.session_id };
      pendingDepositSessionId = payment.session_id ?? null;
    }

    if (externalCalendarEnabled()) {
      const eventId = await createExternalEvent({
        summary: `${svc.name} — ${params.contact.name}`,
        description: [
          `Phone: ${params.contact.phone}`,
          params.contact.email ? `Email: ${params.contact.email}` : null,
          params.notes ? `Notes: ${params.notes}` : null,
          `AEGIS id: ${appointment.id}`,
          params.location_id ? `Location: ${params.location_id}` : null,
          params.provider_id ? `Provider: ${params.provider_id}` : null,
        ]
          .filter(Boolean)
          .join("\n"),
        start_iso: params.start_iso,
        end_iso: endIso,
        attendee_email: params.contact.email,
        timezone: business.business.timezone,
      });
      if (!eventId) {
        if (depositLink?.session_id) await expireDepositSession(depositLink.session_id);
        cancel(appointment.id, "external_calendar_sync_failed");
        return { ok: false, error: "calendar_sync_failed" };
      }
      pendingExternalEventId = eventId;
      setExternalEventId(appointment.id, eventId);
    }

    audit(depositLink ? "appointment.deposit_pending" : "appointment.booked", {
      appointment_id: appointment.id,
      service_id: params.service_id,
      start_iso: params.start_iso,
      deposit_required: Boolean(depositLink),
    });

    logger.info("appointment booked", {
      id: appointment.id,
      service_id: params.service_id,
    });

    return {
      ok: true,
      appointment: findAppointmentById(appointment.id)!,
      ...(depositLink ? { payment_url: depositLink.url, deposit_status: "pending" } : {}),
    };
  } catch (err) {
    if (pendingDepositSessionId) await expireDepositSession(pendingDepositSessionId);
    if (pendingExternalEventId) {
      try {
        const deleted = await deleteExternalEvent(pendingExternalEventId);
        if (!deleted) logger.error("booking rollback could not remove external calendar event", { appointment_id: pendingAppointmentId });
      } catch {
        logger.error("booking rollback external calendar cleanup failed", { appointment_id: pendingAppointmentId });
      }
    }
    if (pendingAppointmentId) {
      try {
        cancel(pendingAppointmentId, "booking_setup_failed");
      } catch {
        logger.error("booking rollback could not cancel local appointment", { appointment_id: pendingAppointmentId });
      }
    }
    if (err instanceof ConflictError) return { ok: false, error: "slot_taken" };
    throw err;
  }
}

export function lookupAppointment(params: {
  phone: string;
  name?: string;
  near_date?: string;
}): { ok: true; appointments: Appointment[] } {
  return {
    ok: true,
    appointments: lookupByPhone(params.phone, { near_date: params.near_date }),
  };
}

export async function rescheduleAppointment(params: {
  appointment_id: string;
  new_start_iso: string;
}): Promise<
  | { ok: true; appointment: Appointment }
  | { ok: false; error: string }
> {
  const existing = findAppointmentById(params.appointment_id);
  if (!existing) return { ok: false, error: "not_found" };
  if (existing.deposit_required && existing.deposit_status !== "paid") {
    return { ok: false, error: "deposit_not_paid" };
  }
  const svc = getService(existing.service_id);
  if (!svc) return { ok: false, error: "unknown_service" };

  const newStart = new Date(params.new_start_iso);
  if (Number.isNaN(newStart.getTime())) return { ok: false, error: "invalid_start" };
  if (newStart.getTime() <= Date.now()) return { ok: false, error: "start_in_past" };
  const endIso = addMinutes(params.new_start_iso, svc.duration_min);
  const business = loadBusiness();
  const location = existing.location_id ? getLocation(existing.location_id) : null;
  const timeZone = location?.timezone || business.business.timezone || "UTC";
  const hours = parseHoursConfig(location?.hours || business.business.hours || {});
  const occupiedEnd = new Date(newStart.getTime() + (svc.duration_min + svc.buffer_min) * 60_000);
  if (
    !isWithinBusinessHours(newStart, timeZone, hours) ||
    !isWithinBusinessHours(new Date(occupiedEnd.getTime() - 1), timeZone, hours)
  ) {
    return { ok: false, error: "outside_business_hours" };
  }

  if (hasConflict(params.new_start_iso, occupiedEnd.toISOString(), params.appointment_id, { location_id: existing.location_id ?? undefined, provider_id: existing.provider_id ?? undefined })) {
    return { ok: false, error: "slot_taken" };
  }
  if (externalCalendarEnabled()) {
    try {
      const busy = await fetchExternalBusy(params.new_start_iso, occupiedEnd.toISOString());
      if (overlapsBusy(params.new_start_iso, occupiedEnd.toISOString(), busy)) {
        return { ok: false, error: "slot_taken" };
      }
    } catch (err) {
      logger.error("calendar reschedule check unavailable", { error: err instanceof Error ? err.message : String(err) });
      return { ok: false, error: "calendar_unavailable" };
    }
  }

  try {
    if (existing.external_event_id && externalCalendarEnabled()) {
      const synced = await updateExternalEvent(existing.external_event_id, {
        start_iso: params.new_start_iso,
        end_iso: endIso,
        timezone: business.business.timezone,
      });
      if (!synced) return { ok: false, error: "calendar_sync_failed" };
    }
    const appointment = reschedule(
      params.appointment_id,
      params.new_start_iso,
      endIso
    );
    audit("appointment.rescheduled", {
      appointment_id: appointment.id,
      new_start_iso: params.new_start_iso,
    });
    return { ok: true, appointment };
  } catch (err) {
    if (err instanceof ConflictError) return { ok: false, error: "slot_taken" };
    if (err instanceof NotFoundError) return { ok: false, error: "not_found" };
    throw err;
  }
}

export async function cancelAppointment(params: {
  appointment_id: string;
  reason?: string;
}): Promise<
  | { ok: true; appointment: Appointment }
  | { ok: false; error: string }
> {
  try {
    const before = findAppointmentById(params.appointment_id);
    if (before?.deposit_status === "paid") {
      return { ok: false, error: "deposit_refund_not_supported" };
    }
    if (before?.deposit_status === "pending" && before.deposit_session_id) {
      const expired = await expireDepositSession(before.deposit_session_id);
      if (!expired) return { ok: false, error: "payment_session_expire_failed" };
      const marked = markDepositExpiredIfPending(before.id, before.deposit_session_id);
      if (!marked) {
        const current = findAppointmentById(before.id);
        if (current?.deposit_status === "paid") {
          return { ok: false, error: "deposit_refund_not_supported" };
        }
        if (current?.deposit_status !== "expired") {
          return { ok: false, error: "payment_state_conflict" };
        }
      }
    }
    if (before?.external_event_id && externalCalendarEnabled()) {
      const deleted = await deleteExternalEvent(before.external_event_id);
      if (!deleted) return { ok: false, error: "calendar_sync_failed" };
    }
    const appointment = cancel(params.appointment_id, params.reason);
    audit("appointment.canceled", {
      appointment_id: appointment.id,
      reason: params.reason,
    });
    return { ok: true, appointment };
  } catch (err) {
    if (err instanceof NotFoundError) return { ok: false, error: "not_found" };
    throw err;
  }
}

export function servicesList(): ServiceDef[] {
  return listServices();
}

export function listAppointments(opts?: {
  status?: string;
  from?: string;
  to?: string;
  limit?: number;
}): Appointment[] {
  return listAppts(opts);
}
