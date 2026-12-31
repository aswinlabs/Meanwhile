import Fastify from "fastify";
import { checkDbReady } from "./db/client.js";
import { authRoutes } from "./modules/auth/routes.js";
import { messagesRoutes } from "./modules/messages/routes.js";

export function buildServer() {
  const app = Fastify({
    logger: {
      redact: ["req.headers.authorization"],
    },
  });

  app.decorateRequest("auth", null);

  app.get("/health", async () => {
    return { status: "ok" };
  });

  app.get("/ready", async (request, reply) => {
    try {
      await checkDbReady();
      return { status: "ready" };
    } catch (err) {
      request.log.error({ err }, "Readiness check failed");
      return reply.code(503).send({ status: "not_ready" });
    }
  });

  app.register(authRoutes);
  app.register(messagesRoutes);

  return app;
}
