import { z } from "zod";
import { sniffMediaType } from "./files/media-type.js";

/** Pages Carl publishes at a stable link (ADR 0057). */
export const pageLimits = {
  /** The page's own HTML and CSS, without the images it shows. */
  htmlBytes: 256 * 1024,
  /** HTML and images together. */
  totalBytes: 1.5 * 1024 * 1024,
  title: 120,
  perMember: 20,
  perWorkspace: 100,
  /** Versions kept to go back to, besides the ones people can open now. */
  versions: 5,
  /** A page is deleted this many days after its last update. */
  days: 90,
  /** How much HTML one read returns. */
  readChars: 12_000,
};

export const pageId = z.string().regex(/^[a-z2-7]{6}$/);
export type PageId = z.output<typeof pageId>;
/** The secret part of a page's link: 160 random bits. */
export const pageSlug = z.string().regex(/^[a-z2-7]{32}$/);

export const pageAction = z.enum([
  "share_workspace",
  "share_public",
  "stop_public",
  "make_private",
  "restore",
  "delete",
]);
export const pageChange = z.object({
  action: pageAction,
  id: pageId,
  version: z.int().positive().optional(),
});
export type PageChange = z.output<typeof pageChange>;

/** A file the reply already holds, which a page can show as an image. */
export interface PageFile {
  readonly filename: string;
  readonly bytes: Uint8Array;
}

export interface PageDraft {
  readonly id?: string | undefined;
  readonly title: string;
  readonly html: string;
  readonly files: readonly PageFile[];
  /** Made with a connection or an answer only the member may see. */
  readonly private: boolean;
}

/** `ask`: what a member must approve before the change runs. */
export type PageChangeResult =
  | { readonly kind: "done" | "refused"; readonly text: string }
  | { readonly kind: "ask"; readonly args: Record<string, string | number> };

/** The workspace's pages, as one task's member may use them. */
export interface PageStore {
  publish(
    draft: PageDraft,
  ): Promise<{ readonly text: string; readonly published: boolean; readonly used: string[] }>;
  read(id: string | undefined, offset: number): Promise<string>;
  change(change: PageChange): Promise<PageChangeResult>;
}

const forbidden =
  /<\/?(script|iframe|frame|frameset|fencedframe|object|embed|applet|portal|form|base|link|meta|template)(?![a-z0-9-])/i;
const image = /(<img\b[^>]*?\ssrc\s*=\s*)("[^"]*"|'[^']*'|[^\s>"']+)/gi;

const unquote = (value: string) => value.replace(/^["']|["']$/g, "").trim();

/**
 * Takes the body out of a whole HTML document. Carl writes the document around it, so only the
 * styles of its head are kept.
 */
export function pageBody(html: string) {
  return html
    .replace(/<head\b[^>]*>([\s\S]*?)<\/head\s*>/i, (_, head: string) =>
      (head.match(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi) ?? []).join("\n"),
    )
    .replace(/<!doctype[^>]*>|<\/?(?:html|body)\b[^>]*>/gi, "")
    .trim();
}

/** The image names a page shows, or why Carl can't publish it. Its own CSP is the real barrier. */
export function checkPage(body: string): { readonly names: string[] } | { readonly error: string } {
  if (!body) return { error: "The page is empty." };
  if (new TextEncoder().encode(body).byteLength > pageLimits.htmlBytes)
    return { error: "The page's HTML can be up to 256 KiB. Shorten it, or use fewer rows." };
  const tag = forbidden.exec(body)?.[1]?.toLowerCase();
  if (tag)
    return {
      error: `Pages can't use <${tag}>: they hold HTML, CSS, inline SVG and images only. Write it without, for example with <details> or a chart image.`,
    };
  const names = new Set<string>();
  for (const [, , src = ""] of body.matchAll(image)) {
    const name = unquote(src);
    if (/^data:image\//i.test(name)) continue;
    if (/^[a-z][a-z0-9+.-]*:|^\/\//i.test(name))
      return {
        error: "Pages can't load images from other sites. Use a file from this reply by its name.",
      };
    names.add(name);
  }
  return { names: [...names] };
}

/** The type of an image a page can show, from its first bytes. */
export function pageImageType({ filename, bytes }: PageFile) {
  const type = sniffMediaType(bytes)?.mimeType;
  if (type?.startsWith("image/")) return type;
  // Scripts in an SVG never run inside <img>.
  if (/\.svg$/i.test(filename)) return "image/svg+xml";
}

/** The page's body with each image name replaced by what `source` gives for it. */
export function withPageImages(body: string, source: (name: string) => string | undefined) {
  return body.replace(image, (whole, start: string, src: string) => {
    const found = source(unquote(src));
    return found === undefined ? whole : `${start}"${found}"`;
  });
}
