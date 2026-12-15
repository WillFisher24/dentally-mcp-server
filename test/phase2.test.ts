// Phase 2 tools against the fake Dentally, on a small hand-made November
// 2026 dataset whose answers are worked out by hand in the comments.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { appointmentsSummary } from "../src/tools/appointmentsSummary.js";
import { cancellationsAndDnas } from "../src/tools/cancellationsAndDnas.js";
import { consultationFunnel } from "../src/tools/consultationFunnel.js";
import { findAppointments } from "../src/tools/findAppointments.js";
import { findPatientsWithoutRebooking } from "../src/tools/findPatientsWithoutRebooking.js";
import { getPatient } from "../src/tools/getPatient.js";
import { newPatientsSummary } from "../src/tools/newPatientsSummary.js";
import { revenueSummary } from "../src/tools/revenueSummary.js";
import { appt, invoice, makeCtx, patient, payment, type Dataset } from "./fakeDentally.js";

type R = { content: { type: string; text?: string }[]; isError?: boolean };
const text = (r: R) => r.content.map((c) => c.text ?? "").join("");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = (r: R): any => {
  assert.notEqual(r.isError, true, text(r));
  return JSON.parse(text(r));
};
const NOV = { from: "2026-11-01", to: "2026-11-30" };

// November 2026 (GMT, so local time = UTC). "Today" is 2026-12-14.
//   p1: FCA 11-02 attended, Implant Surgery 11-20 attended, paid 500 on 11-21
//   p2: FCA 11-03 attended, nothing after                    -> without rebooking
//   p3: FCA 11-04 DNA (60 min)
//   p4: FCA 11-05 cancelled the day before (late), reason c1
//   p5: Exam 11-06 attended; Exam 11-10 cancelled 9 days early, reason c2; Exam 11-30 still Pending (not recorded)
//   p6: FCA 11-09 attended; Exam 12-20 Confirmed (upcoming)
//   plus: a blocked slot (no patient), and p1's Exam on 10-31 (outside the range)
function november(): Dataset {
  return {
    patients: [
      patient(1),
      patient(2, { acquisition_source_id: 8 }),
      patient(3, { acquisition_source_id: null }),
      patient(4),
      patient(5),
      patient(6),
      patient(7, { created_at: "2026-10-15T10:00:00.000Z" }),
      patient(8, { created_at: "2026-12-02T10:00:00.000Z" }),
    ],
    appointments: [
      appt(1, "2026-10-31T15:00:00.000Z"),
      appt(1, "2026-11-02T09:00:00.000Z", { reason: "FCA" }),
      appt(1, "2026-11-20T09:00:00.000Z", { reason: "Implant Surgery", duration: 120 }),
      appt(2, "2026-11-03T10:00:00.000Z", { reason: "FCA" }),
      appt(3, "2026-11-04T10:00:00.000Z", { reason: "FCA", state: "Did not attend", duration: 60 }),
      appt(4, "2026-11-05T10:00:00.000Z", {
        reason: "FCA",
        state: "Cancelled",
        cancelled_at: "2026-11-04T12:00:00.000Z",
        appointment_cancellation_reason_id: "c1",
      }),
      appt(5, "2026-11-06T10:00:00.000Z"),
      appt(5, "2026-11-10T10:00:00.000Z", {
        state: "Cancelled",
        cancelled_at: "2026-11-01T12:00:00.000Z",
        appointment_cancellation_reason_id: "c2",
      }),
      appt(5, "2026-11-30T10:00:00.000Z", { state: "Pending" }),
      appt(6, "2026-11-09T10:00:00.000Z", { reason: "FCA" }),
      appt(6, "2026-12-20T10:00:00.000Z", { state: "Confirmed" }),
      appt(null, "2026-11-07T10:00:00.000Z", { reason: "Blocked", state: "Confirmed" }),
    ],
    invoices: [
      invoice(1, "2026-11-21", "500.0"),
      invoice(2, "2026-11-03", "50.5", { amount_outstanding: "50.5", paid: false }),
      invoice(9, "2026-10-31", "999.0"),
      invoice(9, "2026-12-01", "777.0"),
    ],
    payments: [
      payment(1, "2026-11-21", "500.0"),
      payment(1, "2026-11-25", "-100.0"),
      payment(1, "2026-11-22", "300.0", { deleted: true }),
      payment(9, "2026-10-31", "888.0"),
    ],
  };
}

// ---- appointments_summary ---------------------------------------------------

test("appointments_summary: by reason, outcomes and rates", async () => {
  const { ctx } = makeCtx(november());
  const out = json(await appointmentsSummary(ctx, { ...NOV }));
  assert.equal(out.totals.total, 9); // blocked slot and 10-31 excluded
  assert.equal(out.totals.attended, 5);
  assert.equal(out.totals.cancelled, 2);
  assert.equal(out.totals.dna, 1);
  assert.equal(out.totals.not_recorded, 1);
  const fca = out.groups.find((g: { reason: string }) => g.reason === "FCA");
  assert.deepEqual(
    { total: fca.total, attended: fca.attended, dna: fca.dna, cancelled: fca.cancelled },
    { total: 5, attended: 3, dna: 1, cancelled: 1 },
  );
  assert.equal(fca.attendance_rate_pct, 75); // 3 / (3 + 1)
  assert.equal(out.cost.requests_sent, 1);
});

test("appointments_summary: by practitioner uses names; by weekday is in week order", async () => {
  const { ctx } = makeCtx(november());
  const byPrac = json(await appointmentsSummary(ctx, { ...NOV, group_by: "practitioner" }));
  assert.equal(byPrac.groups[0].practitioner, "Alex Example");
  const byDay = json(await appointmentsSummary(ctx, { ...NOV, group_by: "weekday", reason_contains: "fca" }));
  assert.deepEqual(
    byDay.groups.map((g: { weekday: string }) => g.weekday),
    ["Monday", "Tuesday", "Wednesday", "Thursday"],
  );
  assert.equal(byDay.cost.requests_sent, 0, "same range: answered from cache");
});

test("appointments_summary: a year is split into <= 92-day windows on local (BST-aware) midnights", async () => {
  const { ctx, fake } = makeCtx(november());
  await appointmentsSummary(ctx, { from: "2026-01-01", to: "2026-12-31" });
  const firsts = fake.calls.filter((c) => c.path === "appointments" && c.params.get("page") === "1");
  assert.equal(firsts.length, 4);
  assert.equal(firsts[0]!.params.get("after"), "2026-01-01T00:00:00.000Z");
  assert.equal(firsts[1]!.params.get("after"), "2026-04-02T23:00:00.000Z"); // 3 April, BST
  assert.equal(firsts[3]!.params.get("before"), "2027-01-01T00:00:00.000Z");
  for (const c of firsts) assert.equal(c.params.get("cancelled"), "true");
});

test("appointments_summary: refuses the walk with the cost when the budget will not cover it", async () => {
  const many = Array.from({ length: 250 }, (_, i) => appt(1000 + i, `2026-11-${String((i % 28) + 1).padStart(2, "0")}T09:00:00.000Z`));
  const { ctx, fake } = makeCtx({ appointments: many }, { budgetPerHour: 2 });
  const r = await appointmentsSummary(ctx, { ...NOV });
  assert.equal(r.isError, true);
  assert.match(text(r), /needs about 2 more requests \(250 rows\)/);
  assert.equal(fake.count("appointments"), 1);
});

test("appointments_summary: page count estimated from meta.total when total_pages is missing", async () => {
  const many = Array.from({ length: 250 }, (_, i) => appt(1000 + i, `2026-11-${String((i % 28) + 1).padStart(2, "0")}T09:00:00.000Z`));
  const { ctx, fake } = makeCtx({ appointments: many, noTotalPages: ["appointments"] });
  const out = json(await appointmentsSummary(ctx, { ...NOV }));
  assert.equal(out.totals.total, 250);
  assert.equal(fake.count("appointments"), 3);
});

test("appointments_summary: bad input is a clean error, not a crash", async () => {
  const { ctx, fake } = makeCtx(november());
  assert.match(text(await appointmentsSummary(ctx, { from: "2026-11-31", to: "2026-12-01" })), /"from" must be a date/);
  assert.match(text(await appointmentsSummary(ctx, { from: "2026-12-01", to: "2026-11-01" })), /before/);
  assert.match(text(await appointmentsSummary(ctx, { from: "2025-01-01", to: "2026-12-01" })), /at most 366/);
  assert.equal(fake.calls.length, 0);
});

// ---- cancellations_and_dnas -------------------------------------------------

test("cancellations_and_dnas: late cancellations, lost chair time, cancellation reasons", async () => {
  const { ctx } = makeCtx(november());
  const out = json(await cancellationsAndDnas(ctx, { ...NOV }));
  assert.equal(out.totals.cancelled, 2);
  assert.equal(out.totals.late_cancelled, 1);
  assert.equal(out.totals.dna, 1);
  assert.equal(out.totals.lost_chair_hours_dna, 1);
  assert.equal(out.totals.lost_chair_hours_cancelled, 1);
  assert.deepEqual(out.by_cancellation_reason, [
    { cancellation_reason: "Patient unwell", cancelled: 1, of_which_late: 1 },
    { cancellation_reason: "Cost", cancelled: 1, of_which_late: 0 },
  ]);
  assert.equal(out.by_weekday.find((d: { weekday: string }) => d.weekday === "Wednesday").dna, 1);
});

test("cancellations_and_dnas: shares the appointment cache with appointments_summary", async () => {
  const { ctx, fake } = makeCtx(november());
  await appointmentsSummary(ctx, { ...NOV });
  await cancellationsAndDnas(ctx, { ...NOV });
  assert.equal(fake.count("appointments"), 1);
});

test("cancellations_and_dnas: cancellation reasons not on the token: ids shown, note added", async () => {
  const { ctx } = makeCtx({ ...november(), forbidden: ["appointment_cancellation_reasons"] });
  const out = json(await cancellationsAndDnas(ctx, { ...NOV }));
  assert.equal(out.by_cancellation_reason[0].cancellation_reason, "Cancellation reason c1");
  assert.ok(out.notes.some((n: string) => /not available on this token/.test(n)));
});

// ---- new_patients_summary ---------------------------------------------------

test("new_patients_summary: created in range, by source, attendance checked per patient", async () => {
  const { ctx, fake } = makeCtx(november());
  const out = json(await newPatientsSummary(ctx, { ...NOV }));
  assert.equal(out.new_patients, 6); // p7 created in October, p8 in December
  assert.deepEqual(out.by_acquisition_source, [
    { source: "Google Ads", new_patients: 4 },
    { source: "Referral", new_patients: 1 },
    { source: "(not recorded)", new_patients: 1 },
  ]);
  assert.deepEqual(out.by_site, [{ site: "Riverside", new_patients: 6 }]);
  assert.equal(out.attendance.attended_at_least_once, 4); // p1 p2 p5 p6
  assert.equal(out.attendance.no_attended_or_upcoming_appointment, 2); // p3 DNA, p4 cancelled
  assert.equal(fake.calls.filter((c) => c.path === "patients")[0]!.params.get("created_after"), "2026-11-01T00:00:00.000Z");
  assert.doesNotMatch(text(await newPatientsSummary(ctx, { ...NOV })), /REDACTED|"alex"/);
});

test("new_patients_summary: include_attendance=false skips the appointment reads", async () => {
  const { ctx, fake } = makeCtx(november());
  const out = json(await newPatientsSummary(ctx, { ...NOV, include_attendance: false }));
  assert.equal(out.attendance, null);
  assert.equal(fake.count("appointments"), 0);
});

// ---- consultation_funnel ------------------------------------------------------

test("consultation_funnel: booked -> attended -> treatment -> paid (per-patient path)", async () => {
  const { ctx, fake } = makeCtx(november());
  const out = json(await consultationFunnel(ctx, { ...NOV, reason_contains: "FCA" }));
  assert.deepEqual(
    {
      booked: out.funnel.booked,
      attended: out.funnel.attended,
      cancelled: out.funnel.cancelled,
      dna: out.funnel.dna,
      treated: out.funnel.went_on_to_treatment,
      paid: out.funnel.paid,
    },
    { booked: 5, attended: 3, cancelled: 1, dna: 1, treated: 1, paid: 1 },
  );
  // 1 range page + 3 patients' appointments + 3 patients' payments + sites
  assert.equal(fake.calls.filter((c) => c.path === "payments" && c.params.get("patient_id")).length, 3);
  assert.ok(out.notes.some((n: string) => /still filling in/.test(n)));
});

test("consultation_funnel: walk path (more than 15 patients) agrees with the per-patient rule", async () => {
  const data = november();
  for (let i = 0; i < 18; i++) {
    const id = 100 + i;
    data.appointments!.push(appt(id, "2026-11-12T09:00:00.000Z", { reason: "FCA" }));
    if (i % 2 === 0) {
      data.appointments!.push(appt(id, "2026-12-03T09:00:00.000Z", { reason: "Crown" }));
      data.payments!.push(payment(id, "2026-12-04", "100.0"));
    }
  }
  const { ctx, fake } = makeCtx(data);
  const out = json(await consultationFunnel(ctx, { ...NOV, reason_contains: "FCA" }));
  assert.equal(out.funnel.attended, 21);
  assert.equal(out.funnel.went_on_to_treatment, 10); // p1 + 9
  assert.equal(out.funnel.paid, 10);
  assert.equal(fake.calls.filter((c) => c.params.get("patient_id")).length, 0, "no per-patient queries");
  const payQuery = fake.calls.find((c) => c.path === "payments")!;
  assert.equal(payQuery.params.get("dated_after"), "2026-10-31"); // padded a day
});

test("consultation_funnel: default matches reasons containing 'consult'", async () => {
  const { ctx } = makeCtx(november());
  const out = json(await consultationFunnel(ctx, { ...NOV }));
  assert.equal(out.consultations, 'reason contains "consult"');
  assert.equal(out.funnel.booked, 0);
});

test("consultation_funnel: payments not on the token, the rest still answers", async () => {
  const { ctx } = makeCtx({ ...november(), forbidden: ["payments"] });
  const out = json(await consultationFunnel(ctx, { ...NOV, reason_contains: "FCA" }));
  assert.equal(out.funnel.paid, null);
  assert.equal(out.funnel.went_on_to_treatment, 1);
  assert.ok(out.notes.some((n: string) => /Paid left out/.test(n)));
});

// ---- revenue_summary ----------------------------------------------------------

test("revenue_summary: invoiced and collected net, padding days and deleted payments excluded", async () => {
  const { ctx, fake } = makeCtx(november());
  const out = json(await revenueSummary(ctx, { ...NOV }));
  assert.equal(out.currency, "GBP");
  assert.equal(out.totals.invoiced, 550.5);
  assert.equal(out.totals.outstanding_now, 50.5);
  assert.equal(out.totals.invoices, 2);
  assert.equal(out.totals.collected_net, 400);
  assert.equal(out.totals.refunds, 100);
  assert.equal(out.totals.payments, 2);
  assert.deepEqual(out.by_month.map((m: { month: string }) => m.month), ["2026-11"]);
  const inv = fake.calls.find((c) => c.path === "invoices")!;
  assert.equal(inv.params.get("dated_on_after"), "2026-10-31");
  assert.equal(inv.params.get("dated_on_before"), "2026-12-01");
  assert.doesNotMatch(text(await revenueSummary(ctx, { ...NOV })), /REDACTED/);
});

test("revenue_summary: no financial scope gives notes, not a crash", async () => {
  const { ctx } = makeCtx({ ...november(), forbidden: ["invoices", "payments"] });
  const out = json(await revenueSummary(ctx, { ...NOV }));
  assert.deepEqual(out.totals, {});
  assert.equal(out.notes.filter((n: string) => /not available on this token/.test(n)).length, 2);
});

// ---- find_patients_without_rebooking --------------------------------------------

test("find_patients_without_rebooking: only p2 has nothing after their consultation", async () => {
  const { ctx } = makeCtx(november());
  const out = json(await findPatientsWithoutRebooking(ctx, { ...NOV, reason_contains: "FCA" }));
  assert.equal(out.attended_consultation_patients, 3);
  assert.deepEqual(out.patients, [
    { patient_id: "2", consultation_date: "2026-11-03", reason: "FCA", practitioner: "Alex Example", site: "Riverside" },
  ]);
});

test("find_patients_without_rebooking: walk path for many patients", async () => {
  const data = november();
  for (let i = 0; i < 18; i++) {
    data.appointments!.push(appt(100 + i, "2026-11-12T09:00:00.000Z", { reason: "FCA" }));
    if (i % 2 === 0) data.appointments!.push(appt(100 + i, "2027-01-10T09:00:00.000Z", { state: "Confirmed" }));
  }
  const { ctx } = makeCtx(data);
  const out = json(await findPatientsWithoutRebooking(ctx, { ...NOV, reason_contains: "FCA", limit: 5 }));
  assert.equal(out.attended_consultation_patients, 21);
  assert.equal(out.without_later_appointment, 10); // p2 + 9 odd ones
  assert.equal(out.patients.length, 5);
  assert.match(out.checked_using, /appointment book/);
});

// ---- find_appointments ------------------------------------------------------------

test("find_appointments: outcome filter, limit and truncation, minimal fields", async () => {
  const { ctx } = makeCtx(november());
  const r = await findAppointments(ctx, { ...NOV, outcome: "cancelled", limit: 1 });
  const out = json(r);
  assert.equal(out.matched, 2);
  assert.equal(out.returned, 1);
  assert.equal(out.truncated, true);
  assert.deepEqual(Object.keys(out.appointments[0]).sort(), [
    "appointment_id",
    "date",
    "duration_minutes",
    "outcome",
    "patient_id",
    "practitioner",
    "reason",
    "site",
    "state",
    "time",
  ]);
  assert.doesNotMatch(text(r), /REDACTED/);
});

test("find_appointments: range is capped at 31 days", async () => {
  const { ctx } = makeCtx(november());
  assert.match(text(await findAppointments(ctx, { from: "2026-10-01", to: "2026-11-30" })), /at most 31/);
});

// ---- get_patient ----------------------------------------------------------------------

test("get_patient: default shows initial and age band only", async () => {
  const { ctx } = makeCtx(november());
  const r = await getPatient(ctx, { patient_id: "1" });
  const out = json(r);
  assert.equal(out.patient.initial, "A.");
  assert.equal(out.patient.age_band, "40-49");
  assert.equal(out.patient.site, "Riverside");
  assert.equal(out.appointments.total, 3);
  assert.equal(out.appointments.attended, 3);
  assert.doesNotMatch(text(r), /REDACTED|"alex"|1980-06-01/); // "Alex Example" is the practitioner
});

test("get_patient: detail mode adds names and contact details, never clinical fields", async () => {
  const { ctx } = makeCtx(november(), { allowPatientDetail: true });
  const r = await getPatient(ctx, { patient_id: "1", include_payments: true });
  const out = json(r);
  assert.equal(out.patient.first_name, "alex");
  assert.equal(out.patient.last_name, "REDACTED-LAST");
  assert.equal(out.patient.email_address, "REDACTED-EMAIL");
  assert.equal(out.patient.date_of_birth, "1980-06-01");
  assert.doesNotMatch(text(r), /REDACTED-(POSTCODE|MEDICAL|CLINICAL|TREATMENT)/);
  assert.equal(out.payments.total_paid_net, 400); // 500 - 100; deleted 300 excluded
});

test("get_patient: unknown id is a clean 404; a malformed id never reaches Dentally", async () => {
  const { ctx, fake } = makeCtx(november());
  assert.match(text(await getPatient(ctx, { patient_id: "999" })), /404/);
  const before = fake.calls.length;
  assert.match(text(await getPatient(ctx, { patient_id: "../appointments" })), /patient_id must be/);
  assert.equal(fake.calls.length, before);
});

// ---- over MCP ----------------------------------------------------------------------------

test("over MCP: tools take validated input and return the same answers", async () => {
  const { server } = makeCtx(november());
  const s = server();
  const [a, b] = InMemoryTransport.createLinkedPair();
  await s.connect(a);
  const mcp = new Client({ name: "test", version: "0" });
  await mcp.connect(b);

  const ok = await mcp.callTool({ name: "appointments_summary", arguments: { ...NOV, group_by: "outcome" } });
  assert.equal(json(ok as R).totals.total, 9);

  const bad = await mcp.callTool({ name: "appointments_summary", arguments: { from: "1 Nov", to: "2026-11-30" } });
  assert.equal((bad as R).isError, true);

  await mcp.close();
  await s.close();
});
