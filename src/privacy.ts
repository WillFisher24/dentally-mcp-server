// The privacy model for patient-level output.
//
// Default: Dentally patient id, first-name initial and age band. Names,
// contact details and full date of birth only when
// DENTALLY_ALLOW_PATIENT_DETAIL=1, and then only via the patients_detail
// allowlist (src/endpoints.ts). Aggregate tools never return patients at all.

import type { EndpointName } from "./endpoints.js";

export function patientEndpoint(allowDetail: boolean): EndpointName {
  return allowDetail ? "patients_detail" : "patients";
}

export function initial(firstName: unknown): string | null {
  if (typeof firstName !== "string") return null;
  const c = firstName.trim().charAt(0);
  return c ? `${c.toUpperCase()}.` : null;
}

export const AGE_BANDS = ["under 18", "18-29", "30-39", "40-49", "50-59", "60-69", "70+"] as const;

/** Age band from a YYYY-MM-DD date of birth, on the date `today` (YYYY-MM-DD). */
export function ageBand(dob: unknown, today: string): string | null {
  if (typeof dob !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(dob)) return null;
  const [y, m, d] = dob.slice(0, 10).split("-").map(Number) as [number, number, number];
  const [ty, tm, td] = today.split("-").map(Number) as [number, number, number];
  let age = ty - y;
  if (tm < m || (tm === m && td < d)) age--;
  if (age < 0 || age > 130) return null;
  if (age < 18) return "under 18";
  if (age >= 70) return "70+";
  const lo = Math.floor(age / 10) * 10;
  return age < 30 ? "18-29" : `${lo}-${lo + 9}`;
}

/** Shape one allowlisted patient row for output. */
export function patientView(row: Record<string, unknown>, allowDetail: boolean, today: string): Record<string, unknown> {
  const base: Record<string, unknown> = {
    patient_id: row.id,
    initial: initial(row.first_name),
    age_band: ageBand(row.date_of_birth, today),
    site_id: row.site_id ?? null,
    active: row.active ?? null,
    created_at: row.created_at ?? null,
  };
  if (!allowDetail) return base;
  return {
    ...base,
    title: row.title ?? null,
    first_name: row.first_name ?? null,
    preferred_name: row.preferred_name ?? null,
    last_name: row.last_name ?? null,
    date_of_birth: row.date_of_birth ?? null,
    email_address: row.email_address ?? null,
    mobile_phone: row.mobile_phone ?? null,
  };
}
