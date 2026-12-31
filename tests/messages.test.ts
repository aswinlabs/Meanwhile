import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "../src/app.js";
import { closeDb, db } from "../src/db/client.js";
import { apiKeys, messages, users } from "../src/db/schema.js";
import * as authService from "../src/modules/auth/service.js";

describe("POST /v1/messages", () => {
  let app: FastifyInstance;
  const createdUserIds: string[] = [];

  beforeAll(async () => {
    app = buildServer();
    await app.ready();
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

  it("stores a new user message and returns 201 with exact response fields", async () => {
    const alice = await createTestUser("Alice Create");
    const clientMessageId = randomUUID();
    const content = "  Hello, world!  \n";
    const composedAt = new Date(Date.now() - 60_000).toISOString();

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
    expect(Object.keys(body).sort()).toEqual([
      "clientMessageId",
      "composedAt",
      "content",
      "id",
      "ingestedAt",
    ]);
    expect(typeof body.id).toBe("string");
    expect(body.id).toMatch(/^\d+$/);
    expect(body.clientMessageId).toBe(clientMessageId);
    expect(body.content).toBe(content);
    expect(body.composedAt).toBe(composedAt);
    expect(Number.isNaN(Date.parse(body.ingestedAt))).toBe(false);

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
    expect(stored.role).toBe("user");
    expect(stored.replyToId).toBeNull();
    expect(stored.content).toBe(content);
    expect(stored.id.toString()).toBe(body.id);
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
    expect(oneChar.json().composedAt).toBeNull();
    expect(oneChar.json().content).toBe("a");

    const maxContent = "x".repeat(10_000);
    const tenK = await app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { authorization: `Bearer ${alice.apiKey}` },
      payload: { clientMessageId: randomUUID(), content: maxContent },
    });
    expect(tenK.statusCode).toBe(201);
    expect(tenK.json().content.length).toBe(10_000);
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
    expect(response.json().composedAt).toBeNull();
  });

  it("returns 200 with existing row on duplicate clientMessageId and same content", async () => {
    const alice = await createTestUser("Alice Duplicate");
    const clientMessageId = randomUUID();
    const content = "idempotent message";

    const first = await app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { authorization: `Bearer ${alice.apiKey}` },
      payload: { clientMessageId, content },
    });
    expect(first.statusCode).toBe(201);

    const second = await app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { authorization: `Bearer ${alice.apiKey}` },
      payload: { clientMessageId, content },
    });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(first.json());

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

  it("handles 10 concurrent identical requests with one 201, nine 200, and one row", async () => {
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

    const ids = new Set(responses.map((r) => r.json().id));
    expect(ids.size).toBe(1);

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
    expect(aliceRes.json().id).not.toBe(bobRes.json().id);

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
