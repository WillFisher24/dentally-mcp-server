import { test } from "node:test";
import assert from "node:assert/strict";
import { BudgetRefused, NotAvailable, RateLimited, TokenRejected, TooLarge, UpstreamError } from "../src/errors.js";
import { clock, fixture, makeClient, payments, TEST_TOKEN } from "./helpers.js";

const page = (rows: unknown[], meta?: object) => ({ body: { appointments: rows, ...(meta ? { meta } : {}) } });
const appt = (id: number) => ({ ...fixture<object>("appointment.json"), id });

test("sends GET with Bearer token to the region base URL, per_page=100", async () => {
  const { client, calls } = makeClient({ sites: { body: fixture("sites.json") } });
  await client.list("sites");
  assert.equal(calls.length, 1);
  const c = calls[0]!;
  assert.equal(c.method, "GET");
  assert.equal(c.url.origin + c.url.pathname, "https://api.dentally.co/v1/sites");
  assert.equal(c.url.searchParams.get("page"), "1");
  assert.equal(c.url.searchParams.get("per_page"), "100");
  assert.equal(c.headers["authorization"], `Bearer ${TEST_TOKEN}`);
  assert.match(c.headers["user-agent"]!, /^dentally-mcp\//);
});

test("rows come back allowlisted", async () => {
  const { client } = makeClient({ sites: { body: fixture("sites.json") } });
  const r = await client.list("sites");
  assert.equal(r.rows.length, 3);
  assert.deepEqual(Object.keys(r.rows[0]!).sort(), ["active", "id", "name", "nickname", "town"]);
  assert.equal(r.total, 3);
});

test("cache: a second identical call sends nothing", async () => {
  const c = clock();
  const { client, calls } = makeClient({ sites: { body: fixture("sites.json") } }, { now: c.now });
  const a = await client.list("sites");
  const b = await client.list("sites");
  assert.equal(a.requests, 1);
  assert.equal(b.requests, 0);
  assert.equal(calls.length, 1);
  assert.equal(client.budget.usedLastHour(), 1);
  // reference data: still cached after 23 hours, refetched after 24
  c.advance(23 * 3600_000);
  await client.list("sites");
  assert.equal(calls.length, 1);
  c.advance(3600_000);
  await client.list("sites");
  assert.equal(calls.length, 2);
});

test("cache: list data expires after 10 minutes", async () => {
  const c = clock();
  const { client, calls } = makeClient({ appointments: page([appt(1)], { total: 1, total_pages: 1 }) }, { now: c.now });
  await client.list("appointments", { after: "2026-11-01" });
  c.advance(9 * 60_000);
  await client.list("appointments", { after: "2026-11-01" });
  assert.equal(calls.length, 1);
  c.advance(60_000);
  await client.list("appointments", { after: "2026-11-01" });
  assert.equal(calls.length, 2);
  // different params are a different cache entry
  await client.list("appointments", { after: "2026-10-01" });
  assert.equal(calls.length, 3);
});

test("paging with meta.total_pages reads every page", async () => {
  const { client, calls } = makeClient({
    "appointments?page=1": page([appt(1), appt(2)], { total: 5, total_pages: 3 }),
    "appointments?page=2": page([appt(3), appt(4)], { total: 5, total_pages: 3 }),
    "appointments?page=3": page([appt(5)], { total: 5, total_pages: 3 }),
  });
  const r = await client.list("appointments");
  assert.deepEqual(r.rows.map((x) => x.id), [1, 2, 3, 4, 5]);
  assert.equal(r.pages, 3);
  assert.equal(r.requests, 3);
  assert.equal(calls.length, 3);
});

test("paging: refuses the whole walk up front when total_pages would exceed the budget", async () => {
  const { client, calls } = makeClient(
    { "appointments?page=1": page([appt(1)], { total: 900, total_pages: 9 }) },
    { budgetPerHour: 5 },
  );
  await assert.rejects(client.list("appointments"), (e: unknown) => {
    assert.ok(e instanceof BudgetRefused);
    assert.match(e.userMessage, /needs about 8 requests/);
    return true;
  });
  assert.equal(calls.length, 1, "only page 1 was read; pages 2-9 were never requested");
});

test("paging: refuses a walk longer than maxPagesPerCall with a narrowing suggestion", async () => {
  const { client, calls } = makeClient(
    { "appointments?page=1": page([appt(1)], { total: 5000, total_pages: 50 }) },
    { maxPagesPerCall: 20 },
  );
  await assert.rejects(client.list("appointments"), (e: unknown) => e instanceof TooLarge && /50 pages/.test(e.userMessage));
  assert.equal(calls.length, 1);
});

test("/payments: no total_pages, so page until a short page", async () => {
  const { client, calls } = makeClient({
    "payments?page=1": { body: { payments: payments(100, 1) } },
    "payments?page=2": { body: { payments: payments(100, 101) } },
    "payments?page=3": { body: { payments: payments(37, 201) } },
    "payments?page=4": { body: { payments: payments(100, 999) } }, // must never be read
  });
  const r = await client.list("payments");
  assert.equal(r.rows.length, 237);
  assert.equal(r.pages, 3);
  assert.equal(calls.length, 3);
  assert.equal(r.total, null);
  assert.ok(!("reference" in r.rows[0]!));
});

test("/payments: an exactly-full last page costs one extra (empty) request, then stops", async () => {
  const { client, calls } = makeClient({
    "payments?page=1": { body: { payments: payments(100) } },
    "payments?page=2": { body: { payments: [] } },
  });
  const r = await client.list("payments");
  assert.equal(r.rows.length, 100);
  assert.equal(calls.length, 2);
});

test("/payments: stops at maxPagesPerCall instead of walking forever", async () => {
  const { client, calls } = makeClient({ payments: { body: { payments: payments(100) } } }, { maxPagesPerCall: 4 });
  await assert.rejects(client.list("payments"), TooLarge);
  assert.equal(calls.length, 4);
});

test("403 (not a rate limit) maps to 'not available on this token'", async () => {
  const { client, calls } = makeClient({ practitioners: { status: 403, body: { message: "Forbidden" } } });
  await assert.rejects(client.list("practitioners"), (e: unknown) => {
    assert.ok(e instanceof NotAvailable);
    assert.match(e.userMessage, /not available on this token/);
    return true;
  });
  assert.equal(calls.length, 1, "never retried");
});

for (const [label, resp] of [
  ["429", { status: 429, body: {} }],
  ["403 Rate limit exceeded", { status: 403, body: { type: "invalid_access_error", message: "Rate limit exceeded" } }],
] as const) {
  test(`${label}: refuses cleanly, never retries, and pauses until the reset`, async () => {
    const c = clock("2026-12-14T10:15:00.000Z");
    const { client, calls } = makeClient({ sites: resp, appointment_reasons: { body: fixture("appointment_reasons.json") } }, { now: c.now });
    await assert.rejects(client.list("sites"), (e: unknown) => {
      assert.ok(e instanceof RateLimited);
      assert.match(e.userMessage, /until after 11:00 UTC/);
      assert.match(e.userMessage, /Nothing was retried/);
      return true;
    });
    assert.equal(calls.length, 1);
    // Any other call is refused without touching the network.
    await assert.rejects(client.list("appointment_reasons"), BudgetRefused);
    assert.equal(calls.length, 1);
    // After the reset it works again.
    c.set("2026-12-14T11:00:05.000Z");
    await client.list("appointment_reasons");
    assert.equal(calls.length, 2);
  });
}

test("401 maps to a token message mentioning expiry", async () => {
  const { client } = makeClient({ sites: { status: 401, body: {} } });
  await assert.rejects(client.list("sites"), (e: unknown) => e instanceof TokenRejected && /90 days/.test(e.userMessage));
});

test("413 suggests a shorter range; 500 is reported, not retried", async () => {
  const a = makeClient({ payments: { status: 413, text: "taking too long" } });
  await assert.rejects(a.client.list("payments"), (e: unknown) => e instanceof TooLarge && /shorter date range/.test(e.userMessage));
  const b = makeClient({ sites: { status: 500, text: "oops" } });
  await assert.rejects(b.client.list("sites"), UpstreamError);
  assert.equal(b.calls.length, 1);
});

test("reads the shared allowance from response headers and keeps the floor free", async () => {
  const { client, calls } = makeClient({
    sites: { body: fixture("sites.json"), headers: { "x-ratelimit-remaining": "20", "x-ratelimit-limit": "100" } },
    practitioners: { body: fixture("practitioners.json") },
  });
  await client.list("sites");
  assert.equal(client.budget.sharedRemaining(), 20);
  // Floor for a 100 limit is 20: the practice keeps those, so nothing more is sent.
  await assert.rejects(client.list("practitioners"), (e: unknown) => e instanceof BudgetRefused && /shared Dentally allowance is low/.test(e.userMessage));
  assert.equal(calls.length, 1);
  // Cached data is still free.
  await client.list("sites");
  assert.equal(calls.length, 1);
});

test("the token never appears in an error message", async () => {
  const routes = {
    sites: { status: 500, text: `echo ${TEST_TOKEN}` },
    practitioners: { status: 403, text: `nope ${TEST_TOKEN}` },
    appointment_reasons: { status: 401, text: TEST_TOKEN },
  };
  const { client } = makeClient(routes);
  for (const name of ["sites", "practitioners", "appointment_reasons"] as const) {
    await assert.rejects(client.list(name), (e: unknown) => {
      assert.ok(!String((e as Error).message).includes(TEST_TOKEN));
      return true;
    });
  }
});

test("X-RateLimit-Reset (epoch seconds) decides when a shared reading goes stale and when a pause ends", async () => {
  const c = clock("2026-12-14T10:15:00.000Z");
  const reset = Date.parse("2026-12-14T10:40:00.000Z") / 1000;
  const { client } = makeClient(
    { sites: { body: fixture("sites.json"), headers: { "x-ratelimit-remaining": "5", "x-ratelimit-limit": "100", "x-ratelimit-reset": String(reset) } } },
    { now: c.now },
  );
  await client.list("sites");
  assert.equal(client.budget.sharedRemaining(), 5);
  assert.equal(client.budget.snapshot().shared.resetsAt, "2026-12-14T10:40:00.000Z");
  c.set("2026-12-14T10:40:01.000Z");
  assert.equal(client.budget.sharedRemaining(), null, "reading from before the documented reset is ignored");
});

test("429 with Retry-After pauses for exactly that long", async () => {
  const c = clock("2026-12-14T10:15:00.000Z");
  const { client, calls } = makeClient(
    { sites: { status: 429, body: {}, headers: { "retry-after": "120" } }, appointment_reasons: { body: fixture("appointment_reasons.json") } },
    { now: c.now },
  );
  await assert.rejects(client.list("sites"), (e: unknown) => e instanceof RateLimited && /10:17 UTC/.test(e.userMessage));
  c.set("2026-12-14T10:17:01.000Z");
  await client.list("appointment_reasons");
  assert.equal(calls.length, 2);
});

test("getOne: by-id read is allowlisted and cached", async () => {
  const { client, calls } = makeClient({ "patients/42": { body: { patient: { id: 42, first_name: "x", email_address: "REDACTED-EMAIL", notes: "REDACTED" } } } });
  const a = await client.getOne("patients", 42);
  assert.deepEqual(a.row, { id: 42, first_name: "x" });
  const b = await client.getOne("patients", 42);
  assert.equal(b.requests, 0);
  assert.equal(calls.length, 1);
});
