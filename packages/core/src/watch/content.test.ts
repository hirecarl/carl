import { describe, expect, it } from "vitest";
import { compareWatch, watchSnapshot } from "./content.js";
import type { WatchBaseline } from "./content.js";

const url = "https://example.com/changelog";
const html = (body: string) => ({ body, contentType: "text/html" });
const rss = (...ids: number[]) => ({
  contentType: "application/rss+xml",
  body: `<?xml version="1.0"?><rss version="2.0"><channel><title>News</title>${ids
    .map(
      (id) =>
        `<item><title>Entry ${String(id)}</title><link>https://example.com/${String(id)}</link><guid>g${String(id)}</guid><description>&lt;p&gt;Body ${String(id)}&lt;/p&gt;</description></item>`,
    )
    .join("")}</channel></rss>`,
});
const page = (version: string, extra = "") =>
  html(
    `<html><head><title>t</title><script>var built="${String(Math.random())}"</script></head><body>
    <!-- rendered ${String(Math.random())} --><div data-ts="${String(Math.random())}">
    <h1>Changelog</h1><ul><li>${version} shipped</li><li>Older release</li>${extra}</ul></div>
    <iframe>ad ${String(Math.random())}</iframe><p hidden>${String(Math.random())}</p></body></html>`,
  );

function changed(
  before: WatchBaseline | undefined,
  response: { body: string; contentType: string },
) {
  return compareWatch(url, response, before);
}

describe("compareWatch on a page", () => {
  const first = changed(undefined, page("v1"));

  it("stores a baseline without reporting", () => {
    expect(first.change).toBeUndefined();
    expect(first.baseline).toMatchObject({ kind: "page" });
  });

  it("ignores markup, scripts, comments, hidden parts and order", () => {
    expect(changed(first.baseline, page("v1")).change).toBeUndefined();
    const reordered = html("<h1>Changelog</h1><ul><li>Older release</li><li>v1 shipped</li></ul>");
    expect(changed(first.baseline, reordered).change).toBeUndefined();
  });

  it("reports the lines that left and arrived", () => {
    const { change, baseline } = changed(first.baseline, page("v2"));
    expect(JSON.parse(change ?? "")).toEqual({ url, before: "v1 shipped", after: "v2 shipped" });
    expect(changed(baseline, page("v2")).change).toBeUndefined();
  });

  it("notices a change past the stored text without reporting the whole page", () => {
    const long = (tail: string) =>
      html(
        `<body>${Array.from({ length: 900 }, (_, i) => `<p>Line number ${String(i)} of a long page</p>`).join("")}<p>${tail}</p></body>`,
      );
    const before = changed(undefined, long("old ending")).baseline;
    const { change } = changed(before, long("new ending"));
    expect(change).toBeDefined();
    expect(change?.length).toBeLessThan(8_000);
  });

  it("keeps bounded excerpts, not the whole page", () => {
    const { baseline } = changed(undefined, html(`<p>${"word ".repeat(100_000)}</p>`));
    expect(JSON.stringify(baseline).length).toBeLessThan(25_000);
  });

  it("refuses a page with no readable text", () => {
    expect(() => changed(undefined, html('<div id="root"></div><script>x()</script>'))).toThrow(
      "no readable text",
    );
  });
});

describe("compareWatch on a feed", () => {
  const first = changed(undefined, rss(2, 1));

  it("stores a baseline, then reports only new entries", () => {
    expect(first.change).toBeUndefined();
    expect(changed(first.baseline, rss(2, 1)).change).toBeUndefined();
    const next = changed(first.baseline, rss(3, 2, 1));
    expect(JSON.parse(next.change ?? "")).toMatchObject({
      url,
      newEntries: 1,
      entries: [{ title: "Entry 3", link: "https://example.com/3", summary: "Body 3" }],
    });
  });

  it("does not report an entry that dropped off and came back", () => {
    const shorter = changed(first.baseline, rss(2));
    expect(shorter.change).toBeUndefined();
    expect(changed(shorter.baseline, rss(2, 1)).change).toBeUndefined();
  });

  it("reads Atom", () => {
    const atom = (id: string) => ({
      contentType: "application/atom+xml",
      body: `<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>${id}</id><title>${id}</title><link href="https://example.com/${id}"/></entry></feed>`,
    });
    const before = changed(undefined, atom("a")).baseline;
    expect(changed(before, atom("b")).change).toContain("https://example.com/b");
  });

  it("fails instead of reporting an error page as a change", () => {
    expect(() => changed(first.baseline, html("<p>Down for maintenance</p>"))).toThrow(
      "isn't a readable RSS",
    );
  });

  it("offers what it last saw to a run started by hand", () => {
    expect(watchSnapshot(url, first.baseline)).toContain("Entry 2");
  });

  it("keeps the payload small however big the entries are", () => {
    const big = {
      contentType: "application/rss+xml",
      body: `<rss><channel>${Array.from({ length: 30 }, (_, i) => `<item><guid>${String(i)}</guid><title>${'"'.repeat(500)}</title><description>${'"'.repeat(900)}</description></item>`).join("")}</channel></rss>`,
    };
    const before = changed(undefined, rss(1)).baseline;
    expect(changed(before, big).change?.length).toBeLessThanOrEqual(16 * 1024);
  });
});
