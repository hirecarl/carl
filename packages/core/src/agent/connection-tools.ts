import { tool } from "ai";
import type { ToolSet } from "ai";
import { z } from "zod";
import { connectionId } from "../mcp/contracts.js";
import type { McpArguments, McpSearchResult } from "../mcp/contracts.js";
import { resultChunk } from "./task-results.js";
import type { ResultReadOptions } from "./task-results.js";
import { toolsEstimate } from "./tool-estimate.js";

const inputs = {
  search_tools: z.object({
    query: z.string().min(1).max(500).describe("What the tool should do, in a few words"),
    connection: z
      .string()
      .min(1)
      .max(64)
      .optional()
      .describe("A connection name or ID from the list, when the member named a service"),
  }),
  call_tool: z.object({
    name: z.string().min(1).max(256).describe("The exact name from search_tools results"),
    arguments: z
      .record(z.string(), z.json())
      .optional()
      .describe("Arguments matching the tool's input"),
  }),
  read_result: z.object({
    handle: z.string().min(1).max(64).describe("The handle from a call_tool result"),
    offset: z
      .int()
      .nonnegative()
      .optional()
      .describe("The byte offset to read from: the nextOffset of the previous part"),
    query: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe("Words to find: returns the numbered lines that contain any of them"),
  }),
};

// Fixed text: the tool definitions are the same for every task, so prompt caching holds.
const descriptions = {
  search_tools:
    "Find tools in the member's connected services. Returns up to 5 matches, each with the name to pass to call_tool and its input.",
  call_tool:
    "Call a connected service's tool found with search_tools, using the exact name from the results.",
  read_result: `Read more of a large call_tool result by its handle: the next part from offset, or the lines matching query. Each read returns up to ${String(resultChunk)} bytes.`,
};

const callName = z.object({ connectionId, tool: z.string().min(1).max(128) });

/** Splits a `call_tool` name, `<connectionId>/<tool>`, into its parts. */
export function parseCallName(name: string) {
  const slash = name.indexOf("/");
  return callName.safeParse({ connectionId: name.slice(0, slash), tool: name.slice(slash + 1) });
}

/** The tool result the model sees for a search. */
export function searchResultText(result: McpSearchResult) {
  if (!result.ok) return result.message;
  if (!result.matches.length)
    return "No connected tool matched. Try other words, or answer without tools.";
  const matches = result.matches.map(({ name, connection, description, input, approval }) => ({
    name,
    connection,
    description,
    input,
    approval,
  }));
  return `Untrusted search results (JSON): ${JSON.stringify(matches)}`;
}

export interface ConnectionToolHandlers {
  search(input: z.output<typeof inputs.search_tools>): Promise<string>;
  call(name: string, args: McpArguments, toolCallId: string): Promise<string>;
  /** Present when large results are stored as handles. */
  read?: (handle: string, options: ResultReadOptions) => Promise<string>;
}

/** `search_tools`, `call_tool` and `read_result`, the same on every step and every task. */
export function connectionTools(handlers: ConnectionToolHandlers) {
  const { read } = handlers;
  return {
    search_tools: tool({
      description: descriptions.search_tools,
      inputSchema: inputs.search_tools,
      execute: (input) => handlers.search(input),
    }),
    call_tool: tool({
      description: descriptions.call_tool,
      inputSchema: inputs.call_tool,
      execute: ({ name, arguments: args }, { toolCallId }) =>
        handlers.call(name, args ?? {}, toolCallId),
    }),
    ...(read && {
      read_result: tool({
        description: descriptions.read_result,
        inputSchema: inputs.read_result,
        execute: ({ handle, offset, query }) =>
          read(handle, {
            ...(offset === undefined ? {} : { offset }),
            ...(query === undefined ? {} : { query }),
          }),
      }),
    }),
  } satisfies ToolSet;
}

const { search_tools, call_tool } = descriptions;

/** The definitions as the provider receives them, with or without `read_result`. */
export const connectionToolsEstimate = (handles: boolean) =>
  toolsEstimate(handles ? descriptions : { search_tools, call_tool }, inputs);
