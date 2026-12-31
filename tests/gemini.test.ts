import { describe, expect, it, vi } from "vitest";
import { buildServer } from "../src/app.js";
import { env } from "../src/config/env.js";
import {
  createGeminiGenerateReply,
  LlmProviderError,
} from "../src/modules/llm/gemini.js";
import { fillPromptTemplate, renderSystemPrompt } from "../src/modules/llm/prompt.js";

describe("LLM prompt helper", () => {
  it("renders UTC timestamps into system.md with no leftover placeholders", () => {
    const now = new Date("2026-12-31T12:00:00.000Z");
    const writtenAt = new Date("2026-12-31T11:55:00.000Z");
    const prompt = renderSystemPrompt({ now, writtenAt });

    expect(prompt).toContain("You are a personal assistant.");
    expect(prompt).toContain("Current time (UTC): 2026-12-31T12:00:00.000Z");
    expect(prompt).toContain(
      "Latest message written at: 2026-12-31T11:55:00.000Z",
    );
    expect(prompt).not.toMatch(/\{\{[^}]+\}\}/);
  });

  it("throws when a placeholder is left unfilled", () => {
    expect(() => fillPromptTemplate("Hello {{missing}}", {})).toThrow(
      /Unfilled prompt placeholders: \{\{missing\}\}/,
    );
  });
});

describe("createGeminiGenerateReply", () => {
  it("fails at startup in buildServer when GEMINI_API_KEY is missing and no generateReply is injected", () => {
    const previousKey = env.GEMINI_API_KEY;
    env.GEMINI_API_KEY = undefined;
    try {
      expect(() => buildServer()).toThrow(/GEMINI_API_KEY/);
    } finally {
      env.GEMINI_API_KEY = previousKey;
    }
  });

  it("sends x-goog-api-key header and maps assistant role to model", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              finishReason: "STOP",
              content: { parts: [{ text: "hello back" }] },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const generate = createGeminiGenerateReply({
      apiKey: "secret-key",
      model: "gemini-3.1-flash-lite",
      fetchFn: fetchMock,
    });

    const result = await generate("system prompt", [
      { role: "user", content: "hi" },
      { role: "assistant", content: "hey" },
      { role: "user", content: "how are you?" },
    ]);

    expect(result).toBe("hello back");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent",
    );
    const headers = init?.headers as Record<string, string>;
    expect(headers["x-goog-api-key"]).toBe("secret-key");
    const parsedBody = JSON.parse(String(init?.body));
    expect(parsedBody.contents).toEqual([
      { role: "user", parts: [{ text: "hi" }] },
      { role: "model", parts: [{ text: "hey" }] },
      { role: "user", parts: [{ text: "how are you?" }] },
    ]);
  });

  it("maps 429 to rate_limited with Retry-After", async () => {
    const generate = createGeminiGenerateReply({
      apiKey: "secret-key",
      model: "gemini-3.1-flash-lite",
      fetchFn: async () =>
        new Response("too many", {
          status: 429,
          headers: { "retry-after": "25" },
        }),
    });

    await expect(generate("sys", [{ role: "user", content: "hi" }])).rejects.toMatchObject({
      name: "LlmProviderError",
      kind: "rate_limited",
      status: 429,
      retryAfter: "25",
    });
  });

  it("rejects non-STOP finishReason, empty text, null bytes, and blocked prompt", async () => {
    const cases = [
      {
        label: "MAX_TOKENS",
        body: {
          candidates: [
            {
              finishReason: "MAX_TOKENS",
              content: { parts: [{ text: "cut off" }] },
            },
          ],
        },
      },
      {
        label: "SAFETY",
        body: {
          candidates: [
            {
              finishReason: "SAFETY",
              content: { parts: [{ text: "blocked" }] },
            },
          ],
        },
      },
      {
        label: "prompt blocked",
        body: {
          promptFeedback: { blockReason: "SAFETY" },
          candidates: [],
        },
      },
      {
        label: "empty text",
        body: {
          candidates: [
            {
              finishReason: "STOP",
              content: { parts: [{ text: "   " }] },
            },
          ],
        },
      },
      {
        label: "null character",
        body: {
          candidates: [
            {
              finishReason: "STOP",
              content: { parts: [{ text: "bad\u0000text" }] },
            },
          ],
        },
      },
    ];

    for (const testCase of cases) {
      const generate = createGeminiGenerateReply({
        apiKey: "secret-key",
        model: "gemini-3.1-flash-lite",
        fetchFn: async () =>
          new Response(JSON.stringify(testCase.body), { status: 200 }),
      });

      await expect(
        generate("sys", [{ role: "user", content: "hi" }]),
        testCase.label,
      ).rejects.toMatchObject({
        name: "LlmProviderError",
        kind: "provider_error",
      });
    }
  });

  it("maps network error and invalid JSON to provider_error", async () => {
    const networkFail = createGeminiGenerateReply({
      apiKey: "secret-key",
      model: "gemini-3.1-flash-lite",
      fetchFn: async () => {
        throw new TypeError("fetch failed");
      },
    });
    await expect(
      networkFail("sys", [{ role: "user", content: "hi" }]),
    ).rejects.toMatchObject({ kind: "provider_error" });

    const invalidJson = createGeminiGenerateReply({
      apiKey: "secret-key",
      model: "gemini-3.1-flash-lite",
      fetchFn: async () => new Response("{not json", { status: 200 }),
    });
    await expect(
      invalidJson("sys", [{ role: "user", content: "hi" }]),
    ).rejects.toMatchObject({ kind: "provider_error" });
  });

  it("times out during body read as timeout", async () => {
    const generate = createGeminiGenerateReply({
      apiKey: "secret-key",
      model: "gemini-3.1-flash-lite",
      timeoutMs: 30,
      fetchFn: async (_url, init) => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: () =>
          new Promise<string>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(new DOMException("aborted", "AbortError")),
              { once: true },
            );
          }),
      }) as Response,
    });

    await expect(
      generate("sys", [{ role: "user", content: "hi" }]),
    ).rejects.toBeInstanceOf(LlmProviderError);
    await expect(
      generate("sys", [{ role: "user", content: "hi" }]),
    ).rejects.toMatchObject({ kind: "timeout" });
  });
});
