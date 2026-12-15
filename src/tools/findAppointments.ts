// find_appointments: a bounded list (max 50) for drill-down, minimal fields.
// Cost: 1 request per 100 appointments in the range (range at most 31 days,
// at most 5 pages), + up to 2 for names.

import type { ToolContext } from "../context.js";
import { describeMatch, normalise, OUTCOMES, reasonMatcher, type Outcome, type ReasonMatch } from "../data/appointments.js";
import { loadNames, nameCost, nameOf } from "../data/reference.js";
import { inRange, localDate, range } from "../dates.js";
import { finish, precheck } from "./common.js";
import { run, type ToolResult } from "./result.js";

export interface FindAppointmentsInput extends ReasonMatch {
  from: string;
  to: string;
  outcome?: Outcome;
  site_id?: string;
  practitioner_id?: string;
  patient_id?: string;
  limit?: number;
}

export const FIND_MAX_PAGES = 5;

export async function findAppointments(ctx: ToolContext, input: FindAppointmentsInput): Promise<ToolResult> {
  return run(async () => {
    const before = ctx.client.sentCount;
    const limit = Math.min(input.limit ?? 20, 50);
    const r = range(input.from, input.to, ctx.tz, { maxDays: 31 });
    precheck(ctx, 1 + nameCost(ctx.client, ["sites", "practitioners"]));

    const params: Record<string, string | boolean> = {
      after: new Date(r.startMs).toISOString(),
      before: new Date(r.endMs).toISOString(),
      cancelled: true,
    };
    if (input.site_id) params.site_id = input.site_id;
    if (input.practitioner_id) params.practitioner_id = input.practitioner_id;
    if (input.patient_id) params.patient_id = input.patient_id;
    const res = await ctx.client.list("appointments", params, { maxPages: FIND_MAX_PAGES });

    const match = reasonMatcher(input);
    const rows = normalise(res.rows, ctx.now())
      .filter((a) => inRange(a.start_time, r) && match(a.reason) && (!input.outcome || a.outcome === input.outcome))
      .sort((a, b) => a.start_ms - b.start_ms);
    const maps = await loadNames(ctx.client, ["sites", "practitioners"]);
    const time = new Intl.DateTimeFormat("en-GB", { timeZone: ctx.tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

    return finish(
      ctx,
      before,
      {
        range: { from: r.from, to: r.to, time_zone: ctx.tz },
        filters: {
          reasons: describeMatch(input),
          outcome: input.outcome ?? null,
          site_id: input.site_id ?? null,
          practitioner_id: input.practitioner_id ?? null,
          patient_id: input.patient_id ?? null,
        },
        matched: rows.length,
        returned: Math.min(limit, rows.length),
        truncated: rows.length > limit,
        appointments: rows.slice(0, limit).map((a) => ({
          appointment_id: a.id,
          date: localDate(a.start_ms, ctx.tz),
          time: time.format(new Date(a.start_ms)),
          duration_minutes: a.duration,
          reason: a.reason,
          state: a.state,
          outcome: a.outcome,
          practitioner: nameOf(maps, "practitioners", a.practitioner_id, "Practitioner"),
          site: a.site_id ? nameOf(maps, "sites", a.site_id, "Site") : null,
          patient_id: a.patient_id,
        })),
        outcomes: OUTCOMES,
      },
      maps.notes,
    );
  });
}
