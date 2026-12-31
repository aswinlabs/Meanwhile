import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildServer } from "../src/app.js";
import { closeDb, db } from "../src/db/client.js";
import { apiKeys, messages, users } from "../src/db/schema.js";
import * as authService from "../src/modules/auth/service.js";
import {
  LlmProviderError,
  type GenerateReplyFn,
  type LlmHistoryMessage,
} from "../src/modules/llm/gemini.js";

interface RecordedCall {
  systemPrompt: string;
  history: LlmHistoryMessage[];
}

describe("POST /v1/messages", () => {
  let app: FastifyInstance;
  const createdUserIds: string[] = [];
  let recordedCalls: RecordedCall[] = [];
  let fakeImpl: GenerateReplyFn;

  beforeAll(async () => {
    app = buildServer({
      generateReply: (systemPrompt, history, signal) => {
        recordedCalls.push({
          systemPrompt,
          history: history.map((h) => ({ ...h })),
        });
        return fakeImpl(systemPrompt, history, signal);
      },
    });
    await app.ready();
  });

  beforeEach(() => {
    recordedCalls = [];
    fakeImpl = async () => "assistant reply";
  });

  afterAll(async () => {
    if (createdUserIds.length > 0) {
      // Delete assistant replies first so messages_reply_fk doesn't block cleanup
      await db
        .delete(messages)
        .where(
          and(
            inArray(messages.userId, createdUserIds),
            eq(messages.role, "assistant"),
          ),
        );
      await db
        .delete(messages)
        .where(inArray(messages.userId, createdUserIds));
      await db
        .delete(apiKeys)
        .where(inArray(apiKeys.userId, createdUserIds));
      await db.delete(users).where(inArray(users.id, createdUserIds));
    }

    await app.close();
    await closeDb();
  });

  async function createTestUser(name?: string) {
    const provisioned = await authService.provisionUser({ name });
    createdUserIds.push(provisioned.user.id);
    return provisioned;
  }

  function extractPgErrorCode(err: unknown): string | undefined {
    if (!err || typeof err !== "object") {
      return undefined;
    }
    if ("code" in err && typeof err.code === "string") {
      return err.code;
    }
    if ("cause" in err && err.cause && typeof err.cause === "object") {
      if ("code" in err.cause && typeof err.cause.code === "string") {
        return err.cause.code;
      }
    }
    return undefined;
  }

  it("stores a new user message, generates a reply, and returns 201 with exact response shape", async () => {
    const alice = await createTestUser("Alice Create");
    const clientMessageId = randomUUID();
    const content = "  Hello, world!  \n";
    const composedAt = new Date(Date.now() - 60_000).toISOString();
    fakeImpl = async () => "Hi Alice!";

    const response = await app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { authorization: `Bearer ${alice.apiKey}` },
      payload: {
        clientMessageId,
        content,
        composedAt,
      },
    });

    expect(response.statusCode).toBe(201);
    const body = response.json();
    expect(Object.keys(body).sort()).toEqual(["message", "reply"]);
    expect(Object.keys(body.message).sort()).toEqual([
      "clientMessageId",
      "composedAt",
      "content",
      "id",
      "ingestedAt",
    ]);
    expect(Object.keys(body.reply).sort()).toEqual([
      "content",
      "id",
      "ingestedAt",
    ]);
    expect(typeof body.message.id).toBe("string");
    expect(body.message.id).toMatch(/^\d+$/);
    expect(body.message.clientMessageId).toBe(clientMessageId);
    expect(body.message.content).toBe(content);
    expect(body.message.composedAt).toBe(composedAt);
    expect(Number.isNaN(Date.parse(body.message.ingestedAt))).toBe(false);

    expect(typeof body.reply.id).toBe("string");
    expect(body.reply.id).toMatch(/^\d+$/);
    expect(body.reply.content).toBe("Hi Alice!");
    expect(Number.isNaN(Date.parse(body.reply.ingestedAt))).toBe(false);

    // System prompt uses composedAt and never includes user text
    expect(recordedCalls).toHaveLength(1);
    expect(recordedCalls[0].systemPrompt).toContain(
      `Latest message written at: ${composedAt}`,
    );
    expect(recordedCalls[0].systemPrompt).not.toContain("Hello, world!");

    const [storedMsg] = await db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.userId, alice.user.id),
          eq(messages.clientMessageId, clientMessageId),
        ),
      );
    expect(storedMsg).toBeDefined();
    expect(storedMsg.role).toBe("user");
    expect(storedMsg.replyToId).toBeNull();
    expect(storedMsg.content).toBe(content);
    expect(storedMsg.id.toString()).toBe(body.message.id);

    const [storedReply] = await db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.userId, alice.user.id),
          eq(messages.replyToId, storedMsg.id),
        ),
      );
    expect(storedReply).toBeDefined();
    expect(storedReply.role).toBe("assistant");
    expect(storedReply.clientMessageId).toBeNull();
    expect(storedReply.content).toBe("Hi Alice!");
    expect(storedReply.id.toString()).toBe(body.reply.id);
  });

  it("accepts 1-char and 10,000-char content and stores composedAt=null when omitted", async () => {
    const alice = await createTestUser("Alice Bounds");

    const oneChar = await app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { authorization: `Bearer ${alice.apiKey}` },
      payload: { clientMessageId: randomUUID(), content: "a" },
    });
    expect(oneChar.statusCode).toBe(201);
    expect(oneChar.json().message.composedAt).toBeNull();
    expect(oneChar.json().message.content).toBe("a");
    // writtenAt falls back to ingestedAt when composedAt is null
    expect(recordedCalls[0].systemPrompt).toContain(
      `Latest message written at: ${oneChar.json().message.ingestedAt}`,
    );

    const maxContent = "x".repeat(10_000);
    const tenK = await app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { authorization: `Bearer ${alice.apiKey}` },
      payload: { clientMessageId: randomUUID(), content: maxContent },
    });
    expect(tenK.statusCode).toBe(201);
    expect(tenK.json().message.content.length).toBe(10_000);
  });

  it("stores composedAt as NULL if more than 5 minutes in the future", async () => {
    const alice = await createTestUser("Alice Future");
    const farFuture = new Date(Date.now() + 10 * 60_000).toISOString();

    const response = await app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { authorization: `Bearer ${alice.apiKey}` },
      payload: {
        clientMessageId: randomUUID(),
        content: "from the future",
        composedAt: farFuture,
      },
    });

    expect(response.statusCode).toBe(201);
    expect(response.json().message.composedAt).toBeNull();
  });

  it("returns 200 with existing message and reply on duplicate without calling the model again", async () => {
    const alice = await createTestUser("Alice Duplicate");
    const clientMessageId = randomUUID();
    const content = "idempotent message";
    fakeImpl = async () => "generated once";

    const first = await app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { authorization: `Bearer ${alice.apiKey}` },
      payload: { clientMessageId, content },
    });
    expect(first.statusCode).toBe(201);
    expect(recordedCalls).toHaveLength(1);

    const second = await app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { authorization: `Bearer ${alice.apiKey}` },
      payload: { clientMessageId, content },
    });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(first.json());
    expect(recordedCalls).toHaveLength(1);

    const rows = await db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.userId, alice.user.id),
          eq(messages.clientMessageId, clientMessageId),
        ),
      );
    expect(rows).toHaveLength(1);
  });

  it("keeps user message on provider failure and generates reply on retry", async () => {
    const alice = await createTestUser("Alice Retry Failure");
    const clientMessageId = randomUUID();
    const content = "survives failure";

    // First attempt: provider 429 -> 503 with Retry-After
    fakeImpl = async () => {
      throw new LlmProviderError("rate_limited", "rate limited", {
        status: 429,
        retryAfter: "17",
      });
    };

    const rateLimited = await app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { authorization: `Bearer ${alice.apiKey}` },
      payload: { clientMessageId, content },
    });
    expect(rateLimited.statusCode).toBe(503);
    expect(rateLimited.headers["retry-after"]).toBe("17");

    // Second attempt: provider timeout -> 502
    fakeImpl = async () => {
      throw new LlmProviderError("timeout", "timed out");
    };
    const timedOut = await app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { authorization: `Bearer ${alice.apiKey}` },
      payload: { clientMessageId, content },
    });
    expect(timedOut.statusCode).toBe(502);

    // User message stayed stored with no reply yet
    const [stored] = await db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.userId, alice.user.id),
          eq(messages.clientMessageId, clientMessageId),
        ),
      );
    expect(stored).toBeDefined();

    // Third attempt succeeds with 200 and persists reply
    fakeImpl = async () => "recovered reply";
    const retry = await app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { authorization: `Bearer ${alice.apiKey}` },
      payload: { clientMessageId, content },
    });
    expect(retry.statusCode).toBe(200);
    expect(retry.json().message.id).toBe(stored.id.toString());
    expect(retry.json().reply.content).toBe("recovered reply");
    expect(recordedCalls).toHaveLength(3);
  });

  it("handles 10 concurrent retries by saving one reply and returning it to all", async () => {
    const alice = await createTestUser("Alice Concurrent Replies");
    const clientMessageId = randomUUID();
    const content = "race me";

    // Store user message first via failed initial call
    fakeImpl = async () => {
      throw new LlmProviderError("provider_error", "initial failure");
    };
    const initial = await app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { authorization: `Bearer ${alice.apiKey}` },
      payload: { clientMessageId, content },
    });
    expect(initial.statusCode).toBe(502);

    // Barrier: hold all 10 concurrent fake calls until every one arrives
    let arrived = 0;
    let release!: () => void;
    const allArrived = new Promise<void>((resolve) => {
      release = resolve;
    });
    let callNum = 0;

    fakeImpl = async () => {
      const myNum = ++callNum;
      arrived++;
      if (arrived === 10) {
        release();
      }
      await allArrived;
      return `candidate-reply-${myNum}`;
    };

    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        app.inject({
          method: "POST",
          url: "/v1/messages",
          headers: { authorization: `Bearer ${alice.apiKey}` },
          payload: { clientMessageId, content },
        }),
      ),
    );

    expect(arrived).toBe(10);
    expect(responses.every((r) => r.statusCode === 200)).toBe(true);

    const replies = responses.map((r) => r.json().reply);
    const uniqueReplyIds = new Set(replies.map((r) => r.id));
    const uniqueReplyContents = new Set(replies.map((r) => r.content));
    expect(uniqueReplyIds.size).toBe(1);
    expect(uniqueReplyContents.size).toBe(1);

    const [storedMsg] = await db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.userId, alice.user.id),
          eq(messages.clientMessageId, clientMessageId),
        ),
      );
    const storedReplies = await db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.userId, alice.user.id),
          eq(messages.replyToId, storedMsg.id),
        ),
      );
    expect(storedReplies).toHaveLength(1);
    expect(storedReplies[0].id.toString()).toBe(replies[0].id);
    expect(storedReplies[0].content).toBe(replies[0].content);
  });

  it("isolates history per user", async () => {
    const alice = await createTestUser("Alice Isolation");
    const bob = await createTestUser("Bob Isolation");

    fakeImpl = async () => "bob secret reply";
    await app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { authorization: `Bearer ${bob.apiKey}` },
      payload: { clientMessageId: randomUUID(), content: "bob secret" },
    });

    recordedCalls = [];
    fakeImpl = async () => "alice reply";
    await app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { authorization: `Bearer ${alice.apiKey}` },
      payload: { clientMessageId: randomUUID(), content: "alice hello" },
    });

    expect(recordedCalls).toHaveLength(1);
    expect(recordedCalls[0].history).toEqual([
      { role: "user", content: "alice hello" },
    ]);
  });

  it("excludes later messages and orders interleaved replies with their parent turn", async () => {
    const alice = await createTestUser("Alice Interleaved");
    const u1Cid = randomUUID();
    const u2Cid = randomUUID();
    const u3Cid = randomUUID();

    // U1 fails so it has no reply yet
    fakeImpl = async () => {
      throw new LlmProviderError("provider_error", "u1 failed");
    };
    const u1Fail = await app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { authorization: `Bearer ${alice.apiKey}` },
      payload: { clientMessageId: u1Cid, content: "U1" },
    });
    expect(u1Fail.statusCode).toBe(502);

    // U2 also fails so it has id > U1.id and no reply yet
    const u2Fail = await app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { authorization: `Bearer ${alice.apiKey}` },
      payload: { clientMessageId: u2Cid, content: "U2" },
    });
    expect(u2Fail.statusCode).toBe(502);

    // Retry U1 now: A1 gets id > U2.id, but reply_to_id = U1.id
    recordedCalls = [];
    fakeImpl = async () => "A1";
    const u1Ok = await app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { authorization: `Bearer ${alice.apiKey}` },
      payload: { clientMessageId: u1Cid, content: "U1" },
    });
    expect(u1Ok.statusCode).toBe(200);
    // U2 (later) must NOT be in U1's history
    expect(recordedCalls[0].history).toEqual([{ role: "user", content: "U1" }]);

    // Retry U2 now: A1 has reply_to_id = U1.id < U2.id, so A1 IS included right after U1
    recordedCalls = [];
    fakeImpl = async () => "A2";
    const u2Ok = await app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { authorization: `Bearer ${alice.apiKey}` },
      payload: { clientMessageId: u2Cid, content: "U2" },
    });
    expect(u2Ok.statusCode).toBe(200);
    expect(recordedCalls[0].history).toEqual([
      { role: "user", content: "U1" },
      { role: "assistant", content: "A1" },
      { role: "user", content: "U2" },
    ]);

    // Send U3: history must be [U1, A1, U2, A2, U3]
    recordedCalls = [];
    fakeImpl = async () => "A3";
    const u3Ok = await app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { authorization: `Bearer ${alice.apiKey}` },
      payload: { clientMessageId: u3Cid, content: "U3" },
    });
    expect(u3Ok.statusCode).toBe(201);
    expect(recordedCalls[0].history).toEqual([
      { role: "user", content: "U1" },
      { role: "assistant", content: "A1" },
      { role: "user", content: "U2" },
      { role: "assistant", content: "A2" },
      { role: "user", content: "U3" },
    ]);
  });

  it("caps history at newest 20 messages and 16,000 characters, always including current message", async () => {
    const aliceCount = await createTestUser("Alice Cap 20");
    // Insert 12 user+assistant pairs = 24 messages prior to the new one
    for (let i = 1; i <= 12; i++) {
      const [u] = await db
        .insert(messages)
        .values({
          userId: aliceCount.user.id,
          role: "user",
          clientMessageId: randomUUID(),
          content: `u-${i}`,
        })
        .returning();
      await db.insert(messages).values({
        userId: aliceCount.user.id,
        role: "assistant",
        replyToId: u.id,
        content: `a-${i}`,
      });
    }

    recordedCalls = [];
    fakeImpl = async () => "a-13";
    const res20 = await app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { authorization: `Bearer ${aliceCount.apiKey}` },
      payload: { clientMessageId: randomUUID(), content: "u-13" },
    });
    expect(res20.statusCode).toBe(201);
    expect(recordedCalls[0].history).toHaveLength(20);
    expect(recordedCalls[0].history[0]).toEqual({
      role: "assistant",
      content: "a-3",
    });
    expect(recordedCalls[0].history[19]).toEqual({
      role: "user",
      content: "u-13",
    });

    // Character cap test: two older 7,000-char messages + current 9,000-char message
    const aliceChars = await createTestUser("Alice Cap Chars");
    const [old1] = await db
      .insert(messages)
      .values({
        userId: aliceChars.user.id,
        role: "user",
        clientMessageId: randomUUID(),
        content: "1".repeat(7_000),
      })
      .returning();
    await db.insert(messages).values({
      userId: aliceChars.user.id,
      role: "assistant",
      replyToId: old1.id,
      content: "2".repeat(7_000),
    });

    recordedCalls = [];
    fakeImpl = async () => "ok";
    const currentContent = "3".repeat(9_000);
    const resChars = await app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { authorization: `Bearer ${aliceChars.apiKey}` },
      payload: { clientMessageId: randomUUID(), content: currentContent },
    });
    expect(resChars.statusCode).toBe(201);
    // 9,000 + 7,000 = 16,000 fits; adding old1 (7,000 more = 23,000) does not
    expect(recordedCalls[0].history).toHaveLength(2);
    expect(recordedCalls[0].history[0].content).toBe("2".repeat(7_000));
    expect(recordedCalls[0].history[1].content).toBe(currentContent);
  });

  it("returns 409 on same clientMessageId with different content", async () => {
    const alice = await createTestUser("Alice Conflict");
    const clientMessageId = randomUUID();

    const first = await app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { authorization: `Bearer ${alice.apiKey}` },
      payload: { clientMessageId, content: "original" },
    });
    expect(first.statusCode).toBe(201);

    const conflict = await app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { authorization: `Bearer ${alice.apiKey}` },
      payload: { clientMessageId, content: "modified" },
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toEqual({ error: "Conflict" });

    const [stored] = await db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.userId, alice.user.id),
          eq(messages.clientMessageId, clientMessageId),
        ),
      );
    expect(stored.content).toBe("original");
  });

  it.each([
    ["missing clientMessageId", { content: "hi" }],
    ["invalid clientMessageId", { clientMessageId: "not-a-uuid", content: "hi" }],
    ["missing content", { clientMessageId: randomUUID() }],
    ["empty content", { clientMessageId: randomUUID(), content: "" }],
    [
      "whitespace-only content",
      { clientMessageId: randomUUID(), content: "   \t\n  " },
    ],
    [
      "content over 10,000 chars",
      { clientMessageId: randomUUID(), content: "a".repeat(10_001) },
    ],
    [
      "content containing null character",
      { clientMessageId: randomUUID(), content: "hello\u0000world" },
    ],
    [
      "composedAt without offset",
      {
        clientMessageId: randomUUID(),
        content: "hi",
        composedAt: "2026-12-31T12:00:00",
      },
    ],
    [
      "invalid composedAt",
      {
        clientMessageId: randomUUID(),
        content: "hi",
        composedAt: "not-a-date",
      },
    ],
    [
      "unknown extra field",
      { clientMessageId: randomUUID(), content: "hi", extra: true },
    ],
  ])("rejects invalid body (%s) with 400", async (_label, payload) => {
    const alice = await createTestUser("Alice Invalid");

    const response = await app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { authorization: `Bearer ${alice.apiKey}` },
      payload,
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toHaveProperty("error", "Invalid request body");
  });

  it("rejects userId in the body with 400 and does not store a message", async () => {
    const alice = await createTestUser("Alice Body UserId");
    const bob = await createTestUser("Bob Target");
    const clientMessageId = randomUUID();

    const response = await app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { authorization: `Bearer ${alice.apiKey}` },
      payload: {
        clientMessageId,
        content: "spoofed",
        userId: bob.user.id,
      },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toHaveProperty("error", "Invalid request body");

    const rows = await db
      .select()
      .from(messages)
      .where(eq(messages.clientMessageId, clientMessageId));
    expect(rows).toHaveLength(0);
  });

  it("returns 401 for missing or invalid API key even with malformed JSON body", async () => {
    const missingAuth = await app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { "content-type": "application/json" },
      payload: "{not valid json",
    });
    expect(missingAuth.statusCode).toBe(401);
    expect(missingAuth.headers["www-authenticate"]).toBe("Bearer");
    expect(missingAuth.json()).toEqual({ error: "Unauthorized" });

    const invalidAuth = await app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: {
        authorization: `Bearer ${authService.generateApiKey()}`,
        "content-type": "application/json",
      },
      payload: "{not valid json",
    });
    expect(invalidAuth.statusCode).toBe(401);
    expect(invalidAuth.headers["www-authenticate"]).toBe("Bearer");
    expect(invalidAuth.json()).toEqual({ error: "Unauthorized" });
  });

  it("handles 10 concurrent identical requests with one 201, nine 200, and one message/reply pair", async () => {
    const alice = await createTestUser("Alice Concurrent");
    const clientMessageId = randomUUID();
    const content = "concurrent hello";

    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        app.inject({
          method: "POST",
          url: "/v1/messages",
          headers: { authorization: `Bearer ${alice.apiKey}` },
          payload: { clientMessageId, content },
        }),
      ),
    );

    const statuses = responses.map((r) => r.statusCode);
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);
    expect(statuses.filter((s) => s === 200)).toHaveLength(9);

    const messageIds = new Set(responses.map((r) => r.json().message.id));
    const replyIds = new Set(responses.map((r) => r.json().reply.id));
    expect(messageIds.size).toBe(1);
    expect(replyIds.size).toBe(1);

    const rows = await db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.userId, alice.user.id),
          eq(messages.clientMessageId, clientMessageId),
        ),
      );
    expect(rows).toHaveLength(1);
  });

  it("allows two different users to use the same clientMessageId", async () => {
    const alice = await createTestUser("Alice Shared CID");
    const bob = await createTestUser("Bob Shared CID");
    const sharedClientMessageId = randomUUID();

    const aliceRes = await app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { authorization: `Bearer ${alice.apiKey}` },
      payload: { clientMessageId: sharedClientMessageId, content: "same cid" },
    });
    const bobRes = await app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { authorization: `Bearer ${bob.apiKey}` },
      payload: { clientMessageId: sharedClientMessageId, content: "same cid" },
    });

    expect(aliceRes.statusCode).toBe(201);
    expect(bobRes.statusCode).toBe(201);
    expect(aliceRes.json().message.id).not.toBe(bobRes.json().message.id);

    const rows = await db
      .select()
      .from(messages)
      .where(eq(messages.clientMessageId, sharedClientMessageId));
    expect(rows).toHaveLength(2);
  });

  it("enforces reply constraints at the database level", async () => {
    const alice = await createTestUser("Alice Reply Check");
    const bob = await createTestUser("Bob Reply Check");

    const [aliceMsg] = await db
      .insert(messages)
      .values({
        userId: alice.user.id,
        role: "user",
        clientMessageId: randomUUID(),
        content: "alice question",
      })
      .returning();

    // Rejects assistant reply pointing at another user's message (messages_reply_fk)
    let crossUserErr: unknown;
    try {
      await db.insert(messages).values({
        userId: bob.user.id,
        role: "assistant",
        replyToId: aliceMsg.id,
        content: "bob cannot reply to alice",
      });
    } catch (err) {
      crossUserErr = err;
    }
    expect(extractPgErrorCode(crossUserErr)).toBe("23503");

    // Allows assistant reply for the same user
    const [reply] = await db
      .insert(messages)
      .values({
        userId: alice.user.id,
        role: "assistant",
        replyToId: aliceMsg.id,
        content: "alice answer",
      })
      .returning();
    expect(reply.replyToId).toBe(aliceMsg.id);

    // Rejects a second assistant reply to the same message (messages_reply_unique)
    let duplicateReplyErr: unknown;
    try {
      await db.insert(messages).values({
        userId: alice.user.id,
        role: "assistant",
        replyToId: aliceMsg.id,
        content: "second answer",
      });
    } catch (err) {
      duplicateReplyErr = err;
    }
    expect(extractPgErrorCode(duplicateReplyErr)).toBe("23505");

    // Rejects assistant row without reply_to_id (messages_reply_check)
    let missingReplyIdErr: unknown;
    try {
      await db.insert(messages).values({
        userId: alice.user.id,
        role: "assistant",
        content: "orphan reply",
      });
    } catch (err) {
      missingReplyIdErr = err;
    }
    expect(extractPgErrorCode(missingReplyIdErr)).toBe("23514");
  });
});
