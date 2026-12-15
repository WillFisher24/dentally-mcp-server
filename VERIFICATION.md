# Live verification

dentally-mcp was built and unit-tested against a simulated Dentally API, then
run against a **real, live Dentally practice account**. This page covers what
was checked on that account, how, what it changed in the code, and what is
still unverified.

The practice is not named, and none of its figures appear here. The practice
owner's permission covered testing, not publishing.

## The run

| | |
|---|---|
| Date | 15 December 2026 |
| Account | A live single-site practice, Dentally Ireland region (`api.dentally.co`, `DENTALLY_REGION=ie`), 30+ practitioners on record |
| Token | Personal API token, scopes all `:read` (`user:read practice:read appointment:read correspondence:read patient:read`). No financials scope. |
| Allowance | 100 requests/hour, shared with the practice's own integrations |
| Server budget | `DENTALLY_BUDGET_PER_HOUR=30` (the default) |
| Requests | About 55 over two clock hours, all GET. The practice never had fewer than 45 of its 100 left. |
| Method | 1. `scripts/probe-live.mjs`: one small request per open question, printing field **names** and counts, never values. 2. Every tool called once through a real MCP client over stdio, for a one-week range. 3. Three of the tools' figures checked by hand against Dentally's own screens. |

## Result

All ten tools answered without an error. The three figures checked by hand
matched Dentally's own screens **exactly**:

1. Patient appointments in the week, split into attended, cancelled and did
   not attend (`appointments_summary`).
2. New patient records created in the week (`new_patients_summary`).
3. Consultations booked in the week, by reason (`consultation_funnel`).

| Tool | Live result |
|---|---|
| `practice_overview` | Correct site, active and inactive practitioner counts |
| `rate_budget` | Showed the practice's shared allowance from Dentally's headers |
| `appointments_summary` | Matched Dentally |
| `cancellations_and_dnas` | Ran; late cancellations and lost chair time computed |
| `new_patients_summary` | Matched Dentally, including acquisition source names |
| `consultation_funnel` | Matched Dentally. The "paid" stage said, correctly, that the token cannot read payments. |
| `revenue_summary` | Said, correctly, that invoices and payments are not available on this token. No figures. |
| `find_patients_without_rebooking` | Ran from cached data, costing no requests |
| `find_appointments` | Ran from cached data, costing no requests |
| `get_patient` | Returned only an initial and an age band (patient detail off) |

The server used 26 of its 30-request budget for the whole set, and later
calls were answered from its cache.

## What the live account confirmed

- **Rate-limit headers.** `x-ratelimit-limit`, `x-ratelimit-remaining` and
  `x-ratelimit-reset` (epoch seconds) come on normal responses, along with
  `x-oauth-scopes`. The allowance resets at the top of the UTC hour on both a
  100/hour and a 3,600/hour token.
- **`GET /rate_limit` is free.** It does not use up the allowance. It answers
  with `resources.core {limit, remaining, reset}` and sends no rate-limit
  headers.
- **Scopes.** A read-only token lists only `*:read` scopes. A bare scope such
  as `patient` also grants writes, so the probe refuses any token with a
  scope that does not end in `:read`.
- **Paging.** `per_page=100` is honoured. `/practitioners`, `/appointments`
  and `/appointment_cancellation_reasons` send `meta.total_pages`. `/sites`,
  `/patients` and `/acquisition_sources` send only `{total, page}`, so the
  server works out the page count from `total`.
- **Appointments.** States are `Pending`, `Confirmed`, `Completed`,
  `Cancelled` and `Did not attend`. Rows carry `practitioner_site_id` but no
  `site_id`. Some rows have no patient: these are diary blocks, and the tools
  leave them out.
- **The `after` / `before` filter on `/appointments` is not strictly on
  start time.** For a one-week window Dentally also returned appointments that
  start outside it. The tools filter on `start_time` again after fetching,
  which is why their figures matched.
- **Patients.** `created_after` filters as documented. `/acquisition_sources`
  has a `name` field.
- **Ireland region.** Ireland tokens use the same host as the UK.

## What it changed

Four corrections, each now covered by the tests (76 passing):

1. The site's town field is `town`, not `address_town`. Before the fix, every
   site's town showed blank.
2. `/sites` and `/patients` were marked as sending `total_pages` when they do
   not. Nothing broke, because the server already fell back to `total`, but
   the flags now match the API.
3. The probe script read a missing `x-ratelimit-remaining` header (on
   `/rate_limit`) as "0 left" and stopped. A missing header now means
   "unknown".
4. The probe's write-access check only caught scope names containing words
   like "write" or "delete". It now refuses any scope that does not end in
   `:read`.

## Not yet verified

- **Money.** `revenue_summary`, the "paid" stage of `consultation_funnel`,
  and `get_patient`'s payments need a token with `financials:read`. Still
  open: the date filters on `/invoices` and `/payments`, and how the figures
  compare with Dentally's financial reports.
- **The site filter on a multi-site practice.** The account has one site, so
  the `site_id` filter on appointments could not be shown to narrow results.
- **Archived patients.** It is not yet known whether `/patients` includes
  archived records. This would affect new-patient counts.
- **Other markets.** Only the UK and Ireland hosts are confirmed.
- **Recorded fixtures.** The tests still run on hand-made data. No live
  responses have been saved as fixtures yet. Any saved later will go through
  `scripts/check-fixtures.mjs`, which blocks unscrubbed data.

## Repeating it

```
# .env.local (gitignored): DENTALLY_TOKEN=<a read-only token>
node scripts/probe-live.mjs            # about 13 GETs; prints names and counts only
```

The probe refuses to run during clinic hours (London, weekdays 07:00–19:00,
Saturdays 07:00–14:30) unless you pass `--daytime`, because the allowance is
shared with the practice's own systems. It stops on the first rate-limit
answer, on a 401, or when the shared allowance drops below 40%.
