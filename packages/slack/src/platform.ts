import { answeredMessage, questionMessage } from "./question-blocks.js";
import { z } from "zod";
import { ChatPermissionError, UpstreamError, ValidationError } from "@carl/core";
import type {
  ChatFile,
  ChatMessage,
  ChatPlatform,
  InboundMessage,
  Logger,
  MemberId,
  MemberProfiles,
  MemberRoleLookup,
  ThreadRef,
  WorkspaceId,
} from "@carl/core";
import type {
  AnyMessageBlock,
  AssistantThreadsSetStatusRequest,
  ModalView,
  SlackAPIClient,
} from "slack-web-api-client";
import { isSlackAdmin, listSlackAdmins } from "./admins.js";
import { approvalMessage, decidedMessage } from "./approval-blocks.js";
import type { ApprovalCard, ApprovalDecision } from "./approval-blocks.js";
import { browserOpenedMessage } from "./browser-blocks.js";
import { createSlackClient, openDm, slackCall, slackErrorCode } from "./client.js";
import type { SlackClientOptions, TokenProvider } from "./client.js";
import type { HomeLearning } from "./home/intro.js";
import { section } from "./home/blocks.js";
import { homeSections } from "./home/sections.js";
import type { HomeState } from "./home/types.js";
import { homeView } from "./home/view.js";
import { uploadSlackFile, validateFileSize } from "./files.js";
import { readMessageLinks } from "./message-links.js";
import {
  fetchChannelBefore,
  fetchThread,
  fetchThreadSignals,
  fetchViewedChannel,
  messageTimestamp,
  onlyTrigger,
  postMarkdown,
  postMessage,
  updateMessage,
} from "./messages.js";
import type { OwnIdentity } from "./messages.js";
import { markdownParts } from "./stream-plan.js";
import { openReplyStream } from "./reply-stream.js";
import { outsider, slackUser } from "./slack-user.js";
import { setSuggestedPrompts } from "./suggested-prompts.js";
import { openView, publishView } from "./views.js";

const userRole = z.object({ user: slackUser });

const messageLink = z.object({ permalink: z.url({ protocol: /^https$/ }) });

interface StatusForm extends Omit<AssistantThreadsSetStatusRequest, "loading_messages"> {
  loading_messages?: string;
}

const memberInfo = z.object({
  user: z.object({
    tz: z.string().nullish(),
    team_id: z.string().optional(),
    is_admin: z.boolean().optional(),
    is_owner: z.boolean().optional(),
    is_stranger: z.boolean().optional(),
  }),
});

const authIdentity = z.object({
  user_id: z.string().optional(),
  bot_id: z.string().optional(),
});

const noAccess =
  "You can't use Carl in this workspace. Guests and people from other companies can't, and a workspace admin may have limited Carl to chosen members.";

export class SlackChatPlatform implements ChatPlatform, MemberProfiles {
  private readonly client;
  private readonly identities = new Map<WorkspaceId, Promise<OwnIdentity>>();
  private observedPost?: { ref: ThreadRef; onPost: (ts: string) => void };

  constructor(
    tokens: TokenProvider,
    private readonly logger: Logger,
    options?: SlackClientOptions,
    private readonly clock = Date.now,
  ) {
    this.client = createSlackClient(tokens, options);
  }

  /**
   * Carl's own bot user and bot IDs in this workspace. When Slack can't say, nothing counts as
   * Carl's own, so every message in a thread stays quoted data.
   */
  private ownIdentity(workspaceId: WorkspaceId, client: SlackAPIClient): Promise<OwnIdentity> {
    let known = this.identities.get(workspaceId);
    if (!known) {
      known = slackCall("auth.test", () => client.auth.test(), authIdentity).then(
        ({ user_id, bot_id }) => ({ userId: user_id, botId: bot_id }),
      );
      this.identities.set(workspaceId, known);
      known.catch(() => this.identities.delete(workspaceId));
    }
    return known.catch((error: unknown) => {
      this.logger.warn("slack.identity.failed", { workspaceId, slack_code: slackErrorCode(error) });
      return {};
    });
  }

  async memberProfile(workspaceId: WorkspaceId, userId: MemberId) {
    const client = await this.client(workspaceId);
    const { user } = await slackCall(
      "users.info",
      () => client.users.info({ user: userId }),
      memberInfo,
    );
    return {
      ...(user.tz && { tz: user.tz }),
      isAdmin:
        (!user.team_id || user.team_id === workspaceId) &&
        user.is_stranger !== true &&
        (user.is_admin === true || user.is_owner === true),
    };
  }

  async isWorkspaceAdmin(workspaceId: WorkspaceId, userId: MemberId): Promise<boolean> {
    return isSlackAdmin(await this.client(workspaceId), workspaceId, userId);
  }

  async listWorkspaceAdmins(workspaceId: WorkspaceId): Promise<MemberId[]> {
    return listSlackAdmins(await this.client(workspaceId), workspaceId);
  }

  private async readUser(workspace: WorkspaceId, member: MemberId) {
    const client = await this.client(workspace);
    const { user } = await slackCall(
      "users.info",
      () => client.users.info({ user: member }),
      userRole,
    );
    return user;
  }

  async isFullWorkspaceMember(workspace: WorkspaceId, member: MemberId) {
    const user = await this.readUser(workspace, member);
    return (
      user.id === member &&
      user.team_id === workspace &&
      user.deleted === false &&
      user.is_bot === false &&
      !outsider(user, workspace)
    );
  }

  async isDeactivated(workspace: WorkspaceId, member: MemberId) {
    try {
      const user = await this.readUser(workspace, member);
      return (user.id === undefined || user.id === member) && user.deleted === true;
    } catch (error) {
      this.logger.warn("slack.deactivation.lookup_failed", {
        workspaceId: workspace,
        slack_code: slackErrorCode(error),
      });
      return false;
    }
  }

  async canAccessChannel(
    workspace: WorkspaceId,
    channel: string,
    member: MemberId,
    options?: { channelOnly: boolean },
  ) {
    const client = await this.client(workspace);
    // For public channels, a full member of the same workspace can read without joining.
    // Require explicit confirmation that the channel is public and local to this workspace.
    const publicChannel = z.object({
      channel: z.object({
        id: z.literal(channel),
        context_team_id: z.literal(workspace),
        is_channel: z.literal(true),
        is_private: z.literal(false),
        is_shared: z.literal(false),
      }),
    });
    const info = await slackCall(
      "conversations.info",
      () => client.conversations.info({ channel }),
      z.object({ channel: z.looseObject({}) }),
    );
    if (options?.channelOnly) {
      const destination = info.channel;
      if (
        destination.id !== channel ||
        destination.is_im === true ||
        destination.is_mpim === true ||
        (destination.is_channel !== true && destination.is_group !== true)
      )
        return false;
    }
    if (publicChannel.safeParse(info).success) return true;
    return this.channelHasMember(client, channel, member);
  }

  private async channelHasMember(client: SlackAPIClient, channel: string, member: MemberId) {
    const page = z.object({
      members: z.array(z.string()),
      response_metadata: z.object({ next_cursor: z.string().optional() }).optional(),
    });
    let cursor: string | undefined;
    const seen = new Set<string>();
    do {
      const result = await slackCall(
        "conversations.members",
        () => client.conversations.members({ channel, limit: 200, ...(cursor && { cursor }) }),
        page,
      );
      if (result.members.includes(member)) return true;
      cursor = result.response_metadata?.next_cursor;
      if (!cursor || seen.has(cursor)) return false;
      seen.add(cursor);
    } while (cursor);
    return false;
  }

  async postHandoverOffer(
    workspace: WorkspaceId,
    member: MemberId,
    details: string,
    prompt: string,
    value: string,
    beforePost: () => Promise<string | undefined>,
  ) {
    const client = await this.client(workspace);
    const channel = await openDm(client, member);
    const failure = await beforePost();
    if (failure) return failure;
    await slackCall("chat.postMessage", () =>
      client.chat.postMessage({
        channel,
        text: details,
        blocks: [
          { type: "section", text: { type: "mrkdwn", text: details } },
          { type: "section", text: { type: "plain_text", text: prompt } },
          {
            type: "actions",
            elements: [
              {
                type: "button",
                text: { type: "plain_text", text: "Accept" },
                action_id: "handover:accept",
                value,
              },
              {
                type: "button",
                text: { type: "plain_text", text: "Decline" },
                action_id: "handover:decline",
                value,
              },
            ],
          },
        ],
        unfurl_links: false,
        unfurl_media: false,
      }),
    );
  }

  async postDirectMessage(
    workspaceId: WorkspaceId,
    userId: MemberId,
    text: string,
    format?: "markdown",
  ) {
    const client = await this.client(workspaceId);
    const post = format === "markdown" ? postMarkdown : postMessage;
    await post(client, { channelId: await openDm(client, userId) }, text);
  }

  async postScheduleCheckIn(
    workspace: WorkspaceId,
    member: MemberId,
    text: string,
    beforePost: () => Promise<boolean>,
  ) {
    const client = await this.client(workspace);
    const channelId = await openDm(client, member);
    if (await beforePost()) await postMessage(client, { channelId }, text);
  }

  async readThreadSignals(ref: ThreadRef, oldest: string | undefined, inclusive: boolean) {
    return fetchThreadSignals(await this.client(ref.workspaceId), ref, oldest, inclusive);
  }

  /** Publishes a member's Home. Failures are logged. */
  private async publish(
    workspaceId: WorkspaceId,
    userId: MemberId,
    view: () => ReturnType<typeof homeView>,
  ) {
    try {
      await publishView(await this.client(workspaceId), userId, view());
    } catch (error) {
      this.logger.warn("slack.home.publish_failed", {
        workspaceId,
        slack_code: slackErrorCode(error),
      });
    }
  }

  /** Home for someone who can't use Carl: why, and nothing about the workspace. */
  async publishNoAccessHome(workspaceId: WorkspaceId, userId: MemberId): Promise<void> {
    await this.publish(workspaceId, userId, () => homeView([[section(noAccess)]]));
  }

  /** Builds the member's App Home from plain state and publishes it. */
  async publishHome(
    workspaceId: WorkspaceId,
    userId: MemberId,
    state: HomeState,
    mascotUrl: string,
    learning?: HomeLearning,
  ): Promise<void> {
    await this.publish(workspaceId, userId, () =>
      homeView(homeSections(state, mascotUrl, learning)),
    );
  }

  /** Opens a modal for an interaction. Returns false, after logging, when Slack refuses. */
  async openModal(workspaceId: WorkspaceId, triggerId: string, view: ModalView): Promise<boolean> {
    try {
      await openView(await this.client(workspaceId), triggerId, view);
      return true;
    } catch (error) {
      this.logger.warn("slack.modal.open_failed", {
        workspaceId,
        slack_code: slackErrorCode(error),
      });
      return false;
    }
  }

  async fetchThread(ref: ThreadRef, trigger?: InboundMessage): Promise<readonly ChatMessage[]> {
    if (
      trigger &&
      (ref.workspaceId !== trigger.workspaceId ||
        ref.channelId !== trigger.channelId ||
        ref.threadTs !== trigger.threadTs)
    ) {
      throw new ValidationError("Trigger does not match the Slack thread");
    }
    const client = await this.client(ref.workspaceId);
    const own = await this.ownIdentity(ref.workspaceId, client);
    if (!trigger) return fetchThread(client, ref, undefined, own);

    const [conversation, linked, viewed] = await Promise.all([
      trigger.trigger === "mention" && trigger.messageTs === ref.threadTs
        ? this.channelContext(client, trigger)
        : fetchThread(client, ref, trigger, own),
      readMessageLinks(client, ref, trigger, this.logger),
      this.viewedChannel(client, trigger),
    ]);
    const seen = new Set([trigger.messageTs]);
    const extra = linked.filter(({ messageTs }) => {
      if (!messageTs) return true;
      if (seen.has(messageTs)) return false;
      seen.add(messageTs);
      return true;
    });
    return [
      ...viewed,
      ...extra,
      ...conversation.filter(
        ({ messageTs }) => messageTs === trigger.messageTs || !seen.has(messageTs),
      ),
    ];
  }

  // The caller resolves the channel from Slack's app context for this member and workspace.
  private async viewedChannel(client: SlackAPIClient, trigger: InboundMessage) {
    const { viewedChannelId, trigger: kind, channelId, messageTs, workspaceId } = trigger;
    if (kind !== "direct" || !viewedChannelId || viewedChannelId === channelId) return [];
    return fetchViewedChannel(client, viewedChannelId, messageTs).catch((error: unknown) => {
      // Usually not_in_channel or channel_not_found: Carl answers without the excerpt.
      this.logger.warn("slack.viewed_channel.failed", {
        workspaceId,
        slack_code: slackErrorCode(error),
      });
      return [];
    });
  }

  async setSuggestedPrompts(
    workspaceId: WorkspaceId,
    channelId: string,
    viewedChannelId?: string,
  ): Promise<void> {
    try {
      await setSuggestedPrompts(await this.client(workspaceId), channelId, viewedChannelId);
    } catch (error) {
      this.logger.warn("slack.prompts.failed", {
        workspaceId,
        slack_code: slackErrorCode(error),
      });
    }
  }

  private async channelContext(client: SlackAPIClient, trigger: InboundMessage) {
    const preceding = await fetchChannelBefore(client, trigger).catch((error: unknown) => {
      this.logger.warn("slack.channel_history.failed", {
        workspaceId: trigger.workspaceId,
        slack_code: slackErrorCode(error),
      });
      return [];
    });
    return [...preceding, ...onlyTrigger(trigger)];
  }

  async setStatus(ref: ThreadRef, status: string): Promise<void> {
    try {
      const client = await this.client(ref.workspaceId);
      // The client flattens arrays of strings to CSV. Slack expects a JSON array for this field.
      const form: StatusForm = {
        channel_id: ref.channelId,
        thread_ts: ref.threadTs,
        status,
        ...(status === "thinking"
          ? { loading_messages: JSON.stringify(["Reading the thread…", "Writing a reply…"]) }
          : {}),
      };
      const method = "assistant.threads.setStatus";
      await slackCall(method, () => client.call(method, form));
    } catch (error) {
      this.logger.warn("slack.status.failed", {
        workspaceId: ref.workspaceId,
        slack_code: slackErrorCode(error),
      });
    }
  }

  observePosts(ref: ThreadRef, onPost: (ts: string) => void) {
    this.observedPost = { ref, onPost };
  }

  private postObserver({ workspaceId, channelId, threadTs }: ThreadRef) {
    const observed = this.observedPost;
    if (
      observed?.ref.workspaceId === workspaceId &&
      observed.ref.channelId === channelId &&
      observed.ref.threadTs === threadTs
    )
      return observed.onPost;
  }

  async openReplyStream(ref: ThreadRef, recipient: MemberId) {
    return openReplyStream(
      await this.client(ref.workspaceId),
      ref,
      recipient,
      this.logger,
      this.clock,
      this.postObserver(ref),
    );
  }

  /**
   * True only when Slack says the member is a guest, a Slack Connect stranger or from another
   * workspace. A failed lookup is logged and counts as no, so a Slack hiccup never stops Carl.
   */
  async isOutsider(workspace: WorkspaceId, member: MemberId): Promise<boolean> {
    try {
      const user = await this.readUser(workspace, member);
      return outsider(user, workspace);
    } catch (error) {
      this.logger.warn("slack.outsider.failed", {
        workspaceId: workspace,
        slack_code: slackErrorCode(error),
      });
      return false;
    }
  }

  async memberRole(workspace: WorkspaceId, member: MemberId): Promise<MemberRoleLookup> {
    try {
      const user = await this.readUser(workspace, member);
      if (
        outsider(user, workspace) ||
        user.deleted ||
        user.is_bot ||
        (user.id !== undefined && user.id !== member)
      )
        return "ineligible";
      return user.is_admin || user.is_owner || user.is_primary_owner ? "admin" : "member";
    } catch (error) {
      this.logger.warn("slack.role.failed", {
        workspaceId: workspace,
        slack_code: slackErrorCode(error),
      });
      return "lookup_failed";
    }
  }

  async postPrivateMessage(
    ref: ThreadRef,
    member: MemberId,
    text: string,
    acknowledgment?: string,
    format?: "markdown",
  ): Promise<void> {
    const client = await this.client(ref.workspaceId);
    const post = format === "markdown" ? postMarkdown : postMessage;
    if (ref.channelId.startsWith("D")) {
      const onPost = this.postObserver(ref);
      if (format === "markdown") await postMarkdown(client, ref, text, onPost);
      else {
        const { ts } = await postMessage(client, ref, text);
        onPost?.(ts);
      }
      return;
    }
    let channelId: string;
    try {
      channelId = await openDm(client, member);
    } catch (error) {
      this.logger.warn("slack.dm.open_failed", {
        workspaceId: ref.workspaceId,
        slack_code: slackErrorCode(error),
      });
      if (acknowledgment === undefined) throw error;
      for (const part of format === "markdown" && text ? markdownParts(text) : [text]) {
        await slackCall("chat.postEphemeral", () =>
          client.call("chat.postEphemeral", {
            channel: ref.channelId,
            user: member,
            ...(format === "markdown" ? { markdown_text: part } : { text: part }),
          }),
        );
      }
      return;
    }
    await post(client, { channelId }, text);
    if (acknowledgment) {
      try {
        const { ts } = await postMessage(client, ref, acknowledgment);
        this.postObserver(ref)?.(ts);
      } catch (error) {
        this.logger.warn("slack.dm.ack_failed", {
          workspaceId: ref.workspaceId,
          slack_code: slackErrorCode(error),
        });
      }
    }
  }

  async uploadFile(ref: ThreadRef, file: ChatFile, privateTo?: MemberId): Promise<void> {
    const { workspaceId, channelId, threadTs } = ref;
    validateFileSize(file.bytes);
    try {
      const client = await this.client(workspaceId);
      if (privateTo && !channelId.startsWith("D")) {
        await uploadSlackFile(client, file, await openDm(client, privateTo));
      } else {
        await uploadSlackFile(client, file, channelId, threadTs);
      }
    } catch (error) {
      this.logger.warn("slack.files.upload_failed", {
        workspaceId,
        slack_code: slackErrorCode(error instanceof ChatPermissionError ? error.cause : error),
      });
      if (error instanceof ChatPermissionError || error instanceof UpstreamError) throw error;
      throw new UpstreamError("Slack file upload failed", { cause: error });
    }
  }

  async postMessage(ref: ThreadRef, markdown: string): Promise<string> {
    const { ts } = await postMessage(await this.client(ref.workspaceId), ref, markdown);
    this.postObserver(ref)?.(ts);
    return ts;
  }

  async updateMessage(ref: ThreadRef, ts: string, text: string, format?: "plain"): Promise<void> {
    await updateMessage(await this.client(ref.workspaceId), ref.channelId, ts, text, format);
  }

  /**
   * A link to the thread's parent message.
   * source: https://docs.slack.dev/reference/methods/chat.getPermalink
   */
  async permalink(ref: ThreadRef): Promise<string> {
    const client = await this.client(ref.workspaceId);
    const { permalink } = await slackCall(
      "chat.getPermalink",
      () => client.chat.getPermalink({ channel: ref.channelId, message_ts: ref.threadTs }),
      messageLink,
    );
    return permalink;
  }

  /**
   * Posts an approval request in the thread, or by direct message to `direct` when the task's
   * reply is private or no member is present. Returns where the message landed.
   */
  async postApprovalCard(ref: ThreadRef, card: ApprovalCard, direct?: MemberId) {
    const client = await this.client(ref.workspaceId);
    const channel = direct ? await openDm(client, direct) : ref.channelId;
    const { ts } = await slackCall(
      "chat.postMessage",
      () =>
        client.chat.postMessage({
          channel,
          ...(direct ? {} : { thread_ts: ref.threadTs }),
          ...approvalMessage(card),
          unfurl_links: false,
          unfurl_media: false,
        }),
      messageTimestamp,
    );
    return { channelId: channel, ts };
  }

  /**
   * Replaces the request's buttons with the decision.
   * source: https://docs.slack.dev/reference/methods/chat.update
   */
  async updateApprovalCard(
    workspace: WorkspaceId,
    message: { readonly channelId: string; readonly ts: string },
    card: ApprovalCard,
    decision: ApprovalDecision,
  ): Promise<void> {
    const client = await this.client(workspace);
    const { channelId: channel, ts } = message;
    await slackCall("chat.update", () =>
      client.chat.update({ channel, ts, ...decidedMessage(card, decision) }),
    );
  }

  /** Posts one of Carl's questions with its option buttons. Returns the message's timestamp. */
  async postQuestion(
    ref: ThreadRef,
    asked: { readonly question: string; readonly options: readonly string[] },
    value: string,
  ): Promise<string> {
    const client = await this.client(ref.workspaceId);
    const { ts } = await slackCall(
      "chat.postMessage",
      () =>
        client.chat.postMessage({
          channel: ref.channelId,
          thread_ts: ref.threadTs,
          ...questionMessage(asked, value),
          unfurl_links: false,
          unfurl_media: false,
        }),
      messageTimestamp,
    );
    return ts;
  }

  /** Replaces a question's buttons with the choice, or removes them. */
  async closeQuestion(
    ref: ThreadRef,
    ts: string,
    asked: string,
    member: MemberId,
    chosen?: string,
  ): Promise<void> {
    const client = await this.client(ref.workspaceId);
    await slackCall("chat.update", () =>
      client.chat.update({ channel: ref.channelId, ts, ...answeredMessage(asked, member, chosen) }),
    );
  }

  /** Tells only the member who asked that a browser is open, with its Watch and Take control buttons. */
  async postBrowserOpened(ref: ThreadRef, member: MemberId, value: string): Promise<void> {
    await this.ephemeral(ref, member, browserOpenedMessage(value));
  }

  /**
   * Shows a message only to one member in a conversation.
   * source: https://docs.slack.dev/reference/methods/chat.postEphemeral
   */
  async postEphemeral(ref: ThreadRef, member: MemberId, text: string): Promise<void> {
    await this.ephemeral(ref, member, { text });
  }

  private async ephemeral(
    ref: ThreadRef,
    member: MemberId,
    message: { readonly text: string; readonly blocks?: AnyMessageBlock[] },
  ): Promise<void> {
    const client = await this.client(ref.workspaceId);
    await slackCall("chat.postEphemeral", () =>
      client.chat.postEphemeral({
        channel: ref.channelId,
        user: member,
        ...message,
        ...(ref.threadTs ? { thread_ts: ref.threadTs } : {}),
      }),
    );
  }
}
