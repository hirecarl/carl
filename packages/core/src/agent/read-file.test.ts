import type { ModelMessage } from "ai";
import { expect, it, vi } from "vitest";
import { inboundFileLimits } from "../chat.js";
import type { ChatPlatform } from "../chat.js";
import { ChatPermissionError } from "../errors.js";
import { decideCarlToolPolicy } from "../tool-policy.js";
import { workspaceId } from "../ids.js";
import { requestApproval, resumedMessages, ToolGate } from "./approval.js";
import type { ApprovalRequester } from "./approval.js";
import { threadFileReader } from "./read-file.js";
import { attachThreadImages } from "./thread-images.js";
import { estimateInput } from "./task-helpers.js";

const ref = { workspaceId: workspaceId.parse("T1"), channelId: "C1", threadTs: "1.2" };
const signal = new AbortController().signal;
const context = { toolCallId: "call-1", messages: [], context: {} };

function fixture() {
  const downloadFile = vi.fn<NonNullable<ChatPlatform["downloadFile"]>>().mockResolvedValue({
    bytes: new TextEncoder().encode("contents"),
    mimetype: "text/plain",
  });
  const chat: ChatPlatform = {
    downloadFile,
    fetchThread: vi.fn(),
    openReplyStream: vi.fn(),
    postMessage: vi.fn(),
    setStatus: vi.fn(),
    updateMessage: vi.fn(),
  };
  const gate = new ToolGate(true);
  const reader = threadFileReader(chat, ref, [{ id: "F123" }], () => {
    gate.markUntrusted();
  });
  const tool = reader.tools(signal).read_file;
  if (!tool) throw new Error("Missing read_file");
  return {
    downloadFile,
    gate,
    reader,
    read: (id: string) => tool.execute({ id, offset: 0, limit: 10, page: 1 }, context),
  };
}

it("only opens thread IDs and marks the task untrusted", async () => {
  const { read, downloadFile, gate } = fixture();
  await expect(read("F999")).resolves.toContain("Only files attached");
  expect(downloadFile).not.toHaveBeenCalled();
  expect(gate.readUntrusted).toBe(false);
  const result = await read("F123");
  expect(result).toMatchObject({ untrusted: true });
  expect(result).toHaveProperty("content", "Characters 0–8 of 8.\ncontents");
  expect(downloadFile).toHaveBeenCalledExactlyOnceWith(ref, "F123", signal);
  expect(decideCarlToolPolicy("remember", undefined, gate)).toBe("ask");
});

it("gives an admin step for missing scope or sandbox", async () => {
  const { downloadFile, read } = fixture();
  downloadFile.mockRejectedValueOnce(new ChatPermissionError("files:read"));
  await expect(read("F123")).resolves.toContain("reinstall Carl");
  downloadFile.mockResolvedValueOnce({
    bytes: new TextEncoder().encode("%PDF-1.4"),
    mimetype: "application/pdf",
  });
  await expect(read("F123")).resolves.toContain("CodeSandbox binding");
});

it("reserves by image count and omits images from a resumed approval", async () => {
  const imageMessage = (length: number): ModelMessage => ({
    role: "user",
    content: [{ type: "file", mediaType: "image/png", data: new Uint8Array(length) }],
  });
  const messages = [
    imageMessage(20),
    {
      role: "tool" as const,
      content: [
        {
          type: "tool-result" as const,
          toolCallId: "call-1",
          toolName: "change_memory",
          output: { type: "text" as const, value: "waiting" },
        },
      ],
    },
  ];
  expect(estimateInput("", [imageMessage(20)])).toBe(estimateInput("", [imageMessage(2_000_000)]));
  expect(estimateInput("", messages)).toBeGreaterThan(inboundFileLimits.imageTokens);
  const gate = new ToolGate(true);
  gate.hold({ kind: "carl", toolCallId: "call-1", tool: "change_memory", args: {} });
  const request = vi.fn<ApprovalRequester["request"]>().mockResolvedValue(undefined);
  await requestApproval({ request }, gate, { kind: "chat", messages, stepsUsed: 1, calls: 0 });
  const saved = request.mock.calls[0]?.[0].state;
  if (!saved) throw new Error("Missing suspended task");
  expect(saved.messages[0]).toMatchObject({
    content: [{ type: "text", text: "Slack image omitted during approval." }],
  });
  expect(resumedMessages(saved, "approved")[1]).toMatchObject({
    content: [{ output: { type: "text", value: "approved" } }],
  });
});

it("downloads a file once for several reads and says where to continue", async () => {
  const { downloadFile, read } = fixture();
  downloadFile.mockResolvedValue({
    bytes: new TextEncoder().encode("0123456789abc"),
    mimetype: "application/x-yaml",
  });
  await expect(read("F123")).resolves.toHaveProperty(
    "content",
    "Characters 0–10 of 13. Next offset: 10.\n0123456789",
  );
  await read("F123");
  expect(downloadFile).toHaveBeenCalledOnce();
});

it("refuses a binary file and trusts an image's bytes over its declared type", async () => {
  const { downloadFile, reader, read } = fixture();
  downloadFile.mockResolvedValueOnce({
    bytes: Uint8Array.of(0x50, 0x4b, 3, 4, 0),
    mimetype: "application/msword",
  });
  await expect(read("F123")).resolves.toContain("can't read this file type yet");
  const png = new Uint8Array(24);
  const view = new DataView(png.buffer);
  view.setUint32(0, 0x89504e47);
  view.setUint32(4, 0x0d0a1a0a);
  png.set(new TextEncoder().encode("IHDR"), 12);
  view.setUint32(16, 2880);
  view.setUint32(20, 1800);
  downloadFile.mockResolvedValueOnce({ bytes: png, mimetype: "image/heic" });
  await expect(reader.read("F123", signal)).resolves.toMatchObject({ mimetype: "image/png" });
});

it("reads logs with colors and never cuts an emoji in half", async () => {
  const { downloadFile, read } = fixture();
  downloadFile.mockResolvedValue({
    bytes: new TextEncoder().encode("\u001b[31mfail\u001b[0m \f1234😀 end"),
    mimetype: "text/plain",
  });
  await expect(read("F123")).resolves.toHaveProperty(
    "content",
    "Characters 0–9 of 15. Next offset: 9.\nfail 1234",
  );
});

it("only says an image is attached when the model can see it", async () => {
  const { downloadFile, reader, read } = fixture();
  const gif = Uint8Array.from(
    atob("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"),
    (char) => char.charCodeAt(0),
  );
  downloadFile.mockResolvedValue({ bytes: gif, mimetype: "image/gif" });
  await expect(read("F123")).resolves.toContain("You can't see this image");
  const messages: ModelMessage[] = [];
  const thread = [{ role: "user" as const, text: "", files: [{ id: "F123" }] }];
  const model = { provider: "anthropic" as const, id: "claude-sonnet-5-5" };
  await attachThreadImages(messages, thread, model, reader, signal);
  expect(messages).toMatchObject([{ content: [{ type: "text" }, { mediaType: "image/gif" }] }]);
  await expect(read("F123")).resolves.toContain("look at it there");
});
