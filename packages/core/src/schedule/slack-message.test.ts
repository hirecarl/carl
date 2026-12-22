import { expect, it } from "vitest";
import { decodeSlackMessage, matchesSlackKeyword } from "./slack-message.js";

it.each([
  ["DEPLOY \n failed.", "deploy failed", true],
  ["failover", "fail", false],
  ["éfail", "fail", false],
  ["fail中", "fail", true],
  ["本番障害が発生", "障害", true],
  ["(P0:)", "p0:", true],
  ["P0:db down", "p0:", true],
  ["_deploy failed_", "deploy failed", true],
  ["*deploy failed*", "deploy failed", true],
  ["fail_count", "fail", false],
  ["my_fail", "fail", false],
  ["use C++ today", "c++", true],
  ["use C today", "c++", false],
  ["call (.*)", "(.*)", true],
  ["a &amp; b &lt; c &gt; d", "a & b < c > d", true],
])("matches %j against %j", (message, keyword, matches) => {
  expect(matchesSlackKeyword(decodeSlackMessage(message), keyword)).toBe(matches);
});
