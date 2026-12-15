// appointments_summary: counts in a date range, grouped one way, split by outcome.
// Cost: about 1 request per 100 appointments in the range (+ up to 2 for names).

import type { ToolContext } from "../context.js";
import { appointmentsInRange, describeMatch, OUTCOMES, rangeQueryCount, reasonMatcher, type Appt, type Outcome, type ReasonMatch } from "../data/appointments.js";
import { loadNames, nameCost, nameOf, type NameKind } from "../data/reference.js";
import { localDate, localWeekday, range, WEEKDAYS } from "../dates.js";
import { finish, pct, precheck, topN } from "./common.js";
import { run, type ToolResult } from "./result.js";

export const GROUP_BY = ["reason", "practitioner", "site", "outcome", "state", "weekday", "month"] as const;
export type GroupBy = (typeof GROUP_BY)[number];

export interface AppointmentsSummaryInput extends ReasonMatch {
  from: string;
  to: string;
  group_by?: GroupBy;
  site_id?: string;
  practitioner_id?: string;
}

type Counts = Record<Outcome, number> & { total: number; booked_minutes: number };

const emptyCounts = (): Counts => ({ total: 0, booked_minutes: 0, attended: 0, cancelled: 0, dna: 0, upcoming: 0, not_recorded: 0 });
const add = (c: Counts, a: Appt) => {
  c.total++;
  c[a.outcome]++;
  c.booked_minutes += a.duration ?? 0;
};
const merge = (a: Counts, b: Counts): Counts => {
  const m = emptyCounts();
  for (const k of Object.keys(m) as (keyof Counts)[]) m[k] = a[k] + b[k];
  return m;
};

/** Attendance rate counts only appointments whose outcome is known: attended / (attended + DNA). */
export function rates(c: Counts) {
  return {
    attendance_rate_pct: pct(c.attended, c.attended + c.dna),
    cancellation_rate_pct: pct(c.cancelled, c.total),
    dna_rate_pct: pct(c.dna, c.total - c.cancelled),
  };
}

export async function appointmentsSummary(ctx: ToolContext, input: AppointmentsSummaryInput): Promise<ToolResult> {
  return run(async () => {
    const before = ctx.client.sentCount;
    const groupBy: GroupBy = input.group_by ?? "reason";
    const r = range(input.from, input.to, ctx.tz, { maxDays: 366 });
    const names: NameKind[] = groupBy === "practitioner" ? ["practitioners"] : groupBy === "site" ? ["sites"] : [];
    precheck(ctx, rangeQueryCount(r) + nameCost(ctx.client, names));

    const match = reasonMatcher(input);
    const appts = (await appointmentsInRange(ctx, r, { site_id: input.site_id, practitioner_id: input.practitioner_id })).filter((a) =>
      match(a.reason),
    );
    const maps = await loadNames(ctx.client, names);

    const keyOf = (a: Appt): string => {
      switch (groupBy) {
        case "reason":
          return a.reason ?? "(no reason)";
        case "practitioner":
          return nameOf(maps, "practitioners", a.practitioner_id, "Practitioner");
        case "site":
          return a.site_id ? nameOf(maps, "sites", a.site_id, "Site") : "(no site)";
        case "outcome":
          return a.outcome;
        case "state":
          return a.state ?? "(no state)";
        case "weekday":
          return localWeekday(a.start_ms, ctx.tz);
        case "month":
          return localDate(a.start_ms, ctx.tz).slice(0, 7);
      }
    };

    const totals = emptyCounts();
    const groups = new Map<string, Counts>();
    for (const a of appts) {
      add(totals, a);
      const k = keyOf(a);
      if (!groups.has(k)) groups.set(k, emptyCounts());
      add(groups.get(k)!, a);
    }

    let ordered: [string, Counts][];
    if (groupBy === "weekday") ordered = WEEKDAYS.filter((d) => groups.has(d)).map((d) => [d, groups.get(d)!]);
    else if (groupBy === "month") ordered = [...groups].sort((a, b) => a[0].localeCompare(b[0]));
    else if (groupBy === "outcome") ordered = OUTCOMES.filter((o) => groups.has(o)).map((o) => [o, groups.get(o)!]);
    else ordered = topN([...groups], 40, merge);

    return finish(
      ctx,
      before,
      {
        range: { from: r.from, to: r.to, days: r.days, time_zone: ctx.tz, counted_on: "appointment start time" },
        filters: {
          reasons: describeMatch(input),
          site_id: input.site_id ?? null,
          practitioner_id: input.practitioner_id ?? null,
        },
        totals: { ...totals, ...rates(totals) },
        group_by: groupBy,
        groups: ordered.map(([key, c]) => ({ [groupBy]: key, ...c, ...rates(c) })),
        definitions: {
          attended: "state Arrived, In surgery or Completed",
          dna: "state Did not attend",
          not_recorded: "in the past but still Pending or Confirmed (never marked in the diary)",
          attendance_rate_pct: "attended / (attended + DNA)",
          dna_rate_pct: "DNA / appointments not cancelled",
        },
      },
      maps.notes,
    );
  });
}
