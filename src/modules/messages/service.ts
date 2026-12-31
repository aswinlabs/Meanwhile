import { z } from "zod";
import type { Message } from "../../db/schema.js";
import type {
  GenerateReplyFn,
  LlmHistoryMessage,
  LlmMessageRole,
} from "../llm/gemini.js";
import { renderSystemPrompt } from "../llm/prompt.js";
import {
  findHistoryForMessage,
  findMessageByUserAndClientId,
  findReplyByReplyToId,
  insertAssistantReplyIfAbsent,
  insertUserMessageIfAbsent,
  type HistoryRow,
} from "./repository.js";

export const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
export const HISTORY_MAX_MESSAGES = 20;
export const HISTORY_MAX_CHARS = 16_000;

export const createMessageBodySchema = z.strictObject({
  clientMessageId: z.uuid(),
  content: z
    .string()
    .min(1)
    .max(10_000)
    .refine((value) => !value.includes("\0"), {
      message: "content must not contain null characters",
    })
    .refine((value) => value.trim().length > 0, {
      message: "content must not be only whitespace",
    }),
  composedAt: z.iso.datetime({ offset: true }).optional(),
});

export type CreateMessageBody = z.infer<typeof createMessageBodySchema>;

export interface MessageResponse {
  id: string;
  clientMessageId: string;
  content: string;
  composedAt: string | null;
  ingestedAt: string;
}

export interface ReplyResponse {
  id: string;
  content: string;
  ingestedAt: string;
}

export interface MessageWithReplyResponse {
  message: MessageResponse;
  reply: ReplyResponse;
}

export type IngestUserMessageResult =
  | { outcome: "created"; message: Message }
  | { outcome: "duplicate"; message: Message }
  | { outcome: "conflict" };

export function normalizeComposedAt(
  raw: string | undefined,
  nowMs = Date.now(),
): Date | null {
  if (!raw) {
    return null;
  }

  const parsed = new Date(raw);
  if (parsed.getTime() > nowMs + MAX_FUTURE_SKEW_MS) {
    return null;
  }

  return parsed;
}

export async function ingestUserMessage(input: {
  userId: string;
  clientMessageId: string;
  content: string;
  composedAt?: string;
}): Promise<IngestUserMessageResult> {
  const composedAt = normalizeComposedAt(input.composedAt);

  const inserted = await insertUserMessageIfAbsent({
    userId: input.userId,
    clientMessageId: input.clientMessageId,
    content: input.content,
    composedAt,
  });

  if (inserted) {
    return { outcome: "created", message: inserted };
  }

  const existing = await findMessageByUserAndClientId(
    input.userId,
    input.clientMessageId,
  );

  if (!existing) {
    throw new Error(
      `Conflict on (${input.userId}, ${input.clientMessageId}) but no existing row found`,
    );
  }

  if (existing.content === input.content) {
    return { outcome: "duplicate", message: existing };
  }

  return { outcome: "conflict" };
}

function toLlmRole(role: string): LlmMessageRole {
  if (role === "user" || role === "assistant") {
    return role;
  }
  throw new Error(`Unexpected message role: ${role}`);
}

export function selectHistoryWithinCharLimit(
  rowsDesc: HistoryRow[],
  maxChars = HISTORY_MAX_CHARS,
): LlmHistoryMessage[] {
  if (rowsDesc.length === 0) {
    return [];
  }

  const selected: LlmHistoryMessage[] = [
    { role: toLlmRole(rowsDesc[0].role), content: rowsDesc[0].content },
  ];
  let totalChars = rowsDesc[0].content.length;

  for (let i = 1; i < rowsDesc.length; i++) {
    const row = rowsDesc[i];
    if (totalChars + row.content.length > maxChars) {
      break;
    }
    selected.push({ role: toLlmRole(row.role), content: row.content });
    totalChars += row.content.length;
  }

  return selected.reverse();
}

export async function getOrGenerateReply(input: {
  message: Message;
  generateReply: GenerateReplyFn;
  now?: Date;
}): Promise<Message> {
  const existingReply = await findReplyByReplyToId(
    input.message.userId,
    input.message.id,
  );
  if (existingReply) {
    return existingReply;
  }

  const historyRowsDesc = await findHistoryForMessage(
    input.message.userId,
    input.message.id,
    HISTORY_MAX_MESSAGES,
  );
  const history = selectHistoryWithinCharLimit(
    historyRowsDesc,
    HISTORY_MAX_CHARS,
  );

  const systemPrompt = renderSystemPrompt({
    now: input.now ?? new Date(),
    writtenAt: input.message.composedAt ?? input.message.ingestedAt,
  });

  // Intentionally called outside any DB transaction.
  const replyContent = await input.generateReply(systemPrompt, history);

  const insertedReply = await insertAssistantReplyIfAbsent({
    userId: input.message.userId,
    replyToId: input.message.id,
    content: replyContent,
  });
  if (insertedReply) {
    return insertedReply;
  }

  const winningReply = await findReplyByReplyToId(
    input.message.userId,
    input.message.id,
  );
  if (!winningReply) {
    throw new Error(
      `Reply conflict on message ${input.message.id.toString()} but no winning row found`,
    );
  }

  return winningReply;
}

export function toMessageResponse(row: Message): MessageResponse {
  if (row.clientMessageId === null) {
    throw new Error(`Expected user message ${row.id.toString()} to have clientMessageId`);
  }

  return {
    id: row.id.toString(),
    clientMessageId: row.clientMessageId,
    content: row.content,
    composedAt: row.composedAt ? row.composedAt.toISOString() : null,
    ingestedAt: row.ingestedAt.toISOString(),
  };
}

export function toReplyResponse(row: Message): ReplyResponse {
  return {
    id: row.id.toString(),
    content: row.content,
    ingestedAt: row.ingestedAt.toISOString(),
  };
}
