/**
 * Business-hours slot generation using the runtime Intl timezone database.
 * No external date library required.
 */

export type DayHours = { open: string; close: string } | "closed";

export type WeeklyHours = {
  mon: DayHours;
  tue: DayHours;
  wed: DayHours;
  thu: DayHours;
  fri: DayHours;
  sat: DayHours;
  sun: DayHours;
};

const DAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;

/**
 * Parse config forms:
 *   hours:
 *     mon-fri: "08:00-17:00"
 *     sat: "09:00-13:00"
 *     sun: closed
 */
export function parseHoursConfig(
  raw: Record<string, string>
): WeeklyHours {
  const base: WeeklyHours = {
    mon: "closed",
    tue: "closed",
    wed: "closed",
    thu: "closed",
    fri: "closed",
    sat: "closed",
    sun: "closed",
  };

  for (const [key, value] of Object.entries(raw)) {
    const days = expandDayKey(key);
    const parsed = parseDayValue(value);
    for (const d of days) {
      base[d] = parsed;
    }
  }
  return base;
}

function expandDayKey(
  key: string
): Array<keyof WeeklyHours> {
  const k = key.toLowerCase().replace(/\s/g, "");
  if (k === "mon-fri" || k === "weekday" || k === "weekdays") {
    return ["mon", "tue", "wed", "thu", "fri"];
  }
  if (k === "sat-sun" || k === "weekend") {
    return ["sat", "sun"];
  }
  if (k === "daily" || k === "every") {
    return ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
  }
  const single = k.slice(0, 3) as keyof WeeklyHours;
  if (single in baseKeys()) return [single];
  return [];
}

function baseKeys(): Record<string, true> {
  return {
    mon: true,
    tue: true,
    wed: true,
    thu: true,
    fri: true,
    sat: true,
    sun: true,
  };
}

function parseDayValue(value: string): DayHours {
  const v = value.trim().toLowerCase();
  if (v === "closed" || v === "off" || v === "") return "closed";
  const m = value.trim().match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
  if (!m) return "closed";
  const open = `${m[1]!.padStart(2, "0")}:${m[2]}`;
  const close = `${m[3]!.padStart(2, "0")}:${m[4]}`;
  return { open, close };
}

/** Parts of an instant in a specific IANA timezone */
export function zonedParts(
  date: Date,
  timeZone: string
): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number; // 0=Sun..6=Sat
  weekdayKey: keyof WeeklyHours;
} {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    weekday: "short",
  });
  const parts = fmt.formatToParts(date);
  const get = (type: string) =>
    parts.find((p) => p.type === type)?.value ?? "0";
  const weekdayMap: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
  };
  const wdName = get("weekday");
  const weekday = weekdayMap[wdName] ?? 0;
  return {
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day")),
    hour: Number(get("hour")),
    minute: Number(get("minute")),
    weekday,
    weekdayKey: DAY_KEYS[weekday]!,
  };
}

/**
 * Build a UTC Date for a local wall time in `timeZone`.
 * Uses iterative offset resolution (handles DST).
 */
export function zonedLocalToUtc(
  timeZone: string,
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number
): Date {
  // Initial guess: treat as UTC
  let utc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  for (let i = 0; i < 3; i++) {
    const parts = zonedParts(new Date(utc), timeZone);
    const asLocal = Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
      0,
      0
    );
    const target = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
    const diff = target - asLocal;
    utc += diff;
    if (diff === 0) break;
  }
  return new Date(utc);
}

function parseHm(hm: string): { h: number; m: number } {
  const [h, m] = hm.split(":").map(Number);
  return { h: h ?? 0, m: m ?? 0 };
}

function hmToMinutes(hm: string): number {
  const { h, m } = parseHm(hm);
  return h * 60 + m;
}

/**
 * Generate open slot start times (ISO UTC) on `intervalMin` grid
 * within [windowStart, windowEnd], respecting weekly hours and timezone.
 */
export function generateOpenSlots(opts: {
  timeZone: string;
  hours: WeeklyHours;
  windowStart: Date;
  windowEnd: Date;
  intervalMin?: number;
  durationMin: number;
  bufferMin?: number;
  maxSlots?: number;
  now?: Date;
  isFree: (startIso: string, endIso: string) => boolean;
}): string[] {
  const interval = opts.intervalMin ?? 30;
  const maxSlots = opts.maxSlots ?? 12;
  const now = opts.now ?? new Date();
  const buffer = opts.bufferMin ?? 0;
  const slots: string[] = [];

  // Walk calendar days in the business timezone
  const endMs = opts.windowEnd.getTime();

  // Collect candidate local midnights covering the window
  const dayStarts: Date[] = [];
  {
    let t = new Date(opts.windowStart.getTime() - 36 * 3600_000);
    const limit = opts.windowEnd.getTime() + 36 * 3600_000;
    let lastKey = "";
    while (t.getTime() < limit) {
      const p = zonedParts(t, opts.timeZone);
      const key = `${p.year}-${p.month}-${p.day}`;
      if (key !== lastKey) {
        dayStarts.push(
          zonedLocalToUtc(opts.timeZone, p.year, p.month, p.day, 0, 0)
        );
        lastKey = key;
      }
      t = new Date(t.getTime() + 6 * 3600_000);
    }
  }

  for (const dayStart of dayStarts) {
    if (slots.length >= maxSlots) break;
    const p0 = zonedParts(dayStart, opts.timeZone);
    const dayHours = opts.hours[p0.weekdayKey];
    if (dayHours === "closed") continue;

    const openMin = hmToMinutes(dayHours.open);
    const closeMin = hmToMinutes(dayHours.close);
    if (closeMin <= openMin) continue;

    for (let mins = openMin; mins + opts.durationMin + buffer <= closeMin; mins += interval) {
      if (slots.length >= maxSlots) break;
      const h = Math.floor(mins / 60);
      const m = mins % 60;
      const start = zonedLocalToUtc(
        opts.timeZone,
        p0.year,
        p0.month,
        p0.day,
        h,
        m
      );
      if (start.getTime() < opts.windowStart.getTime()) continue;
      if (start.getTime() >= endMs) continue;
      if (start.getTime() <= now.getTime()) continue;

      const end = new Date(
        start.getTime() + (opts.durationMin + buffer) * 60_000
      );
      const startIso = start.toISOString();
      const endIso = end.toISOString();
      if (end.getTime() > endMs) continue;
      if (opts.isFree(startIso, endIso)) {
        slots.push(startIso);
      }
    }
  }

  return slots;
}

export function isWithinBusinessHours(
  instant: Date,
  timeZone: string,
  hours: WeeklyHours
): boolean {
  const p = zonedParts(instant, timeZone);
  const day = hours[p.weekdayKey];
  if (day === "closed") return false;
  const cur = p.hour * 60 + p.minute;
  return cur >= hmToMinutes(day.open) && cur < hmToMinutes(day.close);
}
