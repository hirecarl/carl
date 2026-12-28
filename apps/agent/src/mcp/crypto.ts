import {
  connectionId,
  decodeBase64,
  decodeBase64Url,
  encodeBase64Url,
  memberId,
  openEnvelope,
  sealEnvelope,
  workspaceId,
} from "@carl/core";
import { z } from "zod";

export const linkTtlMs = 15 * 60 * 1_000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const claims = z.object({
  workspaceId,
  connectionId,
  nonce: z.uuid(),
  expires: z.int(),
  /** The member who asked for the link. Links signed before this was added have none. */
  requestedBy: memberId.optional(),
});
type LinkClaims = z.output<typeof claims>;
const signed = z.tuple([z.base64url().max(512), z.base64url().length(43)]);

export class McpCrypto {
  private readonly root: Promise<CryptoKey>;
  constructor(secret: string) {
    this.root = crypto.subtle.importKey("raw", decodeBase64(secret), "HKDF", false, ["deriveKey"]);
  }

  private async derive(info: string, algorithm: SubtleCryptoImportKeyAlgorithm, usage: string[]) {
    return crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: encoder.encode("carl/mcp/v1"),
        info: encoder.encode(info),
      },
      await this.root,
      algorithm,
      false,
      usage,
    );
  }

  private encryptionKey() {
    return this.derive("credential", { name: "AES-GCM", length: 256 }, ["encrypt", "decrypt"]);
  }

  private signingKey() {
    return this.derive("connect-link", { name: "HMAC", hash: "SHA-256" }, ["sign", "verify"]);
  }

  seal(workspace: string, id: string, purpose: string, value: string) {
    return this.encryptionKey().then((key) =>
      sealEnvelope(key, JSON.stringify([workspace, id, purpose]), value),
    );
  }

  open(workspace: string, id: string, purpose: string, value: string) {
    return this.encryptionKey().then((key) =>
      openEnvelope(key, JSON.stringify([workspace, id, purpose]), value),
    );
  }

  async sign(payload: LinkClaims) {
    const encoded = encodeBase64Url(encoder.encode(JSON.stringify(payload)));
    const signature = await crypto.subtle.sign(
      "HMAC",
      await this.signingKey(),
      encoder.encode(encoded),
    );
    return `${encoded}.${encodeBase64Url(new Uint8Array(signature))}`;
  }

  async verify(token: string, workspace?: string, now = Date.now()) {
    const parts = signed.safeParse(token.split("."));
    if (!parts.success) return;
    const [payload, signature] = parts.data;
    const bytes = decodeBase64Url(signature);
    if (
      encodeBase64Url(bytes) !== signature ||
      !(await crypto.subtle.verify("HMAC", await this.signingKey(), bytes, encoder.encode(payload)))
    )
      return;
    const result = claims.safeParse(JSON.parse(decoder.decode(decodeBase64Url(payload))));
    if (
      result.success &&
      result.data.expires > now &&
      (workspace === undefined || result.data.workspaceId === workspace)
    )
      return result.data;
  }
}
