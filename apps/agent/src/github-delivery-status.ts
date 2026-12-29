import { D1GitHubInstallations, githubDeliveryIntervalMs } from "@carl/github";

const pingKey = "github:delivery:ping";
const eventKey = "github:delivery:event";
const hostedDeliveryLimit = 1_024;
const lastHostedDelivery = new Map<number, number>();

export async function recordHostedGitHubDelivery(
  database: D1Database,
  installationId: number,
  receivedAt: number,
) {
  const previous = lastHostedDelivery.get(installationId);
  if (previous !== undefined && previous > receivedAt - githubDeliveryIntervalMs) return;

  const changed = await new D1GitHubInstallations(database).recordEvent(installationId, receivedAt);
  if (!changed) return;

  const latest = lastHostedDelivery.get(installationId);
  if (latest !== undefined && latest >= receivedAt) return;
  lastHostedDelivery.delete(installationId);
  lastHostedDelivery.set(installationId, receivedAt);
  if (lastHostedDelivery.size > hostedDeliveryLimit) {
    const oldest = lastHostedDelivery.keys().next().value;
    if (oldest !== undefined) lastHostedDelivery.delete(oldest);
  }
}

export async function recordGitHubDelivery(
  storage: DurableObjectStorage,
  kind: "ping" | "event",
  receivedAt: number,
) {
  const key = kind === "ping" ? pingKey : eventKey;
  await storage.transaction(async (transaction) => {
    const previous = await transaction.get<number>(key);
    if (previous === undefined || previous <= receivedAt - githubDeliveryIntervalMs) {
      await transaction.put(key, receivedAt);
    }
  });
}

export async function readGitHubDelivery(storage: DurableObjectStorage) {
  const timestamps = await storage.get<number>([pingKey, eventKey]);
  return { lastEventAt: timestamps.get(eventKey) ?? null, verified: timestamps.has(pingKey) };
}
