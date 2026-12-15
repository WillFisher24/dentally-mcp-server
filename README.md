# dentally-mcp

A **read-only** [MCP](https://modelcontextprotocol.io) server for
[Dentally](https://dentally.com), the UK dental practice management system.
It lets Claude (or any MCP client) answer questions about your practice,
such as "how many consultations did we book last month, how many turned up,
and how many went on to treatment?", without being able to change anything.

> Status: v0.2, all ten tools built, tested against a simulated Dentally, and
> **run against a live practice account** (15 Dec 2026, read-only). Three
> figures matched Dentally's own screens exactly. The money tools are not yet
> verified. See [VERIFICATION.md](VERIFICATION.md). On npm as
> [`dentally-mcp`](https://www.npmjs.com/package/dentally-mcp).

## Why it is careful with requests

Since October 2026, Dentally personal API tokens get **100 requests per hour
per site, shared by every token at the practice**. If an AI tool spends that
allowance, the practice's other integrations stop working. So this server:

- spends at most `DENTALLY_BUDGET_PER_HOUR` requests in any rolling hour
  (default **30**),
- reads Dentally's rate-limit headers and always leaves part of the shared
  allowance free for your other tools,
- works out what a question will cost before it reads past the first page,
  and refuses with the numbers ("needs about 14 more requests, 9 left this
  hour") instead of half-answering,
- stops completely until the reset if Dentally says the allowance is used
  up, and **never retries in a loop**,
- caches answers in memory (10 minutes for lists, 24 hours for sites,
  practitioners and reasons), so follow-up questions about the same period
  are free.

Each page of results holds up to 100 records. A busy practice books
thousands of appointments a month, so start with a week or a month, or one
site.

## Tools

| Tool | What it answers | Typical cost |
|---|---|---|
| `practice_overview` | Sites, active practitioners, active appointment reasons | About 3 requests, then free for 24 hours |
| `rate_budget` | Requests used and left, the shared allowance, what is cached | Free |
| `appointments_summary` | Appointment counts in a range by reason, practitioner, site, outcome, weekday or month, with attendance and DNA rates | 1 request per 100 appointments |
| `cancellations_and_dnas` | Cancellation, late-cancellation and DNA rates by reason, practitioner, weekday and cancellation reason, plus chair time lost | 1 per 100 appointments (shares the cache above) |
| `new_patients_summary` | New patient records by site, month and acquisition source, and how many have attended since | 1 per 100 new patients, plus the attendance check |
| `consultation_funnel` | Consultations booked, attended, went on to treatment, paid | Medium |
| `revenue_summary` | Invoiced and collected by month and site | 1 per 100 invoices plus 1 per 100 payments |
| `find_patients_without_rebooking` | Patients who attended a consultation and have nothing since: ids only | Medium |
| `find_appointments` | A short list (at most 50) for drill-down | 1 to 5 requests |
| `get_patient` | One patient: initial, age band, appointment history | 2 to 3 requests |

All tools are read-only. Dates are whole days in the practice's local time.

## Install

You need Node.js 20 or newer, and a Dentally API token with read access.

### Claude Desktop

Add this to `claude_desktop_config.json` (Settings, Developer, Edit Config),
then restart Claude Desktop:

```json
{
  "mcpServers": {
    "dentally": {
      "command": "npx",
      "args": ["-y", "dentally-mcp"],
      "env": {
        "DENTALLY_TOKEN": "paste-your-token-here",
        "DENTALLY_BUDGET_PER_HOUR": "30"
      }
    }
  }
}
```

### Claude Code

```sh
claude mcp add dentally -e DENTALLY_TOKEN=paste-your-token-here -- npx -y dentally-mcp
```

### Before it is on npm

Build it locally and point the config at the built file instead of `npx`:

```sh
npm install
npm run build
```

```json
"command": "node",
"args": ["C:/path/to/dentally-mcp/dist/index.js"]
```

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `DENTALLY_TOKEN` | (required) | Your Dentally API token. Read-only scopes are enough. |
| `DENTALLY_REGION` | `uk` | `uk`, `ie` or `sandbox` (Dentally's sandbox host). |
| `DENTALLY_BUDGET_PER_HOUR` | `30` | Most requests this server will send in any rolling hour. |
| `DENTALLY_ALLOW_PATIENT_DETAIL` | off | Set to `1` to let `get_patient` show names, date of birth and contact details. |

## What leaves your practice

Only fields on an explicit allowlist (`src/endpoints.ts`) are ever read into
a tool. Anything Dentally adds in future is dropped by default. Clinical data
(notes, charting, medical history, medications, treatment descriptions) is
never on the list, whatever the settings.

| Tool | What it returns |
|---|---|
| `practice_overview` | Site names and towns; practitioner names; appointment reason names |
| `rate_budget` | Request counts and cache keys only |
| `appointments_summary`, `cancellations_and_dnas`, `new_patients_summary`, `consultation_funnel`, `revenue_summary` | Counts, rates and money totals only. No patient appears. |
| `find_patients_without_rebooking`, `find_appointments` | Dentally patient ids with appointment date, reason, outcome, practitioner and site. No names. |
| `get_patient` | Patient id, first-name initial, age band, site, appointment history (date, reason, outcome, practitioner). With `DENTALLY_ALLOW_PATIENT_DETAIL=1`: also name, date of birth, email and mobile. |

Anything a tool returns is sent to your AI provider. Your practice remains the
data controller; check with your DPO before connecting patient data. This is
not legal advice.

## How some numbers are defined

- **Attended**: Dentally state Arrived, In surgery or Completed.
- **Not recorded**: in the past but still Pending or Confirmed.
- **Late cancellation**: cancelled less than 48 hours before the start.
- **Went on to treatment**: an attended appointment with a different,
  non-consultation reason within the follow-up period. Dentally has no
  "plan accepted" state, so this is a proxy and is labelled as one.
- **Collected**: payments dated in the range, refunds taken off, deleted
  payments left out.

## Development

```sh
npm install
npm run build   # compiles to dist/
npm test        # fixture check + unit tests, no network
```

Tests run against a simulated Dentally (`test/fakeDentally.ts`) on hand-made
data. `scripts/check-fixtures.mjs` runs first and fails if anything in the
test data looks like an email, phone number, postcode or Eircode.

The client can only send `GET` requests, and only to endpoints listed in
`src/endpoints.ts`. A test fails if any other HTTP method appears in the
source.

## Licence

MIT
