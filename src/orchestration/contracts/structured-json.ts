/**
 * Extracts exactly one JSON object from a model response. The only
 * normalization accepted is a single Markdown code fence around the
 * complete response; surrounding prose is never stripped or repaired.
 */
export type StructuredJsonExtraction =
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly detail: string };

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function extractStructuredJsonObject(rawText: string): StructuredJsonExtraction {
  const trimmed = rawText.trim();
  const fence = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*$/i.exec(trimmed);
  const jsonText = fence ? fence[1] : trimmed;

  let value: unknown;
  try {
    value = JSON.parse(jsonText);
  } catch (error) {
    return {
      ok: false,
      detail: `Model reply was not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  if (!isJsonObject(value)) {
    return { ok: false, detail: "Model reply must contain a JSON object" };
  }

  return { ok: true, value };
}
