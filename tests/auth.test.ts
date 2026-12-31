import { eq, inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { buildServer } from "../src/app.js";
import { closeDb, db } from "../src/db/client.js";
import { apiKeys, users } from "../src/db/schema.js";
import * as authService from "../src/modules/auth/service.js";

describe("Authentication and GET /v1/me", () => {
  let app: FastifyInstance;
  const createdUserIds: string[] = [];

  beforeAll(async () => {
    app = buildServer({ generateReply: async () => "unused" });
    await app.ready();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    if (createdUserIds.length > 0) {
      await db
        .delete(apiKeys)
        .where(inArray(apiKeys.userId, createdUserIds));
      await db.delete(users).where(inArray(users.id, createdUserIds));
    }

    await app.close();
    await closeDb();
  });

  async function createTestUser(name?: string | null, keyName?: string | null) {
    const provisioned = await authService.provisionUser({ name, keyName });
    createdUserIds.push(provisioned.user.id);
    return provisioned;
  }

  it("keeps GET /health public and working", async () => {
    const response = await app.inject({ method: "GET", url: "/health" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ok" });
  });

  it("authenticates a valid API key and returns only user id and name", async () => {
    const alice = await createTestUser("Alice", "laptop");

    const response = await app.inject({
      method: "GET",
      url: "/v1/me",
      headers: {
        authorization: `Bearer ${alice.apiKey}`,
      },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body).toEqual({
      id: alice.user.id,
      name: "Alice",
    });
    expect(Object.keys(body).sort()).toEqual(["id", "name"]);
    expect(JSON.stringify(body)).not.toContain(alice.apiKey);
    expect(JSON.stringify(body)).not.toContain(
      authService.hashApiKey(alice.apiKey),
    );
  });

  it("stores only SHA-256 hash and never plaintext API key in database", async () => {
    const alice = await createTestUser("Alice Hash Check", "primary");

    const [stored] = await db
      .select()
      .from(apiKeys)
      .where(eq(apiKeys.id, alice.apiKeyId))
      .limit(1);

    expect(stored).toBeDefined();
    expect(stored.keyHash).toBe(authService.hashApiKey(alice.apiKey));
    expect(stored.keyHash).not.toBe(alice.apiKey);
    expect(stored.keyHash).not.toContain(alice.apiKey);
  });

  it("rejects missing Authorization header with 401 and WWW-Authenticate header", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/v1/me",
    });

    expect(response.statusCode).toBe(401);
    expect(response.headers["www-authenticate"]).toBe("Bearer");
    expect(response.json()).toEqual({ error: "Unauthorized" });
  });

  it.each([
    "Basic dXNlcjpwYXNz",
    "Bearer",
    "Bearer   ",
    "Bearer token extra",
    "mw_only_raw_key",
  ])("rejects malformed Authorization header (%s) with 401", async (header) => {
    const response = await app.inject({
      method: "GET",
      url: "/v1/me",
      headers: {
        authorization: header,
      },
    });

    expect(response.statusCode).toBe(401);
    expect(response.headers["www-authenticate"]).toBe("Bearer");
    expect(response.json()).toEqual({ error: "Unauthorized" });
  });

  it("rejects an invalid API key with 401", async () => {
    const unknownKey = authService.generateApiKey();

    const response = await app.inject({
      method: "GET",
      url: "/v1/me",
      headers: {
        authorization: `Bearer ${unknownKey}`,
      },
    });

    expect(response.statusCode).toBe(401);
    expect(response.headers["www-authenticate"]).toBe("Bearer");
    expect(response.json()).toEqual({ error: "Unauthorized" });
  });

  it("resolves different keys to different users", async () => {
    const alice = await createTestUser("Alice");
    const bob = await createTestUser("Bob");

    const aliceRes = await app.inject({
      method: "GET",
      url: "/v1/me",
      headers: { authorization: `Bearer ${alice.apiKey}` },
    });
    const bobRes = await app.inject({
      method: "GET",
      url: "/v1/me",
      headers: { authorization: `Bearer ${bob.apiKey}` },
    });

    expect(aliceRes.statusCode).toBe(200);
    expect(bobRes.statusCode).toBe(200);
    expect(aliceRes.json()).toEqual({ id: alice.user.id, name: "Alice" });
    expect(bobRes.json()).toEqual({ id: bob.user.id, name: "Bob" });
    expect(aliceRes.json().id).not.toBe(bobRes.json().id);
  });

  it("supports multiple keys for one user and revokes only the targeted key", async () => {
    const alice = await createTestUser("Alice Multi-Key", "key-1");
    const secondKey = await authService.issueApiKeyForUser({
      userId: alice.user.id,
      name: "key-2",
    });

    const firstBefore = await app.inject({
      method: "GET",
      url: "/v1/me",
      headers: { authorization: `Bearer ${alice.apiKey}` },
    });
    const secondBefore = await app.inject({
      method: "GET",
      url: "/v1/me",
      headers: { authorization: `Bearer ${secondKey.apiKey}` },
    });

    expect(firstBefore.statusCode).toBe(200);
    expect(secondBefore.statusCode).toBe(200);
    expect(firstBefore.json().id).toBe(alice.user.id);
    expect(secondBefore.json().id).toBe(alice.user.id);

    const revoked = await authService.revokeApiKey(alice.apiKeyId);
    expect(revoked?.revokedAt).toBeInstanceOf(Date);

    const firstAfter = await app.inject({
      method: "GET",
      url: "/v1/me",
      headers: { authorization: `Bearer ${alice.apiKey}` },
    });
    const secondAfter = await app.inject({
      method: "GET",
      url: "/v1/me",
      headers: { authorization: `Bearer ${secondKey.apiKey}` },
    });

    expect(firstAfter.statusCode).toBe(401);
    expect(firstAfter.headers["www-authenticate"]).toBe("Bearer");
    expect(secondAfter.statusCode).toBe(200);
    expect(secondAfter.json().id).toBe(alice.user.id);
  });

  it("rejects disabled users on authentication and key issuance", async () => {
    const disabledUser = await createTestUser("Disabled User", "old-key");

    await db
      .update(users)
      .set({ disabledAt: new Date() })
      .where(eq(users.id, disabledUser.user.id));

    const authResponse = await app.inject({
      method: "GET",
      url: "/v1/me",
      headers: { authorization: `Bearer ${disabledUser.apiKey}` },
    });

    expect(authResponse.statusCode).toBe(401);
    expect(authResponse.headers["www-authenticate"]).toBe("Bearer");
    expect(authResponse.json()).toEqual({ error: "Unauthorized" });

    await expect(
      authService.issueApiKeyForUser({
        userId: disabledUser.user.id,
        name: "blocked-key",
      }),
    ).rejects.toBeInstanceOf(authService.UserDisabledError);
  });

  it("returns 503 when database is unavailable during authentication", async () => {
    const dbError = Object.assign(new Error("connect ECONNREFUSED"), {
      code: "ECONNREFUSED",
    });
    vi.spyOn(authService, "authenticateApiKey").mockRejectedValueOnce(dbError);

    const response = await app.inject({
      method: "GET",
      url: "/v1/me",
      headers: { authorization: `Bearer ${authService.generateApiKey()}` },
    });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: "Service Unavailable" });
  });

  it("returns 503 when database error is wrapped in err.cause", async () => {
    const cause = Object.assign(new Error("connect ECONNREFUSED"), {
      code: "ECONNREFUSED",
    });
    const wrappedError = new Error("Failed query", { cause });
    vi.spyOn(authService, "authenticateApiKey").mockRejectedValueOnce(
      wrappedError,
    );

    const response = await app.inject({
      method: "GET",
      url: "/v1/me",
      headers: { authorization: `Bearer ${authService.generateApiKey()}` },
    });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: "Service Unavailable" });
  });

  it("returns 500 on unexpected internal authentication errors", async () => {
    vi.spyOn(authService, "authenticateApiKey").mockRejectedValueOnce(
      new Error("unexpected boom"),
    );

    const response = await app.inject({
      method: "GET",
      url: "/v1/me",
      headers: { authorization: `Bearer ${authService.generateApiKey()}` },
    });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: "Internal Server Error" });
  });
});
