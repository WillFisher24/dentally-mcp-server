// revenue_summary: invoiced and collected, by month and by site.
// Invoices and payments are read in windows of up to 92 days (long ranges on
// Dentally's financial listings can fail with 413). Invoice items are never
// walked over a range.
// Cost: about 1 request per 100 invoices plus 1 per 100 payments.

import type { ToolContext } from "../context.js";
import { invoicesInRange, paymentsInRange, windowCount } from "../data/payments.js";
import { loadNames, nameCost, nameOf } from "../data/reference.js";
import { range } from "../dates.js";
import { finish, fromCents, optional, precheck, toCents } from "./common.js";
import { run, type ToolResult } from "./result.js";

export interface RevenueInput {
  from: string;
  to: string;
  site_id?: string;
  include?: "both" | "invoiced" | "collected";
}

interface Bucket {
  invoiced: number;
  outstanding: number;
  nhs: number;
  invoices: number;
  collected: number;
  refunds: number;
  payments: number;
}

const empty = (): Bucket => ({ invoiced: 0, outstanding: 0, nhs: 0, invoices: 0, collected: 0, refunds: 0, payments: 0 });

export async function revenueSummary(ctx: ToolContext, input: RevenueInput): Promise<ToolResult> {
  return run(async () => {
    const before = ctx.client.sentCount;
    const notes: string[] = [];
    const r = range(input.from, input.to, ctx.tz, { maxDays: 366 });
    const include = input.include ?? "both";
    const parts = include === "both" ? 2 : 1;
    precheck(ctx, parts * windowCount(r) + nameCost(ctx.client, ["sites"]));

    const invoices =
      include === "collected" ? null : await optional("Invoiced", notes, () => invoicesInRange(ctx, r, input.site_id));
    const payments =
      include === "invoiced" ? null : await optional("Collected", notes, () => paymentsInRange(ctx, r, input.site_id));
    const maps = await loadNames(ctx.client, ["sites"]);

    const byMonth = new Map<string, Bucket>();
    const bySite = new Map<string, Bucket>();
    const totals = empty();
    const bucketsFor = (date: unknown, site: unknown): Bucket[] => {
      const month = typeof date === "string" ? date.slice(0, 7) : "(no date)";
      const siteName = site ? nameOf(maps, "sites", site, "Site") : "(no site)";
      if (!byMonth.has(month)) byMonth.set(month, empty());
      if (!bySite.has(siteName)) bySite.set(siteName, empty());
      return [totals, byMonth.get(month)!, bySite.get(siteName)!];
    };

    let skipped = 0;
    for (const i of invoices ?? []) {
      const amount = toCents(i.amount);
      if (amount === null) {
        skipped++;
        continue;
      }
      for (const b of bucketsFor(i.dated_on, i.site_id)) {
        b.invoiced += amount;
        b.outstanding += toCents(i.amount_outstanding) ?? 0;
        b.nhs += toCents(i.nhs_amount) ?? 0;
        b.invoices++;
      }
    }
    for (const p of payments ?? []) {
      const amount = toCents(p.amount);
      if (amount === null) {
        skipped++;
        continue;
      }
      for (const b of bucketsFor(p.dated_on, p.site_id)) {
        b.collected += amount;
        if (amount < 0) b.refunds += -amount;
        b.payments++;
      }
    }
    if (skipped) notes.push(`${skipped} record(s) had no readable amount and were skipped.`);

    const view = (b: Bucket) => ({
      ...(invoices
        ? { invoiced: fromCents(b.invoiced), invoices: b.invoices, outstanding_now: fromCents(b.outstanding), of_which_nhs: fromCents(b.nhs) }
        : {}),
      ...(payments ? { collected_net: fromCents(b.collected), refunds: fromCents(b.refunds), payments: b.payments } : {}),
    });

    notes.push(
      "Amounts are as Dentally reports them on each invoice and payment (TODO(verify-live): reconcile against Dentally's own financial reports).",
    );

    return finish(
      ctx,
      before,
      {
        range: { from: r.from, to: r.to, days: r.days, counted_on: "invoice date (invoiced), payment date (collected)" },
        currency: ctx.currency,
        filters: { site_id: input.site_id ?? null },
        totals: view(totals),
        by_month: [...byMonth].sort((a, b) => a[0].localeCompare(b[0])).map(([month, b]) => ({ month, ...view(b) })),
        by_site: [...bySite].sort((a, b) => b[1].invoiced + b[1].collected - (a[1].invoiced + a[1].collected)).map(([site, b]) => ({ site, ...view(b) })),
        definitions: {
          invoiced: "sum of invoice amounts dated in the range",
          outstanding_now: "what is still unpaid on those invoices today",
          collected_net: "sum of payments dated in the range, refunds (negative payments) taken off, deleted payments excluded",
        },
      },
      [...maps.notes, ...notes],
    );
  });
}
