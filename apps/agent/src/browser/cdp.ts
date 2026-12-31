import { UpstreamError } from "@carl/core";
import { z } from "zod";

const commandTimeoutMs = 15_000;

const reply = z.object({
  id: z.int(),
  result: z.unknown().optional(),
  error: z.object({ code: z.int() }).optional(),
});
const event = z.object({
  method: z.string(),
  params: z.unknown(),
  sessionId: z.string().optional(),
});
type CdpEvent = z.output<typeof event>;

interface Waiting {
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: Error) => void;
}

/**
 * A Chrome DevTools Protocol connection. Errors carry the command and code only: messages can
 * hold addresses and page text.
 * source: https://chromedevtools.github.io/devtools-protocol/
 */
export class CdpConnection {
  private readonly waiting = new Map<number, Waiting>();
  private lastId = 0;
  private open = true;

  constructor(
    private readonly socket: WebSocket,
    private readonly onEvent: (event: CdpEvent) => void,
  ) {
    socket.addEventListener("message", ({ data }) => {
      this.receive(typeof data === "string" ? data : "");
    });
    const closed = () => {
      this.open = false;
      for (const { reject } of this.waiting.values()) reject(new UpstreamError("Browser closed"));
      this.waiting.clear();
    };
    socket.addEventListener("close", closed);
    socket.addEventListener("error", closed);
    socket.accept();
  }

  get isOpen() {
    return this.open;
  }

  async send<Output>(
    method: string,
    params: object,
    result: z.ZodType<Output>,
    sessionId?: string,
  ): Promise<Output> {
    if (!this.open) throw new UpstreamError("Browser closed");
    const id = ++this.lastId;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const answer = await new Promise<unknown>((resolve, reject) => {
        this.waiting.set(id, { resolve, reject });
        timer = setTimeout(() => {
          reject(new UpstreamError(`Browser command timed out: ${method}`));
        }, commandTimeoutMs);
        this.socket.send(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) }));
      });
      return result.parse(answer);
    } finally {
      clearTimeout(timer);
      this.waiting.delete(id);
    }
  }

  /** For commands whose result doesn't matter. */
  async command(method: string, params: object = {}, sessionId?: string): Promise<void> {
    await this.send(method, params, z.unknown(), sessionId);
  }

  close() {
    if (this.open) this.socket.close();
    this.open = false;
  }

  private receive(data: string) {
    const message: unknown = JSON.parse(data);
    const answered = reply.safeParse(message);
    if (answered.success) {
      const { id, result, error } = answered.data;
      const waiting = this.waiting.get(id);
      if (error)
        waiting?.reject(new UpstreamError(`Browser command failed: ${String(error.code)}`));
      else waiting?.resolve(result);
      return;
    }
    const received = event.safeParse(message);
    if (received.success) this.onEvent(received.data);
  }
}
