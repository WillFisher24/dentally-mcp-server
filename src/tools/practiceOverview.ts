// practice_overview: sites, practitioners and active appointment reasons.
// Cost: 3 requests on a cold cache (more only if a listing runs past 100
// rows), then free for 24 hours.

import type { DentallyClient } from "../client.js";
import type { EndpointName } from "../endpoints.js";
import { BudgetRefused, NotAvailable } from "../errors.js";
import { ok, run, type ToolResult } from "./result.js";

export const PRACTICE_OVERVIEW_ENDPOINTS = ["sites", "practitioners", "appointment_reasons"] as const satisfies readonly EndpointName[];

type Row = Record<string, unknown>;
type Section<T> = T | { available: false; note: string };

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);

function practitionerName(p: Row): string {
  const u = (p.user ?? {}) as Row;
  const name = [str(u.first_name), str(u.last_name)].filter(Boolean).join(" ");
  return name || `Practitioner ${String(p.id)}`;
}

export async function practiceOverview(client: DentallyClient, opts: { includeInactive?: boolean } = {}): Promise<ToolResult> {
  return run(async () => {
    const includeInactive = opts.includeInactive === true;

    // Check the whole cold-cache cost up front, so we never spend 2 of 3.
    const uncached = PRACTICE_OVERVIEW_ENDPOINTS.filter((e) => !client.isCached(e)).length;
    const check = client.budget.canSpend(uncached);
    if (!check.ok) throw new BudgetRefused(check.reason!);

    let requests = 0;
    const read = async (name: EndpointName): Promise<Row[] | NotAvailable> => {
      try {
        const r = await client.list(name);
        requests += r.requests;
        return r.rows;
      } catch (e) {
        if (e instanceof NotAvailable) return e;
        throw e;
      }
    };

    const sitesRaw = await read("sites");
    const practitionersRaw = await read("practitioners");
    const reasonsRaw = await read("appointment_reasons");

    const unavailable = (e: NotAvailable) => ({ available: false as const, note: e.userMessage });

    const sites: Section<object> =
      sitesRaw instanceof NotAvailable
        ? unavailable(sitesRaw)
        : (() => {
            const active = sitesRaw.filter((s) => s.active !== false);
            const inactive = sitesRaw.filter((s) => s.active === false);
            const view = (s: Row) => ({
              id: s.id,
              name: str(s.name) ?? str(s.nickname) ?? `Site ${String(s.id)}`,
              nickname: str(s.nickname),
              town: str(s.town),
            });
            return {
              total: sitesRaw.length,
              active_count: active.length,
              inactive_count: inactive.length,
              active: active.map(view),
              ...(includeInactive ? { inactive: inactive.map(view) } : {}),
            };
          })();

    const practitioners: Section<object> =
      practitionersRaw instanceof NotAvailable
        ? unavailable(practitionersRaw)
        : (() => {
            const active = practitionersRaw.filter((p) => p.active !== false);
            const inactive = practitionersRaw.filter((p) => p.active === false);
            const view = (p: Row) => ({ id: p.id, name: practitionerName(p), site_id: p.site_id ?? null });
            return {
              active_count: active.length,
              inactive_count: inactive.length,
              active: active.map(view),
              ...(includeInactive ? { inactive: inactive.map(view) } : {}),
            };
          })();

    const reasons: Section<object> =
      reasonsRaw instanceof NotAvailable
        ? unavailable(reasonsRaw)
        : (() => {
            const active = reasonsRaw
              .filter((r) => r.deleted !== true)
              .sort((a, b) => Number(a.position ?? 0) - Number(b.position ?? 0));
            return {
              active_count: active.length,
              deleted_count: reasonsRaw.length - active.length,
              active: active.map((r) => ({
                id: r.id,
                reason: str(r.reason),
                exam: r.exam ?? null,
                hygiene: r.hygiene ?? null,
              })),
            };
          })();

    return ok({
      sites,
      practitioners,
      appointment_reasons: reasons,
      cost: {
        requests_sent: requests,
        answered_from_cache: requests === 0,
        budget_left_this_hour: client.budget.leftLastHour(),
        note: "Reference data is cached for 24 hours, so asking again is free.",
      },
    });
  });
}
