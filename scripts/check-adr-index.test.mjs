import assert from "node:assert/strict";
import { test } from "node:test";
import { checkAdrIndex } from "./check-adr-index.mjs";

const files = ["0000-template.md", "0001-license.md", "0002-runtime.md", "README.md"];
const license = "| [0001](0001-license.md) | License | Accepted |";
const runtime = "| [0002](0002-runtime.md) | Runtime | Proposed |";

test("accepts one row per ADR and ignores the template and links in prose", () => {
  const index = `Use [the template](0000-template.md).\n\n${license}\n${runtime}\n`;
  assert.deepEqual(checkAdrIndex(files, index), []);
});

test("reports an ADR without a row", () => {
  assert.deepEqual(checkAdrIndex(files, license), ["0002-runtime.md has no row in README.md."]);
});

test("reports duplicate rows, wrong labels and links to missing files", () => {
  const index = [
    license,
    license,
    "| [0003](0002-runtime.md) | Runtime | Proposed |",
    "| [0004](0004-gone.md) | Gone | Proposed |",
  ].join("\n");
  assert.deepEqual(checkAdrIndex(files, index), [
    "README.md labels 0002-runtime.md as 0003.",
    "README.md links to 0004-gone.md, which does not exist.",
    "0001-license.md has 2 rows in README.md.",
  ]);
});

test("reports two ADRs with the same number", () => {
  const index = `${license}\n${runtime}\n| [0002](0002-storage.md) | Storage | Proposed |`;
  assert.deepEqual(checkAdrIndex([...files, "0002-storage.md"], index), [
    "0002 is used by 0002-runtime.md and 0002-storage.md.",
  ]);
});
