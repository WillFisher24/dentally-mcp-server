// Dates. Tools take plain YYYY-MM-DD dates meaning whole days in the
// practice's own time zone (Europe/London for uk), inclusive at both ends.

import { BadInput } from "./errors.js";

const DAY_MS = 86_400_000;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isDate(s: string): boolean {
  const m = DATE_RE.exec(s);
  if (!m) return false;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return new Date(t).toISOString().slice(0, 10) === s;
}

/** Calendar arithmetic on YYYY-MM-DD (no time zone involved). */
export function addDays(date: string, n: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
}

/** Offset of `tz` from UTC at instant `t`, in ms (positive east of UTC). */
function tzOffsetMs(t: number, tz: string): number {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(t));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return asUtc - Math.floor(t / 1000) * 1000;
}

/** The UTC instant of local midnight at the start of `date` in `tz`. */
export function localMidnightUtc(date: string, tz: string): number {
  const guess = Date.parse(`${date}T00:00:00Z`);
  const first = guess - tzOffsetMs(guess, tz);
  // Re-check at the candidate instant (handles a DST change near midnight).
  return guess - tzOffsetMs(first, tz);
}

/** The local calendar date of instant `t` in `tz`. */
export function localDate(t: number, tz: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(t));
}

export function localWeekday(t: number, tz: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "long" }).format(new Date(t));
}

export const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

export interface DateRange {
  from: string;
  to: string;
  /** Inclusive start instant (local midnight of `from`). */
  startMs: number;
  /** Exclusive end instant (local midnight of the day after `to`). */
  endMs: number;
  days: number;
}

export function range(from: string, to: string, tz: string, opts: { maxDays: number }): DateRange {
  if (!isDate(from)) throw new BadInput(`"from" must be a date like 2026-11-01, not "${from}".`);
  if (!isDate(to)) throw new BadInput(`"to" must be a date like 2026-11-30, not "${to}".`);
  if (to < from) throw new BadInput(`"to" (${to}) is before "from" (${from}).`);
  const days = daysBetween(from, to) + 1;
  if (days > opts.maxDays) {
    throw new BadInput(`That range is ${days} days; this tool takes at most ${opts.maxDays}. Ask about a shorter period.`);
  }
  return { from, to, startMs: localMidnightUtc(from, tz), endMs: localMidnightUtc(addDays(to, 1), tz), days };
}

/** Split [from, to] into consecutive inclusive windows of at most `maxDays` days. */
export function windows(from: string, to: string, maxDays: number): { from: string; to: string }[] {
  const out: { from: string; to: string }[] = [];
  let start = from;
  while (start <= to) {
    const end = addDays(start, maxDays - 1);
    out.push({ from: start, to: end < to ? end : to });
    start = addDays(end, 1);
  }
  return out;
}

/** Dentally's guidance: no more than 3 months of appointments per query. */
export const APPOINTMENT_WINDOW_DAYS = 92;

export function inRange(iso: unknown, r: { startMs: number; endMs: number }): boolean {
  if (typeof iso !== "string") return false;
  const t = Date.parse(iso);
  return Number.isFinite(t) && t >= r.startMs && t < r.endMs;
}

/** For date-only fields (dated_on): inclusive string compare on YYYY-MM-DD. */
export function inDateRange(date: unknown, r: { from: string; to: string }): boolean {
  if (typeof date !== "string") return false;
  const d = date.slice(0, 10);
  return d >= r.from && d <= r.to;
}
