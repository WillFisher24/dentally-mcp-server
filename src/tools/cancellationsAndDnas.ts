// cancellations_and_dnas: rates by reason, practitioner, weekday and
// cancellation reason, plus lost chair time.
// Cost: about 1 request per 100 appointments (+ up to 2 for names).

import type { ToolContext } from "../context.js";
import { appointmentsInRange, describeMatch, rangeQueryCount, reasonMatcher, type Appt, type ReasonMatch } from "../data/appointments.js";
import { loadNames, nameCost, nameOf, type NameKind } from "../data/reference.js";
import { localWeekday, range, WEEKDAYS } from "../dates.js";
import { finish, pct, precheck, topN } from "./common.js";
import { run, type ToolResult } from "./result.js";

export interface CancellationsInput extends ReasonMatch {
  from: string;
  to: string;
  site_id?: string;
  practitioner_id?: string;
}

/** A cancellation this close to the start time counts as late. */
export const LATE_CANCEL_HOURS = 48;

interface Row {
  total: number;
  cancelled: number;
  late_cancelled: number;
  dna: number;
  lost_minutes_dna: number;
  lost_minutes_cancelled: number;
}

const empty = (): Row => ({ total: 0, cancelled: 0, late_cancelled: 0, dna: 0, lost_minutes_dna: 0, lost_minutes_cancelled: 0 });
const merge = (a: Row, b: Row): Row => ({
  total: a.total + b.total,
  cancelled: a.cancelled + b.cancelled,
  late_cancelled: a.late_cancelled + b.late_cancelled,
  dna: a.dna + b.dna,
  lost_minutes_dna: a.lost_minutes_dna + b.lost_minutes_dna,
  lost_minutes_cancelled: a.lost_minutes_cancelled + b.lost_minutes_cancelled,
});

export function isLate(a: Appt): boolean {
  if (a.outcome !== "cancelled" || !a.cancelled_at) return false;
  const c = Date.parse(a.cancelled_at);
  return Number.isFinite(c) && a.start_ms - c < LATE_CANCEL_HOURS * 3600_000;
}

function add(r: Row, a: Appt) {
  r.total++;
  if (a.outcome === "cancelled") {
    r.cancelled++;
    r.lost_minutes_cancelled += a.duration ?? 0;
    if (isLate(a)) r.late_cancelled++;
  }
  if (a.outcome === "dna") {
    r.dna++;
    r.lost_minutes_dna += a.duration ?? 0;
  }
}

const view = (r: Row) => ({
  ...r,
  cancellation_rate_pct: pct(r.cancelled, r.total),
  late_cancellation_rate_pct: pct(r.late_cancelled, r.total),
  dna_rate_pct: pct(r.dna, r.total - r.cancelled),
});

export async function cancellationsAndDnas(ctx: ToolContext, input: CancellationsInput): Promise<ToolResult> {
  return run(async () => {
    const before = ctx.client.sentCount;
    const r = range(input.from, input.to, ctx.tz, { maxDays: 366 });
    const names: NameKind[] = ["practitioners", "cancellation_reasons"];
    precheck(ctx, rangeQueryCount(r) + nameCost(ctx.client, names));

    const match = reasonMatcher(input);
    const appts = (await appointmentsInRange(ctx, r, { site_id: input.site_id, practitioner_id: input.practitioner_id })).filter((a) =>
      match(a.reason),
    );
    const maps = await loadNames(ctx.client, names);

    const totals = empty();
    const byReason = new Map<string, Row>();
    const byPractitioner = new Map<string, Row>();
    const byWeekday = new Map<string, Row>();
    const byCancelReason = new Map<string, { total: number; late: number }>();
    const bump = (m: Map<string, Row>, k: string, a: Appt) => {
      if (!m.has(k)) m.set(k, empty());
      add(m.get(k)!, a);
    };

    for (const a of appts) {
      add(totals, a);
      bump(byReason, a.reason ?? "(no reason)", a);
      bump(byPractitioner, nameOf(maps, "practitioners", a.practitioner_id, "Practitioner"), a);
      bump(byWeekday, localWeekday(a.start_ms, ctx.tz), a);
      if (a.outcome === "cancelled") {
        const k = a.cancellation_reason_id ? nameOf(maps, "cancellation_reasons", a.cancellation_reason_id, "Cancellation reason") : "(none given)";
        const c = byCancelReason.get(k) ?? { total: 0, late: 0 };
        c.total++;
        if (isLate(a)) c.late++;
        byCancelReason.set(k, c);
      }
    }

    // Only groups with something to say about cancellations or DNAs, biggest first.
    const ranked = (m: Map<string, Row>, label: string, n: number) =>
      topN([...m].filter(([, v]) => v.cancelled + v.dna > 0), n, merge).map(([k, v]) => ({ [label]: k, ...view(v) }));

    return finish(
      ctx,
      before,
      {
        range: { from: r.from, to: r.to, days: r.days, time_zone: ctx.tz, counted_on: "appointment start time" },
        filters: { reasons: describeMatch(input), site_id: input.site_id ?? null, practitioner_id: input.practitioner_id ?? null },
        totals: {
          ...view(totals),
          lost_chair_hours_dna: Math.round((totals.lost_minutes_dna / 60) * 10) / 10,
          lost_chair_hours_cancelled: Math.round((totals.lost_minutes_cancelled / 60) * 10) / 10,
        },
        by_reason: ranked(byReason, "reason", 25),
        by_practitioner: ranked(byPractitioner, "practitioner", 25),
        by_weekday: WEEKDAYS.filter((d) => byWeekday.has(d)).map((d) => ({ weekday: d, ...view(byWeekday.get(d)!) })),
        by_cancellation_reason: [...byCancelReason]
          .sort((a, b) => b[1].total - a[1].total)
          .map(([k, v]) => ({ cancellation_reason: k, cancelled: v.total, of_which_late: v.late })),
        definitions: {
          late_cancellation: `cancelled less than ${LATE_CANCEL_HOURS} hours before the start time`,
          dna_rate_pct: "DNA / appointments not cancelled",
          lost_chair_hours_cancelled:
            "booked time of cancelled appointments; an upper bound, since some cancelled slots are rebooked",
        },
      },
      maps.notes,
    );
  });
}
