// rate_budget: what this server has spent, what is left, what is cached.
// Costs nothing: it never calls Dentally.

import type { DentallyClient } from "../client.js";
import { ok, run, type ToolResult } from "./result.js";

export async function rateBudget(client: DentallyClient): Promise<ToolResult> {
  return run(async () => {
    const b = client.budget.snapshot();
    const cached = client.cache.list();
    return ok({
      this_server: {
        budget_per_hour: b.budgetPerHour,
        used_last_hour: b.usedLastHour,
        left_last_hour: b.leftLastHour,
        next_slot_frees_at: b.nextSlotFreesAt,
        how_it_counts: "Rolling 60 minutes. Set with DENTALLY_BUDGET_PER_HOUR (default 30).",
      },
      practice_shared_allowance: {
        remaining: b.shared.current ? b.shared.remaining : null,
        limit: b.shared.limit,
        last_reading_at: b.shared.seenAt,
        reading_is_current: b.shared.current,
        kept_free_for_other_tools: b.shared.floorKeptFree,
        note: b.shared.seenAt
          ? "From Dentally's rate-limit headers on the last response. The allowance is shared by every token at the practice."
          : "Unknown until the first request to Dentally. The allowance is shared by every token at the practice.",
      },
      paused_until: b.cooldownUntil,
      cache: {
        entries: cached.length,
        items: cached.map((c) => ({
          request: c.key,
          kind: c.kind,
          age_seconds: c.ageSeconds,
          expires_in_seconds: c.expiresInSeconds,
        })),
      },
      cost: { requests_sent: 0 },
    });
  });
}
