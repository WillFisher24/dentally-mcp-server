// Names for ids (sites, practitioners, cancellation reasons, acquisition
// sources), from 24-hour cached reference listings. A listing the token
// cannot read gives null plus a note, never an error.

import type { DentallyClient } from "../client.js";
import type { EndpointName } from "../endpoints.js";
import { NotAvailable } from "../errors.js";

export type NameKind = "sites" | "practitioners" | "cancellation_reasons" | "acquisition_sources";

const ENDPOINT_FOR: Record<NameKind, EndpointName> = {
  sites: "sites",
  practitioners: "practitioners",
  cancellation_reasons: "appointment_cancellation_reasons",
  acquisition_sources: "acquisition_sources",
};

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);

function label(kind: NameKind, r: Record<string, unknown>): string {
  switch (kind) {
    case "sites":
      return str(r.nickname) ?? str(r.name) ?? `Site ${String(r.id)}`;
    case "practitioners": {
      const u = (r.user ?? {}) as Record<string, unknown>;
      return [str(u.first_name), str(u.last_name)].filter(Boolean).join(" ") || `Practitioner ${String(r.id)}`;
    }
    case "cancellation_reasons":
      return str(r.reason) ?? `Cancellation reason ${String(r.id)}`;
    case "acquisition_sources":
      return str(r.name) ?? `Source ${String(r.id)}`;
  }
}

export interface NameMaps {
  maps: Partial<Record<NameKind, Map<string, string>>>;
  notes: string[];
}

/** How many requests loading these would cost right now (0 for cached ones). */
export function nameCost(client: DentallyClient, kinds: NameKind[]): number {
  return kinds.filter((k) => !client.isCached(ENDPOINT_FOR[k])).length;
}

export async function loadNames(client: DentallyClient, kinds: NameKind[]): Promise<NameMaps> {
  const out: NameMaps = { maps: {}, notes: [] };
  for (const kind of kinds) {
    try {
      const r = await client.list(ENDPOINT_FOR[kind]);
      out.maps[kind] = new Map(r.rows.map((row) => [String(row.id), label(kind, row)]));
    } catch (e) {
      if (!(e instanceof NotAvailable)) throw e;
      out.notes.push(`${kind.replace("_", " ")} names: ${e.userMessage} Ids are shown instead.`);
    }
  }
  return out;
}

export function nameOf(maps: NameMaps, kind: NameKind, id: unknown, fallback: string): string {
  if (id === null || id === undefined || id === "") return fallback;
  return maps.maps[kind]?.get(String(id)) ?? `${fallback} ${String(id)}`;
}
