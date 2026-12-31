import { createHash, randomBytes } from "node:crypto";
import { db } from "../../db/client.js";
import type { User } from "../../db/schema.js";
import {
  createApiKey,
  createUser,
  findApiKeyWithUserByHash,
  findUserByIdForUpdate,
  revokeApiKeyById,
} from "./repository.js";

const API_KEY_PREFIX = "mw_";

export interface AuthContext {
  userId: string;
  userName: string | null;
  apiKeyId: string;
}

export interface ProvisionedUser {
  user: User;
  apiKeyId: string;
  apiKey: string;
}

export interface IssuedApiKey {
  userId: string;
  apiKeyId: string;
  apiKey: string;
  name: string | null;
}

export class UserNotFoundError extends Error {
  constructor(userId: string) {
    super(`User not found: ${userId}`);
    this.name = "UserNotFoundError";
  }
}

export class UserDisabledError extends Error {
  constructor(userId: string) {
    super(`User is disabled: ${userId}`);
    this.name = "UserDisabledError";
  }
}

export function generateApiKey(): string {
  return `${API_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
}

export function hashApiKey(apiKey: string): string {
  return createHash("sha256").update(apiKey).digest("hex");
}

export async function provisionUser(input?: {
  name?: string | null;
  keyName?: string | null;
}): Promise<ProvisionedUser> {
  const apiKey = generateApiKey();
  const keyHash = hashApiKey(apiKey);

  const result = await db.transaction(async (tx) => {
    const user = await createUser({ name: input?.name }, tx);
    const createdKey = await createApiKey(
      { userId: user.id, keyHash, name: input?.keyName },
      tx,
    );

    return { user, apiKeyId: createdKey.id };
  });

  return {
    user: result.user,
    apiKeyId: result.apiKeyId,
    apiKey,
  };
}

export async function issueApiKeyForUser(input: {
  userId: string;
  name?: string | null;
}): Promise<IssuedApiKey> {
  const apiKey = generateApiKey();
  const keyHash = hashApiKey(apiKey);

  const createdKey = await db.transaction(async (tx) => {
    const user = await findUserByIdForUpdate(input.userId, tx);
    if (!user) {
      throw new UserNotFoundError(input.userId);
    }
    if (user.disabledAt !== null) {
      throw new UserDisabledError(input.userId);
    }

    return createApiKey(
      {
        userId: user.id,
        keyHash,
        name: input.name,
      },
      tx,
    );
  });

  return {
    userId: createdKey.userId,
    apiKeyId: createdKey.id,
    apiKey,
    name: createdKey.name,
  };
}

export async function revokeApiKey(keyId: string) {
  return revokeApiKeyById(keyId);
}

export async function authenticateApiKey(
  apiKey: string,
): Promise<AuthContext | null> {
  const keyHash = hashApiKey(apiKey);
  const record = await findApiKeyWithUserByHash(keyHash);

  if (!record) {
    return null;
  }

  if (record.keyRevokedAt !== null || record.userDisabledAt !== null) {
    return null;
  }

  return {
    userId: record.userId,
    userName: record.userName,
    apiKeyId: record.apiKeyId,
  };
}
