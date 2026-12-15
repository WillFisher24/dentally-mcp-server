import { test } from "node:test";
import assert from "node:assert/strict";
import { BudgetGuard, nextUtcHour, sharedFloor } from "../src/budget.js";
import { clock } from "./helpers.js";

const MIN = 60_000;

test("counts its own requests in a rolling hour", () => {
  const c = clock();
  const b = new BudgetGuard(3, c.now);
  for (let i = 0; i < 3; i++) {
    assert.equal(b.canSpend(1).ok, true);
    b.record();
    c.advance(10 * MIN);
  }
  assert.equal(b.usedLastHour(), 3);
  const refused = b.canSpend(1);
  assert.equal(refused.ok, false);
  assert.match(refused.reason!, /budget has 0 left/);
  assert.match(refused.reason!, /DENTALLY_BUDGET_PER_HOUR=3/);

  // First request was at t0; after t0+60min it drops out.
  c.advance(30 * MIN + 1);
  assert.equal(b.usedLastHour(), 2);
  assert.equal(b.canSpend(1).ok, true);
});

test("refuses a multi-request walk up front with the cost in the message", () => {
  const b = new BudgetGuard(30, clock().now);
  const r = b.canSpend(31);
  assert.equal(r.ok, false);
  assert.match(r.reason!, /needs about 31 requests/);
  assert.match(r.reason!, /30 left/);
  assert.equal(b.canSpend(30).ok, true);
  assert.equal(b.canSpend(0).ok, true);
});

test("keeps a floor of the practice's shared allowance free", () => {
  const c = clock("2026-12-14T10:15:00.000Z");
  const b = new BudgetGuard(30, c.now);
  b.observe(new Headers({ "x-ratelimit-remaining": "25", "x-ratelimit-limit": "100" }));
  // floor for limit 100 is 20; 25 - 5 = 20 is fine, 25 - 6 is not
  assert.equal(sharedFloor(100), 20);
  assert.equal(b.canSpend(5).ok, true);
  const r = b.canSpend(6);
  assert.equal(r.ok, false);
  assert.match(r.reason!, /shared Dentally allowance is low \(25 left/);
});

test("ignores a shared reading from before the hourly reset", () => {
  const c = clock("2026-12-14T10:55:00.000Z");
  const b = new BudgetGuard(30, c.now);
  b.observe(new Headers({ "x-ratelimit-remaining": "3", "x-ratelimit-limit": "100" }));
  assert.equal(b.canSpend(1).ok, false);
  c.set("2026-12-14T11:00:01.000Z");
  assert.equal(b.sharedRemaining(), null);
  assert.equal(b.canSpend(1).ok, true);
});

test("after Dentally says rate limited, nothing is sent until the next reset", () => {
  const c = clock("2026-12-14T10:15:00.000Z");
  const b = new BudgetGuard(30, c.now);
  b.markRateLimited();
  const r = b.canSpend(1);
  assert.equal(r.ok, false);
  assert.match(r.reason!, /until after 11:00 UTC/);
  c.set("2026-12-14T10:59:59.000Z");
  assert.equal(b.canSpend(1).ok, false);
  c.set("2026-12-14T11:00:00.000Z");
  assert.equal(b.canSpend(1).ok, true);
  assert.equal(b.snapshot().cooldownUntil, null);
});

test("snapshot reports usage and the header reading", () => {
  const c = clock("2026-12-14T10:15:00.000Z");
  const b = new BudgetGuard(30, c.now);
  b.record();
  b.observe(new Headers({ "x-ratelimit-remaining": "88", "x-ratelimit-limit": "100" }));
  const s = b.snapshot();
  assert.equal(s.usedLastHour, 1);
  assert.equal(s.leftLastHour, 29);
  assert.equal(s.nextSlotFreesAt, "2026-12-14T11:15:00.000Z");
  assert.deepEqual(s.shared, {
    remaining: 88,
    limit: 100,
    seenAt: "2026-12-14T10:15:00.000Z",
    current: true,
    resetsAt: "2026-12-14T11:00:00.000Z",
    floorKeptFree: 20,
  });
});

test("nextUtcHour", () => {
  assert.equal(new Date(nextUtcHour(Date.parse("2026-12-14T10:15:00Z"))).toISOString(), "2026-12-14T11:00:00.000Z");
  assert.equal(new Date(nextUtcHour(Date.parse("2026-12-14T23:59:59Z"))).toISOString(), "2026-12-15T00:00:00.000Z");
});
