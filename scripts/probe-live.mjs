#!/usr/bin/env node
// Phase 3 probe: settle each TODO(verify-live) with one small GET each.
//
// Safe by design:
//   - GET only, about 14 requests in total, per_page 5 or less.
//   - Prints field NAMES, meta counts, rate-limit headers and yes/no
//     checks. Never prints a row's values (no names, dates of birth, notes).
//   - Refuses to run in clinic hours (Europe/London Mon-Fri 07:00-19:00,
//     Sat 07:00-14:30) unless --daytime is passed.
//   - Stops on the first rate-limit answer, 401, or when the shared
//     allowance falls below 40% of the limit. Never retries.
//   - Refuses if the token reports any scope that looks like write access.
//
// Token: DENTALLY_TOKEN env var, or a DENTALLY_TOKEN= line in .env.local
// (gitignored). The token is never printed.
//
// Usage: node scripts/probe-live.mjs [--daytime] [--region uk|ie]

import { existsSync, readFileSync } from "node:fs";

const args = process.argv.slice(2);
const BASE = "https://api.dentally.co";
const UA = "dentally-mcp/0.2.0 (read-only MCP server; phase 3 probe)";
const MAX_REQUESTS = 16;

function token() {
  if (process.env.DENTALLY_TOKEN?.trim()) return process.env.DENTALLY_TOKEN.trim();
  if (existsSync(".env.local")) {
    const m = /^DENTALLY_TOKEN=(.+)$/m.exec(readFileSync(".env.local", "utf8"));
    if (m) return m[1].trim().replace(/^["']|["']$/g, "");
  }
  console.error("No token: set DENTALLY_TOKEN or put DENTALLY_TOKEN=... in .env.local");
  process.exit(1);
}

function clinicHours(now = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  const mins = Number(parts.hour) * 60 + Number(parts.minute);
  if (["Mon", "Tue", "Wed", "Thu", "Fri"].includes(parts.weekday)) return mins >= 7 * 60 && mins < 19 * 60;
  if (parts.weekday === "Sat") return mins >= 7 * 60 && mins < 14 * 60 + 30;
  return false;
}

if (clinicHours() && !args.includes("--daytime")) {
  console.error("Clinic hours in Europe/London: not probing (the allowance is shared with the practice's live syncs). Run after 19:00, or pass --daytime.");
  process.exit(1);
}

const TOKEN = token();
let sent = 0;
let limit = null;
const report = [];

async function get(path, params = {}) {
  if (sent >= MAX_REQUESTS) throw new Error(`stopping: hit this script's cap of ${MAX_REQUESTS} requests`);
  const url = new URL(path.startsWith("/") ? BASE + path : `${BASE}/v1/${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
  sent++;
  const res = await fetch(url, { method: "GET", headers: { Authorization: `Bearer ${TOKEN}`, "User-Agent": UA, Accept: "application/json" } });
  const h = (n) => res.headers.get(n);
  const rl = { limit: h("x-ratelimit-limit"), remaining: h("x-ratelimit-remaining"), reset: h("x-ratelimit-reset"), retry_after: h("retry-after") };
  if (rl.limit) limit = Number(rl.limit);
  const text = await res.text();
  if (res.status === 429 || (res.status === 403 && /rate limit/i.test(text))) {
    throw new Error(`stopping: rate limited (${res.status}) on ${url.pathname}. Headers: ${JSON.stringify(rl)}`);
  }
  if (res.status === 401) throw new Error("stopping: 401, token rejected");
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {}
  // /rate_limit sends no x-ratelimit headers: a missing header is not "0 left".
  const remaining = rl.remaining == null ? NaN : Number(rl.remaining);
  if (limit && Number.isFinite(remaining) && remaining < limit * 0.4) {
    throw new Error(`stopping: shared allowance down to ${remaining} of ${limit}`);
  }
  return { status: res.status, body, rl, scopes: h("x-oauth-scopes") };
}

// Field names (not values) across rows; nested objects shown as name{...}.
function shape(rows) {
  const keys = new Set();
  for (const r of rows ?? []) for (const [k, v] of Object.entries(r ?? {})) keys.add(v && typeof v === "object" && !Array.isArray(v) ? `${k}{${Object.keys(v).sort().join(",")}}` : k);
  return [...keys].sort();
}
const metaOf = (b) => (b && b.meta ? b.meta : null);
const day = (offset) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);

async function probe(name, fn) {
  try {
    const out = await fn();
    report.push({ probe: name, ...out });
    console.log(`\n## ${name}\n${JSON.stringify(out, null, 2)}`);
  } catch (e) {
    console.log(`\n## ${name}\nERROR: ${e.message}`);
    report.push({ probe: name, error: e.message });
    if (/^stopping/.test(e.message)) {
      summary();
      process.exit(2);
    }
  }
}

function summary() {
  console.log(`\n== ${sent} requests sent. Last known limit: ${limit ?? "?"}.`);
}

// 1. Token, scopes and headers.
let siteId = null;
await probe("sites: scopes, rate-limit headers, meta, site fields", async () => {
  const r = await get("sites", { per_page: 5 });
  const scopes = (r.scopes ?? "").split(/[,\s]+/).filter(Boolean);
  // Dentally scopes: "patient:read" is read-only; a bare "patient" (or any
  // other suffix) grants writes too. Only ":read" scopes pass.
  if (scopes.some((s) => !/:read$/i.test(s))) {
    throw new Error(`stopping: token reports write-like scopes (${scopes.join(", ")}). Use a read-only token.`);
  }
  siteId = r.body?.sites?.find((s) => s.active !== false)?.id ?? null;
  return { status: r.status, scopes, rate_limit_headers: r.rl, meta: metaOf(r.body), site_fields: shape(r.body?.sites) };
});

// 2. /rate_limit: documented as free. Compare remaining before and after.
await probe("/rate_limit is free to call", async () => {
  const a = await get("/rate_limit");
  const b = await get("/rate_limit");
  return { status: a.status, remaining_first: a.rl.remaining, remaining_second: b.rl.remaining, body_keys: a.body ? Object.keys(a.body) : null };
});

await probe("practitioners: meta has total_pages?", async () => {
  const r = await get("practitioners", { per_page: 1 });
  return { status: r.status, meta: metaOf(r.body), has_total_pages: metaOf(r.body)?.total_pages != null, fields: shape(r.body?.practitioners) };
});

await probe("appointments: site_id filter, meta, fields", async () => {
  const after = `${day(-7)}T00:00:00Z`;
  const before = `${day(-6)}T00:00:00Z`;
  const all = await get("appointments", { after, before, cancelled: true, per_page: 5 });
  const site = siteId ? await get("appointments", { after, before, cancelled: true, per_page: 5, site_id: siteId }) : null;
  const rows = site?.body?.appointments ?? [];
  return {
    status: all.status,
    meta_all_sites: metaOf(all.body),
    meta_one_site: site ? metaOf(site.body) : null,
    site_filter_narrows: site ? (metaOf(site.body)?.total ?? 0) <= (metaOf(all.body)?.total ?? 0) : null,
    site_rows_all_match: site ? rows.every((a) => String(a.practitioner_site_id ?? a.site_id) === String(siteId)) : null,
    fields: shape(all.body?.appointments),
  };
});

await probe("patients: created_after filter, total with and without it", async () => {
  const since = `${day(-7)}T00:00:00Z`;
  const f = await get("patients", { created_after: since, per_page: 5 });
  const all = await get("patients", { per_page: 1 });
  const rows = f.body?.patients ?? [];
  return {
    status: f.status,
    meta_created_after: metaOf(f.body),
    meta_no_filter: metaOf(all.body),
    filter_respected: rows.every((p) => Date.parse(p.created_at) >= Date.parse(since)),
    any_inactive_in_sample: rows.some((p) => p.active === false),
    fields: shape(rows),
  };
});

await probe("invoices: dated_on_after/before on one day (inclusive?), meta", async () => {
  const d = day(-8);
  const r = await get("invoices", { dated_on_after: d, dated_on_before: d, per_page: 5 });
  const rows = r.body?.invoices ?? [];
  return {
    status: r.status,
    meta: metaOf(r.body),
    has_total_pages: metaOf(r.body)?.total_pages != null,
    rows_returned: rows.length,
    all_rows_on_that_day: rows.every((i) => String(i.dated_on).slice(0, 10) === d),
    dated_on_values_seen: [...new Set(rows.map((i) => String(i.dated_on).slice(0, 10)))],
    fields: shape(rows),
  };
});

await probe("payments: dated_after/before on one day (inclusive?), site_id", async () => {
  const d = day(-8);
  const r = await get("payments", { dated_after: d, dated_before: d, per_page: 5 });
  const rows = r.body?.payments ?? [];
  const s = siteId ? await get("payments", { dated_after: d, dated_before: d, per_page: 5, site_id: siteId }) : null;
  return {
    status: r.status,
    meta: metaOf(r.body),
    rows_returned: rows.length,
    dated_on_values_seen: [...new Set(rows.map((p) => String(p.dated_on).slice(0, 10)))],
    site_filter_narrows: s ? (metaOf(s.body)?.total ?? 0) <= (metaOf(r.body)?.total ?? 0) : null,
    fields: shape(rows),
  };
});

await probe("appointment_cancellation_reasons: fields", async () => {
  const r = await get("appointment_cancellation_reasons", { per_page: 5 });
  return { status: r.status, meta: metaOf(r.body), root_keys: r.body ? Object.keys(r.body) : null, fields: shape(r.body?.appointment_cancellation_reasons) };
});

await probe("acquisition_sources: fields (is there a 'name'?)", async () => {
  const r = await get("acquisition_sources", { per_page: 5 });
  return { status: r.status, meta: metaOf(r.body), root_keys: r.body ? Object.keys(r.body) : null, fields: shape(r.body?.acquisition_sources) };
});

summary();
