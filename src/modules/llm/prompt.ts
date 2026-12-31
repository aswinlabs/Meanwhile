import { readFileSync } from "node:fs";

const TEMPLATE_URL = new URL("../../prompts/system.md", import.meta.url);
const UNFILLED_PLACEHOLDER_PATTERN = /\{\{[^}]+\}\}/g;

const systemPromptTemplate = readFileSync(TEMPLATE_URL, "utf8");

export function fillPromptTemplate(
  template: string,
  values: Record<string, string>,
): string {
  const filled = template.replace(/\{\{([^}]+)\}\}/g, (_match, rawKey) => {
    const key = String(rawKey).trim();
    if (Object.hasOwn(values, key)) {
      return values[key];
    }
    return _match;
  });

  const unfilled = filled.match(UNFILLED_PLACEHOLDER_PATTERN);
  if (unfilled) {
    throw new Error(`Unfilled prompt placeholders: ${unfilled.join(", ")}`);
  }

  return filled;
}

export function renderSystemPrompt(input: {
  now: Date;
  writtenAt: Date;
}): string {
  return fillPromptTemplate(systemPromptTemplate, {
    now: input.now.toISOString(),
    writtenAt: input.writtenAt.toISOString(),
  });
}
