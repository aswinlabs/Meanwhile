import { z } from "zod";
import type { Message } from "../../db/schema.js";
import {
  findMessageByUserAndClientId,
  insertUserMessageIfAbsent,
} from "./repository.js";

export const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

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
