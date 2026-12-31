export type LlmMessageRole = "user" | "assistant";

export interface LlmHistoryMessage {
  role: LlmMessageRole;
  content: string;
}

export type GenerateReplyFn = (
  systemPrompt: string,
  history: LlmHistoryMessage[],
  signal?: AbortSignal,
) => Promise<string>;

export type LlmErrorKind = "rate_limited" | "timeout" | "provider_error";

export class LlmProviderError extends Error {
  readonly kind: LlmErrorKind;
  readonly status?: number;
  readonly retryAfter?: string;

  constructor(
    kind: LlmErrorKind,
    message: string,
    options?: { status?: number; retryAfter?: string; cause?: unknown },
  ) {
    super(message, options?.cause ? { cause: options.cause } : undefined);
    this.name = "LlmProviderError";
    this.kind = kind;
    this.status = options?.status;
    this.retryAfter = options?.retryAfter;
  }
}

export const LLM_TIMEOUT_MS = 30_000;

interface GeminiPart {
  text?: unknown;
}

interface GeminiCandidate {
  finishReason?: unknown;
  content?: {
    parts?: GeminiPart[];
  };
}

interface GeminiGenerateContentResponse {
  promptFeedback?: {
    blockReason?: unknown;
  };
  candidates?: GeminiCandidate[];
}

export interface CreateGeminiClientOptions {
  apiKey: string | undefined;
  model: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

export function createGeminiGenerateReply(
  options: CreateGeminiClientOptions,
): GenerateReplyFn {
  if (!options.apiKey || options.apiKey.trim().length === 0) {
    throw new Error(
      "GEMINI_API_KEY is required when no generateReply implementation is injected",
    );
  }

  const apiKey = options.apiKey;
  const model = options.model;
  const timeoutMs = options.timeoutMs ?? LLM_TIMEOUT_MS;
  const fetchFn = options.fetchFn ?? fetch;
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  return async (
    systemPrompt: string,
    history: LlmHistoryMessage[],
    callerSignal?: AbortSignal,
  ): Promise<string> => {
    const controller = new AbortController();
    let timedOut = false;

    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    const onCallerAbort = () => {
      controller.abort(callerSignal?.reason);
    };

    if (callerSignal) {
      if (callerSignal.aborted) {
        clearTimeout(timeoutHandle);
        throw new LlmProviderError("timeout", "LLM request aborted");
      }
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }

    try {
      const requestBody = {
        systemInstruction: {
          parts: [{ text: systemPrompt }],
        },
        contents: history.map((msg) => ({
          role: msg.role === "assistant" ? "model" : "user",
          parts: [{ text: msg.content }],
        })),
      };

      const response = await fetchFn(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify(requestBody),
        signal: controller.signal,
      });

      if (response.status === 429) {
        const retryAfter = response.headers.get("retry-after") ?? undefined;
        throw new LlmProviderError(
          "rate_limited",
          "LLM provider rate limited request",
          {
            status: 429,
            retryAfter,
          },
        );
      }

      if (!response.ok) {
        throw new LlmProviderError(
          "provider_error",
          `LLM provider returned HTTP ${response.status}`,
          { status: response.status },
        );
      }

      let rawBody: string;
      try {
        rawBody = await response.text();
      } catch (err) {
        if (timedOut || controller.signal.aborted) {
          throw new LlmProviderError("timeout", "LLM request timed out", {
            cause: err,
          });
        }
        throw new LlmProviderError(
          "provider_error",
          "Failed to read LLM response body",
          { cause: err },
        );
      }

      let data: GeminiGenerateContentResponse;
      try {
        data = JSON.parse(rawBody) as GeminiGenerateContentResponse;
      } catch (err) {
        throw new LlmProviderError(
          "provider_error",
          "LLM provider returned invalid JSON",
          { cause: err },
        );
      }

      if (data?.promptFeedback?.blockReason) {
        throw new LlmProviderError(
          "provider_error",
          "LLM prompt was blocked by provider",
        );
      }

      const candidate = data?.candidates?.[0];
      if (!candidate) {
        throw new LlmProviderError(
          "provider_error",
          "LLM provider returned no candidates",
        );
      }

      if (candidate.finishReason !== "STOP") {
        throw new LlmProviderError(
          "provider_error",
          "LLM provider did not finish with STOP",
        );
      }

      const parts = candidate.content?.parts;
      if (!Array.isArray(parts)) {
        throw new LlmProviderError(
          "provider_error",
          "LLM provider returned invalid content parts",
        );
      }

      const text = parts
        .map((part) => (typeof part?.text === "string" ? part.text : ""))
        .join("");

      if (text.trim().length === 0) {
        throw new LlmProviderError(
          "provider_error",
          "LLM provider returned an empty response",
        );
      }

      if (text.includes("\u0000")) {
        throw new LlmProviderError(
          "provider_error",
          "LLM provider returned invalid null character",
        );
      }

      return text;
    } catch (err) {
      if (err instanceof LlmProviderError) {
        throw err;
      }
      if (
        timedOut ||
        controller.signal.aborted ||
        (err instanceof Error && err.name === "AbortError")
      ) {
        throw new LlmProviderError("timeout", "LLM request timed out", {
          cause: err,
        });
      }
      throw new LlmProviderError("provider_error", "LLM network failure", {
        cause: err,
      });
    } finally {
      clearTimeout(timeoutHandle);
      if (callerSignal) {
        callerSignal.removeEventListener("abort", onCallerAbort);
      }
    }
  };
}
