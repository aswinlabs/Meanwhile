import { and, eq, isNull } from "drizzle-orm";
import { db } from "../../db/client.js";
import {
  apiKeys,
  users,
  type ApiKey,
  type User,
} from "../../db/schema.js";

export type DbExecutor =
  | typeof db
  | Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface ApiKeyWithUser {
  apiKeyId: string;
  keyRevokedAt: Date | null;
  userId: string;
  userName: string | null;
  userDisabledAt: Date | null;
}

export async function createUser(
  input: { name?: string | null },
  executor: DbExecutor = db,
): Promise<User> {
  const [user] = await executor
    .insert(users)
    .values({ name: input.name ?? null })
    .returning();

  return user;
}

export async function findUserByIdForUpdate(
  id: string,
  executor: DbExecutor = db,
): Promise<User | null> {
  const [user] = await executor
    .select()
    .from(users)
    .where(eq(users.id, id))
    .for("update")
    .limit(1);

  return user ?? null;
}

export async function createApiKey(
  input: { userId: string; keyHash: string; name?: string | null },
  executor: DbExecutor = db,
): Promise<ApiKey> {
  const [apiKey] = await executor
    .insert(apiKeys)
    .values({
      userId: input.userId,
      keyHash: input.keyHash,
      name: input.name ?? null,
    })
    .returning();

  return apiKey;
}

export async function findApiKeyWithUserByHash(
  keyHash: string,
  executor: DbExecutor = db,
): Promise<ApiKeyWithUser | null> {
  const [row] = await executor
    .select({
      apiKeyId: apiKeys.id,
      keyRevokedAt: apiKeys.revokedAt,
      userId: users.id,
      userName: users.name,
      userDisabledAt: users.disabledAt,
    })
    .from(apiKeys)
    .innerJoin(users, eq(apiKeys.userId, users.id))
    .where(eq(apiKeys.keyHash, keyHash))
    .limit(1);

  return row ?? null;
}

export async function revokeApiKeyById(
  id: string,
  executor: DbExecutor = db,
): Promise<ApiKey | null> {
  const [updated] = await executor
    .update(apiKeys)
    .set({ revokedAt: new Date() })
    .where(and(eq(apiKeys.id, id), isNull(apiKeys.revokedAt)))
    .returning();

  return updated ?? null;
}
