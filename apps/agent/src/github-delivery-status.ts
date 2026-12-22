const pingKey = "github:delivery:ping";
const eventKey = "github:delivery:event";
const interval = 5 * 60_000;

export async function recordGitHubDelivery(
  storage: DurableObjectStorage,
  kind: "ping" | "event",
  receivedAt: number,
) {
  const key = kind === "ping" ? pingKey : eventKey;
  await storage.transaction(async (transaction) => {
    const previous = await transaction.get<number>(key);
    if (previous === undefined || previous <= receivedAt - interval) {
      await transaction.put(key, receivedAt);
    }
  });
}

export async function readGitHubDelivery(storage: DurableObjectStorage) {
  const timestamps = await storage.get<number>([pingKey, eventKey]);
  return { lastEventAt: timestamps.get(eventKey) ?? null, verified: timestamps.has(pingKey) };
}
