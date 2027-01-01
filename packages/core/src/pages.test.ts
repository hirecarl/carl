import { expect, it } from "vitest";
import { checkPage, pageBody, pageImageType, pageLimits, withPageImages } from "./pages.js";

it("keeps the body and styles of a whole document", () => {
  const html = `<!DOCTYPE html><html lang="en"><head><title>T</title><meta charset="utf-8">
    <style>p{color:red}</style></head><body class="x"><p>Hi</p></body></html>`;
  expect(pageBody(html)).toBe("<style>p{color:red}</style><p>Hi</p>");
  expect(pageBody("<p>Hi</p>")).toBe("<p>Hi</p>");
});

it.each([
  ["<script>alert(1)</script>", "<script>"],
  ["<SCRIPT src=x>", "<script>"],
  ["<iframe src=https://example.com></iframe>", "<iframe>"],
  ["<form action=https://example.com><input></form>", "<form>"],
  ['<meta http-equiv="refresh" content="0;url=https://example.com">', "<meta>"],
  ['<link rel="stylesheet" href="https://example.com/a.css">', "<link>"],
  ['<base href="https://example.com">', "<base>"],
  ['<img src="https://example.com/p.png">', "other sites"],
  ["<img alt=x src=//example.com/p.png>", "other sites"],
  ["", "empty"],
  ["é".repeat(pageLimits.htmlBytes / 2 + 1), "256 KiB"],
])("refuses %#", (body, reason) => {
  expect(checkPage(body)).toEqual({ error: expect.stringContaining(reason) as string });
});

it("accepts plain HTML and names each image once", () => {
  const body = `<header>Hi</header><details><summary>More</summary></details>
    <svg viewBox="0 0 1 1"><rect width="1" height="1"/></svg>
    <img src="a.png"><img alt="b" src='b c.svg'><img src=a.png><img src="data:image/png;base64,AA==">`;
  expect(checkPage(body)).toEqual({ names: ["a.png", "b c.svg"] });
  expect(withPageImages(body, (name) => (name === "a.png" ? "data:x" : undefined))).toContain(
    `<img src="data:x"><img alt="b" src='b c.svg'><img src="data:x">`,
  );
});

it("knows images by their bytes, and SVG by its name", () => {
  const file = (filename: string, bytes: number[]) => ({ filename, bytes: new Uint8Array(bytes) });
  expect(pageImageType(file("x", [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(
    "image/png",
  );
  expect(pageImageType(file("chart.SVG", [0x3c]))).toBe("image/svg+xml");
  expect(pageImageType(file("page.png", [0x3c, 0x68]))).toBeUndefined();
});
