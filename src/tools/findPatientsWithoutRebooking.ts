// find_patients_without_rebooking: patients who attended a consultation in
// the range and have had or booked nothing since (no later appointment that
// was attended, is upcoming, or is unrecorded). Returns patient ids only.
//
// Cost: 1 request per 100 appointments in the range, then 1 request per
// patient (up to 15), or a walk of the appointment book from `from` to
// `lookahead_days` ahead.

import type { ToolContext } from "../context.js";
import { appointmentsForPatients, appointmentsInRange, describeMatch, rangeQueryCount, reasonMatcher, type Appt, type ReasonMatch } from "../data/appointments.js";
import { loadNames, nameCost, nameOf } from "../data/reference.js";
import { addDays, localDate, range } from "../dates.js";
import { finish, PER_PATIENT_MAX, precheck } from "./common.js";
import { run, type ToolResult } from "./result.js";

export interface WithoutRebookingInput extends ReasonMatch {
  from: string;
  to: string;
  site_id?: string;
  lookahead_days?: number;
  limit?: number;
}

export async function findPatientsWithoutRebooking(ctx: ToolContext, input: WithoutRebookingInput): Promise<ToolResult> {
  return run(async () => {
    const before = ctx.client.sentCount;
    const match: ReasonMatch = input.reasons?.length || input.reason_contains ? input : { reason_contains: "consult" };
    const isConsult = reasonMatcher(match);
    const limit = Math.min(input.limit ?? 25, 50);
    const lookahead = input.lookahead_days ?? 180;
    const r = range(input.from, input.to, ctx.tz, { maxDays: 183 });
    precheck(ctx, rangeQueryCount(r) + nameCost(ctx.client, ["sites", "practitioners"]));

    const book = await appointmentsInRange(ctx, r, { site_id: input.site_id });
    // Each patient's LAST attended consultation in the range.
    const consult = new Map<string, Appt>();
    for (const a of book) {
      if (a.outcome !== "attended" || !isConsult(a.reason)) continue;
      const cur = consult.get(a.patient_id);
      if (!cur || a.start_ms > cur.start_ms) consult.set(a.patient_id, a);
    }
    const ids = [...consult.keys()];

    let later: Map<string, Appt[]>;
    let method: string;
    if (ids.length <= PER_PATIENT_MAX) {
      later = await appointmentsForPatients(ctx, ids);
      method = "each patient's own appointments (all dates)";
    } else {
      const end = addDays(localDate(ctx.now(), ctx.tz), lookahead);
      const span = range(r.from, end, ctx.tz, { maxDays: 800 });
      later = new Map(ids.map((id) => [id, []]));
      for (const a of await appointmentsInRange(ctx, span, { site_id: input.site_id })) later.get(a.patient_id)?.push(a);
      method = `the appointment book from ${r.from} to ${end}${input.site_id ? " at this site" : ""}`;
    }

    const maps = await loadNames(ctx.client, ["sites", "practitioners"]);
    const without: Appt[] = [];
    for (const id of ids) {
      const c = consult.get(id)!;
      const next = (later.get(id) ?? []).some(
        (a) => a.start_ms > c.start_ms && (a.outcome === "attended" || a.outcome === "upcoming" || a.outcome === "not_recorded"),
      );
      if (!next) without.push(c);
    }
    without.sort((a, b) => b.start_ms - a.start_ms);

    return finish(
      ctx,
      before,
      {
        range: { from: r.from, to: r.to, days: r.days, time_zone: ctx.tz },
        consultations: describeMatch(match),
        attended_consultation_patients: ids.length,
        without_later_appointment: without.length,
        returned: Math.min(limit, without.length),
        checked_using: method,
        patients: without.slice(0, limit).map((c) => ({
          patient_id: c.patient_id,
          consultation_date: localDate(c.start_ms, ctx.tz),
          reason: c.reason,
          practitioner: nameOf(maps, "practitioners", c.practitioner_id, "Practitioner"),
          site: c.site_id ? nameOf(maps, "sites", c.site_id, "Site") : null,
        })),
        privacy: "Patient ids only. Use get_patient for one patient's detail.",
      },
      [
        ...maps.notes,
        ...(ids.length > PER_PATIENT_MAX && input.site_id
          ? ["Only appointments at this site were checked, so a patient rebooked at another site still appears."]
          : []),
      ],
    );
  });
}
