import {
  ChatPermissionError,
  createLogger,
  memberId,
  UpstreamError,
  ValidationError,
  workspaceId,
} from "@carl/core";
import { SlackChatPlatform } from "@carl/slack";
import { setupNetwork } from "@msw/cloudflare";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  completeUploadMethod,
  fileId,
  getUploadMethod,
  slackFileUpload,
} from "./fixtures/slack-file-upload.js";

const network = setupNetwork();
const ref = {
  workspaceId: workspaceId.parse("T_FILES"),
  channelId: "C_FILES",
  threadTs: "130.001",
};
const file = {
  filename: "research.csv",
  title: "Research",
  bytes: new TextEncoder().encode("\uFEFFSource\r\nCafé\r\n"),
};
const member = memberId.parse("U_FILES");
const openDm = vi
  .fn<(users: ReturnType<FormData["get"]>) => Response>()
  .mockImplementation(() => HttpResponse.json({ ok: true, channel: { id: "D_PRIVATE" } }));
const log = vi.fn<(line: string) => void>();
const chat = new SlackChatPlatform(
  { botToken: () => Promise.resolve("fixture-slack-bot") },
  createLogger(log),
);

beforeAll(() => {
  network.enable();
});
beforeEach(() => {
  openDm.mockClear();
  log.mockClear();
  network.use(
    http.post("https://slack.com/api/conversations.open", async ({ request }) =>
      openDm((await request.formData()).get("users")),
    ),
    http.all("*", () => HttpResponse.error()),
  );
});
afterEach(() => {
  network.resetHandlers();
});
afterAll(() => {
  network.disable();
});

it.each([
  ["C_FILES", false, "C_FILES", ref.threadTs],
  ["C_FILES", true, "D_PRIVATE", null],
  ["D_FILES", true, "D_FILES", ref.threadTs],
])("uploads to %s (private: %s)", async (channelId, privateReply, destination, threadTs) => {
  const { handlers, ticket, upload, complete } = slackFileUpload();
  network.use(...handlers);
  await chat.uploadFile({ ...ref, channelId }, file, privateReply ? member : undefined);
  expect(ticket).toHaveBeenCalledOnce();
  expect(ticket.mock.calls[0]?.[0].get("filename")).toBe(file.filename);
  expect(ticket.mock.calls[0]?.[0].get("length")).toBe(String(file.bytes.byteLength));
  expect(upload).toHaveBeenCalledExactlyOnceWith(file.bytes, "application/octet-stream");
  expect(complete).toHaveBeenCalledOnce();
  const fields = complete.mock.calls[0]?.[0];
  expect(fields?.get("channel_id")).toBe(destination);
  expect(fields?.get("thread_ts")).toBe(threadTs);
  expect(fields?.get("files")).toBe(JSON.stringify([{ id: fileId, title: file.title }]));
  expect(ticket).toHaveBeenCalledBefore(upload);
  expect(upload).toHaveBeenCalledBefore(complete);
  if (destination === "D_PRIVATE") expect(openDm).toHaveBeenCalledExactlyOnceWith(member);
  else expect(openDm).not.toHaveBeenCalled();
});

it.each([
  [getUploadMethod, "missing_scope"],
  [completeUploadMethod, "not_allowed_token_type"],
])("maps Slack upload errors to file permissions (%s, %s)", async (method, error) => {
  network.use(...slackFileUpload().handlers);
  network.use(http.post(method, () => HttpResponse.json({ ok: false, error })));
  const result = chat.uploadFile(ref, file);
  await expect(result).rejects.toBeInstanceOf(ChatPermissionError);
  await expect(result).rejects.toMatchObject({ scope: "files:write" });
  expect(log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(`"slack_code":"${error}"`));
  expect(log).not.toHaveBeenCalledWith(expect.stringContaining(file.filename));
});

it.each([201, 307, 500])(
  "rejects byte upload status %s without retrying or completing",
  async (status) => {
    const { handlers, upload, complete } = slackFileUpload();
    const otherHost = "https://example.test/upload";
    const redirected = vi.fn(() => new HttpResponse("OK"));
    upload.mockImplementation(
      () => new HttpResponse(null, { status, headers: { location: otherHost } }),
    );
    network.use(...handlers, http.post(otherHost, redirected));
    await expect(chat.uploadFile(ref, file)).rejects.toBeInstanceOf(UpstreamError);
    expect(upload).toHaveBeenCalledOnce();
    expect(complete).not.toHaveBeenCalled();
    expect(redirected).not.toHaveBeenCalled();
  },
);

it.each(["http://files.slack.com/upload", "https://files.slack.com.example.test/upload"])(
  "rejects an untrusted upload URL (%s)",
  async (url) => {
    const received = vi.fn(() => new HttpResponse("OK"));
    network.use(
      http.post(getUploadMethod, () =>
        HttpResponse.json({ ok: true, upload_url: url, file_id: fileId }),
      ),
      http.post(url, received),
    );
    await expect(chat.uploadFile(ref, file)).rejects.toBeInstanceOf(UpstreamError);
    expect(received).not.toHaveBeenCalled();
  },
);

it.each([0, 4 * 1024 * 1024 + 1])("rejects %s bytes before any Slack request", async (length) => {
  const { handlers, ticket } = slackFileUpload();
  network.use(...handlers);
  await expect(
    chat.uploadFile(ref, { ...file, bytes: new Uint8Array(length) }, member),
  ).rejects.toBeInstanceOf(ValidationError);
  expect(openDm).not.toHaveBeenCalled();
  expect(ticket).not.toHaveBeenCalled();
});
