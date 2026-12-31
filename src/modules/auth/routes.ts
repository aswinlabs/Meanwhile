import type { FastifyInstance } from "fastify";
import { requireAuth, sendUnauthorized } from "./hook.js";

export async function authRoutes(app: FastifyInstance): Promise<void> {
  app.get("/v1/me", { preHandler: requireAuth }, async (request, reply) => {
    if (!request.auth) {
      return sendUnauthorized(reply);
    }

    return {
      id: request.auth.userId,
      name: request.auth.userName,
    };
  });
}
