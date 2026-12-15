// The Dentally API client. Read-only by construction: the only HTTP method
// it can send is GET, and only to endpoints named in endpoints.ts.
//
// Facts used here (see README "Sources"):
//   base URL     https://api.dentally.co/v1 (per region, config.ts)
//   auth         Authorization: Bearer <token>; a User-Agent is required
//   paging       ?page=N&per_page=100; meta.total (and meta.total_pages on
//                most listings, but not /payments)
//   rate limit   X-RateLimit-* headers; an exhausted allowance comes back as
//                429 (documented) OR 403 "Rate limit exceeded" (seen live)
//   scopes       a 403 that is not a rate limit means the token lacks the scope

import { BudgetGuard } from "./budget.js";
import { TtlCache } from "./cache.js";
import { ENDPOINTS, PAGE_SIZE, pick, type EndpointDef, type EndpointName } from "./endpoints.js";
import {
  BudgetRefused,
  NotAvailable,
  NotFound,
  RateLimited,
  TokenRejected,
  TooLarge,
  UpstreamError,
} from "./errors.js";
import { VERSION } from "./version.js";

export type Params = Record<string, string | number | boolean>;

export interface ListResult {
  rows: Record<string, unknown>[];
  /** Pages read (cached or not). */
  pages: number;
  /** Requests actually sent to Dentally for this call (0 when fully cached). */
  requests: number;
  /** Sum of meta.total over the queries, when Dentally sent it. */
  total: number | null;
}

export interface ClientOptions {
  token: string;
  baseUrl: string;
  budgetPerHour: number;
  fetch?: typeof fetch;
  now?: () => number;
  /** Most pages one tool call may read through one list call. Default 20 (2,000 rows). */
  maxPagesPerCall?: number;
  timeoutMs?: number;
}

const USER_AGENT = `dentally-mcp/${VERSION} (read-only MCP server)`;
const hhmm = (t: number) => new Date(t).toISOString().slice(11, 16) + " UTC";

interface PageInfo {
  rows: unknown[];
  totalPages: number | null;
  total: number | null;
}

export class DentallyClient {
  readonly budget: BudgetGuard;
  readonly cache: TtlCache;
  readonly maxPages: number;
  /** Every request this client has sent since start. Tools diff it to report their own cost. */
  sentCount = 0;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;

  constructor(private readonly opts: ClientOptions) {
    this.now = opts.now ?? Date.now;
    this.fetchImpl = opts.fetch ?? fetch;
    this.budget = new BudgetGuard(opts.budgetPerHour, this.now);
    this.cache = new TtlCache(this.now);
    this.maxPages = opts.maxPagesPerCall ?? 20;
    this.timeoutMs = opts.timeoutMs ?? 20_000;
  }

  private url(path: string, params: Params): URL {
    const u = new URL(`${this.opts.baseUrl.replace(/\/+$/, "")}/${path}`);
    for (const k of Object.keys(params).sort()) u.searchParams.set(k, String(params[k]));
    return u;
  }

  private key(path: string, params: Params): string {
    return `${path}${this.url(path, params).search}`;
  }

  private pageParams(params: Params, page: number): Params {
    return { ...params, page, per_page: PAGE_SIZE };
  }

  /** Whether page `page` of this listing is already cached (so costs nothing). */
  isCached(name: EndpointName, params: Params = {}, page = 1): boolean {
    return this.cache.has(this.key(ENDPOINTS[name].path, this.pageParams(params, page)));
  }

  /** Whether GET /path/:id is cached. */
  isCachedOne(name: EndpointName, id: string | number): boolean {
    return this.cache.has(this.key(`${ENDPOINTS[name].path}/${encodeURIComponent(String(id))}`, {}));
  }

  /** One GET. Cached responses cost nothing; otherwise exactly one request, never retried. */
  private async get(def: EndpointDef, path: string, params: Params): Promise<{ body: unknown; fromCache: boolean }> {
    const key = this.key(path, params);
    const hit = this.cache.get<unknown>(key);
    if (hit !== undefined) return { body: hit, fromCache: true };

    const check = this.budget.canSpend(1);
    if (!check.ok) throw new BudgetRefused(check.reason!);

    const url = this.url(path, params);
    this.budget.record();
    this.sentCount++;
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${this.opts.token}`,
          Accept: "application/json",
          "User-Agent": USER_AGENT,
        },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new UpstreamError(`Could not reach Dentally for /${def.path} (network error or timeout). Not retried.`);
    }
    this.budget.observe(res.headers);

    const retryAfter = Number(res.headers.get("retry-after") ?? NaN);
    if (res.status === 429) {
      this.budget.markRateLimited(Number.isFinite(retryAfter) ? retryAfter : undefined);
      throw this.rateLimited(429);
    }
    if (res.status === 403) {
      const text = await res.text().catch(() => "");
      if (/rate limit/i.test(text)) {
        this.budget.markRateLimited(Number.isFinite(retryAfter) ? retryAfter : undefined);
        throw this.rateLimited(403);
      }
      throw new NotAvailable(def.path);
    }
    if (res.status === 401) throw new TokenRejected();
    if (res.status === 404) throw new NotFound(`Dentally has no record at /${def.path}/... (404). Check the id.`);
    if (res.status === 413) {
      throw new TooLarge(`Dentally answered 413 (query too large or too slow) for /${def.path}. Use a shorter date range.`);
    }
    if (!res.ok) {
      throw new UpstreamError(`Dentally answered ${res.status} for /${def.path}. Not retried.`);
    }

    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new UpstreamError(`Dentally sent a response for /${def.path} that was not JSON.`);
    }
    this.cache.set(key, body, def.cacheKind);
    return { body, fromCache: false };
  }

  private async page(name: EndpointName, params: Params, page: number): Promise<PageInfo & { fromCache: boolean }> {
    const def = ENDPOINTS[name];
    const r = await this.get(def, def.path, this.pageParams(params, page));
    const meta = metaOf(r.body);
    return { rows: rowsOf(r.body, def.rootKey), totalPages: meta.totalPages, total: meta.total, fromCache: r.fromCache };
  }

  private rateLimited(status: number): RateLimited {
    const until = this.budget.snapshot().cooldownUntil;
    const when = until ? hhmm(Date.parse(until)) : "the next hour";
    return new RateLimited(
      `Dentally says the practice's hourly API allowance is used up (${status}). This server has stopped sending requests until after ${when}, so the practice's other tools are not starved further. Nothing was retried.`,
    );
  }

  /** GET /path/:id, allowlisted. One request, or none if cached. */
  async getOne(name: EndpointName, id: string | number): Promise<{ row: Record<string, unknown>; requests: number }> {
    const def: EndpointDef = ENDPOINTS[name];
    if (!def.singleKey) throw new Error(`${name} has no by-id read`);
    const r = await this.get(def, `${def.path}/${encodeURIComponent(String(id))}`, {});
    const raw = r.body && typeof r.body === "object" ? (r.body as Record<string, unknown>)[def.singleKey] : undefined;
    if (!raw || typeof raw !== "object") throw new NotFound(`Dentally returned no record for /${def.path}/${String(id)}.`);
    return { row: pick(raw, def.fields), requests: r.fromCache ? 0 : 1 };
  }

  /** One listing, every page, allowlisted. */
  async list(name: EndpointName, params: Params = {}, opts: { maxPages?: number } = {}): Promise<ListResult> {
    return this.listMany(name, [params], opts);
  }

  /**
   * Several queries on one listing (e.g. one per date window, or one per
   * patient), read as one budgeted walk:
   *   1. refuse up front if the first page of every query is not affordable;
   *   2. read those first pages (cached, so a refused walk is not wasted);
   *   3. from meta.total_pages, or meta.total, work out every remaining page,
   *      refuse if the whole walk would pass the page cap or the budget;
   *   4. read the rest. Where no page count was given, keep going until a
   *      short page (each page still checked against the budget).
   */
  async listMany(name: EndpointName, paramSets: Params[], opts: { maxPages?: number } = {}): Promise<ListResult> {
    const def: EndpointDef = ENDPOINTS[name];
    const maxPages = opts.maxPages ?? this.maxPages;
    if (paramSets.length === 0) return { rows: [], pages: 0, requests: 0, total: 0 };
    if (paramSets.length > maxPages) {
      throw new TooLarge(
        `That needs ${paramSets.length} separate queries to /${def.path}; the most one question may make is ${maxPages}. Narrow it (shorter range, one site, fewer patients).`,
      );
    }
    const before = this.sentCount;

    const uncachedFirst = paramSets.filter((p) => !this.isCached(name, p, 1)).length;
    const first = this.budget.canSpend(uncachedFirst);
    if (!first.ok) throw new BudgetRefused(first.reason!);

    const firsts: PageInfo[] = [];
    for (const p of paramSets) firsts.push(await this.page(name, p, 1));

    // Plan the rest.
    const planned = firsts.map((f) => {
      if (def.hasTotalPages && f.totalPages !== null) return { pages: f.totalPages, exact: true };
      if (f.total !== null) return { pages: Math.max(1, Math.ceil(f.total / PAGE_SIZE)), exact: false };
      return { pages: f.rows.length >= PAGE_SIZE ? 2 : 1, exact: false }; // unknown: at least one more if full
    });
    const plannedPages = planned.reduce((s, p) => s + p.pages, 0);
    const knownTotal = firsts.every((f) => f.total !== null) ? firsts.reduce((s, f) => s + (f.total ?? 0), 0) : null;
    if (plannedPages > maxPages) {
      throw new TooLarge(
        `That is about ${plannedPages} pages of /${def.path} (${knownTotal ?? "?"} rows, about ${plannedPages} requests); the most one question may read is ${maxPages}. Narrow it, e.g. a shorter date range or one site.`,
      );
    }
    let uncachedRest = 0;
    paramSets.forEach((p, i) => {
      for (let pg = 2; pg <= planned[i]!.pages; pg++) if (!this.isCached(name, p, pg)) uncachedRest++;
    });
    const rest = this.budget.canSpend(uncachedRest);
    if (!rest.ok) {
      throw new BudgetRefused(
        `Reading all of it needs about ${uncachedRest} more request${uncachedRest === 1 ? "" : "s"} (${knownTotal ?? "?"} rows). ${rest.reason!} The first page of each query is cached now, so a narrower follow-up costs less.`,
      );
    }

    const raw: unknown[] = [];
    let pages = 0;
    for (let i = 0; i < paramSets.length; i++) {
      const p = paramSets[i]!;
      const plan = planned[i]!;
      raw.push(...firsts[i]!.rows);
      pages++;
      let last = firsts[i]!.rows.length;
      let pg = 1;
      for (pg = 2; pg <= plan.pages; pg++) {
        const r = await this.page(name, p, pg);
        raw.push(...r.rows);
        pages++;
        last = r.rows.length;
        if (last === 0) break;
      }
      // Estimated counts can be short; keep going while pages come back full.
      while (!plan.exact && last >= PAGE_SIZE) {
        if (pages >= maxPages) {
          throw new TooLarge(
            `/${def.path} has more than ${maxPages} pages for this question. Narrow it, e.g. a shorter date range or one site.`,
          );
        }
        const r = await this.page(name, p, pg);
        raw.push(...r.rows);
        pages++;
        pg++;
        last = r.rows.length;
      }
    }

    return { rows: raw.map((r) => pick(r, def.fields)), pages, requests: this.sentCount - before, total: knownTotal };
  }
}

function rowsOf(body: unknown, rootKey: string): unknown[] {
  if (body && typeof body === "object") {
    const v = (body as Record<string, unknown>)[rootKey];
    if (Array.isArray(v)) return v;
  }
  return [];
}

function metaOf(body: unknown): { totalPages: number | null; total: number | null } {
  const meta = body && typeof body === "object" ? (body as Record<string, unknown>).meta : undefined;
  if (!meta || typeof meta !== "object") return { totalPages: null, total: null };
  const m = meta as Record<string, unknown>;
  const tp = Number(m.total_pages);
  const t = Number(m.total);
  return {
    totalPages: m.total_pages != null && Number.isInteger(tp) && tp >= 1 ? tp : null,
    total: m.total != null && Number.isFinite(t) && t >= 0 ? t : null,
  };
}
