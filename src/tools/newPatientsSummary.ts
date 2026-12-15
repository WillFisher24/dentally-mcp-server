// new_patients_summary: patient records created in a range, by site, month
// and acquisition source, plus how many have attended an appointment since.
// Aggregates only: no patient is listed.
//
// Cost: /patients?created_after has no created_before, so the walk runs from
// `from` to today: about 1 request per 100 patients created since `from`.
// Attendance adds 1 request per new patient (up to 15), or a walk of the
// appointment book from `from` to today.

import type { ToolContext } from "../context.js";
import { appointmentsForPatients, appointmentsInRange, type Appt } from "../data/appointments.js";
import { loadNames, nameCost, nameOf } from "../data/reference.js";
import { inRange, localDate, range } from "../dates.js";
import { finish, optional, PER_PATIENT_MAX, pct, precheck } from "./common.js";
import { run, type ToolResult } from "./result.js";

export interface NewPatientsInput {
  from: string;
  to: string;
  site_id?: string;
  include_attendance?: boolean;
}

export async function newPatientsSummary(ctx: ToolContext, input: NewPatientsInput): Promise<ToolResult> {
  return run(async () => {
    const before = ctx.client.sentCount;
    const notes: string[] = [];
    const r = range(input.from, input.to, ctx.tz, { maxDays: 366 });
    precheck(ctx, 1 + nameCost(ctx.client, ["sites"]));

    const params: Record<string, string> = { created_after: new Date(r.startMs).toISOString() };
    if (input.site_id) params.site_id = input.site_id;
    // The minimal allowlist is enough: aggregates never need names.
    const listed = await ctx.client.list("patients", params);
    const patients = listed.rows.filter((p) => inRange(p.created_at, r));

    const maps = await loadNames(ctx.client, ["sites"]);
    const sources = await optional("Acquisition source names", notes, () => loadNames(ctx.client, ["acquisition_sources"]));
    if (sources) {
      maps.maps.acquisition_sources = sources.maps.acquisition_sources;
      notes.push(...sources.notes);
    }

    const count = (key: (p: Record<string, unknown>) => string) => {
      const m = new Map<string, number>();
      for (const p of patients) m.set(key(p), (m.get(key(p)) ?? 0) + 1);
      return m;
    };
    const bySite = count((p) => (p.site_id ? nameOf(maps, "sites", p.site_id, "Site") : "(no site)"));
    const byMonth = count((p) => localDate(Date.parse(String(p.created_at)), ctx.tz).slice(0, 7));
    const bySource = count((p) =>
      p.acquisition_source_id == null ? "(not recorded)" : nameOf(maps, "acquisition_sources", p.acquisition_source_id, "Source"),
    );

    // Attendance since the record was created.
    let attendance: Record<string, unknown> | null = null;
    if (input.include_attendance !== false && patients.length > 0) {
      attendance = await optional("Attendance", notes, async () => {
        const ids = patients.map((p) => String(p.id));
        let byPatient: Map<string, Appt[]>;
        let method: string;
        if (ids.length <= PER_PATIENT_MAX) {
          byPatient = await appointmentsForPatients(ctx, ids);
          method = "each new patient's own appointments";
        } else {
          const today = localDate(ctx.now(), ctx.tz);
          const book = await appointmentsInRange(ctx, range(r.from, today, ctx.tz, { maxDays: 400 }), { site_id: input.site_id });
          byPatient = new Map(ids.map((id) => [id, []]));
          for (const a of book) byPatient.get(a.patient_id)?.push(a);
          method = `the appointment book from ${r.from} to today`;
        }
        let attended = 0;
        let upcomingOnly = 0;
        let none = 0;
        for (const id of ids) {
          const list = byPatient.get(id) ?? [];
          if (list.some((a) => a.outcome === "attended")) attended++;
          else if (list.some((a) => a.outcome === "upcoming")) upcomingOnly++;
          else none++;
        }
        return {
          attended_at_least_once: attended,
          attended_pct: pct(attended, ids.length),
          booked_not_yet_attended: upcomingOnly,
          no_attended_or_upcoming_appointment: none,
          checked_using: method,
        };
      });
    }

    const sorted = (m: Map<string, number>) => [...m].sort((a, b) => b[1] - a[1]);
    notes.push(
      "Counts patient records created in the range. Dentally's patient list may leave out archived patients (TODO(verify-live)).",
    );

    return finish(
      ctx,
      before,
      {
        range: { from: r.from, to: r.to, days: r.days, time_zone: ctx.tz, counted_on: "patient record created" },
        filters: { site_id: input.site_id ?? null },
        new_patients: patients.length,
        by_site: sorted(bySite).map(([site, n]) => ({ site, new_patients: n })),
        by_month: [...byMonth].sort((a, b) => a[0].localeCompare(b[0])).map(([month, n]) => ({ month, new_patients: n })),
        by_acquisition_source: sorted(bySource).map(([source, n]) => ({ source, new_patients: n })),
        attendance,
      },
      notes,
    );
  });
}
