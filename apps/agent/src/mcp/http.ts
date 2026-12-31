import { z } from "zod";

/** The body's text up to `limit` bytes, and whether that is all of it. */
export async function readTextStart(body: ReadableStream, limit: number) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) return { text: text + decoder.decode(), complete: true };
    const value = z.instanceof(Uint8Array).parse(chunk.value);
    if (bytes + value.byteLength > limit) {
      await reader.cancel();
      text += decoder.decode(value.subarray(0, limit - bytes), { stream: true });
      return { text, complete: false };
    }
    bytes += value.byteLength;
    text += decoder.decode(value, { stream: true });
  }
}

export async function readLimitedText(body: ReadableStream | null, limit: number) {
  const read = body && (await readTextStart(body, limit));
  return read?.complete ? read.text : undefined;
}

const oauthError = z.object({
  error: z.enum([
    "access_denied",
    "insufficient_scope",
    "invalid_client",
    "invalid_client_metadata",
    "invalid_grant",
    "invalid_redirect_uri",
    "invalid_request",
    "invalid_scope",
    "invalid_target",
    "invalid_token",
    "server_error",
    "temporarily_unavailable",
    "unauthorized_client",
    "unsupported_grant_type",
    "unsupported_response_type",
    "use_dpop_nonce",
  ]),
});

export async function safeMcpHttpResponse(response: Response) {
  if (response.status < 400) return response;
  // The SDK can log or persist HTTP failure messages. Preserve protocol error
  // codes and challenges while dropping provider-supplied response text.
  const headers = new Headers();
  for (const name of ["www-authenticate", "retry-after", "dpop-nonce"]) {
    const value = response.headers.get(name);
    if (value) headers.set(name, value);
  }
  let body = null;
  if (response.headers.get("content-type")?.includes("application/json")) {
    try {
      const raw = await readLimitedText(response.body, 4_096);
      const result = raw && oauthError.safeParse(JSON.parse(raw));
      if (result && result.success) {
        body = JSON.stringify(result.data);
        headers.set("content-type", "application/json");
      }
    } catch {
      // A malformed error body carries no usable protocol information.
    }
  } else {
    await response.body?.cancel();
  }
  return new Response(body, { status: response.status, headers });
}
