#!/usr/bin/env node
// Entry point: `npx dentally-mcp`. Speaks MCP over stdio only, so nothing
// is exposed on the network. stdout belongs to the protocol: log to stderr.

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { DentallyClient } from "./client.js";
import { ConfigError, loadConfig, REGION_CURRENCIES, REGION_TIME_ZONES } from "./config.js";
import { createServer } from "./server.js";
import { VERSION } from "./version.js";

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (e) {
    if (e instanceof ConfigError) {
      console.error(`[dentally-mcp] ${e.message}`);
      process.exit(1);
    }
    throw e;
  }

  const client = new DentallyClient({
    token: config.token,
    baseUrl: config.baseUrl,
    budgetPerHour: config.budgetPerHour,
  });
  const server = createServer(client, {
    tz: REGION_TIME_ZONES[config.region],
    currency: REGION_CURRENCIES[config.region],
    allowPatientDetail: config.allowPatientDetail,
  });
  await server.connect(new StdioServerTransport());
  console.error(
    `[dentally-mcp] v${VERSION} ready (region ${config.region}, budget ${config.budgetPerHour}/hour, patient detail ${config.allowPatientDetail ? "ON" : "off"}, read-only)`,
  );
}

main().catch((e) => {
  console.error("[dentally-mcp] fatal:", e instanceof Error ? e.message : String(e));
  process.exit(1);
});
