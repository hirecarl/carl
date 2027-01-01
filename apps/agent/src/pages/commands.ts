import { chatCommand } from "@carl/core";
import type { InboundMessage, OrgId } from "@carl/core";
import { escapeSlack } from "@carl/slack";
import type { SkillReply } from "../skill-commands.js";
import type { WorkspaceAgent } from "../workspace-agent.js";
import type { PageOperation } from "./store.js";

type Stub = DurableObjectStub<WorkspaceAgent>;
type Pages = Pick<Stub, "pagesOverview" | "operatePage" | "pageTicket">;

const notices = {
  missing: "You have no page with that ID. Send `pages` to see them.",
  forbidden: "Only a Slack workspace admin or owner can change that.",
  saved: "Saved.",
  deleted: "Page deleted. Its link no longer works.",
};
const operations = {
  unshare: "stop_public",
  private: "make_private",
  delete: "delete",
} as const;
const help =
  "`page open <id>` sends you a link that works for 15 minutes. `page unshare <id>` ends public access, `page private <id>` leaves only the owner, and `page delete <id>` deletes it. To share a page, ask Carl.";

function list({ pages, publicLinks, admin }: Awaited<ReturnType<Pages["pagesOverview"]>>) {
  const line = (page: (typeof pages)[number]) => {
    const audience = page.public
      ? "anyone with the link"
      : page.members
        ? "workspace members"
        : "only its owner";
    const title = page.title === null ? "_private page_" : escapeSlack(page.title);
    return `• \`${page.id}\` ${title}${page.own ? "" : ` by <@${page.owner}>`}: ${audience}, deleted on ${new Date(page.expiresAt).toISOString().slice(0, 10)}. ${page.link}`;
  };
  return [
    pages.length
      ? `*${admin ? "Pages in this workspace" : "Your pages"}*`
      : "You have no pages. Ask Carl to make one.",
    ...pages.map(line),
    help,
    `Public links are ${publicLinks ? "on" : "off"} in this workspace.${admin ? ` \`pages public ${publicLinks ? "off" : "on"}\` turns them ${publicLinks ? "off, and ends public access to every page" : "on"}.` : ""}`,
  ].join("\n");
}

/** `pages`, `page open|unshare|private|delete <id>` and `pages public on|off`. */
export async function pageCommand(
  message: InboundMessage,
  orgId: OrgId | undefined,
  store: () => Promise<Pages>,
): Promise<SkillReply | undefined> {
  if (message.trigger !== "mention" && message.trigger !== "direct") return;
  const text = chatCommand(message.text).toLowerCase();
  const caller = { workspaceId: message.workspaceId, memberId: message.userId, orgId };
  const reply = (...texts: string[]) => ({ texts, private: true });
  const change = async (operation: PageOperation) =>
    reply(notices[await (await store()).operatePage(caller, operation)]);

  if (text === "pages") {
    const overview = await (await store()).pagesOverview(caller);
    return reply(...chunks(list(overview)));
  }
  const toggle = /^pages public (on|off)$/.exec(text);
  if (toggle) return change({ kind: "public", enabled: toggle[1] === "on" });
  const [, action, id = ""] = /^page (open|unshare|private|delete) ([a-z2-7]{6})$/.exec(text) ?? [];
  if (action === "open") {
    const link = await (await store()).pageTicket(caller, id, "slack");
    return reply(
      link
        ? `This link opens the page for 15 minutes. Anyone you give it to can use it until then.\n${link}`
        : "You can't open a page with that ID.",
    );
  }
  if (action === "unshare" || action === "private" || action === "delete")
    return change({ kind: operations[action], id });
}

/** Whole lines in messages Slack takes. */
function chunks(text: string) {
  const parts: string[] = [];
  for (const line of text.split("\n")) {
    const last = parts.at(-1);
    if (last === undefined || last.length + line.length > 3_000) parts.push(line);
    else parts[parts.length - 1] = `${last}\n${line}`;
  }
  return parts;
}
