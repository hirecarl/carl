import { connectionId } from "../mcp/contracts.js";

export const scheduleConnectionLimit = 4;
export const scheduleConnectionIds = connectionId
  .array()
  .max(
    scheduleConnectionLimit,
    `A schedule can use up to ${String(scheduleConnectionLimit)} connections.`,
  )
  .transform((ids) => [...new Set(ids)].sort());
