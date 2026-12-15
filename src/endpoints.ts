// The only endpoints this server may call, each with its field ALLOWLIST.
//
// Allowlist, not blocklist: a field reaches a tool only if it is named
// here, so a field Dentally adds tomorrow (a note, a medical flag) is
// dropped by default. Clinical data (notes, charting, medical history,
// medications, treatment descriptions) is never listed.
//
// Every endpoint is a GET. There are no write endpoints in this codebase,
// and the client has no way to send any method but GET.
//
// Sources for names and shapes, in order of trust:
//   1. used live: Everypatient's dentally-sync (current, and its treatment
//      branch ca7cd95, probed 2026-10-12) and a client practice's read-only scripts
//   2. documented: developer.dentally.co (v1 reference), not yet used live,
//      so marked TODO(verify-live)

import type { CacheKind } from "./cache.js";

/**
 * Nested allowlist. `true` keeps a scalar (string, number, boolean, null);
 * an object or array under a `true` rule is DROPPED, so nothing nested gets
 * through by accident. An object spec keeps only its listed keys (applied to
 * each element of an array).
 */
export type FieldSpec = { readonly [field: string]: true | FieldSpec };

export interface EndpointDef {
  /** Path under the base URL, e.g. "sites" for GET /v1/sites. */
  path: string;
  /** Key in the JSON body that holds the rows, e.g. body.sites. */
  rootKey: string;
  /** Key holding the record for GET /path/:id, where this server uses that. */
  singleKey?: string;
  /** Cache TTL class. */
  cacheKind: CacheKind;
  /**
   * True if meta.total_pages can be trusted. Otherwise the page count is
   * estimated from meta.total and the walk continues until a short page
   * (/payments has no total_pages: seen in Everypatient's live sync, 2026-10-23).
   */
  hasTotalPages: boolean;
  fields: FieldSpec;
}

export const PAGE_SIZE = 100; // per_page maximum ("up to 100", developer.dentally.co)

export const ENDPOINTS = {
  sites: {
    path: "sites",
    rootKey: "sites",
    cacheKind: "reference",
    hasTotalPages: false, // live 2026-12-15: meta is {total, page}, no total_pages
    fields: {
      id: true,
      name: true,
      nickname: true,
      active: true,
      town: true, // live 2026-12-15: the field is "town" (not address_town)
    },
  },
  practitioners: {
    path: "practitioners",
    rootKey: "practitioners",
    cacheKind: "reference",
    hasTotalPages: true, // live 2026-12-15: meta {total, current_page, total_pages}
    fields: {
      id: true,
      active: true,
      site_id: true,
      // Nested user object: display name only. Email, contract and UDA
      // targets are deliberately absent.
      user: { first_name: true, last_name: true },
    },
  },
  appointment_reasons: {
    path: "appointment_reasons",
    rootKey: "appointment_reasons",
    cacheKind: "reference",
    hasTotalPages: true,
    fields: {
      id: true,
      reason: true,
      deleted: true, // the listing includes deleted reasons; "active" means deleted !== true
      exam: true,
      hygiene: true,
      position: true,
    },
  },
  appointment_cancellation_reasons: {
    // live 2026-12-15: fields id, reason, reason_type, archived (+ timestamps);
    // meta has total_pages.
    path: "appointment_cancellation_reasons",
    rootKey: "appointment_cancellation_reasons",
    cacheKind: "reference",
    hasTotalPages: true,
    fields: { id: true, reason: true, reason_type: true, archived: true },
  },
  acquisition_sources: {
    // live 2026-12-15: fields id, name, active, notes, show_in_portal;
    // meta {total, page}, no total_pages.
    path: "acquisition_sources",
    rootKey: "acquisition_sources",
    cacheKind: "reference",
    hasTotalPages: false,
    fields: { id: true, name: true, active: true },
  },
  appointments: {
    // Filters used live: after/before (on start_time), cancelled=true,
    // patient_id, practitioner_id. site_id is documented ("for a
    // practitioner's site"). The docs ask for no more than 3 months per query.
    path: "appointments",
    rootKey: "appointments",
    cacheKind: "list",
    hasTotalPages: true, // live 2026-12-15: meta {total, current_page, total_pages}
    // Live rows have practitioner_site_id but no site_id; src/data/appointments.ts
    // takes practitioner_site_id first.
    fields: {
      id: true,
      patient_id: true,
      practitioner_id: true,
      practitioner_site_id: true,
      site_id: true,
      reason: true,
      state: true,
      start_time: true,
      finish_time: true,
      duration: true,
      pending_at: true,
      confirmed_at: true,
      arrived_at: true,
      in_surgery_at: true,
      completed_at: true,
      cancelled_at: true,
      did_not_attend_at: true,
      appointment_cancellation_reason_id: true,
      booked_via_api: true,
      created_at: true,
      updated_at: true,
      // Not listed on purpose: notes, treatment_description, metadata,
      // patient_name, patient_image_url, practitioner_name.
    },
  },
  patients: {
    // Minimal patient record. first_name and date_of_birth are here only so
    // tools can reduce them to an initial and an age band; neither is ever
    // returned as is unless DENTALLY_ALLOW_PATIENT_DETAIL is on (see
    // src/privacy.ts). Filters: created_after and site_id are documented;
    // updated_after is used live. There is no created_before.
    path: "patients",
    rootKey: "patients",
    singleKey: "patient", // GET /patients/:id -> body.patient, used live
    cacheKind: "list",
    hasTotalPages: false, // live 2026-12-15: meta {total, page}, no total_pages
    fields: {
      id: true,
      site_id: true,
      active: true,
      created_at: true,
      first_name: true,
      date_of_birth: true,
      acquisition_source_id: true,
    },
  },
  patients_detail: {
    // The same endpoint with names and contact details. Only ever called when
    // DENTALLY_ALLOW_PATIENT_DETAIL=1 (src/privacy.ts chooses).
    path: "patients",
    rootKey: "patients",
    singleKey: "patient",
    cacheKind: "list",
    hasTotalPages: false, // as patients
    fields: {
      id: true,
      site_id: true,
      active: true,
      created_at: true,
      title: true,
      first_name: true,
      preferred_name: true,
      last_name: true,
      date_of_birth: true,
      email_address: true,
      mobile_phone: true,
      acquisition_source_id: true,
    },
  },
  invoices: {
    // Filters: dated_on_after / dated_on_before / site_id / patient_id are
    // documented; updated_after is used live. TODO(verify-live): the dated_on
    // filters (tools pad a day each side and filter on dated_on themselves).
    path: "invoices",
    rootKey: "invoices",
    cacheKind: "list",
    hasTotalPages: false, // docs show meta {total, current_page}; Everypatient's live code reads total_pages. Trust neither blindly.
    fields: {
      id: true,
      patient_id: true,
      site_id: true,
      amount: true, // string, e.g. "150.0"
      amount_outstanding: true,
      nhs_amount: true,
      dated_on: true,
      paid: true,
      paid_on: true,
      // Not listed on purpose: reference, footnote, payment_terms.
    },
  },
  payments: {
    // Filters: patient_id is used live; dated_after / dated_before / site_id
    // are documented. TODO(verify-live): the date filters (tools pad a day
    // each side and filter on dated_on themselves).
    path: "payments",
    rootKey: "payments",
    cacheKind: "list",
    hasTotalPages: false, // confirmed: /payments has no meta.total_pages
    fields: {
      id: true,
      patient_id: true,
      site_id: true,
      practitioner_id: true,
      amount: true, // string, e.g. "150.0"; refunds are negative
      amount_unexplained: true,
      dated_on: true,
      method: true,
      status: true,
      deleted: true,
      explanations: { invoice_id: true, amount: true },
      // Not listed on purpose: reference, transaction_number (free text / card refs).
    },
  },
} as const satisfies Record<string, EndpointDef>;

export type EndpointName = keyof typeof ENDPOINTS;

/** Apply an allowlist. Anything not named is dropped. */
export function pick(value: unknown, spec: FieldSpec): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (value === null || typeof value !== "object" || Array.isArray(value)) return out;
  const src = value as Record<string, unknown>;
  for (const [key, rule] of Object.entries(spec)) {
    if (!(key in src)) continue;
    const v = src[key];
    if (rule === true) {
      if (v === null || v === undefined) out[key] = null;
      else if (typeof v !== "object") out[key] = v;
      // objects and arrays under a scalar rule are dropped
    } else if (Array.isArray(v)) {
      out[key] = v.map((el) => pick(el, rule));
    } else if (v !== null && typeof v === "object") {
      out[key] = pick(v, rule);
    } else {
      out[key] = v ?? null;
    }
  }
  return out;
}
