import { z } from "zod";
import { normalized } from "./knowledge-schema.js";
import type { KnowledgeStore } from "./workspace-knowledge.js";

const fact = z.object({
  id: z.number(),
  text: z.string(),
  subject: z.number(),
  object: z.number().nullable(),
  permalink: z.string(),
  channel: z.string(),
});
const entity = z.object({
  id: z.number(),
  kind: z.string(),
  name: z.string(),
  aliases: z.string(),
  summary: z.string(),
});
const digest = z.object({
  channel: z.string(),
  text: z.string(),
  permalinks: z.string(),
  updated_at: z.number(),
});

const publicEvidence = `JOIN knowledge_evidence e ON e.account = f.account AND e.fact_id = f.id
  JOIN knowledge_cursor c ON c.account = e.account AND c.channel = e.channel AND c.state = 2`;
const selectFact =
  "SELECT f.id, f.text, f.subject, f.object, MIN(e.permalink) AS permalink, e.channel";
const learnedFact = fact.pick({ id: true, text: true, permalink: true, channel: true }).extend({
  observed_at: z.number(),
});
const learnedFactLimit = 50;

export function learnedFacts({ sql, account }: KnowledgeStore, query: string) {
  const words = query.match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu);
  if (query && !words) return { facts: [], more: false };
  const match = [...new Set(words)].map((word) => `"${word}"*`).join(" AND ");
  const search = match
    ? `AND f.id IN (SELECT rowid FROM knowledge_fts WHERE account = ? AND knowledge_fts MATCH ?)`
    : "";
  const rows = learnedFact.array().parse(
    sql
      .exec(
        `SELECT f.id, f.text, MIN(e.permalink) AS permalink, e.channel, f.observed_at
    FROM knowledge_fact f ${publicEvidence}
    WHERE f.account = ? AND f.invalid_at IS NULL AND f.forgotten = 0 ${search}
    GROUP BY f.id ORDER BY f.observed_at DESC, f.id DESC LIMIT ?`,
        account,
        ...(match ? [account, match] : []),
        learnedFactLimit + 1,
      )
      .toArray(),
  );
  return { facts: rows.slice(0, learnedFactLimit), more: rows.length > learnedFactLimit };
}

export function channelFacts({ sql, account }: KnowledgeStore, channel: string) {
  return fact.array().parse(
    sql
      .exec(
        `${selectFact} FROM knowledge_fact f ${publicEvidence}
    WHERE f.account = ? AND f.invalid_at IS NULL AND e.channel = ?
    GROUP BY f.id ORDER BY f.observed_at DESC, f.id DESC LIMIT 10`,
        account,
        channel,
      )
      .toArray(),
  );
}

function relatedEntities({ sql, account }: KnowledgeStore, request: string) {
  const query = ` ${normalized(request)} `;
  return entity.array().parse(
    sql
      .exec(
        `SELECT id, kind, name, aliases, summary FROM knowledge_entity
    WHERE account = ? AND (instr(?, ' ' || normalized || ' ') > 0 OR EXISTS (
      SELECT 1 FROM json_each(aliases) WHERE length(value) > 0 AND instr(?, ' ' || value || ' ') > 0
    )) AND EXISTS (
      SELECT 1 FROM knowledge_fact f ${publicEvidence}
      WHERE f.account = knowledge_entity.account AND f.invalid_at IS NULL
        AND (f.subject = knowledge_entity.id OR f.object = knowledge_entity.id)
    ) ORDER BY updated_at DESC LIMIT 30`,
        account,
        query,
        query,
      )
      .toArray(),
  );
}

export function candidates(store: KnowledgeStore, request: string, channel = "") {
  const { sql, account } = store;
  const words = [
    ...new Set(
      normalized(request)
        .split(" ")
        .filter((word) => word.length >= 3),
    ),
  ].slice(0, 40);
  const expression = words.map((word) => `"${word}"`).join(" OR ");
  const aliases = relatedEntities(store, request);
  const hits = expression
    ? z
        .object({ id: z.number() })
        .array()
        .parse(
          sql
            .exec(
              `
    SELECT f.id FROM knowledge_fts JOIN knowledge_fact f
    ON f.account = knowledge_fts.account AND f.id = knowledge_fts.rowid
    WHERE knowledge_fts MATCH ? AND f.account = ? AND f.invalid_at IS NULL AND EXISTS (
      SELECT 1 FROM knowledge_evidence e JOIN knowledge_cursor c
      ON c.account = e.account AND c.channel = e.channel AND c.state = 2
      WHERE e.account = f.account AND e.fact_id = f.id
    ) ORDER BY rank LIMIT 30`,
              expression,
              account,
            )
            .toArray(),
        )
        .map(({ id }) => id)
    : [];
  const aliasIds = JSON.stringify(aliases.map(({ id }) => id));
  const hitIds = JSON.stringify(hits);
  const facts = fact.array().parse(
    sql
      .exec(
        `WITH seeds(id) AS (
    SELECT value FROM json_each(?)
    UNION SELECT subject FROM knowledge_fact WHERE account = ? AND id IN (SELECT value FROM json_each(?))
    UNION SELECT object FROM knowledge_fact WHERE account = ? AND id IN (SELECT value FROM json_each(?))
  )
  ${selectFact} FROM knowledge_fact f ${publicEvidence}
    WHERE f.account = ? AND f.invalid_at IS NULL
      AND (f.subject IN seeds OR f.object IN seeds OR e.channel = ?)
    GROUP BY f.id ORDER BY
      COALESCE((SELECT 1.0 / (15 + key) FROM json_each(?) WHERE value = f.id), 0)
      + 0.05 * (f.subject IN (SELECT value FROM json_each(?)) OR COALESCE(f.object IN (SELECT value FROM json_each(?)), 0))
      DESC, MAX(e.channel = ?) DESC, f.observed_at DESC, f.id DESC LIMIT 30`,
        aliasIds,
        account,
        hitIds,
        account,
        hitIds,
        account,
        channel,
        hitIds,
        aliasIds,
        aliasIds,
        channel,
      )
      .toArray(),
  );

  const entityIds = [
    ...new Set([
      ...aliases.map(({ id }) => id),
      ...facts.flatMap(({ subject, object }) => (object === null ? [subject] : [subject, object])),
    ]),
  ];
  const entities = entity.array().parse(
    sql
      .exec(
        `SELECT id, kind, name, aliases, summary FROM knowledge_entity
    WHERE account = ? AND id IN (SELECT value FROM json_each(?)) LIMIT 30`,
        account,
        JSON.stringify(entityIds),
      )
      .toArray(),
  );
  return { entities, facts };
}

export function digests({ sql, account }: KnowledgeStore, { channel = "", since = 0 } = {}) {
  return digest.array().parse(
    sql
      .exec(
        `SELECT d.channel, d.text, d.permalinks, d.updated_at FROM knowledge_digest d
    JOIN knowledge_cursor c ON c.account = d.account AND c.channel = d.channel AND c.state = 2
    WHERE d.account = ? AND (? = '' OR d.channel = ?) AND d.updated_at >= ?
    ORDER BY d.updated_at DESC LIMIT 10`,
        account,
        channel,
        channel,
        since,
      )
      .toArray(),
  );
}

export function knowledgeRecall(store: KnowledgeStore, channel: string, request: string) {
  const summary = digests(store, { channel })[0];
  const lines = candidates(store, request, channel).facts.map(
    ({ text, permalink }) => `${text} ${permalink}`,
  );
  if (summary) {
    const links = z.string().array().parse(JSON.parse(summary.permalinks));
    if (links[0]) lines.unshift(`Channel summary: ${summary.text} ${links[0]}`);
  }
  const encoder = new TextEncoder();
  // JSON encoding adds escaping and framing. Byte length is a conservative token bound.
  let remaining = 1_390;
  return lines.filter((line) => {
    const size = encoder.encode(JSON.stringify(line)).length + 2;
    if (size > remaining) return false;
    remaining -= size;
    return true;
  });
}

export function ideaFacts({ sql, account }: KnowledgeStore, since?: number) {
  return fact
    .extend({ invalid_at: z.number().nullable() })
    .array()
    .parse(
      sql
        .exec(
          `${selectFact}, f.invalid_at FROM knowledge_fact f ${publicEvidence}
    WHERE f.account = ? AND f.forgotten = 0 AND
      ((? IS NULL AND f.invalid_at IS NULL) OR f.observed_at >= ? OR f.invalid_at >= ?)
    GROUP BY f.id ORDER BY MAX(f.observed_at, COALESCE(f.invalid_at, 0)) DESC, f.confidence DESC LIMIT 30`,
          account,
          since ?? null,
          since ?? null,
          since ?? null,
        )
        .toArray(),
    );
}
