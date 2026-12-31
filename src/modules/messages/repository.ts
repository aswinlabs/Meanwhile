import { and, desc, eq, lt, or, sql } from "drizzle-orm";
import { db } from "../../db/client.js";
import { messages, type Message } from "../../db/schema.js";

export type DbExecutor =
  | typeof db
  | Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface InsertUserMessageInput {
  userId: string;
  clientMessageId: string;
  content: string;
  composedAt: Date | null;
}

export interface InsertAssistantReplyInput {
  userId: string;
  replyToId: bigint;
  content: string;
}

export interface HistoryRow {
  id: bigint;
  role: string;
  content: string;
}

export async function insertUserMessageIfAbsent(
  input: InsertUserMessageInput,
  executor: DbExecutor = db,
): Promise<Message | null> {
  const [inserted] = await executor
    .insert(messages)
    .values({
      userId: input.userId,
      role: "user",
      clientMessageId: input.clientMessageId,
      content: input.content,
      composedAt: input.composedAt,
    })
    .onConflictDoNothing({
      target: [messages.userId, messages.clientMessageId],
    })
    .returning();

  return inserted ?? null;
}

export async function findMessageByUserAndClientId(
  userId: string,
  clientMessageId: string,
  executor: DbExecutor = db,
): Promise<Message | null> {
  const [row] = await executor
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.userId, userId),
        eq(messages.clientMessageId, clientMessageId),
      ),
    )
    .limit(1);

  return row ?? null;
}

export async function findReplyByReplyToId(
  userId: string,
  replyToId: bigint,
  executor: DbExecutor = db,
): Promise<Message | null> {
  const [row] = await executor
    .select()
    .from(messages)
    .where(
      and(eq(messages.userId, userId), eq(messages.replyToId, replyToId)),
    )
    .limit(1);

  return row ?? null;
}

export async function findHistoryForMessage(
  userId: string,
  messageId: bigint,
  limit: number,
  executor: DbExecutor = db,
): Promise<HistoryRow[]> {
  const turnKey = sql<bigint>`COALESCE(${messages.replyToId}, ${messages.id})`;

  return executor
    .select({
      id: messages.id,
      role: messages.role,
      content: messages.content,
    })
    .from(messages)
    .where(
      and(
        eq(messages.userId, userId),
        or(eq(messages.id, messageId), lt(turnKey, messageId)),
      ),
    )
    .orderBy(desc(turnKey), desc(messages.id))
    .limit(limit);
}

export async function insertAssistantReplyIfAbsent(
  input: InsertAssistantReplyInput,
  executor: DbExecutor = db,
): Promise<Message | null> {
  const [inserted] = await executor
    .insert(messages)
    .values({
      userId: input.userId,
      role: "assistant",
      replyToId: input.replyToId,
      content: input.content,
    })
    .onConflictDoNothing({
      target: [messages.replyToId],
    })
    .returning();

  return inserted ?? null;
}
