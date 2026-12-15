// Budget guard: the server must never be the reason a practice's own
// integrations stop working.
//
// Two independent limits, both checked BEFORE a request is sent:
//
// 1. Our own budget: at most `perHour` requests in any rolling 60 minutes
//    (DENTALLY_BUDGET_PER_HOUR, default 30).
// 2. The practice's shared allowance, as Dentally reports it in the
//    x-ratelimit-* response headers. Since 2026-10-15 personal tokens get
//    100 requests/hour x sites, SHARED by every token at the practice, so
//    we also refuse when a request would take the shared remaining below a
//    floor kept free for everyone else.
//
// And one hard stop: when Dentally itself says the allowance is used up
// (429, or 403 "Rate limit exceeded"), nothing more is sent until the next
// reset. Nothing here ever retries.

const HOUR_MS = 60 * 60_000;

/**
 * Header names, as Dentally's v1 docs list them (developer.dentally.co,
 * "Rate Limits"): X-RateLimit-Limit, X-RateLimit-Remaining, and
 * X-RateLimit-Reset in UTC epoch seconds. Remaining is read by Everypatient's
 * live sync; Reset is read as epoch seconds by a client practice's data-pull script; Limit
 * is recorded by Everypatient (migration 174 "last_limit"). Headers are
 * case-insensitive, so lower case is fine.
 */
export const HEADER_REMAINING = "x-ratelimit-remaining";
export const HEADER_LIMIT = "x-ratelimit-limit";
export const HEADER_RESET = "x-ratelimit-reset";

/** Floor of the shared allowance we leave untouched: 20% of the limit, at least 10. */
export function sharedFloor(limit: number | null): number {
  if (limit === null) return 10;
  return Math.max(10, Math.ceil(limit * 0.2));
}

/**
 * Fallback for when the shared allowance resets, used only when no
 * X-RateLimit-Reset header has been seen. Observed on a grandfathered
 * 3,600/hour token: "per clock hour (resets at :00 UTC)" (Everypatient
 * migration 174). Confirmed live 2026-12-15 on a 100/hour token too.
 */
export function nextUtcHour(t: number): number {
  return Math.floor(t / HOUR_MS) * HOUR_MS + HOUR_MS;
}

export interface SpendCheck {
  ok: boolean;
  /** Set when ok is false: a sentence for the model. */
  reason?: string;
}

export interface BudgetSnapshot {
  budgetPerHour: number;
  usedLastHour: number;
  leftLastHour: number;
  /** ISO time the oldest counted request drops out of the rolling hour, if any were made. */
  nextSlotFreesAt: string | null;
  shared: {
    remaining: number | null;
    limit: number | null;
    seenAt: string | null;
    /** False when the last reading is from before the most recent reset, so it is ignored. */
    current: boolean;
    resetsAt: string | null;
    floorKeptFree: number;
  };
  cooldownUntil: string | null;
}

const iso = (t: number) => new Date(t).toISOString();
const hhmm = (t: number) => new Date(t).toISOString().slice(11, 16) + " UTC";

export class BudgetGuard {
  private stamps: number[] = [];
  private headerRemaining: number | null = null;
  private headerLimit: number | null = null;
  private headerSeenAt: number | null = null;
  private headerResetAt: number | null = null;
  private cooldownUntil: number | null = null;

  constructor(
    readonly perHour: number,
    private readonly now: () => number = Date.now,
  ) {}

  private prune(t: number): void {
    const cutoff = t - HOUR_MS;
    while (this.stamps.length && this.stamps[0]! <= cutoff) this.stamps.shift();
  }

  usedLastHour(): number {
    this.prune(this.now());
    return this.stamps.length;
  }

  leftLastHour(): number {
    return Math.max(0, this.perHour - this.usedLastHour());
  }

  /** The shared remaining, or null if unknown or from before the last reset. */
  sharedRemaining(): number | null {
    if (this.headerRemaining === null || this.headerSeenAt === null) return null;
    if (this.now() >= this.resetAfter(this.headerSeenAt)) return null; // stale: a reset has happened since
    return this.headerRemaining;
  }

  /** When the window that contained time `t` resets: the header if we have a current one, else the next UTC hour. */
  private resetAfter(t: number): number {
    if (this.headerResetAt !== null && this.headerResetAt > t) return this.headerResetAt;
    return nextUtcHour(t);
  }

  /** Can `n` more requests be sent right now? */
  canSpend(n: number): SpendCheck {
    const t = this.now();
    if (n <= 0) return { ok: true };

    if (this.cooldownUntil !== null) {
      if (t < this.cooldownUntil) {
        return {
          ok: false,
          reason: `Dentally reported the practice's hourly allowance is used up. Nothing more will be sent until after ${hhmm(this.cooldownUntil)}.`,
        };
      }
      this.cooldownUntil = null;
    }

    this.prune(t);
    const left = this.perHour - this.stamps.length;
    if (n > left) {
      const frees = this.stamps.length ? ` The next request slot frees at ${hhmm(this.stamps[0]! + HOUR_MS)}.` : "";
      return {
        ok: false,
        reason:
          `This needs about ${n} request${n === 1 ? "" : "s"} to Dentally and this server's budget has ${Math.max(0, left)} left this hour ` +
          `(DENTALLY_BUDGET_PER_HOUR=${this.perHour}).${frees} Ask a narrower question (shorter date range, one site), or try later.`,
      };
    }

    const shared = this.sharedRemaining();
    if (shared !== null) {
      const floor = sharedFloor(this.headerLimit);
      if (shared - n < floor) {
        return {
          ok: false,
          reason:
            `The practice's shared Dentally allowance is low (${shared} left this hour). This server keeps at least ${floor} free ` +
            `for the practice's other tools, and this needs about ${n}. Try again after ${hhmm(this.resetAfter(this.headerSeenAt!))}.`,
        };
      }
    }
    return { ok: true };
  }

  /** Count one request as sent. Call immediately before fetch. */
  record(): void {
    this.stamps.push(this.now());
  }

  /** Read Dentally's rate-limit headers from any response. */
  observe(headers: Headers): void {
    const rem = Number(headers.get(HEADER_REMAINING) ?? NaN);
    if (Number.isFinite(rem)) {
      this.headerRemaining = rem;
      this.headerSeenAt = this.now();
    }
    const lim = Number(headers.get(HEADER_LIMIT) ?? NaN);
    if (Number.isFinite(lim) && lim > 0) this.headerLimit = lim;
    const reset = Number(headers.get(HEADER_RESET) ?? NaN);
    // Epoch seconds; ignore anything that is not a plausible timestamp.
    if (Number.isFinite(reset) && reset > 1e9 && reset < 1e11) this.headerResetAt = reset * 1000;
  }

  /**
   * Dentally said the allowance is used up: stop until the reset. Uses, in
   * order: a Retry-After header (seconds), X-RateLimit-Reset, the next UTC hour.
   */
  markRateLimited(retryAfterSeconds?: number): void {
    const t = this.now();
    this.cooldownUntil =
      retryAfterSeconds !== undefined && Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
        ? t + retryAfterSeconds * 1000
        : this.resetAfter(t);
    // The allowance reads as 0 until the pause ends, and not a moment longer.
    this.headerRemaining = 0;
    this.headerSeenAt = t;
    this.headerResetAt = this.cooldownUntil;
  }

  snapshot(): BudgetSnapshot {
    const t = this.now();
    this.prune(t);
    const shared = this.sharedRemaining();
    return {
      budgetPerHour: this.perHour,
      usedLastHour: this.stamps.length,
      leftLastHour: Math.max(0, this.perHour - this.stamps.length),
      nextSlotFreesAt: this.stamps.length ? iso(this.stamps[0]! + HOUR_MS) : null,
      shared: {
        remaining: this.headerRemaining,
        limit: this.headerLimit,
        seenAt: this.headerSeenAt === null ? null : iso(this.headerSeenAt),
        current: shared !== null,
        resetsAt: this.headerSeenAt === null ? null : iso(this.resetAfter(Math.max(this.headerSeenAt, t))),
        floorKeptFree: sharedFloor(this.headerLimit),
      },
      cooldownUntil: this.cooldownUntil !== null && t < this.cooldownUntil ? iso(this.cooldownUntil) : null,
    };
  }
}
