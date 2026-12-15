// Test helpers: a fake fetch that answers from a route table and records
// every call, a controllable clock, and fixture loading.

import { readFileSync } from "node:fs";
import { DentallyClient } from "../src/client.js";

const FIXTURES = new URL("../../test/fixtures/", import.meta.url); // build-test/test -> test/fixtures

export function fixture<T = unknown>(name: string): T {
  return JSON.parse(readFileSync(new URL(name, FIXTURES), "utf8")) as T;
}

export interface FakeResponse {
  status?: number;
  body?: unknown;
  text?: string;
  headers?: Record<string, string>;
}

export interface RecordedCall {
  url: URL;
  method: string;
  headers: Record<string, string>;
}

/** Route key: "<path>" (any page) or "<path>?page=N". Value: a response or a function of the URL. */
export type Routes = Record<string, FakeResponse | ((url: URL) => FakeResponse)>;

export function fakeFetch(routes: Routes) {
  const calls: RecordedCall[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    calls.push({ url, method: init?.method ?? "GET", headers });
    const path = url.pathname.replace(/^\/v1\//, "");
    const page = url.searchParams.get("page");
    const route = routes[`${path}?page=${page}`] ?? routes[path];
    if (!route) return new Response(JSON.stringify({ error: "no fake route" }), { status: 404 });
    const r = typeof route === "function" ? route(url) : route;
    const body = r.text ?? JSON.stringify(r.body ?? {});
    return new Response(body, {
      status: r.status ?? 200,
      headers: { "content-type": "application/json", ...(r.headers ?? {}) },
    });
  }) as typeof fetch;
  return { fetch: impl, calls };
}

export function clock(startIso = "2026-12-14T10:15:00.000Z") {
  let t = Date.parse(startIso);
  return {
    now: () => t,
    advance(ms: number) {
      t += ms;
    },
    set(iso: string) {
      t = Date.parse(iso);
    },
  };
}

export const TEST_TOKEN = "test-token-not-real";

export function makeClient(routes: Routes, opts: { budgetPerHour?: number; now?: () => number; maxPagesPerCall?: number } = {}) {
  const f = fakeFetch(routes);
  const client = new DentallyClient({
    token: TEST_TOKEN,
    baseUrl: "https://api.dentally.co/v1",
    budgetPerHour: opts.budgetPerHour ?? 30,
    fetch: f.fetch,
    now: opts.now,
    maxPagesPerCall: opts.maxPagesPerCall,
  });
  return { client, calls: f.calls };
}

/** n payment rows from the fixture template, ids counting up. */
export function payments(n: number, startId = 1): unknown[] {
  const base = fixture<Record<string, unknown>>("payment.json");
  return Array.from({ length: n }, (_, i) => ({ ...base, id: startId + i }));
}
