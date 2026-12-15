import { memberId, workspaceId } from "@carl/core";
import { afterEach, expect, it, vi } from "vitest";
import { channelNames, memberChannels, memberNames } from "./index.js";

afterEach(() => vi.unstubAllGlobals());

function stubSlack(reply: (cursor: string | null, method: string, user: string | null) => object) {
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const request = new Request(input, init);
    const method = new URL(request.url).pathname.replace("/api/", "");
    const fields = new URLSearchParams(await request.text());
    return Response.json({
      ok: true,
      ...reply(fields.get("cursor"), method, fields.get("user")),
    });
  });
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}

const channel = { is_channel: true, is_private: false, is_archived: false };

it("lists public channels from every page by name, without shared, private or archived ones", async () => {
  stubSlack((cursor) =>
    cursor
      ? { channels: [{ ...channel, id: "C2", name: "design", is_member: true }] }
      : {
          channels: [
            { ...channel, id: "C1", name: "support" },
            { ...channel, id: "C3", name: "partners", is_ext_shared: true },
            { ...channel, id: "C4", name: "board", is_private: true },
            { ...channel, id: "C5", name: "old", is_archived: true },
          ],
          response_metadata: { next_cursor: "more" },
        },
  );
  await expect(channelNames("xoxb-fixture")).resolves.toEqual({
    names: [
      { id: "C2", name: "design", joined: true },
      { id: "C1", name: "support" },
    ],
    partial: false,
  });
});

it("stops after five pages and says the list is partial", async () => {
  const fetcher = stubSlack(() => ({
    channels: [],
    response_metadata: { next_cursor: "always-more" },
  }));
  await expect(channelNames("xoxb-fixture")).resolves.toEqual({ names: [], partial: true });
  expect(fetcher).toHaveBeenCalledTimes(5);
});

it("lists full members only, falling back to the handle when there is no full name", async () => {
  stubSlack(() => ({
    members: [
      { id: "U1", name: "zed", real_name: "", team_id: "T1" },
      { id: "U2", name: "ada", real_name: "Ada Lovelace", team_id: "T1" },
      { id: "U3", name: "guest", is_restricted: true },
      { id: "U4", name: "bot", is_bot: true },
      { id: "U5", name: "left", deleted: true },
      { id: "U6", name: "partner", team_id: "T2" },
      { id: "USLACKBOT", name: "slackbot" },
    ],
  }));
  await expect(memberNames("xoxb-fixture", workspaceId.parse("T1"))).resolves.toEqual({
    names: [
      { id: "U2", name: "Ada Lovelace", detail: "@ada" },
      { id: "U1", name: "zed", detail: "@zed" },
    ],
    partial: false,
  });
});

it("lists the public channels one member is in", async () => {
  stubSlack((_cursor, method, user) =>
    method === "users.conversations" && user === "U1"
      ? { channels: [{ ...channel, id: "C1", name: "support" }] }
      : { channels: [] },
  );
  await expect(memberChannels("xoxb-fixture", memberId.parse("U1"))).resolves.toEqual({
    names: [{ id: "C1", name: "support" }],
    partial: false,
  });
});
