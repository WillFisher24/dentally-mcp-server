// Appointments: fetching by date range or by patient, and the outcome rule.

import type { Params } from "../client.js";
import type { ToolContext } from "../context.js";
import { addDays, APPOINTMENT_WINDOW_DAYS, inRange, localMidnightUtc, windows, type DateRange } from "../dates.js";

export type Outcome = "attended" | "cancelled" | "dna" | "upcoming" | "not_recorded";
export const OUTCOMES: Outcome[] = ["attended", "cancelled", "dna", "upcoming", "not_recorded"];

/** Appointment, normalised. Rows with no patient (blocked diary time) are dropped before this. */
export interface Appt {
  id: unknown;
  patient_id: string;
  practitioner_id: string | null;
  site_id: string | null;
  reason: string | null;
  state: string | null;
  start_time: string;
  start_ms: number;
  duration: number | null;
  cancellation_reason_id: string | null;
  cancelled_at: string | null;
  created_at: string | null;
  outcome: Outcome;
}

/**
 * Outcome from Dentally's state, which the docs give as exactly: Pending,
 * Confirmed, Arrived, In surgery, Completed, Cancelled, Did not attend.
 * Timestamps back the state up (cancelled_at, did_not_attend_at, ...).
 * A past appointment still Pending/Confirmed is "not_recorded": nobody
 * marked it in the diary.
 */
export function outcomeOf(a: Record<string, unknown>, now: number): Outcome {
  const state = typeof a.state === "string" ? a.state : "";
  if (state === "Cancelled") return "cancelled";
  if (state === "Did not attend") return "dna";
  if (state === "Completed" || state === "In surgery" || state === "Arrived") return "attended";
  if (a.did_not_attend_at) return "dna";
  if (a.cancelled_at) return "cancelled";
  if (a.completed_at || a.in_surgery_at || a.arrived_at) return "attended";
  const start = Date.parse(String(a.start_time ?? ""));
  if (Number.isFinite(start) && start > now) return "upcoming";
  return "not_recorded";
}

const idStr = (v: unknown): string | null => (v === null || v === undefined || v === "" ? null : String(v));

export function normalise(rows: Record<string, unknown>[], now: number): Appt[] {
  const out: Appt[] = [];
  for (const a of rows) {
    const patient = idStr(a.patient_id);
    const start = Date.parse(String(a.start_time ?? ""));
    if (!patient || !Number.isFinite(start)) continue;
    out.push({
      id: a.id,
      patient_id: patient,
      practitioner_id: idStr(a.practitioner_id),
      // Everypatient's live rule: the practitioner's site, else site_id.
      site_id: idStr(a.practitioner_site_id) ?? idStr(a.site_id),
      reason: typeof a.reason === "string" ? a.reason.replace(/\s+/g, " ").trim() : null,
      state: typeof a.state === "string" ? a.state : null,
      start_time: String(a.start_time),
      start_ms: start,
      duration: typeof a.duration === "number" ? a.duration : Number.isFinite(Number(a.duration)) ? Number(a.duration) : null,
      cancellation_reason_id: idStr(a.appointment_cancellation_reason_id),
      cancelled_at: typeof a.cancelled_at === "string" ? a.cancelled_at : null,
      created_at: typeof a.created_at === "string" ? a.created_at : null,
      outcome: outcomeOf(a, now),
    });
  }
  return out;
}

export interface ApptFilters {
  site_id?: string;
  practitioner_id?: string;
}

function windowParams(ctx: ToolContext, r: DateRange, f: ApptFilters): Params[] {
  return windows(r.from, r.to, APPOINTMENT_WINDOW_DAYS).map((w) => {
    const p: Params = {
      after: new Date(localMidnightUtc(w.from, ctx.tz)).toISOString(),
      before: new Date(localMidnightUtc(addDays(w.to, 1), ctx.tz)).toISOString(),
      cancelled: true, // include cancellations and DNAs
    };
    if (f.site_id) p.site_id = f.site_id;
    if (f.practitioner_id) p.practitioner_id = f.practitioner_id;
    return p;
  });
}

/** Number of first-page queries a range walk will make (for up-front checks). */
export function rangeQueryCount(r: DateRange): number {
  return windows(r.from, r.to, APPOINTMENT_WINDOW_DAYS).length;
}

/** Every appointment (with a patient) starting in the range, cancellations and DNAs included. */
export async function appointmentsInRange(ctx: ToolContext, r: DateRange, f: ApptFilters = {}): Promise<Appt[]> {
  const res = await ctx.client.listMany("appointments", windowParams(ctx, r, f));
  // Filter again here, so the after/before boundary semantics never matter.
  return normalise(res.rows, ctx.now()).filter((a) => inRange(a.start_time, r));
}

/** All appointments of each patient (one query per patient), cancellations and DNAs included. */
export async function appointmentsForPatients(ctx: ToolContext, patientIds: string[]): Promise<Map<string, Appt[]>> {
  const res = await ctx.client.listMany(
    "appointments",
    patientIds.map((id) => ({ patient_id: id, cancelled: true })),
  );
  const by = new Map<string, Appt[]>(patientIds.map((id) => [id, []]));
  for (const a of normalise(res.rows, ctx.now())) by.get(a.patient_id)?.push(a);
  for (const list of by.values()) list.sort((x, y) => x.start_ms - y.start_ms);
  return by;
}

/** Reason matching: exact names (case-insensitive) or a substring. Whitespace collapsed. */
export interface ReasonMatch {
  reason_contains?: string;
  reasons?: string[];
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim().toUpperCase();

export function reasonMatcher(m: ReasonMatch): (reason: string | null) => boolean {
  const exact = (m.reasons ?? []).map(norm).filter(Boolean);
  const sub = m.reason_contains ? norm(m.reason_contains) : "";
  if (!exact.length && !sub) return () => true;
  return (reason) => {
    if (!reason) return false;
    const r = norm(reason);
    return exact.includes(r) || (sub !== "" && r.includes(sub));
  };
}

export function describeMatch(m: ReasonMatch): string {
  const parts: string[] = [];
  if (m.reasons?.length) parts.push(`reason is one of: ${m.reasons.join(", ")}`);
  if (m.reason_contains) parts.push(`reason contains "${m.reason_contains}"`);
  return parts.join(" or ") || "any reason";
}
