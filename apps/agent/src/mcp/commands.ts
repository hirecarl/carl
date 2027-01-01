import { replyModelHelp } from "../reply-model.js";
import {
  commandUsage,
  connectionAction,
  connectionId,
  findMcpPreset,
  mcpActor,
  mcpOwnApp,
  mcpPresets,
  mcpPresetWords,
  toolAccess,
} from "@carl/core";
import type { InboundMessage } from "@carl/core";
import { escapeSlack as escapeEntities } from "@carl/slack";
import { z } from "zod";

const target = z
  .string()
  .min(1)
  .max(2_048)
  .refine(
    (value) =>
      findMcpPreset(value) !== undefined ||
      (/^(?:https:\/\/|http:\/\/(?:localhost|127\.0\.0\.1)(?=[:/]|$))/i.test(value) &&
        URL.canParse(value)),
  );
const alias = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/i)
  .max(32);
const toolName = z.string().min(1).max(128);
const connect = z.object({
  kind: z.literal("connect"),
  target,
  name: alias.optional(),
  private: z.boolean(),
});
/** Available only to the dashboard and App Home forms. */
export const ownAppConnect = connect.extend({
  kind: z.literal("connect-own-app"),
  app: mcpOwnApp,
});
export const connectionCommand = z.discriminatedUnion("kind", [
  connect,
  connect.extend({
    kind: z.literal("connect-api"),
    target: target.refine((value) => findMcpPreset(value) === undefined),
  }),
  z.object({ kind: z.literal("connections") }),
  z.object({ kind: connectionAction, id: connectionId }),
  z.object({ kind: toolAccess, id: connectionId, tool: toolName }),
  z.object({ kind: z.literal("members"), id: connectionId, level: z.enum(["read", "write"]) }),
]);

export const commandRequest = z.object({
  action: connectionCommand,
  actor: mcpActor,
  channelId: z.string().min(1),
  threadTs: z.string().min(1),
});

export const commandHelp = `Use \`${commandUsage.connect}\` to set up a connection, or \`${commandUsage.connectApi}\` for a REST API. Use \`${commandUsage.connections}\` to find an ID for \`${commandUsage.manageConnection}\`. To change tool access, use \`${commandUsage.toolAccess}\`. To choose whether other members can make changes with a shared connection, use \`${commandUsage.memberLevel}\`. ${replyModelHelp}`;

const reserved = new Set([
  ...mcpPresetWords,
  ...Object.values(mcpPresets).map(({ name }) => name.toLowerCase()),
  "github",
  "api",
  "app",
  "mcp",
  "www",
  "carl",
  "help",
  "connect",
  "connections",
  "reconnect",
  "disconnect",
  "enable",
  "disable",
  "connection",
  "private",
  "server",
  "tools",
  "tool",
  "use",
  "test",
  "localhost",
  "local",
]);

export function customConnectionName(name: string) {
  const normalized = name.toLowerCase();
  return !reserved.has(normalized) ? alias.safeParse(normalized).data : undefined;
}

export function parseMcpCommand(message: InboundMessage) {
  if (message.trigger !== "mention" && message.trigger !== "direct") return;
  const [verb, ...args] =
    message.text
      .trim()
      .replace(/^<@[A-Z0-9_]+>\s*/i, "")
      .match(/<[^>]+>|\S+/g) ?? [];
  const kind = verb?.toLowerCase();
  if (kind === "connect" && !args.length) return "help";
  return connectionCommand.safeParse(parseArgs(kind, args)).data;
}

function parseArgs(kind: string | undefined, args: string[]): object | undefined {
  const [arg, option, tool] = args;
  switch (kind) {
    case "connect": {
      if (arg?.toLowerCase() === "api") {
        const parsed: object | undefined = parseArgs(kind, args.slice(1));
        return parsed && { ...parsed, kind: "connect-api" };
      }
      const destination = arg?.replace(/^<([^|>]+)(?:\|[^>]*)?>$/, "$1");
      const visibility = args.at(-1)?.toLowerCase() === "private" && args.length > 1;
      const length = args.length - Number(visibility);
      if (length === 1) return { kind, target: destination, private: visibility };
      if (length === 3 && option?.toLowerCase() === "as" && destination?.includes("://"))
        return { kind, target: destination, private: visibility, name: tool };
      return;
    }
    case "connections":
      return arg ? undefined : { kind };
    case "connection": {
      if (args.length !== 3) return;
      const change = { kind: option?.toLowerCase(), id: arg?.toLowerCase() };
      return change.kind === "members"
        ? { ...change, level: tool?.toLowerCase() }
        : { ...change, tool };
    }
    default:
      return args.length === 1 ? { kind, id: arg?.toLowerCase() } : undefined;
  }
}

/** Also blanks control and formatting characters, for names inside command replies. */
export function escapeSlack(text: string) {
  return escapeEntities(text.replace(/[\x00-\x1f\x7f`*_~]/g, " "));
}

export function slackToolName(name: string) {
  return "`" + escapeEntities(name.replace(/[\x00-\x1f\x7f`]/g, " ")) + "`";
}
