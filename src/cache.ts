// In-memory TTL cache. Lives as long as the server process; nothing is
// written to disk.

export type CacheKind = "list" | "reference";

export const CACHE_TTL_MS: Record<CacheKind, number> = {
  list: 10 * 60_000, // 10 minutes
  reference: 24 * 60 * 60_000, // 24 hours
};

interface Entry {
  value: unknown;
  kind: CacheKind;
  storedAt: number;
  expiresAt: number;
}

export interface CacheEntryInfo {
  key: string;
  kind: CacheKind;
  ageSeconds: number;
  expiresInSeconds: number;
}

export class TtlCache {
  private entries = new Map<string, Entry>();

  constructor(private readonly now: () => number = Date.now) {}

  get<T>(key: string): T | undefined {
    const e = this.entries.get(key);
    if (!e) return undefined;
    if (this.now() >= e.expiresAt) {
      this.entries.delete(key);
      return undefined;
    }
    return e.value as T;
  }

  has(key: string): boolean {
    return this.get(key) !== undefined;
  }

  set(key: string, value: unknown, kind: CacheKind): void {
    const t = this.now();
    this.entries.set(key, { value, kind, storedAt: t, expiresAt: t + CACHE_TTL_MS[kind] });
  }

  /** Live entries only; expired ones are dropped as a side effect. */
  list(): CacheEntryInfo[] {
    const t = this.now();
    const out: CacheEntryInfo[] = [];
    for (const [key, e] of this.entries) {
      if (t >= e.expiresAt) {
        this.entries.delete(key);
        continue;
      }
      out.push({
        key,
        kind: e.kind,
        ageSeconds: Math.round((t - e.storedAt) / 1000),
        expiresInSeconds: Math.round((e.expiresAt - t) / 1000),
      });
    }
    return out;
  }

  clear(): void {
    this.entries.clear();
  }
}
