// What every tool gets: the client plus the practice's settings.

import type { DentallyClient } from "./client.js";

export interface ToolContext {
  client: DentallyClient;
  /** IANA time zone for day boundaries, e.g. Europe/London. */
  tz: string;
  /** ISO currency code for money labels. */
  currency: string;
  /** DENTALLY_ALLOW_PATIENT_DETAIL: names, DOB and contact details only when true. */
  allowPatientDetail: boolean;
  now: () => number;
}
