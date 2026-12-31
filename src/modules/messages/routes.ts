import type { FastifyInstance } from "fastify";
import {
  isDatabaseUnavailableError,
  requireAuth,
  sendUnauthorized,
} from "../auth/hook.js";
import {
  createMessageBodySchema,
  ingestUserMessage,
  toMessageResponse,
} from "./service.js";

export async function messagesRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    "/v1/messages",
    { onRequest: requireAuth },
    async (request, reply) => {
      if (!request.auth) {
        return sendUnauthorized(reply);
      }

      const parsed = createMessageBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: "Invalid request body",
          details: parsed.error.issues,
        });
      }

      try {
        const result = await ingestUserMessage({
          userId: request.auth.userId,
          clientMessageId: parsed.data.clientMessageId,
          content: parsed.data.content,
          composedAt: parsed.data.composedAt,
        });

        if (result.outcome === "created") {
          return reply.code(201).send(toMessageResponse(result.message));
        }

        if (result.outcome === "duplicate") {
          return reply.code(200).send(toMessageResponse(result.message));
        }

        return reply.code(409).send({ error: "Conflict" });
      } catch (err) {
        if (isDatabaseUnavailableError(err)) {
          request.log.error(
            { err },
            "Message ingestion failed: database unavailable",
          );
          return reply.code(503).send({ error: "Service Unavailable" });
        }

        request.log.error({ err }, "Message ingestion failed: internal error");
        return reply.code(500).send({ error: "Internal Server Error" });
      }
    },
  );
}
