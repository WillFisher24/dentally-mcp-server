import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server.js";
import { practiceOverview } from "../src/tools/practiceOverview.js";
import { rateBudget } from "../src/tools/rateBudget.js";
import { fixture, makeClient, type Routes } from "./helpers.js";

const routes: Routes = {
  sites: { body: fixture("sites.json"), headers: { "x-ratelimit-remaining": "95", "x-ratelimit-limit": "100" } },
  practitioners: { body: fixture("practitioners.json") },
  appointment_reasons: { body: fixture("appointment_reasons.json") },
};

const textOf = (r: { content: { type: string; text?: string }[] }) => r.content.map((c) => c.text ?? "").join("");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = (r: { content: { type: string; text?: string }[] }): any => JSON.parse(textOf(r));

test("practice_overview: sites, active practitioners, active reasons in position order", async () => {
  const { client, calls } = makeClient(routes);
  const r = await practiceOverview(client);
  assert.equal(r.isError, undefined);
  const out = json(r);

  assert.equal(out.sites.total, 3);
  assert.equal(out.sites.active_count, 2);
  assert.equal(out.sites.inactive_count, 1);
  assert.deepEqual(out.sites.active[0], { id: "b1a1", name: "Example Dental Riverside", nickname: "Riverside", town: "Exampleton" });
  assert.equal(out.sites.inactive, undefined);

  assert.deepEqual(out.practitioners.active, [
    { id: 101, name: "Alex Example", site_id: "b1a1" },
    { id: 102, name: "Sam Sample", site_id: "b1a2" },
  ]);
  assert.equal(out.practitioners.inactive_count, 1);

  assert.deepEqual(out.appointment_reasons.active.map((x: { reason: string }) => x.reason), ["FCA", "Exam", "Hygiene", "TCO Consultation"]);
  assert.equal(out.appointment_reasons.deleted_count, 1);

  assert.equal(out.cost.requests_sent, 3);
  assert.equal(out.cost.budget_left_this_hour, 27);
  assert.equal(calls.length, 3);

  // Nothing outside the allowlist reached the output.
  const text = textOf(r);
  for (const leak of ["REDACTED", "gdc_number", "uda_target", "email", "colour"]) assert.ok(!text.includes(leak), leak);
});

test("practice_overview: second call is free (cached 24h)", async () => {
  const { client, calls } = makeClient(routes);
  await practiceOverview(client);
  const again = json(await practiceOverview(client));
  assert.equal(again.cost.requests_sent, 0);
  assert.equal(again.cost.answered_from_cache, true);
  assert.equal(calls.length, 3);
});

test("practice_overview: include_inactive lists inactive sites and practitioners", async () => {
  const { client } = makeClient(routes);
  const out = json(await practiceOverview(client, { includeInactive: true }));
  assert.deepEqual(out.sites.inactive.map((s: { id: string }) => s.id), ["b1a3"]);
  assert.deepEqual(out.practitioners.inactive, [{ id: 103, name: "Former Colleague", site_id: "b1a1" }]);
});

test("practice_overview: a 403 section says 'not available on this token', the rest still answers", async () => {
  const { client } = makeClient({ ...routes, practitioners: { status: 403, body: { message: "Forbidden" } } });
  const r = await practiceOverview(client);
  assert.equal(r.isError, undefined);
  const out = json(r);
  assert.equal(out.practitioners.available, false);
  assert.match(out.practitioners.note, /not available on this token/);
  assert.equal(out.sites.active_count, 2);
  assert.equal(out.appointment_reasons.active_count, 4);
});

test("practice_overview: refuses before spending anything when the budget cannot cover all 3", async () => {
  const { client, calls } = makeClient(routes, { budgetPerHour: 2 });
  const r = await practiceOverview(client);
  assert.equal(r.isError, true);
  assert.match(textOf(r), /needs about 3 requests/);
  assert.equal(calls.length, 0);
});

test("practice_overview: rate limited mid-way returns a clean error, no retry", async () => {
  const { client, calls } = makeClient({ ...routes, practitioners: { status: 429, body: {} } });
  const r = await practiceOverview(client);
  assert.equal(r.isError, true);
  assert.match(textOf(r), /hourly API allowance is used up/);
  assert.equal(calls.length, 2);
});

test("rate_budget: costs nothing and reports usage, the shared reading and the cache", async () => {
  const { client, calls } = makeClient(routes);
  const before = json(await rateBudget(client));
  assert.equal(before.this_server.used_last_hour, 0);
  assert.equal(before.practice_shared_allowance.remaining, null);
  assert.equal(before.cache.entries, 0);

  await practiceOverview(client);
  const after = json(await rateBudget(client));
  assert.equal(after.this_server.budget_per_hour, 30);
  assert.equal(after.this_server.used_last_hour, 3);
  assert.equal(after.this_server.left_last_hour, 27);
  assert.equal(after.practice_shared_allowance.remaining, 95);
  assert.equal(after.practice_shared_allowance.limit, 100);
  assert.equal(after.practice_shared_allowance.kept_free_for_other_tools, 20);
  assert.equal(after.cache.entries, 3);
  assert.ok(after.cache.items.every((i: { kind: string }) => i.kind === "reference"));
  assert.equal(calls.length, 3, "rate_budget itself sent nothing");
});

test("end to end over MCP: tools listed as read-only, both callable", async () => {
  const { client: dentally } = makeClient(routes);
  const server = createServer(dentally);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const mcp = new Client({ name: "test", version: "0" });
  await mcp.connect(b);

  const { tools } = await mcp.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    "appointments_summary",
    "cancellations_and_dnas",
    "consultation_funnel",
    "find_appointments",
    "find_patients_without_rebooking",
    "get_patient",
    "new_patients_summary",
    "practice_overview",
    "rate_budget",
    "revenue_summary",
  ]);
  for (const t of tools) assert.equal(t.annotations?.readOnlyHint, true, t.name);

  const overview = await mcp.callTool({ name: "practice_overview", arguments: {} });
  assert.equal(json(overview as never).sites.active_count, 2);
  const budget = await mcp.callTool({ name: "rate_budget", arguments: {} });
  assert.equal(json(budget as never).this_server.used_last_hour, 3);

  await mcp.close();
  await server.close();
});

test("read-only: no source file sends anything but GET", () => {
  const srcDir = new URL("../../src/", import.meta.url);
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith(".ts")) files.push(p);
    }
  };
  walk(fileURLToPath(srcDir));
  assert.ok(files.length > 5);
  for (const f of files) {
    const src = readFileSync(f, "utf8");
    assert.doesNotMatch(src, /method:\s*["'](POST|PUT|PATCH|DELETE)["']/i, f);
    assert.doesNotMatch(src, /method:\s*["'](?!GET["'])/, f);
  }
  const client = readFileSync(files.find((f) => f.endsWith("client.ts"))!, "utf8");
  assert.equal((client.match(/fetchImpl\(/g) ?? []).length, 1, "exactly one fetch call site");
  assert.match(client, /method:\s*"GET"/);
});
