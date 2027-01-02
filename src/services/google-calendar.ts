/**
 * Google Calendar adapter (optional).
 *
 * Auth options (first match wins):
 * 1) GOOGLE_SERVICE_ACCOUNT_JSON — path or raw JSON of a service account
 *    with calendar shared to that SA email
 * 2) GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET + GOOGLE_REFRESH_TOKEN — OAuth user
 *
 * When unset, all functions no-op and local SQLite remains source of truth.
 */
import { readFileSync, existsSync } from "node:fs";
import { getEnv, resolvePath } from "../config/env.js";
import { logger } from "../lib/logger.js";

type TokenCache = { access_token: string; expires_at: number };
let tokenCache: TokenCache | null = null;

export function googleCalendarEnabled(): boolean {
  const env = getEnv();
  if (!env.GOOGLE_CALENDAR_ID) return false;
  if (env.GOOGLE_SERVICE_ACCOUNT_JSON) return true;
  if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_REFRESH_TOKEN) {
    return true;
  }
  return false;
}

function loadServiceAccount(): {
  client_email: string;
  private_key: string;
} | null {
  const raw = getEnv().GOOGLE_SERVICE_ACCOUNT_JSON;
  if (!raw) return null;
  try {
    const text = existsSync(resolvePath(raw))
      ? readFileSync(resolvePath(raw), "utf8")
      : raw;
    const json = JSON.parse(text) as {
      client_email?: string;
      private_key?: string;
    };
    if (!json.client_email || !json.private_key) return null;
    return {
      client_email: json.client_email,
      private_key: json.private_key.replace(/\\n/g, "\n"),
    };
  } catch (err) {
    logger.error("invalid GOOGLE_SERVICE_ACCOUNT_JSON", {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/** Minimal RS256 JWT for service-account Google OAuth */
async function serviceAccountAccessToken(): Promise<string | null> {
  const sa = loadServiceAccount();
  if (!sa) return null;

  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT" };
  const claim = {
    iss: sa.client_email,
    scope: "https://www.googleapis.com/auth/calendar",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  };

  const enc = (obj: unknown) =>
    Buffer.from(JSON.stringify(obj)).toString("base64url");
  const unsigned = `${enc(header)}.${enc(claim)}`;

  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToArrayBuffer(sa.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(unsigned)
  );
  const jwt = `${unsigned}.${Buffer.from(sig).toString("base64url")}`;

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    logger.error("google sa token failed", { status: res.status, body: await res.text() });
    return null;
  }
  const data = (await res.json()) as { access_token: string; expires_in: number };
  tokenCache = {
    access_token: data.access_token,
    expires_at: Date.now() + (data.expires_in - 60) * 1000,
  };
  return data.access_token;
}

function pemToArrayBuffer(pem: string): ArrayBuffer {
  const b64 = pem
    .replace(/-----BEGIN PRIVATE KEY-----/, "")
    .replace(/-----END PRIVATE KEY-----/, "")
    .replace(/\s+/g, "");
  const binary = Buffer.from(b64, "base64");
  return binary.buffer.slice(binary.byteOffset, binary.byteOffset + binary.byteLength);
}

async function oauthRefreshAccessToken(): Promise<string | null> {
  const env = getEnv();
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.GOOGLE_REFRESH_TOKEN) {
    return null;
  }
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token: env.GOOGLE_REFRESH_TOKEN,
      grant_type: "refresh_token",
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    logger.error("google oauth refresh failed", {
      status: res.status,
      body: await res.text(),
    });
    return null;
  }
  const data = (await res.json()) as { access_token: string; expires_in: number };
  tokenCache = {
    access_token: data.access_token,
    expires_at: Date.now() + (data.expires_in - 60) * 1000,
  };
  return data.access_token;
}

async function getAccessToken(): Promise<string | null> {
  if (tokenCache && tokenCache.expires_at > Date.now()) {
    return tokenCache.access_token;
  }
  if (getEnv().GOOGLE_SERVICE_ACCOUNT_JSON) {
    return serviceAccountAccessToken();
  }
  return oauthRefreshAccessToken();
}

async function gcalFetch(
  path: string,
  init?: RequestInit
): Promise<Response | null> {
  const token = await getAccessToken();
  if (!token) return null;
  const url = path.startsWith("http")
    ? path
    : `https://www.googleapis.com/calendar/v3${path}`;
  return fetch(url, {
    ...init,
    signal: init?.signal ?? AbortSignal.timeout(15_000),
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(init?.headers || {}),
    },
  });
}

export type BusyBlock = { start: string; end: string };

/** FreeBusy query for the configured calendar */
export async function fetchBusyBlocks(
  timeMin: string,
  timeMax: string
): Promise<BusyBlock[]> {
  if (!googleCalendarEnabled()) return [];
  const id = getEnv().GOOGLE_CALENDAR_ID!;
  const res = await gcalFetch("/freeBusy", {
    method: "POST",
    body: JSON.stringify({
      timeMin,
      timeMax,
      timeZone: "UTC",
      items: [{ id }],
    }),
  });
  if (!res) throw new Error("google_calendar_auth_unavailable");
  if (!res.ok) {
    const body = await res.text();
    logger.error("gcal freeBusy failed", { status: res.status, body });
    throw new Error("google_calendar_freebusy_failed");
  }
  const data = (await res.json()) as {
    calendars?: Record<string, { busy?: BusyBlock[]; errors?: unknown[] }>;
  };
  const cal = data.calendars?.[id];
  if (!cal) throw new Error("google_calendar_missing_calendar_result");
  if (cal.errors?.length) {
    logger.error("gcal freeBusy calendar errors", { errors: cal.errors });
    throw new Error("google_calendar_freebusy_failed");
  }
  return cal.busy ?? [];
}

export function overlapsBusy(
  startIso: string,
  endIso: string,
  busy: BusyBlock[]
): boolean {
  return busy.some((b) => startIso < b.end && endIso > b.start);
}

export async function createCalendarEvent(input: {
  summary: string;
  description?: string;
  start_iso: string;
  end_iso: string;
  attendee_email?: string;
  timezone?: string;
}): Promise<string | null> {
  if (!googleCalendarEnabled()) return null;
  const calendarId = encodeURIComponent(getEnv().GOOGLE_CALENDAR_ID!);
  const body: Record<string, unknown> = {
    summary: input.summary,
    description: input.description,
    start: {
      dateTime: input.start_iso,
      timeZone: input.timezone || "UTC",
    },
    end: {
      dateTime: input.end_iso,
      timeZone: input.timezone || "UTC",
    },
  };
  if (input.attendee_email) {
    body.attendees = [{ email: input.attendee_email }];
  }
  const res = await gcalFetch(`/calendars/${calendarId}/events`, {
    method: "POST",
    body: JSON.stringify(body),
  });
  if (!res) return null;
  if (!res.ok) {
    logger.error("gcal create event failed", {
      status: res.status,
      body: await res.text(),
    });
    return null;
  }
  const data = (await res.json()) as { id?: string };
  return data.id ?? null;
}

export async function updateCalendarEvent(
  eventId: string,
  input: {
    start_iso: string;
    end_iso: string;
    summary?: string;
    timezone?: string;
  }
): Promise<boolean> {
  if (!googleCalendarEnabled() || !eventId) return false;
  const calendarId = encodeURIComponent(getEnv().GOOGLE_CALENDAR_ID!);
  const res = await gcalFetch(
    `/calendars/${calendarId}/events/${encodeURIComponent(eventId)}`,
    {
      method: "PATCH",
      body: JSON.stringify({
        start: {
          dateTime: input.start_iso,
          timeZone: input.timezone || "UTC",
        },
        end: {
          dateTime: input.end_iso,
          timeZone: input.timezone || "UTC",
        },
        ...(input.summary ? { summary: input.summary } : {}),
      }),
    }
  );
  if (!res) return false;
  if (!res.ok) {
    logger.error("gcal update failed", { status: res.status, body: await res.text() });
    return false;
  }
  return true;
}

export async function deleteCalendarEvent(eventId: string): Promise<boolean> {
  if (!googleCalendarEnabled() || !eventId) return false;
  const calendarId = encodeURIComponent(getEnv().GOOGLE_CALENDAR_ID!);
  const res = await gcalFetch(
    `/calendars/${calendarId}/events/${encodeURIComponent(eventId)}`,
    { method: "DELETE" }
  );
  if (!res) return false;
  if (res.status !== 204 && res.status !== 200 && res.status !== 410) {
    logger.error("gcal delete failed", { status: res.status, body: await res.text() });
    return false;
  }
  return true;
}
