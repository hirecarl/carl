import { checkOutboundUrl } from "../mcp/outbound.js";

/** The largest page or feed a watch reads. */
export const watchBodyLimit = 1024 * 1024;
const timeoutMs = 10_000;
const maxRedirects = 5;
const redirects = new Set([301, 302, 303, 307, 308]);
const readable =
  /^(?:text\/(?:html|plain|xml)|application\/(?:xhtml\+xml|xml|rss\+xml|atom\+xml|rdf\+xml))$/;

/** Why a watched address couldn't be read, in words that are safe to show its owner. */
export class WatchError extends Error {}

/** What the server said last time, sent back so it can answer 304 Not Modified. */
export interface WatchValidators {
  readonly etag?: string | undefined;
  readonly lastModified?: string | undefined;
}

export type WatchResponse =
  | { kind: "unchanged" }
  | ({ kind: "content"; body: string; contentType: string } & WatchValidators);

function publicUrl(url: string | URL) {
  try {
    return checkOutboundUrl(url, { allowPrivate: false });
  } catch {
    throw new WatchError("The address, or one it redirects to, isn't a public HTTPS address.");
  }
}

async function readBody(response: Response) {
  const tooLarge = () => new WatchError("It's larger than 1 MiB.");
  if (Number(response.headers.get("content-length")) > watchBodyLimit) {
    await response.body?.cancel();
    throw tooLarge();
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const body: ReadableStream<Uint8Array> | null = response.body;
  const reader = body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > watchBodyLimit) {
      await reader.cancel();
      throw tooLarge();
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}

function decode(bytes: Uint8Array, header: string) {
  const charset = /charset="?([\w-]+)/i.exec(header)?.[1] ?? "utf-8";
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

async function request(start: string, validators: WatchValidators, fetcher: typeof fetch) {
  const signal = AbortSignal.timeout(timeoutMs);
  const headers = new Headers({
    accept:
      "text/html,application/rss+xml,application/atom+xml,application/xml;q=0.9,text/plain;q=0.8",
    "user-agent": "Carl-Watch (+https://github.com/hirecarl/carl)",
  });
  if (validators.etag) headers.set("if-none-match", validators.etag);
  if (validators.lastModified) headers.set("if-modified-since", validators.lastModified);
  let url = publicUrl(start);
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const response = await fetcher(url.href, { headers, redirect: "manual", signal });
    const location = response.headers.get("location");
    if (!redirects.has(response.status) || !location) return response;
    await response.body?.cancel();
    url = publicUrl(new URL(location, url));
  }
  throw new WatchError("It redirects too many times.");
}

/**
 * One cheap read of a watched address. Every address it goes to must pass the outbound checks,
 * and the size, time and content type are capped.
 */
export async function fetchWatched(
  url: string,
  validators: WatchValidators = {},
  fetcher: typeof fetch = fetch,
): Promise<WatchResponse> {
  try {
    const response = await request(url, validators, fetcher);
    if (response.status === 304 && (validators.etag ?? validators.lastModified)) {
      return { kind: "unchanged" };
    }
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new WatchError(`It answered HTTP ${String(response.status)}.`);
    }
    const header = response.headers.get("content-type") ?? "";
    const contentType = header.split(";")[0]?.trim().toLowerCase() ?? "";
    if (!readable.test(contentType)) {
      await response.body?.cancel();
      throw new WatchError("It isn't a web page, plain text or an RSS or Atom feed.");
    }
    return {
      kind: "content",
      body: decode(await readBody(response), header),
      contentType,
      etag: response.headers.get("etag")?.slice(0, 500),
      lastModified: response.headers.get("last-modified")?.slice(0, 100),
    };
  } catch (error) {
    if (error instanceof WatchError) throw error;
    throw new WatchError("Carl couldn't reach it in time.");
  }
}
