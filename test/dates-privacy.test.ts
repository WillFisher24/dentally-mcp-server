import { test } from "node:test";
import assert from "node:assert/strict";
import { outcomeOf, reasonMatcher } from "../src/data/appointments.js";
import { addDays, isDate, localDate, localMidnightUtc, range, windows } from "../src/dates.js";
import { ageBand, initial, patientView } from "../src/privacy.js";

const iso = (t: number) => new Date(t).toISOString();

test("dates: local midnight in GMT and BST, and across the clock changes", () => {
  assert.equal(iso(localMidnightUtc("2026-12-01", "Europe/London")), "2026-12-01T00:00:00.000Z");
  assert.equal(iso(localMidnightUtc("2026-07-01", "Europe/London")), "2026-06-30T23:00:00.000Z");
  assert.equal(iso(localMidnightUtc("2026-03-29", "Europe/London")), "2026-03-29T00:00:00.000Z"); // clocks go forward at 01:00
  assert.equal(iso(localMidnightUtc("2026-03-30", "Europe/London")), "2026-03-29T23:00:00.000Z");
  assert.equal(iso(localMidnightUtc("2026-10-25", "Europe/London")), "2026-10-24T23:00:00.000Z"); // clocks go back at 02:00
  assert.equal(iso(localMidnightUtc("2026-10-26", "Europe/London")), "2026-10-26T00:00:00.000Z");
  assert.equal(localDate(Date.parse("2026-06-30T23:30:00Z"), "Europe/London"), "2026-07-01");
});

test("dates: validation, windows, arithmetic", () => {
  assert.equal(isDate("2026-02-29"), false);
  assert.equal(isDate("2028-02-29"), true);
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
  assert.deepEqual(windows("2026-01-01", "2026-01-10", 4), [
    { from: "2026-01-01", to: "2026-01-04" },
    { from: "2026-01-05", to: "2026-01-08" },
    { from: "2026-01-09", to: "2026-01-10" },
  ]);
  const r = range("2026-11-01", "2026-11-30", "Europe/London", { maxDays: 31 });
  assert.equal(r.days, 30);
  assert.equal(iso(r.endMs), "2026-12-01T00:00:00.000Z");
});

test("privacy: initial and age band", () => {
  assert.equal(initial(" sam"), "S.");
  assert.equal(initial(""), null);
  assert.equal(ageBand("1980-06-01", "2026-12-14"), "40-49");
  assert.equal(ageBand("1980-12-15", "2026-12-14"), "40-49"); // 45, birthday tomorrow
  assert.equal(ageBand("2010-01-01", "2026-12-14"), "under 18");
  assert.equal(ageBand("2000-01-01", "2026-12-14"), "18-29");
  assert.equal(ageBand("1950-01-01", "2026-12-14"), "70+");
  assert.equal(ageBand("nonsense", "2026-12-14"), null);
});

test("privacy: default view drops the name and date of birth even if the row has them", () => {
  const v = patientView({ id: 5, first_name: "Jo", last_name: "X", date_of_birth: "1990-01-01", email_address: "e" }, false, "2026-12-14");
  assert.deepEqual(Object.keys(v).sort(), ["active", "age_band", "created_at", "initial", "patient_id", "site_id"]);
});

test("outcome rule follows Dentally's documented states", () => {
  const now = Date.parse("2026-12-14T10:00:00Z");
  const at = (over: Record<string, unknown>) => outcomeOf({ start_time: "2026-11-01T10:00:00Z", ...over }, now);
  assert.equal(at({ state: "Completed" }), "attended");
  assert.equal(at({ state: "In surgery" }), "attended");
  assert.equal(at({ state: "Arrived" }), "attended");
  assert.equal(at({ state: "Cancelled" }), "cancelled");
  assert.equal(at({ state: "Did not attend" }), "dna");
  assert.equal(at({ state: "Pending" }), "not_recorded");
  assert.equal(at({ state: "Confirmed", did_not_attend_at: "2026-11-01T11:00:00Z" }), "dna");
  assert.equal(outcomeOf({ state: "Confirmed", start_time: "2027-01-01T10:00:00Z" }, now), "upcoming");
});

test("reason matching: substring or exact, case and spacing ignored", () => {
  const sub = reasonMatcher({ reason_contains: "consult" });
  assert.equal(sub("TCO  CONSULTATION"), true);
  assert.equal(sub("Exam"), false);
  const exact = reasonMatcher({ reasons: ["implant surgery"] });
  assert.equal(exact("IMPLANT SURGERY"), true);
  assert.equal(exact("POST IMPLANT SURGERY REVIEW"), false);
  assert.equal(reasonMatcher({})("anything"), true);
});
