import { microUsd } from "@carl/core";
import type { ModelSpec } from "@carl/core";
import type * as Metering from "@carl/metering";
import { expect, it, vi } from "vitest";
import { modelChoices } from "../src/model-choices.js";
import { chooseReplyModel, parseReplyModel, replyModelHelp } from "../src/reply-model.js";

const fast = { provider: "anthropic", id: "claude-haiku-5-5" } satisfies ModelSpec;
const standard = { provider: "anthropic", id: "claude-sonnet-5-5" } satisfies ModelSpec;
const deep = { provider: "anthropic", id: "claude-opus-5-5" } satisfies ModelSpec;
const choices = [standard, deep, fast];

it.each([
  ["<@U_CARL> FaSt:  compare", "fast:", "", "compare"],
  ["DEEP:\ncompare", "deep:", "", "compare"],
  ["MoDeL=anthropic:claude-opus-5-5 compare", "model=", "anthropic:claude-opus-5-5", "compare"],
  ["fast:", "fast:", "", ""],
  ["deep:", "deep:", "", ""],
  ["model=claude-haiku-5-5", "model=", "claude-haiku-5-5", ""],
  ["model=", "model=", "", ""],
])("parses %s", (input, kind, value, text) => {
  expect(parseReplyModel(input)).toEqual({ kind, value, text });
});

it.each(["please go fast: now", "fast:compare", "deep:compare", "remind me model=some-id"])(
  "leaves %s alone",
  (input) => {
    expect(parseReplyModel(input)).toBeUndefined();
  },
);

function request(text: string) {
  const parsed = parseReplyModel(text);
  if (!parsed) throw new Error("Expected model prefix");
  return parsed;
}

it("chooses the cheapest model without asking Slack for a role", async () => {
  const role = vi.fn<Parameters<typeof chooseReplyModel>[3]>().mockResolvedValue("lookup_failed");
  await expect(
    chooseReplyModel(request("fast: compare"), choices, standard, role),
  ).resolves.toEqual({
    model: fast,
  });
  expect(role).not.toHaveBeenCalled();
});

it("keeps 5.5 first when fast and deep encounter equal 5.6 prices", async () => {
  const tied = modelChoices(false, (provider) => provider === "anthropic").filter(({ id }) =>
    /^claude-(opus|sonnet)-5-[56]$/.test(id),
  );
  expect(tied).toHaveLength(4);
  const admin = () => Promise.resolve("admin" as const);
  await expect(chooseReplyModel(request("fast: compare"), tied, standard, admin)).resolves.toEqual({
    model: standard,
  });
  await expect(chooseReplyModel(request("deep: compare"), tied, standard, admin)).resolves.toEqual({
    model: deep,
  });
});

it("rejects an explicitly typed Opus 5.6 ID on hosted credits", async () => {
  const hosted = modelChoices(true, (provider) => provider === "anthropic");
  await expect(
    chooseReplyModel(request("model=anthropic:claude-opus-5-6 compare"), hosted, standard, () =>
      Promise.resolve("admin"),
    ),
  ).resolves.toHaveProperty("error", expect.stringContaining("isn't available"));
});

it.each([
  [
    "member",
    {
      model: standard,
      note: "I'm using the workspace default for this reply. A workspace admin can pick a larger model.",
    },
  ],
  ["ineligible", { error: "Only full workspace members can choose a model." }],
  ["admin", { model: deep }],
  ["lookup_failed", { error: "Couldn't check your Slack role, try again." }],
] as const)("checks the price for a %s", async (role, result) => {
  await expect(
    chooseReplyModel(request("deep: compare"), choices, standard, () => Promise.resolve(role)),
  ).resolves.toEqual(result);
});

it.each(["claude-haiku-5-5", "anthropic/claude-haiku-5-5", "anthropic:claude-haiku-5-5"])(
  "allows members to pick %s",
  async (id) => {
    await expect(
      chooseReplyModel(request(`model=${id} compare`), choices, standard, () =>
        Promise.resolve("member"),
      ),
    ).resolves.toEqual({ model: fast });
  },
);

it.each([
  [
    "model=unknown compare",
    "That model isn't available in this workspace. Try one of these IDs: anthropic:claude-sonnet-5-5, anthropic:claude-opus-5-5, anthropic:claude-haiku-5-5.",
  ],
  ["deep:", replyModelHelp],
])("handles %s without looking up a role", async (input, error) => {
  const role = vi.fn<Parameters<typeof chooseReplyModel>[3]>();
  await expect(chooseReplyModel(request(input), choices, standard, role)).resolves.toEqual({
    error,
  });
  expect(role).not.toHaveBeenCalled();
});

vi.mock("@carl/metering", async (importOriginal) => {
  const metering = await importOriginal<typeof Metering>();
  return {
    ...metering,
    findModelPrice(model: ModelSpec) {
      const price = metering.findModelPrice(model);
      if (model.id !== "fixture-cheap-short-context") return price;
      const haiku = metering.findModelPrice(fast);
      if (!haiku) throw new Error("Expected Haiku pricing");
      return {
        ...haiku,
        input: microUsd(1),
        output: microUsd(1),
        longContext: {
          above: 100_000,
          rates: { ...haiku, input: microUsd(3_000_000) },
        },
      };
    },
  };
});

it("skips the lowest short-context price when a higher tier exceeds the default", async () => {
  const tiered = { provider: "anthropic", id: "fixture-cheap-short-context" } satisfies ModelSpec;
  const role = vi.fn<Parameters<typeof chooseReplyModel>[3]>().mockResolvedValue("member");
  await expect(
    chooseReplyModel(request("fast: compare"), [tiered, fast], standard, role),
  ).resolves.toEqual({ model: fast });
  await expect(
    chooseReplyModel(request("fast: compare"), [tiered], standard, role),
  ).resolves.toEqual({ model: standard });
  expect(role).not.toHaveBeenCalled();
});

it.each(["fast:", "deep:"])(
  "uses the default for %s when choices have no prices",
  async (prefix) => {
    const ownKey = { provider: "openrouter", id: "example/own-key" } satisfies ModelSpec;
    await expect(
      chooseReplyModel(request(`${prefix} compare`), [ownKey], ownKey, () =>
        Promise.resolve("member"),
      ),
    ).resolves.toEqual({ model: ownKey });
  },
);
