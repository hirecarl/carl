import { ValidationError, createLogger, orgId } from "@carl/core";
import type { ChangedFile } from "@carl/core";
import { createDb, orgs } from "@carl/db";
import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { generateKeyPairSync } from "node:crypto";
import { beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";
import { branchSlug } from "../src/branch.js";
import {
  D1GitHubInstallations,
  GitHubApp,
  GitHubCodeHost,
  GitHubInstallationConflictError,
  SelfHostCodeHost,
  parseGitHubReference,
} from "../src/index.js";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { format: "pem", type: "pkcs8" },
  publicKeyEncoding: { format: "pem", type: "spki" },
});
const auth = { appId: "123", privateKey };
const store = new D1GitHubInstallations(env.DB);
const a = orgId.parse("org-a");
const b = orgId.parse("org-b");

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await createDb(env.DB)
    .insert(orgs)
    .values([a, b].map((id) => ({ id, createdAt: 0 })));
});

it("refuses another org's installation without minting a token", async () => {
  const installation = {
    installationId: 42,
    orgId: b,
    accountLogin: "acme",
    accountType: "Organization",
    linkedBy: "user-b",
    linkedAt: 10,
  };
  await store.link(installation);
  await expect(store.link({ ...installation, orgId: a })).rejects.toBeInstanceOf(
    GitHubInstallationConflictError,
  );
  await store.link({ ...installation, accountLogin: "changed", linkedAt: 20 });
  expect(await store.listForOrg(b)).toEqual([
    { installationId: 42, accountLogin: "acme", linkedAt: 10, lastEventAt: null },
  ]);

  const fetcher = vi.fn<typeof fetch>((input, init) => {
    const request = new Request(input, init);
    expect(request.url).toBe("https://api.github.com/repos/acme/app/installation");
    expect(request.method).toBe("GET");
    expect(request.headers.get("authorization")).toMatch(/^bearer [^.]+\.[^.]+\.[^.]+$/i);
    return Promise.resolve(Response.json({ id: 42 }));
  });
  const host = new GitHubCodeHost(
    new GitHubApp(auth, fetcher),
    store,
    "carl",
    createLogger(vi.fn()),
  );
  expect(await host.resolveRepoAccess({ orgId: a, owner: "acme", repo: "app" })).toEqual({
    kind: "other_org",
  });
  await expect(host.mintReadToken(42, { owner: "acme", repo: "app" }, a)).rejects.toThrow(
    ValidationError,
  );
  expect(fetcher).toHaveBeenCalledOnce();
  await store.remove(42, a);
  expect(await store.findOrgFor(42)).toBe(b);
  await store.remove(42, b);
  expect(await store.findOrgFor(42)).toBeUndefined();
  expect(await host.resolveRepoAccess({ orgId: b, owner: "acme", repo: "app" })).toEqual({
    kind: "unlinked",
  });
});

it("reports whether a delivery timestamp changed a linked installation", async () => {
  const installationId = 43;
  const first = 1_000_000;
  await expect(store.recordEvent(installationId, first)).resolves.toBe(false);
  await store.link({
    installationId,
    orgId: a,
    accountLogin: "acme",
    accountType: "Organization",
    linkedBy: "user-a",
    linkedAt: 10,
  });
  await expect(store.recordEvent(installationId, first)).resolves.toBe(true);
  await expect(store.recordEvent(installationId, first + 299_999)).resolves.toBe(false);
  await expect(store.recordEvent(installationId, first + 300_000)).resolves.toBe(true);
});

it("trusts the self-host app's installations and checks repository access again before minting", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ id: 42 }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ id: 43 }))
    .mockResolvedValueOnce(Response.json({ id: 42 }))
    .mockResolvedValueOnce(Response.json({ token: "fixture-read" }));
  const host = new SelfHostCodeHost(new GitHubApp(auth, fetcher), "carl", createLogger(vi.fn()));
  const target = { owner: "acme", repo: "app" };
  expect(await host.resolveRepoAccess(target)).toEqual({ kind: "ok", installationId: 42 });
  expect(await host.resolveRepoAccess({ ...target, repo: "other" })).toEqual({
    kind: "no_installation",
  });
  await expect(host.mintReadToken(42, target)).rejects.toThrow(ValidationError);
  expect(fetcher).toHaveBeenCalledTimes(3);
  await expect(host.mintReadToken(42, target)).resolves.toBe("fixture-read");
  const tokenCall = fetcher.mock.calls[4];
  if (!tokenCall) throw new Error("Expected a token request");
  const request = new Request(...tokenCall);
  expect(request.url).toBe("https://api.github.com/app/installations/42/access_tokens");
  expect(await request.json()).toEqual({
    repositories: ["app"],
    permissions: { contents: "read", issues: "read", metadata: "read" },
  });
});

const branch = {
  owner: "acme",
  repo: "app",
  slug: "change",
  defaultBranch: "main",
  baseSha: "base",
  title: "Update app",
};
const files: ChangedFile[] = [
  { path: "old.txt", status: "deleted" },
  { path: "bin/run", status: "changed", mode: "100755", content: "YQ==" },
  { path: "link", status: "changed", mode: "120000", content: "Yg==" },
];

it("publishes a new ref with executable files, symlinks and deletions", async () => {
  const requests: { method: string; path: string; body: unknown }[] = [];
  const responses = [
    Response.json({ message: "Not Found" }, { status: 404 }),
    Response.json({ tree: { sha: "base-tree" } }),
    Response.json({ sha: "executable" }),
    Response.json({ sha: "symlink" }),
    Response.json({ sha: "new-tree" }),
    Response.json({ sha: "new-commit" }),
    Response.json({ ref: "refs/heads/carl/change" }),
  ];
  const app = new GitHubApp(auth, async (input, init) => {
    const request = new Request(input, init);
    expect(request.headers.get("authorization")).toBe("token fixture-write");
    requests.push({
      method: request.method,
      path: new URL(request.url).pathname.replaceAll("%2F", "/"),
      body: request.method === "POST" ? await request.json() : undefined,
    });
    const response = responses.shift();
    if (!response) throw new Error("Unexpected GitHub call");
    return response;
  });
  await expect(
    app.publishBranch(branch, files, "fixture-write", new AbortController().signal),
  ).resolves.toBe("carl/change");
  expect(requests).toEqual([
    { method: "GET", path: "/repos/acme/app/git/ref/heads/carl/change", body: undefined },
    { method: "GET", path: "/repos/acme/app/git/commits/base", body: undefined },
    {
      method: "POST",
      path: "/repos/acme/app/git/blobs",
      body: { content: "YQ==", encoding: "base64" },
    },
    {
      method: "POST",
      path: "/repos/acme/app/git/blobs",
      body: { content: "Yg==", encoding: "base64" },
    },
    {
      method: "POST",
      path: "/repos/acme/app/git/trees",
      body: {
        base_tree: "base-tree",
        tree: [
          { path: "old.txt", sha: null },
          { path: "bin/run", mode: "100755", type: "blob", sha: "executable" },
          { path: "link", mode: "120000", type: "blob", sha: "symlink" },
        ],
      },
    },
    {
      method: "POST",
      path: "/repos/acme/app/git/commits",
      body: { message: "Update app", tree: "new-tree", parents: ["base"] },
    },
    {
      method: "POST",
      path: "/repos/acme/app/git/refs",
      body: { ref: "refs/heads/carl/change", sha: "new-commit" },
    },
  ]);
});

it.each([
  ["  Fix__the --- App!  ", "fix-the-app"],
  ["Réparer 東京 UI", "r-parer-ui"],
  ["--✨--", "change"],
  ["a".repeat(100), "a".repeat(40)],
  [`${"x".repeat(39)} trailing`, "x".repeat(39)],
])("makes a Git branch slug from %s", (title, expected) => {
  expect(branchSlug(title)).toBe(expected);
});

it.each(["existing refs", "race during creation"] as const)(
  "publishes a fresh branch with %s",
  async (scenario) => {
    const existingRefs = scenario === "existing refs";
    const checked: string[] = [];
    const created: string[] = [];
    const objects: string[] = [];
    const app = new GitHubApp(auth, async (input, init) => {
      const request = new Request(input, init);
      const path = decodeURIComponent(new URL(request.url).pathname);
      if (path.includes("/git/ref/heads/")) {
        const name = path.split("/git/ref/heads/")[1] ?? "";
        checked.push(name);
        const exists = existingRefs ? /-[2-9]$/.test(name) : created.includes(name);
        return exists
          ? Response.json({ ref: `refs/heads/${name}` })
          : Response.json({ message: "Not Found" }, { status: 404 });
      }
      if (path.endsWith("/git/refs")) {
        const body = z.object({ ref: z.string(), sha: z.string() }).parse(await request.json());
        const name = body.ref.replace(/^refs\/heads\//, "");
        expect(body.sha).toBe("new-sha");
        created.push(name);
        return !existingRefs && created.length === 1
          ? Response.json({ message: "Reference already exists" }, { status: 422 })
          : Response.json(body, { status: 201 });
      }
      if (request.method === "POST") objects.push(path);
      return Response.json({ tree: { sha: "base-tree" }, sha: "new-sha" });
    });
    const destination = await app.publishBranch(
      { ...branch, defaultBranch: existingRefs ? "carl/change" : "main" },
      files,
      "fixture-write",
      new AbortController().signal,
    );
    expect(objects).toHaveLength(4);
    if (existingRefs) {
      expect(destination).toMatch(/^carl\/change-[0-9a-f]{6}$/);
      expect(checked).toEqual([
        ...Array.from({ length: 8 }, (_, index) => `carl/change-${String(index + 2)}`),
        destination,
      ]);
      expect(created).toEqual([destination]);
    } else {
      expect(destination).toBe("carl/change-2");
      expect(checked).toEqual(["carl/change", "carl/change", destination]);
      expect(created).toEqual(["carl/change", destination]);
    }
  },
);

it.each([
  ["fix https://github.com/acme/app.", { owner: "acme", repo: "app" }],
  [
    "<https://github.com/acme/a.b-c_1/issues/42|issue>",
    { owner: "acme", repo: "a.b-c_1", issue: 42 },
  ],
  ["(https://github.com/acme/app/pull/2#discussion)", { owner: "acme", repo: "app" }],
  ["https://github.com.evil.test/acme/app", undefined],
  ["https://github.com/ac_me/app", undefined],
  ["https://github.com/acme/a%2fb", undefined],
  ["https://github.com/acme/../issues/1", undefined],
  ["https://github.com/acme/app/issues/0", undefined],
  ["https://github.com/acme/app/tree/main", undefined],
])("parses %s", (message, expected) => {
  expect(parseGitHubReference(message)).toEqual(expected);
});
