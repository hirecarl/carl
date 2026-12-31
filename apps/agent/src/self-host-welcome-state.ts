import { z } from "zod";

const welcomeKey = "self-host:welcome";
const claimId = z.uuid();
const welcomeOperation = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("check") }),
  z.object({ kind: z.literal("claim"), claim: claimId }),
  z.object({ kind: z.literal("release"), claim: claimId }),
]);
export type WelcomeOperation = z.input<typeof welcomeOperation>;

function hasUsage(sql: SqlStorage): boolean {
  // The append-only ledger covers old runs even after activity history expires. Setup actions
  // can also leave records before the first run. Opens and automated initialization are excluded.
  const activity = sql.exec(`SELECT 1 WHERE EXISTS (SELECT 1 FROM ledger_entries)
    OR EXISTS (SELECT 1 FROM workspace_settings)
    OR EXISTS (SELECT 1 FROM member_limits)
    OR EXISTS (SELECT 1 FROM spend_settings)
    OR EXISTS (SELECT 1 FROM schedules)
    OR EXISTS (SELECT 1 FROM knowledge_choice)
    OR EXISTS (SELECT 1 FROM channel_memories)
    OR EXISTS (SELECT 1 FROM audit_events)
    OR EXISTS (SELECT 1 FROM activity)`);
  if (activity.toArray().length > 0) return true;

  // Deployments without MCP may never have created this table.
  const connections = sql.exec("SELECT 1 FROM sqlite_schema WHERE name = 'mcp_connections'");
  return (
    connections.toArray().length > 0 &&
    sql.exec("SELECT 1 FROM mcp_connections LIMIT 1").toArray().length > 0
  );
}

/** A workspace's welcome marker survives restarts and Slack reinstalls. */
export function updateWelcome(storage: DurableObjectStorage, raw: WelcomeOperation): boolean {
  const operation = welcomeOperation.parse(raw);
  return storage.transactionSync(() => {
    const current = storage.kv.get<string>(welcomeKey);
    if (operation.kind === "release") {
      if (current !== operation.claim) return false;
      storage.kv.put(welcomeKey, "pending");
      return true;
    }
    if (current !== undefined && current !== "pending") return false;
    // Check for upgrades once so new activity after a rejected send cannot suppress the retry.
    if (current === undefined && hasUsage(storage.sql)) {
      storage.kv.put(welcomeKey, "existing");
      return false;
    }
    if (operation.kind === "claim") storage.kv.put(welcomeKey, operation.claim);
    else if (current === undefined) storage.kv.put(welcomeKey, "pending");
    return true;
  });
}
