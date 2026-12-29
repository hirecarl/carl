import { UpstreamError, createLogger, memberId, workspaceId } from "@carl/core";
import { afterEach, expect, it, vi } from "vitest";
import { slackErrorCode, slackTimeoutMs } from "./client.js";
import { SlackChatPlatform, exchangeInstallCode, sendDirectMessage } from "./index.js";

const ref = {
  workspaceId: workspaceId.parse("T_team"),
  channelId: "C_room",
  threadTs: "10.000000",
};
const member = memberId.parse("U_member");

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Slack accepts requests to these paths and never answers; every other request succeeds. */
function hang(...paths: readonly string[]) {
  const seen: string[] = [];
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    expect(ms).toBe(slackTimeoutMs);
    return realTimeout(20);
  });
  vi.stubGlobal("fetch", ((input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const { pathname } = new URL(request.url);
    const path = pathname.replace("/api/", "");
    seen.push(path);
    if (paths.includes(path))
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("Timed out", "TimeoutError"));
        });
      });
    return Promise.resolve(
      path === "/upload"
        ? new Response("OK")
        : Response.json({
            ok: true,
            ts: "20.000000",
            channel: { id: "D_member" },
            upload_url: "https://files.slack.com/upload",
            file_id: "F_file",
          }),
    );
  }) satisfies typeof fetch);
  const platform = new SlackChatPlatform(
    { botToken: () => Promise.resolve("fixture-bot") },
    createLogger(() => undefined),
  );
  return { platform, seen, timeout };
}

async function failure(call: Promise<unknown>) {
  const error: unknown = await call.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(UpstreamError);
  return error;
}

/** Records the content type of each byte upload; every Slack call succeeds. */
function uploadPlatform(sent: (string | null)[]) {
  vi.stubGlobal("fetch", ((input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const upload = new URL(request.url).pathname === "/upload";
    if (upload) sent.push(request.headers.get("content-type"));
    return Promise.resolve(
      upload
        ? new Response("OK")
        : Response.json({
            ok: true,
            upload_url: "https://files.slack.com/upload",
            file_id: "F_file",
            files: [{ id: "F_file" }],
          }),
    );
  }) satisfies typeof fetch);
  return new SlackChatPlatform(
    { botToken: () => Promise.resolve("fixture-bot") },
    createLogger(() => undefined),
  );
}

it("gives up on a Slack call that never answers, and sends it once", async () => {
  const { platform, seen } = hang("chat.update");
  const error = await failure(platform.updateMessage(ref, "20.000000", "Done"));
  expect(slackErrorCode(error)).toBe("timeout");
  expect(seen).toEqual(["chat.update"]);
});

it("gives up on a stalled append to a streamed reply", async () => {
  const { platform } = hang("chat.appendStream");
  const stream = await platform.openReplyStream(ref, member);
  expect(slackErrorCode(await failure(stream.append("Hello")))).toBe("timeout");
});

it("gives up on a stalled direct message", async () => {
  const { seen } = hang("chat.postMessage");
  await failure(sendDirectMessage("fixture-bot", member, "Hello"));
  expect(seen).toEqual(["conversations.open", "chat.postMessage"]);
});

it("gives up on a stalled file upload", async () => {
  const { platform, seen } = hang("/upload");
  await failure(
    platform.uploadFile(ref, {
      filename: "report.csv",
      title: "Report",
      bytes: new TextEncoder().encode("a,b"),
    }),
  );
  expect(seen).toEqual(["files.getUploadURLExternal", "/upload"]);
});

it.each([
  ["plan.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  ["deck.PPTX", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
  ["book.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  ["report.pdf", "application/pdf"],
  ["notes.txt", "application/octet-stream"],
])("uploads %s with its content type", async (filename, contentType) => {
  const sent: (string | null)[] = [];
  const platform = uploadPlatform(sent);
  await platform.uploadFile(ref, { filename, title: filename, bytes: new Uint8Array([1]) });
  expect(sent).toEqual([contentType]);
});

it("refuses a file over 4 MiB before calling Slack", async () => {
  const sent: (string | null)[] = [];
  const bytes = new Uint8Array(4 * 1024 * 1024 + 1);
  await expect(
    uploadPlatform(sent).uploadFile(ref, { filename: "big.pptx", title: "Big", bytes }),
  ).rejects.toThrow("Slack files can be up to 4 MiB.");
  expect(sent).toEqual([]);
});

it("gives up on a stalled install exchange without exposing the code", async () => {
  hang("oauth.v2.access");
  const error = await failure(
    exchangeInstallCode({
      clientId: "fixture-client",
      clientSecret: "fixture-secret",
      code: "fixture-code",
      redirectUri: "https://example.test/slack/oauth/callback",
    }),
  );
  expect(error).toEqual(new UpstreamError("Slack OAuth code exchange failed"));
});
