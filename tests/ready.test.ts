import { afterAll, describe, expect, it } from "vitest";
import { buildServer } from "../src/app.js";
import { closeDb } from "../src/db/client.js";

describe("GET /ready", () => {
  afterAll(async () => {
    await closeDb();
  });

  it("returns 200 when database is ready", async () => {
    const app = buildServer({ generateReply: async () => "unused" });
    const response = await app.inject({ method: "GET", url: "/ready" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ready" });

    await app.close();
  });
});
