import { publicPage } from "@carl/core";
import { z } from "zod";

const answers = z.object({
  Status: z.int(),
  Answer: z.array(z.object({ type: z.int(), data: z.string() })).optional(),
});
const recordTypes = { A: 1, AAAA: 28 };

/**
 * Whether a host name resolves only to public addresses. False when DNS can't answer. The browser
 * looks the name up again itself, so a name that changes its answer in between is not caught.
 * source: https://developers.cloudflare.com/1.1.1.1/encryption/dns-over-https/make-api-requests/dns-json/
 */
export async function resolvesPublicly(host: string, fetcher: typeof fetch = fetch) {
  // publicPage has already judged a literal address.
  if (host.startsWith("[") || /^[\d.]+$/.test(host)) return true;
  const lookup = async (type: keyof typeof recordTypes) => {
    const url = new URL("https://cloudflare-dns.com/dns-query");
    url.searchParams.set("name", host);
    url.searchParams.set("type", type);
    const response = await fetcher(url, {
      headers: { accept: "application/dns-json" },
      signal: AbortSignal.timeout(5_000),
    });
    const { Status: status, Answer: found = [] } = answers.parse(await response.json());
    if (status !== 0) return [];
    return found.filter((record) => record.type === recordTypes[type]).map(({ data }) => data);
  };
  try {
    const [v4, v6] = await Promise.all([lookup("A"), lookup("AAAA")]);
    const hosts = [...v4, ...v6.map((address) => `[${address}]`)];
    return hosts.length > 0 && hosts.every((address) => publicPage(`https://${address}/`));
  } catch {
    return false;
  }
}
