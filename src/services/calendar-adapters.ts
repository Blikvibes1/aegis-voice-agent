/**
 * External calendar adapters. Google remains primary in google-calendar.ts.
 * These implement the same free/busy + CRUD shape when credentials exist.
 */
import { getEnv } from "../config/env.js";
import { logger } from "../lib/logger.js";
import {
  googleCalendarEnabled,
  fetchBusyBlocks as gcalBusy,
  createCalendarEvent as gcalCreate,
  updateCalendarEvent as gcalUpdate,
  deleteCalendarEvent as gcalDelete,
  type BusyBlock,
} from "./google-calendar.js";

export function externalCalendarEnabled(): boolean {
  return (
    googleCalendarEnabled() ||
    Boolean(getEnv().MS_GRAPH_TOKEN && getEnv().MS_CALENDAR_ID)
  );
}

export async function fetchExternalBusy(
  timeMin: string,
  timeMax: string
): Promise<BusyBlock[]> {
  const blocks: BusyBlock[] = [];
  if (googleCalendarEnabled()) {
    blocks.push(...(await gcalBusy(timeMin, timeMax)));
  }
  const env = getEnv();
  if (env.MS_GRAPH_TOKEN && env.MS_CALENDAR_ID) {
    try {
      const url = `https://graph.microsoft.com/v1.0/me/calendars/${encodeURIComponent(env.MS_CALENDAR_ID)}/calendarView?startDateTime=${encodeURIComponent(timeMin)}&endDateTime=${encodeURIComponent(timeMax)}`;
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${env.MS_GRAPH_TOKEN}` },
        signal: AbortSignal.timeout(15_000),
      });
      if (res.ok) {
        const data = (await res.json()) as {
          value?: Array<{ start?: { dateTime?: string }; end?: { dateTime?: string } }>;
        };
        for (const ev of data.value || []) {
          if (ev.start?.dateTime && ev.end?.dateTime) {
            blocks.push({
              start: new Date(ev.start.dateTime).toISOString(),
              end: new Date(ev.end.dateTime).toISOString(),
            });
          }
        }
      } else {
        logger.error("ms graph calendarView failed", { status: res.status });
        throw new Error("ms_graph_calendar_unavailable");
      }
    } catch (err) {
      logger.error("ms graph exception", {
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }
  return blocks;
}

export async function createExternalEvent(input: {
  summary: string;
  description?: string;
  start_iso: string;
  end_iso: string;
  attendee_email?: string;
  timezone?: string;
}): Promise<string | null> {
  if (googleCalendarEnabled()) {
    return gcalCreate(input);
  }
  const env = getEnv();
  if (env.MS_GRAPH_TOKEN && env.MS_CALENDAR_ID) {
    try {
      const res = await fetch(
        `https://graph.microsoft.com/v1.0/me/calendars/${encodeURIComponent(env.MS_CALENDAR_ID)}/events`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${env.MS_GRAPH_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            subject: input.summary,
            body: { contentType: "Text", content: input.description || "" },
            start: {
              dateTime: input.start_iso,
              timeZone: "UTC",
            },
            end: {
              dateTime: input.end_iso,
              timeZone: "UTC",
            },
            attendees: input.attendee_email
              ? [
                  {
                    emailAddress: { address: input.attendee_email },
                    type: "required",
                  },
                ]
              : [],
          }),
          signal: AbortSignal.timeout(15_000),
        }
      );
      if (!res.ok) {
        logger.error("ms graph create failed", {
          status: res.status,
          body: await res.text(),
        });
        return null;
      }
      const data = (await res.json()) as { id?: string };
      return data.id ?? null;
    } catch (err) {
      logger.error("ms graph create exception", {
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }
  return null;
}

export async function updateExternalEvent(
  eventId: string,
  input: {
    start_iso: string;
    end_iso: string;
    summary?: string;
    timezone?: string;
  }
): Promise<boolean> {
  if (googleCalendarEnabled()) return gcalUpdate(eventId, input);
  const env = getEnv();
  if (env.MS_GRAPH_TOKEN && env.MS_CALENDAR_ID) {
    try {
      const url = "https://graph.microsoft.com/v1.0/me/calendars/" +
        encodeURIComponent(env.MS_CALENDAR_ID) + "/events/" + encodeURIComponent(eventId);
      const res = await fetch(url, {
        method: "PATCH",
        headers: {
          Authorization: "Bearer " + env.MS_GRAPH_TOKEN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          start: { dateTime: input.start_iso, timeZone: "UTC" },
          end: { dateTime: input.end_iso, timeZone: "UTC" },
          ...(input.summary ? { subject: input.summary } : {}),
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        logger.error("ms graph update failed", { status: res.status, body: await res.text() });
        return false;
      }
      return true;
    } catch (err) {
      logger.error("ms graph update exception", { error: err instanceof Error ? err.message : String(err) });
      return false;
    }
  }
  return false;
}

export async function deleteExternalEvent(eventId: string): Promise<boolean> {
  if (googleCalendarEnabled()) return gcalDelete(eventId);
  const env = getEnv();
  if (env.MS_GRAPH_TOKEN && env.MS_CALENDAR_ID) {
    try {
      const url = "https://graph.microsoft.com/v1.0/me/calendars/" +
        encodeURIComponent(env.MS_CALENDAR_ID) + "/events/" + encodeURIComponent(eventId);
      const res = await fetch(url, {
        method: "DELETE",
        headers: { Authorization: "Bearer " + env.MS_GRAPH_TOKEN },
        signal: AbortSignal.timeout(15_000),
      });
      if (res.status === 204 || res.status === 200 || res.status === 404) return true;
      logger.error("ms graph delete failed", { status: res.status, body: await res.text() });
      return false;
    } catch (err) {
      logger.error("ms graph delete exception", { error: err instanceof Error ? err.message : String(err) });
      return false;
    }
  }
  return false;
}

/** Calendly: list available times via event type (read-only availability hint) */
export async function fetchCalendlyAvailability(
  start: string,
  end: string
): Promise<string[]> {
  const env = getEnv();
  if (!env.CALENDLY_TOKEN || !env.CALENDLY_EVENT_TYPE_URI) return [];
  try {
    const url = new URL("https://api.calendly.com/event_type_available_times");
    url.searchParams.set("event_type", env.CALENDLY_EVENT_TYPE_URI);
    url.searchParams.set("start_time", start);
    url.searchParams.set("end_time", end);
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${env.CALENDLY_TOKEN}`,
        "Content-Type": "application/json",
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      logger.error("calendly availability failed", { status: res.status });
      return [];
    }
    const data = (await res.json()) as {
      collection?: Array<{ start_time?: string }>;
    };
    return (data.collection || [])
      .map((c) => c.start_time)
      .filter((s): s is string => Boolean(s));
  } catch (err) {
    logger.error("calendly exception", {
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}
