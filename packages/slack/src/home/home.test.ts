import { memberId, microUsd, taskId } from "@carl/core";
import type { TaskReceipt } from "@carl/core";
import type { AnyHomeTabBlock } from "slack-web-api-client";
import { expect, it } from "vitest";
import { autoTopUpModal } from "./auto-top-up.js";
import { HOME_ACTIONS, HOME_INPUTS, HOME_MODALS } from "./ids.js";
import { brandModal } from "./brand.js";
import { instructionsModal } from "./instructions.js";
import { connectionsSection } from "./connections.js";
import { memorySection } from "./memory.js";
import { receiptText } from "../receipt-lines.js";
import {
  defaultLimitModal,
  memberLimitModal,
  modelKeyModal,
  noticeModal,
  ownOAuthAppModal,
  readKeyModalMetadata,
  switchToOwnKeyModal,
} from "./modals.js";
import { modelName } from "./model.js";
import { homeSections } from "./sections.js";
import type { HomeState } from "./types.js";
import { HOME_BLOCK_LIMIT, homeView } from "./view.js";

const mascot = "https://carl.example.test/brand/carl.png";
const sonnet = { provider: "anthropic", id: "claude-sonnet-5-5" } as const;
const haiku = { provider: "anthropic", id: "claude-haiku-5-5" } as const;

function state(overrides: Partial<HomeState> = {}): HomeState {
  return {
    isAdmin: true,
    whoMayUse: { chosen: null, editable: true },
    model: { current: sonnet, source: "environment", options: [sonnet, haiku] },
    modelKeys: {
      storage: true,
      providers: [
        { provider: "anthropic", status: "stored" },
        { provider: "openrouter", status: "unset" },
      ],
    },
    connections: { mcp: [{ name: "Linear <ops>", status: "active" }], github: true, ownApp: true },
    spend: {
      member: {
        spent: microUsd(1_250_000),
        limit: microUsd(5_000_000),
        remaining: microUsd(3_750_000),
      },
      workspace: {
        month: { total: microUsd(9_000_000) },
        budget: { kind: "cap", cap: microUsd(100_000_000), used: microUsd(9_000_000) },
        defaultLimit: { setting: { kind: "inherit" }, effective: microUsd(5_000_000) },
        overrides: [{ memberId: memberId.parse("U_ALICE"), limit: microUsd(12_500_000) }],
      },
    },
    memory: {
      facts: [{ id: 7, channelId: "C123", text: "Deploys <!channel> & friends on *Fridays*" }],
      total: 1,
    },
    ...overrides,
  };
}

const view = (home: HomeState) => homeView(homeSections(home, mascot));
const json = (blocks: readonly AnyHomeTabBlock[]) => JSON.stringify(blocks);
const headers = (blocks: readonly AnyHomeTabBlock[]) =>
  blocks.flatMap((block) => (block.type === "header" ? [block.text.text] : []));

it("warns that the OAuth client secret is visible in Slack", () => {
  const { blocks } = ownOAuthAppModal("https://carl.example.test/mcp/callback");
  expect(blocks.find((block) => block.block_id === HOME_INPUTS.clientSecret)).toMatchObject({
    hint: {
      type: "plain_text",
      text: "Slack shows the secret as you type. The hosted dashboard masks it.",
    },
  });
});

/** Every interactive element in a view: action blocks, inputs and accessory controls. */
function controls(blocks: readonly AnyHomeTabBlock[]) {
  return blocks.flatMap((block) => {
    if (block.type === "actions" || block.type === "input") return [block.type];
    if (block.type === "section" && block.accessory && block.accessory.type !== "image") {
      return [block.accessory.type];
    }
    return [];
  });
}

it("starts with the unchanged intro and lists every settings section for admins", () => {
  const brand = { colors: [], font: "", tone: "", logo: false };
  const { type, blocks } = view(state({ brand }));
  expect(type).toBe("home");
  expect(blocks.slice(0, 2)).toMatchObject([
    { type: "header", text: { text: "Hey, I’m Carl" } },
    { type: "section", accessory: { type: "image", image_url: mascot } },
  ]);
  expect(headers(blocks)).toEqual([
    "Hey, I’m Carl",
    "Model",
    "Model keys",
    "Workspace instructions",
    "Brand kit",
    "Who can use Carl",
    "Connections",
    "Spend",
    "Channel memory",
  ]);
  expect(controls(blocks)).toEqual([
    "static_select",
    "actions",
    "button",
    "button",
    "button",
    "button",
    "actions",
    "actions",
    "button",
  ]);
  const text = json(blocks);
  // Auto top-up, the own-key switch and the web Connections link are hosted only,
  // and the channel picker appears only when channel learning is on.
  for (const id of Object.values(HOME_ACTIONS)) {
    if (
      id.startsWith("home:auto-top-up:") ||
      id.startsWith("home:ai-mode:") ||
      id === HOME_ACTIONS.manageConnections ||
      id === HOME_ACTIONS.learningChannels
    ) {
      expect(text).not.toContain(id);
    } else expect(text).toContain(id);
  }
  expect(text).toContain("*Anthropic:* saved");
  expect(text).toContain("Replace key");
  expect(text).toContain("Remove key");
  expect(text).toContain(
    "*OpenRouter:* not saved. Get a key: <https://openrouter.ai/settings/keys|OpenRouter>.",
  );
  expect(text).toContain("<@U_ALICE> $12.50");
  expect(text).toContain("Monthly cap: $9.00 of $100.00 (9%).");
  expect(text).toContain('"value":"C123:7"');
  expect(text).toContain('"confirm":{');
});

it("shows admins the channel learning picker with their current choice", () => {
  const learning = { ideas: true, channels: ["C123", "C456"] };
  const { blocks } = homeView(homeSections(state(), mascot, learning));
  expect(headers(blocks)).toContain("Channel learning");
  const text = json(blocks);
  expect(text).toContain(`"action_id":"${HOME_ACTIONS.learningChannels}"`);
  expect(text).toContain('"initial_conversations":["C123","C456"]');
  expect(text).toContain('"include":["public"]');

  const member = homeView(homeSections(state({ isAdmin: false }), mascot, learning));
  expect(json(member.blocks)).not.toContain(HOME_ACTIONS.learningChannels);
});

it("gives members a read-only view without workspace spend", () => {
  const member = state({
    isAdmin: false,
    model: { current: sonnet, source: "workspace", options: [] },
    spend: { ...state().spend, workspace: undefined },
  });
  const { blocks } = view(member);
  expect(controls(blocks)).toEqual([]);
  const text = json(blocks);
  expect(text).not.toContain("home:");
  expect(text).not.toContain("Workspace this month");
  expect(text).not.toContain("MCP_TOKEN_ENCRYPTION_KEY");
  expect(text).toContain("Your spend this month:* $1.25");
  expect(text).toContain("Remaining:* $3.75");
  expect(text).toContain("Chosen by a workspace admin");
});

it("leaves out model keys for hosted workspaces", () => {
  const { blocks } = view(state({ modelKeys: undefined }));
  expect(headers(blocks)).not.toContain("Model keys");
  expect(json(blocks)).not.toContain(HOME_ACTIONS.openKey);
});

it("tells admins how to enable key storage and never offers to save a key without it", () => {
  const keys = { storage: false, providers: state().modelKeys?.providers ?? [] };
  const text = json(view(state({ modelKeys: keys })).blocks);
  expect(text).toContain("Set `MCP_TOKEN_ENCRYPTION_KEY` to store model keys from Slack.");
  expect(text).not.toContain(HOME_ACTIONS.openKey);
});

it("escapes member and model text", () => {
  const text = json(view(state()).blocks);
  expect(text).toContain("Deploys &lt;!channel&gt; &amp; friends");
  expect(text).not.toContain("<!channel>");
  expect(text).toContain("Linear &lt;ops&gt;");
  expect(text).toContain("<#C123>");
});

it("trims the memory list first to stay within Slack's block limit", () => {
  const facts = Array.from({ length: 20 }, (_, index) => ({
    id: index + 1,
    channelId: "C123",
    text: "x".repeat(400),
  }));
  const full = memorySection({ facts, total: 45 }, true);
  expect(full).toHaveLength(23);
  expect(json(full)).toContain("Showing 20 of 45 facts.");
  expect(json(full)).toContain(`${"x".repeat(149)}…`);

  const trimmed = memorySection({ facts, total: 45 }, true, 8);
  expect(trimmed).toHaveLength(8);
  expect(json(trimmed)).toContain("Showing 5 of 45 facts.");

  const padding = Array.from({ length: 98 }, () => [{ type: "divider" as const }]);
  const { blocks } = homeView([...padding, full]);
  expect(blocks).toHaveLength(HOME_BLOCK_LIMIT);
});

it("lists the presets that aren't connected yet with their connect commands", () => {
  // A connection added by URL may share a preset's name, and must not hide that preset.
  const connected = state({
    connections: {
      mcp: [
        { name: "Notion", preset: "notion", status: "active" },
        { name: "Framer", preset: null, status: "active" },
      ],
      github: false,
    },
  });
  const text = json(view(connected).blocks);
  expect(text).toContain("Presets for `connect`: `linear`, `tavily`, `github`, `stripe`");
  expect(text).toContain(". Connect your own: `granola`, `gmail`, `google-calendar`");
  expect(text).toContain("`framer`");
  expect(text).not.toContain("`notion`");
  expect(text).not.toContain("Not set up on this deployment");
  const unconfigured = state({ connections: { mcp: undefined, github: false } });
  expect(json(view(unconfigured).blocks)).not.toContain("Presets for");
});

it("keeps the preset list within Slack's limit for one context element", () => {
  const [, ...blocks] = connectionsSection(
    { mcp: [], notSetUp: ["hubspot", "asana", "gmail"], github: false },
    true,
  );
  for (const block of blocks)
    if (block.type === "context")
      for (const element of block.elements)
        expect("text" in element ? element.text.length : 0).toBeLessThanOrEqual(3_000);
});

it("says which presets this deployment hasn't set up instead of offering them", () => {
  const text = json(
    view(
      state({
        connections: {
          mcp: [{ name: "Gmail", preset: "gmail", status: "active" }],
          notSetUp: ["hubspot", "gmail", "google-drive"],
          github: false,
        },
      }),
    ).blocks,
  );
  expect(text).toContain(
    ". Connect your own: `granola`, `google-calendar`, `todoist`, `fireflies`, `calendly`,",
  );
  expect(text).toContain("Not set up on this deployment: HubSpot, Google Drive.");
  expect(text).not.toContain("`hubspot`");
  expect(text).not.toContain("`google-drive`");
});

it("lists no facts as an empty memory and an unconfigured MCP plainly", () => {
  const text = json(
    view(
      state({
        memory: { facts: [], total: 0 },
        connections: { mcp: undefined, github: false },
      }),
    ).blocks,
  );
  expect(text).toContain("No saved channel facts yet.");
  expect(text).toContain("*MCP:* not set up on this deployment.");
  expect(text).toContain("*GitHub:* not configured");
});

it("builds modals with the provider in private metadata and named inputs", () => {
  expect(modelKeyModal("openrouter")).toMatchObject({
    type: "modal",
    callback_id: "home:key:submit",
    private_metadata: "openrouter",
    blocks: [
      { block_id: "key", element: { action_id: "key", max_length: 512 } },
      {
        type: "section",
        text: { text: "Get a key: <https://openrouter.ai/settings/keys|OpenRouter>." },
      },
    ],
  });
  expect(JSON.stringify(modelKeyModal("google"))).toContain("Starts with AIza.");
  expect(memberLimitModal()).toMatchObject({
    callback_id: "home:limit:submit",
    blocks: [{ block_id: "member" }, { block_id: "amount" }],
  });
  expect(defaultLimitModal()).toMatchObject({
    callback_id: "home:default-limit:submit",
    blocks: [{ block_id: "amount" }],
  });
});

const autoTopUp = {
  enabled: true,
  threshold: microUsd(5_000_000),
  amount: microUsd(25_000_000),
  monthlyCap: microUsd(100_000_000),
  chargedThisMonth: microUsd(25_000_000),
  stoppedReason: null,
  card: { brand: "visa", last4: "4242" },
  dashboardUrl: "https://app.example.test/app#auto-top-up",
} as const;

it("shows hosted admins auto top-up with an edit button and a link to add credits", () => {
  const blocks = view(state({ autoTopUp })).blocks;
  expect(headers(blocks)).toContain("Auto top-up");
  const shown = json(blocks);
  expect(shown).toContain("When credits fall below $5, Carl adds $25, up to $100 a month.");
  expect(shown).toContain("*Saved card:* Visa ending 4242");
  expect(shown).toContain("*This month:* $25 of $100");
  expect(shown).toContain(HOME_ACTIONS.openAutoTopUp);
  expect(shown).toContain(HOME_ACTIONS.addCredits);
  expect(shown).toContain('"url":"https://app.example.test/app#auto-top-up"');

  const stopped = json(
    view(
      state({
        autoTopUp: {
          ...autoTopUp,
          enabled: false,
          stoppedReason: "needs_authentication",
          card: undefined,
          dashboardUrl: undefined,
        },
      }),
    ).blocks,
  );
  expect(stopped).toContain("*Status:* off.");
  expect(stopped).toContain("Turned off because your bank asked to confirm the payment.");
  expect(stopped).toContain("none yet. Buy a credit pack once to save one.");
  expect(stopped).not.toContain('"url"');

  const member = view(state({ isAdmin: false, autoTopUp })).blocks;
  expect(headers(member)).not.toContain("Auto top-up");
});

it("prefills the auto top-up modal with whole dollars and the current switch", () => {
  const modal = autoTopUpModal({ ...autoTopUp, enabled: false });
  expect(modal.callback_id).toBe("home:auto-top-up:submit");
  const shown = JSON.stringify(modal.blocks);
  expect(shown).toContain('"initial_value":"5"');
  expect(shown).toContain('"initial_value":"25"');
  expect(shown).toContain('"initial_value":"100"');
  expect(shown).toContain(
    '"initial_option":{"text":{"type":"plain_text","text":"Off"},"value":"off"}',
  );
});

const hostedKeys = {
  storage: true,
  providers: [
    { provider: "anthropic", status: "unset" },
    { provider: "openai", status: "unset" },
    { provider: "google", status: "unset" },
    { provider: "openrouter", status: "unset" },
  ],
} as const;
const aiMode = { mode: "credits", sandboxDailyCap: 50 } as const;
const switchOf = (blocks: readonly AnyHomeTabBlock[]) =>
  blocks.flatMap((block) =>
    block.type === "actions"
      ? block.elements.filter((element) => element.type === "radio_buttons")
      : [],
  );

it("explains the own-key switch in plain words and lets admins flip it", () => {
  const { blocks } = view(state({ modelKeys: hostedKeys, aiMode }));
  expect(headers(blocks).slice(0, 3)).toEqual(["Hey, I’m Carl", "AI and billing", "Model"]);
  const shown = json(blocks);
  expect(shown).toContain("Each task costs what the AI costs us, plus a flat 20%.");
  expect(shown).toContain("Or use your own key and pay us $0 on top.");
  expect(shown).toContain("no monthly credits land");
  expect(shown).toContain("The $39 plan is the whole fee");
  expect(shown).toContain("we add $0 on top of your AI bill");
  expect(shown).toContain("Coding server time is included, up to 50 coding jobs a day");
  expect(shown).toContain("Credits you already bought stay in your balance");
  expect(shown).toContain("this month's credits stay until your next billing date");
  expect(shown).not.toContain("FSL");
  expect(shown).not.toMatch(/[\u2013\u2014]/);
  const [radio] = switchOf(blocks);
  expect(radio).toMatchObject({
    action_id: HOME_ACTIONS.selectAiMode,
    initial_option: { value: "credits" },
    options: [{ value: "credits" }, { value: "own" }],
  });
  // The keys sit right under the switch, before the model, with where to get each one.
  expect(headers(blocks)).not.toContain("Model keys");
  const switchAt = blocks.findIndex((block) => block.type === "actions");
  const keysAt = blocks.findIndex((block) => JSON.stringify(block).includes(HOME_ACTIONS.openKey));
  const modelAt = headers(blocks).indexOf("Model");
  expect(switchAt).toBeGreaterThan(0);
  expect(keysAt).toBeGreaterThan(switchAt);
  expect(
    blocks.findIndex((block) => block.type === "header" && block.text.text === "Model"),
  ).toBeGreaterThan(keysAt);
  expect(modelAt).toBe(2);
  expect(shown).toContain("*Your keys*");
  for (const link of [
    "https://console.anthropic.com/settings/keys",
    "https://platform.openai.com/api-keys",
    "https://aistudio.google.com/apikey",
    "https://openrouter.ai/settings/keys",
  ]) {
    expect(shown).toContain(link);
  }
  expect(shown).not.toContain(HOME_ACTIONS.removeKey);
});

it("shows the own-key mode as selected, and no prompt once a key is saved", () => {
  const keys = {
    ...hostedKeys,
    providers: [{ provider: "anthropic", status: "stored" }, ...hostedKeys.providers.slice(1)],
  } as const;
  const { blocks } = view(state({ modelKeys: keys, aiMode: { ...aiMode, mode: "own" } }));
  expect(switchOf(blocks)[0]).toMatchObject({ initial_option: { value: "own" } });
  expect(json(blocks)).toContain("*Right now:* your own key.");
  expect(json(blocks)).toContain("*Anthropic:* saved");
  // On its own key the last key cannot be removed until the admin switches to Carl's AI.
  expect(json(blocks)).toContain("Switch to Carl's AI first to remove your last key.");
  expect(json(blocks)).not.toContain(HOME_ACTIONS.removeKey);
});

it("gives members a short note on which AI is on and who changes it, without the switch or keys", () => {
  const member = { isAdmin: false, modelKeys: hostedKeys, aiMode } as const;
  const { blocks } = view(state(member));
  expect(switchOf(blocks)).toEqual([]);
  const shown = json(blocks);
  expect(shown).toContain(
    "*Right now:* Carl's AI (credits). Each task costs what the AI costs us, plus 20%.\\nAn admin can change this.",
  );
  // The billing explainer is for the admins who can act on it.
  expect(shown).not.toContain(" of credits land");
  expect(headers(blocks)).not.toContain("Model keys");
  expect(shown).not.toContain("*Your keys*");
  // Hosted Carl has no deployment of its own to speak of.
  expect(shown).not.toContain("deployment");
  expect(shown).toContain("Chosen by Carl. An admin can pick another.");
  const own = json(view(state({ ...member, aiMode: { ...aiMode, mode: "own" } })).blocks);
  expect(own).toContain(
    "*Right now:* Your own key. Pay us $0 on top of your AI bill.\\nAn admin can change this.",
  );
});

it("says a key saved on Carl's AI waits for the switch, and asks to switch after saving", () => {
  const keys = {
    ...hostedKeys,
    providers: [{ provider: "anthropic", status: "stored" }, ...hostedKeys.providers.slice(1)],
  } as const;
  const credits = json(view(state({ modelKeys: keys, aiMode })).blocks);
  expect(credits).toContain("*Anthropic:* saved, not in use until you switch to your own key");
  const own = json(view(state({ modelKeys: keys, aiMode: { ...aiMode, mode: "own" } })).blocks);
  expect(own).not.toContain("not in use");
  // Self-host keys are always used.
  expect(json(view(state()).blocks)).not.toContain("not in use");
  expect(switchToOwnKeyModal()).toMatchObject({
    callback_id: HOME_MODALS.switchToOwn,
    blocks: [{ text: { text: "*Key saved.* Switch to your own key to use it?" } }],
    submit: { text: "Switch to my key" },
    close: { text: "Not now" },
  });
});

it("names who chose the model in plain words", () => {
  const hosted = { modelKeys: hostedKeys, aiMode } as const;
  const shownFor = (source: "workspace" | "environment" | "default", home = hosted) =>
    json(view(state({ ...home, model: { ...state().model, source } })).blocks);
  expect(shownFor("environment")).toContain("Chosen by Carl. An admin can pick another.");
  expect(shownFor("default")).toContain("Chosen by Carl for your key. An admin can pick another.");
  expect(shownFor("workspace")).toContain("Chosen by a workspace admin in App Home.");
  expect(shownFor("environment", {} as never)).toContain("From this deployment's configuration.");
});

it("puts a section, never a context line, under each hosted heading so spacing stays generous", () => {
  const { blocks } = view(state({ modelKeys: hostedKeys, aiMode, receipts: [] }));
  for (const [index, block] of blocks.entries()) {
    // The intro's own header opens the view.
    if (block.type !== "header" || index === 0) continue;
    expect(blocks[index - 1]?.type).toBe("divider");
    expect(blocks[index + 1]?.type).not.toBe("context");
  }
});

const receipt: TaskReceipt = {
  taskId: taskId.parse("task-1"),
  at: Date.UTC(2026, 11, 9, 14, 3),
  ownKey: false,
  usedSandbox: true,
  model: microUsd(12_300),
  sandbox: microUsd(10_000),
  tools: microUsd(0),
  fee: microUsd(4_460),
  total: microUsd(26_760),
  feeBps: 2_000,
  pending: false,
};

it("writes the private receipt with model, server time, the 20% and the total", () => {
  expect(receiptText(receipt)).toBe(
    [
      "*Receipt for this task.* Only you can see this.",
      "Model: $0.0123",
      "Server time: $0.01",
      "Carl 20%: $0.0045",
      "*Total: $0.0268*",
    ].join("\n"),
  );
});

it("writes a chat-only receipt without a server time line, and adds up its rounded lines", () => {
  const text = receiptText({ ...receipt, usedSandbox: false, sandbox: microUsd(0) });
  expect(text).not.toContain("Server time");
  expect(text).toContain("Model: $0.0123");
  expect(text).toContain("*Total: $0.0168*");
  expect(receiptText({ ...receipt, model: microUsd(25_000_000), usedSandbox: false })).toContain(
    "Model: $25.",
  );
});

it("says so when a charge is still settling, so the receipt reads as the total so far", () => {
  const text = receiptText({ ...receipt, pending: true });
  expect(text).toContain("*Receipt so far.* A charge is still settling, so the total may grow.");
  expect(text).toContain("*Total so far: $0.0268*");
  expect(text).not.toContain("Receipt for this task");
});

it("prices server time on a workspace's own key when the plan was not paid up", () => {
  const own = {
    ...receipt,
    ownKey: true,
    model: microUsd(0),
    sandbox: microUsd(10_000),
    fee: microUsd(2_000),
    total: microUsd(12_000),
  };
  const text = receiptText(own);
  expect(text).toContain("Model: your key");
  expect(text).toContain("Server time: $0.01");
  expect(text).not.toContain("Server time: included");
  expect(text).toContain("*Total: $0.012*");
});

it("writes an own-key receipt: your key, included server time, $0.00", () => {
  const own = {
    ...receipt,
    ownKey: true,
    model: microUsd(0),
    sandbox: microUsd(0),
    fee: microUsd(0),
    total: microUsd(0),
  };
  expect(receiptText(own)).toBe(
    [
      "*Receipt for this task.* Only you can see this.",
      "Model: your key",
      "Server time: included",
      "*Total: $0.00*",
    ].join("\n"),
  );
  expect(receiptText({ ...own, usedSandbox: false })).not.toContain("Server time");
  // The provider bills the workspace by the token, so the receipt says how many.
  const counted = receiptText({ ...own, tokens: { input: 12_340, output: 1_204 } });
  expect(counted).toContain("Model: your key\nTokens: 12,340 in, 1,204 out\nServer time: included");
  expect(receiptText({ ...receipt, tokens: { input: 1, output: 1 } })).not.toContain("Tokens");
  // Paid tools still cost something on a workspace's own key.
  const withTool = receiptText({ ...own, tools: microUsd(5_000), fee: microUsd(1_000) });
  expect(withTool).toContain("Paid tools: $0.005");
  expect(withTool).toContain("Carl 20%: $0.001");
  expect(withTool).toContain("*Total: $0.006*");
});

it("lists the member's receipts in App Home, newest first, with a private note", () => {
  const older = { ...receipt, taskId: taskId.parse("task-0"), at: receipt.at - 3_600_000 };
  const { blocks } = view(state({ modelKeys: hostedKeys, aiMode, receipts: [receipt, older] }));
  expect(headers(blocks)).toContain("Your receipts");
  const shown = json(blocks);
  expect(shown).toContain("Only you see yours, and none is posted in a thread.");
  expect(shown).toContain("<!date^");
  expect(shown).toContain("Model $0.0123 · Server time $0.01 · Carl 20% $0.0045 · *Total $0.0268*");
  expect(shown.indexOf(String(receipt.at / 1000))).toBeLessThan(
    shown.indexOf(String(older.at / 1000)),
  );
  const none = json(view(state({ aiMode, receipts: [] })).blocks);
  expect(none).toContain("No receipts yet.");
  expect(headers(view(state()).blocks)).not.toContain("Your receipts");
});

it("keeps the receipt list to eight and inside the block limit", () => {
  const many = Array.from({ length: 30 }, (_, index) => ({
    ...receipt,
    taskId: taskId.parse(`task-${String(index)}`),
    at: receipt.at - index * 1_000,
  }));
  const { blocks } = view(state({ modelKeys: hostedKeys, aiMode, receipts: many }));
  expect(blocks.length).toBeLessThanOrEqual(HOME_BLOCK_LIMIT);
  expect(json(blocks).match(/Carl 20%/g)).toHaveLength(8);
});

it("builds a notice modal with nothing to submit", () => {
  expect(noticeModal("Save a key first", "Do it.")).toMatchObject({
    type: "modal",
    title: { text: "Save a key first" },
    blocks: [{ type: "section", text: { text: "Do it." } }],
  });
  expect(modelKeyModal("openai")).toMatchObject({
    title: { text: "OpenAI key" },
    private_metadata: "openai",
  });
});

it("shows the workspace instructions quoted and escaped, with Edit for admins only", () => {
  const instructions = "Reply in <!channel> English.\nKeep it short.";
  const admin = json(view(state({ instructions })).blocks);
  expect(admin).toContain(">Reply in &lt;!channel&gt; English.\\n>Keep it short.");
  expect(admin).toContain(HOME_ACTIONS.openInstructions);
  expect(admin).toContain('"text":"Edit"');

  const member = json(view(state({ isAdmin: false, instructions })).blocks);
  expect(member).toContain("Keep it short.");
  expect(member).not.toContain(HOME_ACTIONS.openInstructions);
  expect(member).toContain("Workspace admins can change them.");
});

it("offers to add instructions when there are none, and cuts long ones short", () => {
  const empty = json(view(state()).blocks);
  expect(empty).toContain("_No instructions yet._");
  expect(empty).toContain('"text":"Add"');
  const long = json(view(state({ instructions: "a".repeat(4_000) })).blocks);
  expect(long).toContain(`${"a".repeat(599)}…`);
  expect(long).not.toContain("a".repeat(600));
});

it("prefills the instructions modal and lets an empty value clear them", () => {
  const modal = instructionsModal("Be brief.");
  expect(modal.callback_id).toBe(HOME_MODALS.instructions);
  expect(modal.blocks).toMatchObject([
    {
      type: "input",
      block_id: HOME_INPUTS.instructions,
      optional: true,
      element: {
        type: "plain_text_input",
        action_id: HOME_INPUTS.instructions,
        multiline: true,
        max_length: 3_000,
        initial_value: "Be brief.",
      },
    },
  ]);
  expect(JSON.stringify(instructionsModal(undefined))).not.toContain("initial_value");
});

it("names models the way people say them", () => {
  const names = [
    [{ provider: "anthropic", id: "claude-sonnet-5-5" }, "Claude Sonnet 5.5"],
    [{ provider: "openrouter", id: "anthropic/claude-opus-5.5" }, "Claude Opus 5.5"],
    [{ provider: "bedrock", id: "global.anthropic.claude-haiku-5-5" }, "Claude Haiku 5.5"],
    [{ provider: "openai", id: "gpt-6.1-sol" }, "GPT-6.1 Sol"],
    [{ provider: "google", id: "gemini-4-carbon" }, "Gemini 4 Carbon"],
    [{ provider: "openrouter", id: "google/gemma-4-31b-it:free" }, "Gemma 4 31B IT (free)"],
  ] as const;
  for (const [spec, name] of names) expect(modelName(spec)).toBe(name);
});

const gemini = { provider: "google", id: "gemini-4-carbon" } as const;

it("groups models by the key that runs them on the workspace's own key", () => {
  const keys = {
    ...hostedKeys,
    providers: [
      { provider: "anthropic", status: "stored" },
      { provider: "openai", status: "unset" },
      { provider: "google", status: "stored" },
      { provider: "openrouter", status: "unset" },
    ],
  } as const;
  const { blocks } = view(
    state({
      modelKeys: keys,
      aiMode: { ...aiMode, mode: "own" },
      model: { current: gemini, source: "workspace", options: [sonnet, haiku, gemini] },
    }),
  );
  const shown = json(blocks);
  expect(shown).toContain("*Default model:* Gemini 4 Carbon · Google");
  expect(shown).toContain("Runs on your Google Gemini key.");
  const select = blocks.flatMap((block) =>
    block.type === "section" && block.accessory?.type === "static_select" ? [block.accessory] : [],
  )[0];
  expect(select?.option_groups?.map(({ label }) => label.text)).toEqual([
    "Your Anthropic key",
    "Your Google key",
  ]);
  expect(select?.option_groups?.[1]?.options[0]).toEqual({
    text: { type: "plain_text", text: "Gemini 4 Carbon · Google" },
    value: "google:gemini-4-carbon",
    description: { type: "plain_text", text: "Uses your Google Gemini key" },
  });
  expect(select?.initial_option?.value).toBe("google:gemini-4-carbon");
  // Two keys are saved, so removing one keeps the workspace on its own key.
  expect(shown).not.toContain("remove your last key");
  expect(shown.split(HOME_ACTIONS.removeKey)).toHaveLength(3);
});

it("prices each model on Carl's AI per million tokens, the 20% included", () => {
  const price = (input: number, output: number) => ({
    input: microUsd(input),
    output: microUsd(output),
  });
  const { blocks } = view(
    state({
      modelKeys: hostedKeys,
      aiMode,
      model: {
        current: sonnet,
        source: "environment",
        options: [
          { ...sonnet, price: price(2_400_000, 12_000_000) },
          { ...haiku, price: price(120_000, 600_000) },
        ],
        feeBps: 2_000,
      },
    }),
  );
  const shown = json(blocks);
  expect(shown).toContain(
    "On Carl's AI it costs $2.40 per million input tokens and $12 per million output tokens, our 20% included.",
  );
  expect(shown).toContain('"text":"$0.12 in, $0.60 out per million tokens"');
  expect(shown).toContain('"label":{"type":"plain_text","text":"Anthropic"}');
  expect(shown).not.toContain("Uses your");
});

it("opens the add-key step with a provider choice when someone picks their own key first", () => {
  const modal = modelKeyModal(undefined, true);
  expect(modal).toMatchObject({
    title: { text: "Add a key" },
    callback_id: "home:key:submit",
    private_metadata: "|own",
  });
  const shown = JSON.stringify(modal.blocks);
  expect(shown).toContain("Save a key and Carl switches to your own key right away.");
  expect(shown).toContain('"block_id":"provider"');
  for (const name of ["Anthropic", "OpenAI", "Google Gemini", "OpenRouter"]) {
    expect(shown).toContain(`"text":"${name}"`);
  }
  expect(shown).toContain("<https://aistudio.google.com/apikey|Google AI Studio>");
  expect(readKeyModalMetadata("|own")).toEqual({ provider: undefined, switchToOwn: true });
  expect(readKeyModalMetadata("google")).toEqual({ provider: "google", switchToOwn: false });
  expect(readKeyModalMetadata("openai|own")).toEqual({ provider: "openai", switchToOwn: true });
});

it("links to the web app's Connections page only when there is one", () => {
  const webUrl = "https://carl.example.test/app/connections?team=T1";
  const linked = view(state({ connections: { mcp: [], github: false, webUrl } })).blocks;
  expect(json(linked)).toContain(HOME_ACTIONS.manageConnections);
  expect(json(linked)).toContain(webUrl);
  expect(json(view(state()).blocks)).not.toContain(HOME_ACTIONS.manageConnections);
  expect(
    json(view(state({ connections: { mcp: undefined, github: false, webUrl } })).blocks),
  ).not.toContain(HOME_ACTIONS.manageConnections);
});

it("shows GitHub webhook status in Connections when enabled", () => {
  const { connections } = state();
  expect(json(view(state()).blocks)).not.toContain("No events received yet");
  for (const [githubDelivery, expected] of [
    [{ lastEventAt: null, verified: false }, "No events received yet"],
    [
      { lastEventAt: null, verified: true },
      "Webhook verified, no issue or pull request events yet",
    ],
    [{ lastEventAt: 1_800_000_000_000, verified: true }, "Last event received <!date^1800000000"],
  ] as const) {
    const blocks = json(view(state({ connections: { ...connections, githubDelivery } })).blocks);
    expect(blocks).toContain("*GitHub:* configured");
    expect(blocks).toContain(expected);
  }
});

it("keeps many schedules with long names inside Slack's limits", () => {
  const items = Array.from({ length: 60 }, (_, index) => ({
    id: "abcdef",
    prompt: `${String(index)} <!channel> ${"&".repeat(2_000)}`,
    schedule: `When ${"x".repeat(3_000)} changes`,
    status: index % 2 ? ("paused" as const) : ("active" as const),
    next: undefined,
    last: "failed" as const,
  }));
  const facts = Array.from({ length: 20 }, (_, id) => ({ id, channelId: "C1", text: "Fact" }));
  const { blocks } = view(state({ schedules: { items, total: 60 }, memory: { facts, total: 20 } }));
  expect(blocks.length).toBeLessThanOrEqual(HOME_BLOCK_LIMIT);
  expect(json(blocks)).toContain("Showing 5 of 60");
  expect(json(blocks)).not.toContain("<!channel>");
  expect(blocks.filter((block) => json([block]).includes("myschedules:"))).toHaveLength(5);
  for (const block of blocks)
    if (block.type === "section") expect(block.text?.text.length).toBeLessThanOrEqual(3_000);
});

it("shows the brand kit to admins with its text escaped, and fits the modal's limits", () => {
  const brand = { colors: ["#112233"], font: "Inter", tone: "Say <!here>.", logo: true };
  const admin = json(view(state({ brand })).blocks);
  expect(admin).toContain("#112233");
  expect(admin).toContain("Say &lt;!here&gt;.");
  expect(json(view(state({ isAdmin: false, brand })).blocks)).not.toContain("Brand kit");

  const modal = brandModal({ colors: [], font: "", tone: "" });
  expect(modal.title.text.length).toBeLessThanOrEqual(24);
  expect(JSON.stringify(modal)).not.toContain("initial_value");
});
