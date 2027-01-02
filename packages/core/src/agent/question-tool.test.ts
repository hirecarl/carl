import { expect, it, vi } from "vitest";
import { ToolGate } from "./approval.js";
import { question, taskQuestion } from "./question-tool.js";

it("offers no tool and costs nothing where nobody can press a button", async () => {
  const none = taskQuestion(undefined, new ToolGate(true));
  expect(none.tools).toEqual({});
  expect(none.estimate).toBe("");
  await none.post();
});

it("keeps the tool definition small", () => {
  const ask = vi.fn();
  const { estimate } = taskQuestion({ ask }, new ToolGate(true));
  expect(new TextEncoder().encode(estimate).byteLength).toBeLessThan(450);
});

it.each([
  ["one option", ["Yes"]],
  ["five options", ["a", "b", "c", "d", "e"]],
  ["a long option", ["a".repeat(76), "b"]],
  ["an empty option", [" ", "b"]],
])("refuses %s", (_name, options) => {
  expect(question.safeParse({ question: "Which?", options }).success).toBe(false);
});
