// consultation_funnel: for consultations (by reason) in a range:
// booked -> attended -> went on to treatment -> paid, counted in patients.
//
// "Went on to treatment" is a proxy: an attended appointment with a
// different (non-consultation) reason within follow_up_days of the attended
// consultation. Dentally has no "plan accepted" state, and treatment plans
// are often not readable on practice tokens.
//
// Cost: 1 request per 100 appointments in the range, then for up to 15
// attended patients 2 requests each (their appointments and payments),
// otherwise a walk of the appointment book and payments over the
// follow-up period.

import type { ToolContext } from "../context.js";
import { appointmentsForPatients, appointmentsInRange, describeMatch, rangeQueryCount, reasonMatcher, type Appt, type ReasonMatch } from "../data/appointments.js";
import { paymentsForPatients, paymentsInRange } from "../data/payments.js";
import { loadNames, nameCost, nameOf } from "../data/reference.js";
import { addDays, localDate, range } from "../dates.js";
import { finish, optional, PER_PATIENT_MAX, pct, precheck, toCents } from "./common.js";
import { run, type ToolResult } from "./result.js";

export interface FunnelInput extends ReasonMatch {
  from: string;
  to: string;
  site_id?: string;
  follow_up_days?: number;
}

interface PatientFunnel {
  site: string;
  reason: string;
  outcome: "attended" | "cancelled" | "dna" | "upcoming" | "not_recorded";
  attendedAt: number | null;
  treated: boolean | null;
  paid: boolean | null;
}

const DAY_MS = 86_400_000;

export async function consultationFunnel(ctx: ToolContext, input: FunnelInput): Promise<ToolResult> {
  return run(async () => {
    const before = ctx.client.sentCount;
    const notes: string[] = [];
    const match: ReasonMatch = input.reasons?.length || input.reason_contains ? input : { reason_contains: "consult" };
    const isConsult = reasonMatcher(match);
    const followUp = input.follow_up_days ?? 90;
    const r = range(input.from, input.to, ctx.tz, { maxDays: 183 });
    precheck(ctx, rangeQueryCount(r) + nameCost(ctx.client, ["sites"]));

    const book = await appointmentsInRange(ctx, r, { site_id: input.site_id });
    const maps = await loadNames(ctx.client, ["sites"]);

    // One row per patient: attended if any matching consultation in range was attended.
    const funnel = new Map<string, PatientFunnel>();
    for (const a of book.filter((x) => isConsult(x.reason))) {
      const cur = funnel.get(a.patient_id);
      const site = a.site_id ? nameOf(maps, "sites", a.site_id, "Site") : "(no site)";
      if (!cur) {
        funnel.set(a.patient_id, {
          site,
          reason: a.reason ?? "(no reason)",
          outcome: a.outcome,
          attendedAt: a.outcome === "attended" ? a.start_ms : null,
          treated: null,
          paid: null,
        });
      } else if (a.outcome === "attended" && cur.attendedAt === null) {
        Object.assign(cur, { site, reason: a.reason ?? cur.reason, outcome: "attended", attendedAt: a.start_ms });
      }
    }
    const attendedIds = [...funnel].filter(([, f]) => f.attendedAt !== null).map(([id]) => id);

    const today = localDate(ctx.now(), ctx.tz);
    const followEnd = addDays(r.to, followUp) < today ? addDays(r.to, followUp) : today;

    // Later appointments of attended patients.
    let laterByPatient: Map<string, Appt[]> | null = null;
    let paymentsByPatient: Map<string, Record<string, unknown>[]> | null = null;
    if (attendedIds.length > 0) {
      const perPatient = attendedIds.length <= PER_PATIENT_MAX;
      laterByPatient = await optional("Went on to treatment", notes, async () => {
        if (perPatient) return appointmentsForPatients(ctx, attendedIds);
        const m = new Map<string, Appt[]>(attendedIds.map((id) => [id, []]));
        for (const a of book) m.get(a.patient_id)?.push(a);
        if (followEnd > r.to) {
          const after = await appointmentsInRange(ctx, range(addDays(r.to, 1), followEnd, ctx.tz, { maxDays: 400 }), { site_id: input.site_id });
          for (const a of after) m.get(a.patient_id)?.push(a);
        }
        return m;
      });
      paymentsByPatient = await optional("Paid", notes, async () => {
        if (perPatient) return paymentsForPatients(ctx, attendedIds);
        const m = new Map<string, Record<string, unknown>[]>(attendedIds.map((id) => [id, []]));
        for (const p of await paymentsInRange(ctx, { from: r.from, to: followEnd }, input.site_id)) m.get(String(p.patient_id))?.push(p);
        return m;
      });
    }

    for (const id of attendedIds) {
      const f = funnel.get(id)!;
      const start = f.attendedAt!;
      const end = start + followUp * DAY_MS;
      if (laterByPatient) {
        f.treated = (laterByPatient.get(id) ?? []).some(
          (a) => a.outcome === "attended" && !isConsult(a.reason) && a.start_ms > start && a.start_ms <= end,
        );
      }
      if (paymentsByPatient) {
        const fromDay = localDate(start, ctx.tz);
        const toDay = localDate(end, ctx.tz);
        f.paid = (paymentsByPatient.get(id) ?? []).some((p) => {
          const d = typeof p.dated_on === "string" ? p.dated_on.slice(0, 10) : "";
          return d >= fromDay && d <= toDay && (toCents(p.amount) ?? 0) > 0;
        });
      }
    }

    const stages = (rows: PatientFunnel[]) => {
      const booked = rows.length;
      const attended = rows.filter((f) => f.attendedAt !== null).length;
      const treated = laterByPatient ? rows.filter((f) => f.treated).length : null;
      const paid = paymentsByPatient ? rows.filter((f) => f.paid).length : null;
      return {
        booked,
        attended,
        cancelled: rows.filter((f) => f.outcome === "cancelled").length,
        dna: rows.filter((f) => f.outcome === "dna").length,
        still_upcoming: rows.filter((f) => f.outcome === "upcoming").length,
        went_on_to_treatment: treated,
        paid,
        attended_pct_of_booked: pct(attended, booked),
        treatment_pct_of_attended: treated === null ? null : pct(treated, attended),
        paid_pct_of_attended: paid === null ? null : pct(paid, attended),
      };
    };
    const groupBy = (key: (f: PatientFunnel) => string) => {
      const m = new Map<string, PatientFunnel[]>();
      for (const f of funnel.values()) m.set(key(f), [...(m.get(key(f)) ?? []), f]);
      return [...m].sort((a, b) => b[1].length - a[1].length);
    };

    if (addDays(r.to, followUp) > today) {
      notes.push(
        `Consultations after ${addDays(today, -followUp)} have had less than ${followUp} days to convert, so the later stages are still filling in.`,
      );
    }

    return finish(
      ctx,
      before,
      {
        range: { from: r.from, to: r.to, days: r.days, time_zone: ctx.tz, counted_on: "consultation start time" },
        consultations: describeMatch(match),
        follow_up_days: followUp,
        unit: "patients (a patient with several matching consultations counts once)",
        funnel: stages([...funnel.values()]),
        by_site: groupBy((f) => f.site).map(([site, rows]) => ({ site, ...stages(rows) })),
        by_reason: groupBy((f) => f.reason).map(([reason, rows]) => ({ reason, ...stages(rows) })),
        definitions: {
          went_on_to_treatment: `an attended appointment with a non-consultation reason within ${followUp} days after the attended consultation (a proxy; Dentally has no "plan accepted" state)`,
          paid: `a payment above zero dated within ${followUp} days of the attended consultation`,
        },
      },
      [...maps.notes, ...notes],
    );
  });
}
