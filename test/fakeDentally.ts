// A fake Dentally v1 for tests: holds hand-made datasets and answers GETs
// with the filters and paging the real API documents, so tools are tested
// end to end (budget, cache, windows, paging, allowlists) without a network.
// Every value that would be personal data is a REDACTED-* placeholder.

import { DentallyClient } from "../src/client.js";
import { createServer } from "../src/server.js";
import type { ToolContext } from "../src/context.js";
import { fixture } from "./helpers.js";

type Row = Record<string, unknown>;

export interface Dataset {
  appointments?: Row[];
  patients?: Row[];
  invoices?: Row[];
  payments?: Row[];
  /** Endpoints that answer 403 (scope missing). */
  forbidden?: string[];
  /** Omit meta.total_pages on these listings (payments always omits it). */
  noTotalPages?: string[];
}

export interface Call {
  path: string;
  params: URLSearchParams;
}

const PATIENT_FIELDS_THAT_MUST_NOT_LEAK = {
  last_name: "REDACTED-LAST",
  email_address: "REDACTED-EMAIL",
  mobile_phone: "REDACTED-PHONE",
  postcode: "REDACTED-POSTCODE",
  medical_alert_text: "REDACTED-MEDICAL",
};

/** A patient row with the sensitive fields Dentally would also send. */
export function patient(id: number, over: Row = {}): Row {
  return {
    id,
    site_id: "b1a1",
    active: true,
    first_name: "alex",
    date_of_birth: "1980-06-01",
    created_at: "2026-11-03T10:00:00.000Z",
    acquisition_source_id: 7,
    title: "Mx",
    preferred_name: null,
    ...PATIENT_FIELDS_THAT_MUST_NOT_LEAK,
    ...over,
  };
}

let apptSeq = 1;
/** An appointment row. `start` is ISO; state defaults to Completed. */
export function appt(patientId: number | null, start: string, over: Row = {}): Row {
  const state = (over.state as string) ?? "Completed";
  return {
    id: apptSeq++,
    patient_id: patientId,
    practitioner_id: 101,
    practitioner_site_id: "b1a1",
    reason: "Exam",
    state,
    start_time: start,
    finish_time: start,
    duration: 30,
    cancelled_at: state === "Cancelled" ? start : null,
    did_not_attend_at: state === "Did not attend" ? start : null,
    appointment_cancellation_reason_id: null,
    notes: "REDACTED-CLINICAL-NOTE",
    treatment_description: "REDACTED-TREATMENT",
    patient_name: "REDACTED-NAME",
    created_at: "2026-10-01T09:00:00.000Z",
    updated_at: "2026-10-01T09:00:00.000Z",
    ...over,
  };
}

let paySeq = 1;
export function payment(patientId: number, datedOn: string, amount: string, over: Row = {}): Row {
  return {
    id: paySeq++,
    patient_id: patientId,
    site_id: "b1a1",
    amount,
    dated_on: datedOn,
    deleted: false,
    reference: "REDACTED-FREE-TEXT",
    transaction_number: "REDACTED-CARD-REF",
    explanations: [],
    ...over,
  };
}

let invSeq = 1;
export function invoice(patientId: number, datedOn: string, amount: string, over: Row = {}): Row {
  return {
    id: invSeq++,
    patient_id: patientId,
    site_id: "b1a1",
    amount,
    amount_outstanding: "0.0",
    nhs_amount: "0.0",
    dated_on: datedOn,
    paid: true,
    reference: "REDACTED-FREE-TEXT",
    footnote: "REDACTED-FREE-TEXT",
    ...over,
  };
}

const t = (v: unknown) => Date.parse(String(v));

function filterAppointments(rows: Row[], q: URLSearchParams): Row[] {
  return rows.filter((a) => {
    if (q.get("cancelled") !== "true" && (a.state === "Cancelled" || a.state === "Did not attend")) return false;
    if (q.get("after") && t(a.start_time) < t(q.get("after"))) return false;
    if (q.get("before") && t(a.start_time) >= t(q.get("before"))) return false;
    if (q.get("patient_id") && String(a.patient_id) !== q.get("patient_id")) return false;
    if (q.get("practitioner_id") && String(a.practitioner_id) !== q.get("practitioner_id")) return false;
    if (q.get("site_id") && String(a.practitioner_site_id) !== q.get("site_id")) return false;
    return true;
  });
}

/** Inclusive date filters, the way the docs read ("after a date"); tools pad anyway. */
function filterDated(rows: Row[], q: URLSearchParams, afterKey: string, beforeKey: string): Row[] {
  return rows.filter((r) => {
    const d = String(r.dated_on);
    if (q.get(afterKey) && d < q.get(afterKey)!) return false;
    if (q.get(beforeKey) && d > q.get(beforeKey)!) return false;
    if (q.get("patient_id") && String(r.patient_id) !== q.get("patient_id")) return false;
    if (q.get("site_id") && String(r.site_id) !== q.get("site_id")) return false;
    return true;
  });
}

export function fakeDentally(data: Dataset) {
  const calls: Call[] = [];
  const reference: Record<string, unknown> = {
    sites: fixture("sites.json"),
    practitioners: fixture("practitioners.json"),
    appointment_reasons: fixture("appointment_reasons.json"),
    appointment_cancellation_reasons: fixture("appointment_cancellation_reasons.json"),
    acquisition_sources: fixture("acquisition_sources.json"),
  };

  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    if ((init?.method ?? "GET") !== "GET") throw new Error("fake Dentally: non-GET request");
    const url = new URL(String(input instanceof Request ? input.url : input));
    const path = url.pathname.replace(/^\/v1\//, "");
    const q = url.searchParams;
    calls.push({ path, params: q });
    const root = path.split("/")[0]!;
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

    if (data.forbidden?.includes(root)) return json({ error: { type: "invalid_access_error", message: "Forbidden" } }, 403);
    if (root in reference) return json(reference[root]);

    // GET /patients/:id
    const byId = /^patients\/(.+)$/.exec(path);
    if (byId) {
      const p = (data.patients ?? []).find((x) => String(x.id) === byId[1]);
      return p ? json({ patient: p }) : json({ error: { type: "not_found", message: "Not found" } }, 404);
    }

    let rows: Row[];
    switch (root) {
      case "appointments":
        rows = filterAppointments(data.appointments ?? [], q);
        break;
      case "patients":
        rows = (data.patients ?? []).filter(
          (p) => (!q.get("created_after") || t(p.created_at) >= t(q.get("created_after"))) && (!q.get("site_id") || p.site_id === q.get("site_id")),
        );
        break;
      case "invoices":
        rows = filterDated(data.invoices ?? [], q, "dated_on_after", "dated_on_before");
        break;
      case "payments":
        rows = filterDated(data.payments ?? [], q, "dated_after", "dated_before");
        break;
      default:
        return json({ error: { message: "no fake route" } }, 404);
    }
    const per = Number(q.get("per_page") ?? 25);
    const page = Number(q.get("page") ?? 1);
    const slice = rows.slice((page - 1) * per, page * per);
    const totalPages = Math.max(1, Math.ceil(rows.length / per));
    const meta: Row = { total: rows.length, current_page: page };
    if (root !== "payments" && !data.noTotalPages?.includes(root)) meta.total_pages = totalPages;
    return json({ [root]: slice, meta });
  }) as typeof fetch;

  return { fetch: impl, calls, count: (path: string) => calls.filter((c) => c.path === path).length };
}

export const NOW = Date.parse("2026-12-14T10:15:00.000Z");

export function makeCtx(data: Dataset, opts: { budgetPerHour?: number; allowPatientDetail?: boolean; now?: () => number } = {}) {
  const fake = fakeDentally(data);
  const now = opts.now ?? (() => NOW);
  const client = new DentallyClient({
    token: "test-token-not-real",
    baseUrl: "https://api.dentally.co/v1",
    budgetPerHour: opts.budgetPerHour ?? 30,
    fetch: fake.fetch,
    now,
  });
  const ctx: ToolContext = {
    client,
    tz: "Europe/London",
    currency: "GBP",
    allowPatientDetail: opts.allowPatientDetail === true,
    now,
  };
  const server = () => createServer(client, { tz: ctx.tz, currency: ctx.currency, allowPatientDetail: ctx.allowPatientDetail, now });
  return { ctx, client, fake, server };
}
