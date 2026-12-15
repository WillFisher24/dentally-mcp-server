import { test } from "node:test";
import assert from "node:assert/strict";
import { TtlCache } from "../src/cache.js";
import { ConfigError, loadConfig } from "../src/config.js";
import { ENDPOINTS, pick } from "../src/endpoints.js";
import { clock, fixture } from "./helpers.js";

// ---- cache ----------------------------------------------------------------

test("cache: list entries live 10 minutes, reference entries 24 hours", () => {
  const c = clock();
  const cache = new TtlCache(c.now);
  cache.set("a", 1, "list");
  cache.set("b", 2, "reference");
  c.advance(10 * 60_000 - 1);
  assert.equal(cache.get("a"), 1);
  c.advance(1);
  assert.equal(cache.get("a"), undefined);
  assert.equal(cache.get("b"), 2);
  c.advance(24 * 60 * 60_000);
  assert.equal(cache.get("b"), undefined);
  assert.equal(cache.list().length, 0);
});

// ---- config ---------------------------------------------------------------

test("config: token required, uk default, budget default 30, detail off", () => {
  assert.throws(() => loadConfig({}), ConfigError);
  assert.throws(() => loadConfig({ DENTALLY_TOKEN: "   " }), ConfigError);
  const c = loadConfig({ DENTALLY_TOKEN: "t" });
  assert.equal(c.region, "uk");
  assert.equal(c.baseUrl, "https://api.dentally.co/v1");
  assert.equal(c.budgetPerHour, 30);
  assert.equal(c.allowPatientDetail, false);
});

test("config: region and budget validation", () => {
  assert.equal(loadConfig({ DENTALLY_TOKEN: "t", DENTALLY_REGION: "IE" }).region, "ie");
  assert.equal(loadConfig({ DENTALLY_TOKEN: "t", DENTALLY_REGION: "sandbox" }).baseUrl, "https://api.sandbox.dentally.co/v1");
  assert.throws(() => loadConfig({ DENTALLY_TOKEN: "t", DENTALLY_REGION: "mars" }), /not supported/);
  assert.equal(loadConfig({ DENTALLY_TOKEN: "t", DENTALLY_BUDGET_PER_HOUR: "12" }).budgetPerHour, 12);
  for (const bad of ["0", "-5", "2.5", "abc", "5000"]) {
    assert.throws(() => loadConfig({ DENTALLY_TOKEN: "t", DENTALLY_BUDGET_PER_HOUR: bad }), ConfigError, bad);
  }
  assert.equal(loadConfig({ DENTALLY_TOKEN: "t", DENTALLY_ALLOW_PATIENT_DETAIL: "1" }).allowPatientDetail, true);
  assert.equal(loadConfig({ DENTALLY_TOKEN: "t", DENTALLY_ALLOW_PATIENT_DETAIL: "yes" }).allowPatientDetail, false);
});

// ---- allowlists -----------------------------------------------------------

test("allowlist: appointment drops notes, treatment, metadata and practitioner_name", () => {
  const row = pick(fixture("appointment.json"), ENDPOINTS.appointments.fields);
  for (const k of ["notes", "treatment", "metadata", "practitioner_name", "uuid"]) assert.ok(!(k in row), k);
  assert.equal(row.reason, "FCA");
  assert.equal(row.patient_id, 12345);
  assert.equal(row.cancelled_at, null);
});

test("allowlist: practitioner keeps display name only from the nested user", () => {
  const body = fixture<{ practitioners: unknown[] }>("practitioners.json");
  const row = pick(body.practitioners[0], ENDPOINTS.practitioners.fields);
  assert.deepEqual(row, { id: 101, active: true, site_id: "b1a1", user: { first_name: "Alex", last_name: "Example" } });
});

test("allowlist: payment drops free-text references, and nested extras inside explanations", () => {
  const row = pick(fixture("payment.json"), ENDPOINTS.payments.fields);
  assert.ok(!("reference" in row));
  assert.ok(!("transaction_number" in row));
  assert.deepEqual(row.explanations, [{ invoice_id: 555, amount: "150.0" }]);
});

test("allowlist: a scalar rule never lets an object or array through", () => {
  const spec = { id: true, reason: true } as const;
  assert.deepEqual(pick({ id: 1, reason: { secret: "x" } }, spec), { id: 1 });
  assert.deepEqual(pick({ id: 1, reason: ["x"] }, spec), { id: 1 });
  assert.deepEqual(pick({ id: 1, newField: "y" }, spec), { id: 1 });
  assert.deepEqual(pick(null, spec), {});
});

test("allowlist: no endpoint lists a clinical or contact field", () => {
  const banned = /note|medical|medication|history|chart|treatment|email|phone|address_line|postcode|date_of_birth|dob|last_name|patient_name/i;
  // patients keeps date_of_birth only to compute an age band (tested in privacy tests);
  // patients_detail is the opt-in DENTALLY_ALLOW_PATIENT_DETAIL list and is checked separately.
  // practitioners.user.last_name is a staff display name, not patient data.
  const allowed: Record<string, string[]> = { patients: ["date_of_birth"], "practitioners.user": ["last_name"] };
  const walk = (spec: object, path: string) => {
    for (const [k, v] of Object.entries(spec)) {
      if (allowed[path]?.includes(k)) continue;
      assert.doesNotMatch(k, banned, `${path}.${k}`);
      if (typeof v === "object") walk(v, `${path}.${k}`);
    }
  };
  for (const [name, def] of Object.entries(ENDPOINTS)) if (name !== "patients_detail") walk(def.fields, name);
});

test("allowlist: even the detail list never carries clinical fields", () => {
  const clinical = /note|medical|medication|history|chart|treatment|nhs_number|ni_number|pps/i;
  for (const k of Object.keys(ENDPOINTS.patients_detail.fields)) assert.doesNotMatch(k, clinical, k);
});
