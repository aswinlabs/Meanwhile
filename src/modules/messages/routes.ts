import type { FastifyInstance } from "fastify";
import {
  isDatabaseUnavailableError,
  requireAuth,
  sendUnauthorized,
} from "../auth/hook.js";
import { LlmProviderError, type GenerateReplyFn } from "../llm/gemini.js";
import {
  createMessageBodySchema,
  getOrGenerateReply,
  ingestUserMessage,
  toMessageResponse,
  toReplyResponse,
} from "./service.js";

export interface MessagesRoutesOptions {
  generateReply: GenerateReplyFn;
}

export async function messagesRoutes(
  app: FastifyInstance,
  options: MessagesRoutesOptions,
): Promise<void> {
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

        if (result.outcome === "conflict") {
          return reply.code(409).send({ error: "Conflict" });
        }

        const assistantReply = await getOrGenerateReply({
          message: result.message,
          generateReply: options.generateReply,
        });

        const statusCode = result.outcome === "created" ? 201 : 200;
        return reply.code(statusCode).send({
          message: toMessageResponse(result.message),
          reply: toReplyResponse(assistantReply),
        });
      } catch (err) {
        if (err instanceof LlmProviderError) {
          if (err.kind === "rate_limited") {
            const retryAfter = err.retryAfter ?? "60";
            request.log.warn(
              {
                errorKind: err.kind,
                providerStatus: err.status,
                retryAfter,
              },
              "Reply generation rate limited by provider",
            );
            return reply
              .header("Retry-After", retryAfter)
              .code(503)
              .send({ error: "Service Unavailable" });
          }

          request.log.error(
            {
              errorKind: err.kind,
              providerStatus: err.status,
            },
            "Reply generation failed at provider",
          );
          return reply.code(502).send({ error: "Bad Gateway" });
        }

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
