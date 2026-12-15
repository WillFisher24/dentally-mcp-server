// Shared shape for tool results, and the one place errors become text.

import { DentallyMcpError } from "../errors.js";

export interface ToolResult {
  [key: string]: unknown;
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

export function ok(data: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

export function fail(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

/** Run a tool body; known errors become a clean isError result, never a crash or a retry. */
export async function run(body: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await body();
  } catch (e) {
    if (e instanceof DentallyMcpError) return fail(e.userMessage);
    console.error("[dentally-mcp] unexpected error:", e instanceof Error ? e.message : String(e));
    return fail("Something unexpected went wrong inside the Dentally MCP server. Nothing was retried.");
  }
}
