import type { FastifyReply, FastifyRequest } from "fastify";
import { authenticateApiKey, type AuthContext } from "./service.js";

declare module "fastify" {
  interface FastifyRequest {
    auth: AuthContext | null;
  }
}

const DB_UNAVAILABLE_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "EPIPE",
  "57014", // query_canceled (e.g. statement_timeout)
  "57P01", // admin_shutdown
  "57P02", // crash_shutdown
  "57P03", // cannot_connect_now
]);

function isDbErrorCandidate(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }

  const code = "code" in err && typeof err.code === "string" ? err.code : null;
  return Boolean(code && (DB_UNAVAILABLE_CODES.has(code) || code.startsWith("08")));
}

export function isDatabaseUnavailableError(err: unknown): boolean {
  if (isDbErrorCandidate(err)) {
    return true;
  }

  if (err && typeof err === "object" && "cause" in err) {
    return isDbErrorCandidate(err.cause);
  }

  return false;
}

export function extractBearerToken(
  authorizationHeader: string | undefined,
): string | null {
  if (!authorizationHeader) {
    return null;
  }

  const match = /^Bearer (\S+)$/i.exec(authorizationHeader);
  return match ? match[1] : null;
}

export function sendUnauthorized(reply: FastifyReply) {
  return reply
    .header("WWW-Authenticate", "Bearer")
    .code(401)
    .send({ error: "Unauthorized" });
}

export async function requireAuth(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const token = extractBearerToken(request.headers.authorization);
  if (!token) {
    return sendUnauthorized(reply);
  }

  let auth: AuthContext | null;
  try {
    auth = await authenticateApiKey(token);
  } catch (err) {
    if (isDatabaseUnavailableError(err)) {
      request.log.error({ err }, "Authentication failed: database unavailable");
      return reply.code(503).send({ error: "Service Unavailable" });
    }

    request.log.error({ err }, "Authentication failed: internal error");
    return reply.code(500).send({ error: "Internal Server Error" });
  }

  if (!auth) {
    return sendUnauthorized(reply);
  }

  request.auth = auth;
}
