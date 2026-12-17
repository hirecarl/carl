import { mcpPreset, memberId } from "@carl/core";
import { afterEach, expect, it, vi } from "vitest";
import { ONBOARDING_ACTIONS, sendWelcomeDm, welcomeMessage } from "./index.js";
import { connectLaterText } from "./onboarding.js";

const welcome = {
  botToken: "xoxb-fixture",
  installerUserId: memberId.parse("UINSTALLER"),
  teamName: "Design & <Friends>",
  dashboardUrl: "https://example.test/app",
};

afterEach(() => vi.unstubAllGlobals());

it("opens the installer's DM and posts a welcome as a top-level message", async () => {
  const requests: { method: string; form: URLSearchParams }[] = [];
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const request = new Request(input, init);
    expect(request.method).toBe("POST");
    expect(request.headers.get("authorization")).toBe(`Bearer ${welcome.botToken}`);
    const method = new URL(request.url).pathname;
    requests.push({ method, form: new URLSearchParams(await request.text()) });
    return Response.json({ ok: true, channel: { id: "DDIRECT" } });
  });
  vi.stubGlobal("fetch", fetcher);

  await sendWelcomeDm(welcome);

  expect(requests.map(({ method }) => method)).toEqual([
    "/api/conversations.open",
    "/api/chat.postMessage",
  ]);
  expect(requests[0]?.form.get("users")).toBe(welcome.installerUserId);
  expect(requests[1]?.form.get("channel")).toBe("DDIRECT");
  expect(requests[1]?.form.has("thread_ts")).toBe(false);
  const message = requests[1]?.form.get("text");
  expect(message).toContain("Hi <@UINSTALLER>! Carl is set up in *Design &amp; &lt;Friends&gt;*.");
  expect(message).toContain(`<${welcome.dashboardUrl}|Add credits in your dashboard>`);
  expect(requests[1]?.form.get("blocks")).toContain(ONBOARDING_ACTIONS.skip);
});

it("offers a public channel picker, buttons for the first 24 presets and a skip", () => {
  const { blocks } = welcomeMessage(welcome);
  const json = JSON.stringify(blocks);
  expect(json).toContain('"action_id":"onboarding:channels"');
  expect(json).toContain('"include":["public"]');
  expect(json).toContain('"exclude_external_shared_channels":true');
  const buttons = blocks.flatMap((block) =>
    block.type === "actions" ? block.elements.map((element) => element.action_id) : [],
  );
  // Slack allows 25 elements in an actions block, so the first 24 presets get buttons.
  expect(buttons).toEqual([
    ...mcpPreset.options.slice(0, 24).map((preset) => `${ONBOARDING_ACTIONS.connect}${preset}`),
    ONBOARDING_ACTIONS.skip,
  ]);
  expect(buttons).toHaveLength(25);
  expect(buttons).not.toContain(`${ONBOARDING_ACTIONS.connect}gitlab`);

  const without = JSON.stringify(welcomeMessage({ ...welcome, channelLearning: false }));
  expect(without).not.toContain("onboarding:channels");
  expect(without).toContain(ONBOARDING_ACTIONS.skip);
});

it("includes every preset in the connect commands sent after skipping setup", () => {
  const text = connectLaterText();
  for (const preset of mcpPreset.options) {
    expect(text).toContain(`\`connect ${preset}\``);
  }
});
