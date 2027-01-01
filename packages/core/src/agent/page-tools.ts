import { tool } from "ai";
import { z } from "zod";
import { pageChange, pageId, pageLimits } from "../pages.js";
import type { ToolGate } from "./approval.js";
import type { Attachments } from "./file-tools.js";
import { upstreamFields } from "./task-helpers.js";
import type { TaskDependencies, TaskInput } from "./task.js";
import { toolsEstimate } from "./tool-estimate.js";

const inputs = {
  publish_page: z
    .object({
      title: z.string().trim().min(1).max(pageLimits.title),
      html: z.string().min(1).optional(),
      file: z.string().max(120).optional().describe("Instead of html, for a long page"),
      id: pageId.optional().describe("The page to update. Its link stays the same"),
    })
    .refine(({ html, file }) => (html === undefined) !== (file === undefined), {
      error: "Give exactly one of html or file.",
    }),
  read_page: z.object({
    id: pageId.optional(),
    offset: z.int().nonnegative().default(0),
  }),
  change_page: pageChange,
};
const descriptions = {
  publish_page:
    'Publish or update a web page at a link that stays the same. HTML, inline <style>, inline SVG and images only: no scripts, forms or outside files. Show a file from this reply by name, as <img src="chart.png">. file is an .html file run_python wrote to ./out/.',
  read_page:
    "Read the HTML of one of the member's pages before changing it, or list them without id.",
  change_page:
    "Share, unshare, restore or delete a page. share_public opens it to anyone with the link, and share_workspace to all members; a member approves those and delete. restore needs version.",
};

/** The tool definitions as the provider receives them, for reservation estimates. */
export const pageToolsEstimate = toolsEstimate(descriptions, inputs);

const instruction =
  "When the member asks for a web page, a report to open in a browser or a link to share, call publish_page. Update an existing page by its id instead of making another. Say who can open it, as the tool reports. Never share a page with more people unless the member asked for that.";

interface PageToolOptions {
  readonly task: Pick<TaskInput, "id">;
  readonly attachments: Attachments;
  readonly gate: ToolGate;
  /** Whether the reply is going to the member alone. */
  readonly isPrivate?: () => boolean;
}

/**
 * The page tools of one task, where the deployment has an address for pages (ADR 0057).
 * Publishing runs alone: it reaches the same people as the reply. Wider sharing always asks.
 */
export function taskPages(
  { pages, logger }: Pick<TaskDependencies, "pages" | "logger">,
  { task, attachments, gate, isPrivate }: PageToolOptions,
) {
  if (!pages) return { tools: {}, estimate: "", instructions: [] };
  let previous: Promise<unknown> = Promise.resolve();
  /** One at a time, so a page is never published twice or changed while it is read. */
  const queued = (run: () => Promise<string>) => {
    const result = previous.then(run).catch((error: unknown) => {
      logger.warn("pages.call.failed", { taskId: task.id, ...upstreamFields(error) });
      return "Carl couldn't reach the pages. Tell the member it wasn't done.";
    });
    previous = result;
    return result;
  };

  const tools = {
    publish_page: tool({
      description: descriptions.publish_page,
      inputSchema: inputs.publish_page,
      execute: ({ title, html, file, id }) =>
        queued(async () => {
          const { files } = attachments;
          const source = files.find(({ filename }) => filename === file);
          const text = html ?? (source && new TextDecoder().decode(source.bytes));
          if (text === undefined) return `This reply has no file named ${file ?? ""}.`;
          const draft = { id, title, html: text, files: files.filter((entry) => entry !== source) };
          const result = await pages.publish({ ...draft, private: isPrivate?.() ?? false });
          if (!result.published) return result.text;
          const used = [...result.used, ...(source ? [source.filename] : [])];
          attachments.remove(used);
          return [
            result.text,
            ...(used.length
              ? [`On the page, so no longer attached to the reply: ${used.join(", ")}.`]
              : []),
          ].join("\n");
        }),
    }),
    read_page: tool({
      description: descriptions.read_page,
      inputSchema: inputs.read_page,
      execute: ({ id, offset }) =>
        queued(async () => {
          const text = await pages.read(id, offset);
          // A page can hold text from any source it was made from.
          gate.markUntrusted();
          return text;
        }),
    }),
    change_page: tool({
      description: descriptions.change_page,
      inputSchema: inputs.change_page,
      execute: (change, { toolCallId }) =>
        queued(async () => {
          const result = await pages.change(change);
          return result.kind === "ask"
            ? gate.hold({ kind: "page", toolCallId, tool: "change_page", args: result.args })
            : result.text;
        }),
    }),
  };
  return { tools, estimate: pageToolsEstimate, instructions: [instruction] };
}
