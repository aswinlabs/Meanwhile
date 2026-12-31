import { and, eq } from "drizzle-orm";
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
