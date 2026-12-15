// Configuration from the environment. Nothing else is read from disk or args.

/**
 * API base URL per region.
 *
 * uk:      confirmed. Everypatient's live sync and connect flow call
 *          https://api.dentally.co/v1.
 * ie:      same host, separate account and token (confirmed by a client practice's IE
 *          integrations, which run live on it).
 * sandbox: Dentally's documented sandbox host (developer.dentally.co).
 *
 * Other Dentally markets (e.g. Australia) are not listed because their API
 * host has not been confirmed. TODO(verify-live).
 */
export const REGION_BASE_URLS = {
  uk: "https://api.dentally.co/v1",
  ie: "https://api.dentally.co/v1",
  sandbox: "https://api.sandbox.dentally.co/v1",
} as const;

/** Local time zone per region, used to turn dates into day boundaries. */
export const REGION_TIME_ZONES: Record<keyof typeof REGION_BASE_URLS, string> = {
  uk: "Europe/London",
  ie: "Europe/Dublin",
  sandbox: "Europe/London",
};

/** Currency per region, for labelling money. */
export const REGION_CURRENCIES: Record<keyof typeof REGION_BASE_URLS, string> = {
  uk: "GBP",
  ie: "EUR",
  sandbox: "GBP",
};

export type Region = keyof typeof REGION_BASE_URLS;

export const DEFAULT_BUDGET_PER_HOUR = 30;

export interface Config {
  token: string;
  region: Region;
  baseUrl: string;
  budgetPerHour: number;
  /** Phase 2 uses this for patient-level tools. Off unless explicitly "1" or "true". */
  allowPatientDetail: boolean;
}

export class ConfigError extends Error {}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const token = (env.DENTALLY_TOKEN ?? "").trim();
  if (!token) {
    throw new ConfigError(
      "DENTALLY_TOKEN is not set. Create a read-only API token in Dentally and put it in the MCP server's env.",
    );
  }

  const regionRaw = (env.DENTALLY_REGION ?? "uk").trim().toLowerCase() || "uk";
  if (!(regionRaw in REGION_BASE_URLS)) {
    throw new ConfigError(
      `DENTALLY_REGION "${regionRaw}" is not supported. Use one of: ${Object.keys(REGION_BASE_URLS).join(", ")}.`,
    );
  }
  const region = regionRaw as Region;

  let budgetPerHour = DEFAULT_BUDGET_PER_HOUR;
  const budgetRaw = env.DENTALLY_BUDGET_PER_HOUR?.trim();
  if (budgetRaw) {
    const n = Number(budgetRaw);
    if (!Number.isInteger(n) || n < 1 || n > 3600) {
      throw new ConfigError("DENTALLY_BUDGET_PER_HOUR must be a whole number between 1 and 3600.");
    }
    budgetPerHour = n;
  }

  const detailRaw = (env.DENTALLY_ALLOW_PATIENT_DETAIL ?? "").trim().toLowerCase();
  const allowPatientDetail = detailRaw === "1" || detailRaw === "true";

  return { token, region, baseUrl: REGION_BASE_URLS[region], budgetPerHour, allowPatientDetail };
}
