import { memberId, question } from "@carl/core";
import type { MemberId, QuestionAsker, ThreadRef } from "@carl/core";
import type { SlackChatPlatform } from "@carl/slack";
import type { Agent } from "agents";
import { z } from "zod";
import { agentLogger, errorCode } from "./wiring/config.js";

/** An unanswered question stops working after this long. */
const questionWaitMs = 24 * 60 * 60 * 1_000;

const row = z.object({
  id: z.string(),
  requester: memberId,
  message_ts: z.string().nullable(),
  asked: z.string().transform((text) => question.parse(JSON.parse(text))),
  open: z.number(),
  /** 1 from the press until its run ends. */
  running: z.number(),
  expires_at: z.int(),
});
export type QuestionRow = z.output<typeof row>;

type Card = Pick<SlackChatPlatform, "postQuestion" | "closeQuestion">;

/** The questions a thread asked with buttons. Each is answered at most once (ADR 0061). */
export class ThreadQuestions {
  constructor(private readonly sql: Agent<Env>["sql"]) {
    sql`CREATE TABLE IF NOT EXISTS questions (
      id TEXT PRIMARY KEY NOT NULL, requester TEXT NOT NULL, message_ts TEXT,
      asked TEXT NOT NULL, open INTEGER NOT NULL, running INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER NOT NULL
    )`;
  }

  /** Asks in `ref` for `requester`. `thread` is this agent's name, which a press returns. */
  asker(chat: Card, ref: ThreadRef, requester: MemberId, thread: string): QuestionAsker {
    return {
      ask: async (asked) => {
        const id = crypto.randomUUID().replaceAll("-", "");
        const now = Date.now();
        this.sql`DELETE FROM questions WHERE expires_at <= ${now}`;
        this.sql`INSERT INTO questions (id, requester, asked, open, expires_at)
          VALUES (${id}, ${requester}, ${JSON.stringify(asked)}, 1, ${now + questionWaitMs})`;
        const ts = await chat.postQuestion(ref, asked, JSON.stringify({ thread, id }));
        this.sql`UPDATE questions SET message_ts = ${ts} WHERE id = ${id}`;
      },
    };
  }

  get(id: string): QuestionRow | undefined {
    const found = this.sql`SELECT * FROM questions WHERE id = ${id}`[0];
    return found ? row.parse(found) : undefined;
  }

  /** True once, for the member who was asked, while the question is open. */
  claim(id: string, member: MemberId) {
    return (
      this.sql`UPDATE questions SET open = 0, running = 1 WHERE id = ${id} AND requester = ${member}
        AND open = 1 AND expires_at > ${Date.now()} RETURNING id`.length === 1
    );
  }

  /** The press was dealt with: its run ended, or the member was told that it did not. */
  finish(id: string) {
    this.sql`UPDATE questions SET running = 0 WHERE id = ${id}`;
  }

  /** Removes the buttons once the member moved on, by typing or after the time limit. */
  async close(chat: Card, ref: ThreadRef, found: QuestionRow) {
    this.sql`UPDATE questions SET open = 0 WHERE id = ${found.id}`;
    if (found.message_ts) await showClosed(chat, ref, found);
  }

  async closeFor(chat: Card, ref: ThreadRef, member: MemberId) {
    const open = this.sql`SELECT * FROM questions WHERE requester = ${member} AND open = 1`;
    for (const found of open) await this.close(chat, ref, row.parse(found));
  }
}

/** A card that can't be updated still can't be answered twice, so a failure is only logged. */
export async function showClosed(
  chat: Card,
  ref: ThreadRef,
  { message_ts: ts, asked, requester }: QuestionRow,
  chosen?: string,
) {
  if (!ts) return;
  try {
    await chat.closeQuestion(ref, ts, asked.question, requester, chosen);
  } catch (error) {
    agentLogger().warn("question.card_failed", {
      workspaceId: ref.workspaceId,
      code: errorCode(error),
    });
  }
}
