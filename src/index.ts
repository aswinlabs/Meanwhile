import { buildServer } from "./app.js";
import { env } from "./config/env.js";
import { closeDb } from "./db/client.js";

const server = buildServer();

async function shutdown(signal: string) {
  server.log.info({ signal }, "Shutting down server");
  try {
    await server.close();
    await closeDb();
    process.exit(0);
  } catch (err) {
    server.log.error({ err }, "Error during shutdown");
    process.exit(1);
  }
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

try {
  await server.listen({ port: env.PORT, host: env.HOST });
} catch (err) {
  server.log.error(err);
  await closeDb();
  process.exit(1);
}
