// get_patient: one patient. By default: id, first-name initial, age band,
// site, and appointment history. Names, date of birth and contact details
// only when DENTALLY_ALLOW_PATIENT_DETAIL=1.
// Cost: 1 request, +1 for appointments, +1 for payments (if asked), + up to 2 for names.

import type { ToolContext } from "../context.js";
import { appointmentsForPatients, OUTCOMES } from "../data/appointments.js";
import { paymentsForPatients } from "../data/payments.js";
import { loadNames, nameCost, nameOf, type NameKind } from "../data/reference.js";
import { localDate } from "../dates.js";
import { BadInput } from "../errors.js";
import { patientEndpoint, patientView } from "../privacy.js";
import { finish, fromCents, optional, precheck, toCents } from "./common.js";
import { run, type ToolResult } from "./result.js";

export interface GetPatientInput {
  patient_id: string;
  include_appointments?: boolean;
  include_payments?: boolean;
}

export async function getPatient(ctx: ToolContext, input: GetPatientInput): Promise<ToolResult> {
  return run(async () => {
    const before = ctx.client.sentCount;
    const notes: string[] = [];
    const id = String(input.patient_id ?? "").trim();
    if (!/^[A-Za-z0-9-]{1,64}$/.test(id)) throw new BadInput("patient_id must be a Dentally patient id (letters, digits and dashes).");
    const withAppts = input.include_appointments !== false;
    const endpoint = patientEndpoint(ctx.allowPatientDetail);
    const nameKinds: NameKind[] = withAppts ? ["sites", "practitioners"] : ["sites"];
    precheck(
      ctx,
      (ctx.client.isCachedOne(endpoint, id) ? 0 : 1) + (withAppts ? 1 : 0) + (input.include_payments ? 1 : 0) + nameCost(ctx.client, nameKinds),
    );

    const today = localDate(ctx.now(), ctx.tz);
    const { row } = await ctx.client.getOne(endpoint, id);
    const maps = await loadNames(ctx.client, nameKinds);
    const patient = patientView(row, ctx.allowPatientDetail, today);
    patient.site = row.site_id ? nameOf(maps, "sites", row.site_id, "Site") : null;

    let appointments: Record<string, unknown> | null = null;
    if (withAppts) {
      appointments = await optional("Appointments", notes, async () => {
        const list = (await appointmentsForPatients(ctx, [id])).get(id) ?? [];
        const counts = Object.fromEntries(OUTCOMES.map((o) => [o, list.filter((a) => a.outcome === o).length]));
        const next = list.find((a) => a.outcome === "upcoming");
        const recent = [...list].reverse().slice(0, 50);
        return {
          total: list.length,
          ...counts,
          first_appointment: list[0] ? localDate(list[0].start_ms, ctx.tz) : null,
          next_appointment: next ? { date: localDate(next.start_ms, ctx.tz), reason: next.reason } : null,
          history_most_recent_first: recent.map((a) => ({
            date: localDate(a.start_ms, ctx.tz),
            reason: a.reason,
            outcome: a.outcome,
            practitioner: nameOf(maps, "practitioners", a.practitioner_id, "Practitioner"),
            site: a.site_id ? nameOf(maps, "sites", a.site_id, "Site") : null,
          })),
        };
      });
    }

    let payments: Record<string, unknown> | null = null;
    if (input.include_payments) {
      payments = await optional("Payments", notes, async () => {
        const list = (await paymentsForPatients(ctx, [id])).get(id) ?? [];
        const total = list.reduce((s, p) => s + (toCents(p.amount) ?? 0), 0);
        const dates = list.map((p) => String(p.dated_on ?? "")).filter(Boolean).sort();
        return {
          payments: list.length,
          total_paid_net: fromCents(total),
          currency: ctx.currency,
          first_payment: dates[0] ?? null,
          last_payment: dates[dates.length - 1] ?? null,
        };
      });
    }

    return finish(
      ctx,
      before,
      {
        patient,
        appointments,
        payments,
        privacy: ctx.allowPatientDetail
          ? "DENTALLY_ALLOW_PATIENT_DETAIL is on: names, date of birth and contact details are included."
          : "Initial and age band only. Names, date of birth and contact details need DENTALLY_ALLOW_PATIENT_DETAIL=1.",
      },
      [...maps.notes, ...notes],
    );
  });
}
