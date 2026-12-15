// MCP server: tool registration only. Transport is wired in index.ts.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { DentallyClient } from "./client.js";
import type { ToolContext } from "./context.js";
import { OUTCOMES } from "./data/appointments.js";
import { appointmentsSummary, GROUP_BY } from "./tools/appointmentsSummary.js";
import { cancellationsAndDnas } from "./tools/cancellationsAndDnas.js";
import { consultationFunnel } from "./tools/consultationFunnel.js";
import { findAppointments } from "./tools/findAppointments.js";
import { findPatientsWithoutRebooking } from "./tools/findPatientsWithoutRebooking.js";
import { getPatient } from "./tools/getPatient.js";
import { newPatientsSummary } from "./tools/newPatientsSummary.js";
import { practiceOverview } from "./tools/practiceOverview.js";
import { rateBudget } from "./tools/rateBudget.js";
import { revenueSummary } from "./tools/revenueSummary.js";
import { VERSION } from "./version.js";

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

export interface ServerSettings {
  tz?: string;
  currency?: string;
  allowPatientDetail?: boolean;
  now?: () => number;
}

// Shared input pieces.
const date = (what: string) =>
  z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
    .describe(`${what} date, YYYY-MM-DD, inclusive, in the practice's local time.`);
const siteId = z.string().min(1).optional().describe("Only this site (id from practice_overview).");
const practitionerId = z.string().min(1).optional().describe("Only this practitioner (id from practice_overview).");
const reasonContains = (dflt?: string) =>
  z
    .string()
    .min(1)
    .optional()
    .describe(
      `Match appointment reasons containing this text, case-insensitive${dflt ? ` (default "${dflt}")` : ""}. Get the reason names from practice_overview first.`,
    );
const reasons = z
  .array(z.string().min(1))
  .max(30)
  .optional()
  .describe("Match these exact reason names (case-insensitive). Safer than reason_contains when names overlap, e.g. surgery vs post-surgery review.");

export function createServer(client: DentallyClient, settings: ServerSettings = {}): McpServer {
  const ctx: ToolContext = {
    client,
    tz: settings.tz ?? "Europe/London",
    currency: settings.currency ?? "GBP",
    allowPatientDetail: settings.allowPatientDetail === true,
    now: settings.now ?? Date.now,
  };

  const server = new McpServer(
    { name: "dentally-mcp", version: VERSION },
    {
      instructions:
        "Read-only access to a dental practice's Dentally account. Every call to Dentally spends from a small hourly budget " +
        "that is shared with the practice's other tools, so prefer one well-scoped question over many, keep date ranges short, " +
        "and check rate_budget before anything large. Answers are cached, so asking a follow-up about the same range is free. " +
        "Start with practice_overview to learn site, practitioner and reason names. If a tool refuses for budget reasons, " +
        "pass the explanation on; do not call it again in a loop.",
    },
  );

  server.registerTool(
    "practice_overview",
    {
      title: "Practice overview",
      description:
        "The practice's sites, active practitioners and active appointment reasons (the reason names used when booking). " +
        "Start here to learn the names and ids to use in other questions. About 3 requests the first time, then cached for 24 hours.",
      inputSchema: {
        include_inactive: z.boolean().optional().describe("Also list inactive sites and practitioners. Default false (counts only)."),
      },
      annotations: { title: "Practice overview", ...READ_ONLY },
    },
    async ({ include_inactive }) => practiceOverview(client, { includeInactive: include_inactive }),
  );

  server.registerTool(
    "rate_budget",
    {
      title: "Rate budget",
      description:
        "How many Dentally requests this server has used and has left this hour, the practice's shared allowance as Dentally last " +
        "reported it, and what is cached (free to ask again). Costs nothing.",
      annotations: { title: "Rate budget", ...READ_ONLY, openWorldHint: false },
    },
    async () => rateBudget(client),
  );

  server.registerTool(
    "appointments_summary",
    {
      title: "Appointments summary",
      description:
        "Appointment counts in a date range (by start time), grouped by reason, practitioner, site, outcome, state, weekday or month, " +
        "each split into attended, cancelled, DNA, upcoming and not recorded, with attendance and DNA rates. Aggregates only. " +
        "Costs about 1 request per 100 appointments in the range; a busy practice books thousands a month, so start with a week or a month.",
      inputSchema: {
        from: date("First"),
        to: date("Last"),
        group_by: z.enum(GROUP_BY).optional().describe("Default reason."),
        site_id: siteId,
        practitioner_id: practitionerId,
        reason_contains: reasonContains(),
        reasons,
      },
      annotations: { title: "Appointments summary", ...READ_ONLY },
    },
    async (args) => appointmentsSummary(ctx, args),
  );

  server.registerTool(
    "cancellations_and_dnas",
    {
      title: "Cancellations and DNAs",
      description:
        "Cancellation, late-cancellation (under 48 hours) and did-not-attend rates in a date range, by appointment reason, " +
        "practitioner, weekday and cancellation reason, plus chair time lost. Aggregates only. " +
        "Costs about 1 request per 100 appointments; shares its cache with appointments_summary.",
      inputSchema: {
        from: date("First"),
        to: date("Last"),
        site_id: siteId,
        practitioner_id: practitionerId,
        reason_contains: reasonContains(),
        reasons,
      },
      annotations: { title: "Cancellations and DNAs", ...READ_ONLY },
    },
    async (args) => cancellationsAndDnas(ctx, args),
  );

  server.registerTool(
    "new_patients_summary",
    {
      title: "New patients summary",
      description:
        "How many patient records were created in a date range, by site, month and acquisition source, and how many of them have " +
        "attended an appointment since. Aggregates only. Dentally can only filter patients by 'created after', so the cost grows " +
        "with how far back `from` is: about 1 request per 100 patients created since then, plus the attendance check.",
      inputSchema: {
        from: date("First"),
        to: date("Last"),
        site_id: siteId,
        include_attendance: z.boolean().optional().describe("Default true. Set false to save requests."),
      },
      annotations: { title: "New patients summary", ...READ_ONLY },
    },
    async (args) => newPatientsSummary(ctx, args),
  );

  server.registerTool(
    "consultation_funnel",
    {
      title: "Consultation funnel",
      description:
        "For consultations in a date range (reasons containing 'consult' unless you say otherwise): how many patients booked, " +
        "attended, went on to treatment (a later attended non-consultation appointment within follow_up_days) and paid, by site " +
        "and by reason. Counted in patients. Range at most 183 days. Medium cost: the appointment book for the range, then the " +
        "follow-up appointments and payments.",
      inputSchema: {
        from: date("First"),
        to: date("Last"),
        reason_contains: reasonContains("consult"),
        reasons,
        site_id: siteId,
        follow_up_days: z.number().int().min(7).max(365).optional().describe("Days after the consultation to look for treatment and payment. Default 90."),
      },
      annotations: { title: "Consultation funnel", ...READ_ONLY },
    },
    async (args) => consultationFunnel(ctx, args),
  );

  server.registerTool(
    "revenue_summary",
    {
      title: "Revenue summary",
      description:
        "Invoiced (by invoice date) and collected (payments by payment date, net of refunds) in a date range, by month and by site. " +
        "Needs the token's financial permission. Costs about 1 request per 100 invoices plus 1 per 100 payments; start with a month.",
      inputSchema: {
        from: date("First"),
        to: date("Last"),
        site_id: siteId,
        include: z.enum(["both", "invoiced", "collected"]).optional().describe("Default both. One side halves the cost."),
      },
      annotations: { title: "Revenue summary", ...READ_ONLY },
    },
    async (args) => revenueSummary(ctx, args),
  );

  server.registerTool(
    "find_patients_without_rebooking",
    {
      title: "Patients without rebooking",
      description:
        "Patients who attended a consultation in the date range and have had or booked nothing since. Returns Dentally patient " +
        "ids with the consultation date, reason, practitioner and site, newest first (at most 50). No names. Range at most 183 days.",
      inputSchema: {
        from: date("First"),
        to: date("Last"),
        reason_contains: reasonContains("consult"),
        reasons,
        site_id: siteId,
        lookahead_days: z.number().int().min(0).max(365).optional().describe("How far ahead to look for future bookings. Default 180."),
        limit: z.number().int().min(1).max(50).optional().describe("Default 25."),
      },
      annotations: { title: "Patients without rebooking", ...READ_ONLY },
    },
    async (args) => findPatientsWithoutRebooking(ctx, args),
  );

  server.registerTool(
    "find_appointments",
    {
      title: "Find appointments",
      description:
        "A short list of appointments (at most 50) for drill-down: date, time, reason, outcome, practitioner, site and patient id. " +
        "No names or notes. Range at most 31 days; filter by reason, outcome, site, practitioner or patient.",
      inputSchema: {
        from: date("First"),
        to: date("Last"),
        reason_contains: reasonContains(),
        reasons,
        outcome: z.enum(OUTCOMES as [string, ...string[]]).optional().describe("attended, cancelled, dna, upcoming or not_recorded."),
        site_id: siteId,
        practitioner_id: practitionerId,
        patient_id: z.string().min(1).optional().describe("Only this patient's appointments."),
        limit: z.number().int().min(1).max(50).optional().describe("Default 20."),
      },
      annotations: { title: "Find appointments", ...READ_ONLY },
    },
    async (args) => findAppointments(ctx, args as Parameters<typeof findAppointments>[1]),
  );

  server.registerTool(
    "get_patient",
    {
      title: "Get patient",
      description:
        "One patient by Dentally patient id: first-name initial, age band, site and appointment history (optionally payment totals). " +
        "Names, date of birth and contact details appear only if the server runs with DENTALLY_ALLOW_PATIENT_DETAIL=1. " +
        "Never returns clinical notes. 2-3 requests.",
      inputSchema: {
        patient_id: z.string().min(1).max(64).describe("Dentally patient id."),
        include_appointments: z.boolean().optional().describe("Default true."),
        include_payments: z.boolean().optional().describe("Default false. Adds 1 request; needs the financial permission."),
      },
      annotations: { title: "Get patient", ...READ_ONLY },
    },
    async (args) => getPatient(ctx, args),
  );

  return server;
}
