// Payments and invoices by date range or by patient.

import type { Params } from "../client.js";
import type { ToolContext } from "../context.js";
import { addDays, APPOINTMENT_WINDOW_DAYS, inDateRange, windows } from "../dates.js";

export interface DayRange {
  from: string;
  to: string;
}

/**
 * Date-filter params per window. The filters are documented but their
 * boundary semantics are not, so each window is padded by a day each side
 * and callers filter on dated_on themselves. TODO(verify-live).
 */
function dated(r: DayRange, afterKey: string, beforeKey: string, siteId?: string): Params[] {
  return windows(r.from, r.to, APPOINTMENT_WINDOW_DAYS).map((w) => {
    const p: Params = { [afterKey]: addDays(w.from, -1), [beforeKey]: addDays(w.to, 1) };
    if (siteId) p.site_id = siteId;
    return p;
  });
}

export function windowCount(r: DayRange): number {
  return windows(r.from, r.to, APPOINTMENT_WINDOW_DAYS).length;
}

const dedupe = (rows: Record<string, unknown>[]) => {
  const seen = new Set<string>();
  return rows.filter((x) => {
    const k = String(x.id);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
};

/** Payments dated in the range, deleted ones dropped. */
export async function paymentsInRange(ctx: ToolContext, r: DayRange, siteId?: string): Promise<Record<string, unknown>[]> {
  const res = await ctx.client.listMany("payments", dated(r, "dated_after", "dated_before", siteId));
  return dedupe(res.rows).filter((p) => p.deleted !== true && inDateRange(p.dated_on, r));
}

/** Invoices dated in the range. */
export async function invoicesInRange(ctx: ToolContext, r: DayRange, siteId?: string): Promise<Record<string, unknown>[]> {
  const res = await ctx.client.listMany("invoices", dated(r, "dated_on_after", "dated_on_before", siteId));
  return dedupe(res.rows).filter((i) => inDateRange(i.dated_on, r));
}

/** Every payment of each patient (one query per patient; patient_id is used live). */
export async function paymentsForPatients(ctx: ToolContext, patientIds: string[]): Promise<Map<string, Record<string, unknown>[]>> {
  const res = await ctx.client.listMany(
    "payments",
    patientIds.map((id) => ({ patient_id: id })),
  );
  const by = new Map<string, Record<string, unknown>[]>(patientIds.map((id) => [id, []]));
  for (const p of res.rows) if (p.deleted !== true) by.get(String(p.patient_id))?.push(p);
  return by;
}
