import { describe, expect, it, vi } from "vitest";
import { fetchWatched, watchBodyLimit } from "./fetch.js";

const url = "https://example.com/page";
const html = (body = "<p>hi</p>", headers: Record<string, string> = {}) =>
  new Response(body, { headers: { "content-type": "text/html; charset=utf-8", ...headers } });
const fake = (...responses: Response[]) => {
  const fetcher = vi.fn<typeof fetch>();
  for (const response of responses) fetcher.mockResolvedValueOnce(response);
  return fetcher;
};
const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });

describe("fetchWatched", () => {
  it("returns the body and validators, and sends them back", async () => {
    const fetcher = fake(
      html("<p>hi</p>", { etag: '"1"', "last-modified": "Mon, 07 Dec 2026 12:00:00 GMT" }),
      new Response(null, { status: 304 }),
    );
    const first = await fetchWatched(url, {}, fetcher);
    expect(first).toMatchObject({ kind: "content", body: "<p>hi</p>", etag: '"1"' });
    if (first.kind !== "content") throw new Error("No content");
    expect(await fetchWatched(url, first, fetcher)).toEqual({ kind: "unchanged" });
    const headers = new Headers(fetcher.mock.calls[1]?.[1]?.headers);
    expect(headers.get("if-none-match")).toBe('"1"');
    expect(headers.get("if-modified-since")).toBe("Mon, 07 Dec 2026 12:00:00 GMT");
    expect(headers.has("cookie")).toBe(false);
  });

  it.each([
    "https://127.0.0.1/",
    "https://169.254.169.254/latest",
    "https://[::1]/",
    "https://intranet.local/",
    "http://example.com/plain",
    "https://user:pass@example.com/",
  ])("refuses a redirect to %s without requesting it", async (location) => {
    const fetcher = fake(redirect(location));
    await expect(fetchWatched(url, {}, fetcher)).rejects.toThrow("public HTTPS");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("refuses a private first address", async () => {
    const fetcher = fake();
    await expect(fetchWatched("https://10.0.0.1/", {}, fetcher)).rejects.toThrow("public HTTPS");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("checks every redirect and stops after five", async () => {
    const fetcher = vi.fn<typeof fetch>(() => Promise.resolve(redirect("/again")));
    await expect(fetchWatched(url, {}, fetcher)).rejects.toThrow("too many times");
    expect(fetcher).toHaveBeenCalledTimes(6);
  });

  it("refuses an oversized body, declared or not", async () => {
    const declared = html("x", { "content-length": String(watchBodyLimit + 1) });
    await expect(fetchWatched(url, {}, fake(declared))).rejects.toThrow("larger than 1 MiB");
    const streamed = html("x".repeat(watchBodyLimit + 1));
    await expect(fetchWatched(url, {}, fake(streamed))).rejects.toThrow("larger than 1 MiB");
  });

  it("refuses other content types and error statuses", async () => {
    const pdf = new Response("%PDF", { headers: { "content-type": "application/pdf" } });
    await expect(fetchWatched(url, {}, fake(pdf))).rejects.toThrow("isn't a web page");
    await expect(fetchWatched(url, {}, fake(new Response("", { status: 404 })))).rejects.toThrow(
      "HTTP 404",
    );
    // A 304 nobody asked for is not "unchanged".
    await expect(fetchWatched(url, {}, fake(new Response(null, { status: 304 })))).rejects.toThrow(
      "HTTP 304",
    );
  });

  it("gives a safe reason when the request fails", async () => {
    const fetcher = vi.fn<typeof fetch>().mockRejectedValue(new Error("secret detail"));
    await expect(fetchWatched(url, {}, fetcher)).rejects.toThrow("couldn't reach it in time");
  });
});
