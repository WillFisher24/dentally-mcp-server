// Helpers shared by the phase 2 tools.

import type { ToolContext } from "../context.js";
import { BadInput, BudgetRefused, NotAvailable, TooLarge } from "../errors.js";
import { ok, type ToolResult } from "./result.js";

/** Refuse before sending anything if the minimum known cost is not affordable. */
export function precheck(ctx: ToolContext, minRequests: number): void {
  const c = ctx.client.budget.canSpend(minRequests);
  if (!c.ok) throw new BudgetRefused(c.reason!);
}

/** Wrap the answer with its cost, so every result says what it spent. */
export function finish(ctx: ToolContext, sentBefore: number, data: Record<string, unknown>, notes: string[] = []): ToolResult {
  const sent = ctx.client.sentCount - sentBefore;
  return ok({
    ...data,
    ...(notes.length ? { notes } : {}),
    cost: {
      requests_sent: sent,
      answered_from_cache: sent === 0,
      budget_left_this_hour: ctx.client.budget.leftLastHour(),
    },
  });
}

/**
 * Run an optional part of an answer. If the token cannot read it, or the
 * budget will not stretch to it, the rest of the answer still comes back,
 * with a note saying what was left out and why.
 */
export async function optional<T>(label: string, notes: string[], body: () => Promise<T>): Promise<T | null> {
  try {
    return await body();
  } catch (e) {
    if (e instanceof NotAvailable || e instanceof BudgetRefused || e instanceof TooLarge || e instanceof BadInput) {
      notes.push(`${label} left out: ${e.userMessage}`);
      return null;
    }
    throw e;
  }
}

/** A share as a percentage with one decimal place, or null when there is nothing to divide by. */
export function pct(n: number, d: number): number | null {
  return d > 0 ? Math.round((n / d) * 1000) / 10 : null;
}

/** Money arrives as strings ("150.0"). Sum in pence/cents to avoid float drift. */
export function toCents(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

export const fromCents = (c: number): number => Math.round(c) / 100;

/** Counts keyed by label, sorted biggest first, with everything past `limit` folded into "(other)". */
export function topN<T extends { total: number }>(rows: [string, T][], limit: number, merge: (a: T, b: T) => T): [string, T][] {
  const sorted = [...rows].sort((a, b) => b[1].total - a[1].total || a[0].localeCompare(b[0]));
  if (sorted.length <= limit) return sorted;
  const head = sorted.slice(0, limit);
  const rest = sorted.slice(limit).map((r) => r[1]);
  return [...head, [`(${rest.length} others)`, rest.reduce(merge)]];
}

/** Per-patient queries are used instead of a date-range walk when there are at most this many patients. */
export const PER_PATIENT_MAX = 15;
