import { z } from "zod";

const table = z.object({ name: z.string(), sql: z.string().nullable() });
/** The Agents SDK's schema versions. Without them it would migrate its own tables again. */
const sdkKeys = "cf_agents:";

/**
 * Deletes every row and key a Durable Object holds, but keeps its schema. It reads the table list
 * from SQLite, so a table added later is erased too. Triggers are dropped, because some keep rows
 * from being deleted; their owners create them again when they start.
 */
export function eraseStorage(storage: DurableObjectStorage, keep: readonly string[] = []) {
  const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;
  storage.transactionSync(() => {
    const objects = (type: string) =>
      table.array().parse(
        storage.sql
          .exec(
            `SELECT name, sql FROM sqlite_master WHERE type = ?
                AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'`,
            type,
          )
          .toArray(),
      );
    for (const { name } of objects("trigger")) storage.sql.exec(`DROP TRIGGER ${quoted(name)}`);
    const tables = objects("table");
    const virtual = tables.filter(({ sql }) => sql?.startsWith("CREATE VIRTUAL"));
    // A virtual table keeps its rows in tables of its own, which only it may change.
    const ordinary = tables.filter(
      ({ name }) =>
        !virtual.some((owner) => name === owner.name || name.startsWith(`${owner.name}_`)),
    );
    for (const { name } of [...virtual, ...ordinary])
      storage.sql.exec(`DELETE FROM ${quoted(name)}`);
    for (const [key] of storage.kv.list()) {
      if (!key.startsWith(sdkKeys) && !keep.includes(key)) storage.kv.delete(key);
    }
  });
}
