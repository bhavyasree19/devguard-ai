import { describe, expect, it } from "vitest";
import { extractStructuredJsonObject } from "../../../src/orchestration/contracts/structured-json";

describe("extractStructuredJsonObject", () => {
  it("accepts a plain JSON object", () => {
    expect(extractStructuredJsonObject('{"answer":42}')).toEqual({
      ok: true,
      value: { answer: 42 },
    });
  });

  it("accepts one JSON-labeled Markdown fence", () => {
    expect(extractStructuredJsonObject('```json\n{"answer":42}\n```')).toEqual({
      ok: true,
      value: { answer: 42 },
    });
  });

  it("accepts one unlabeled Markdown fence", () => {
    expect(extractStructuredJsonObject('``` \n{"answer":42}\n```')).toEqual({
      ok: true,
      value: { answer: 42 },
    });
  });

  it.each([
    ["invalid JSON", '{"answer":'],
    ["leading explanatory prose", 'Here is the result:\n{"answer":42}'],
    ["trailing explanatory prose", '{"answer":42}\nThat is the result.'],
    ["multiple JSON objects", '{"answer":42}\n{"answer":43}'],
    ["multiple Markdown fences", '```json\n{"answer":42}\n```\n```json\n{"answer":43}\n```'],
    ["an array", '[{"answer":42}]'],
    ["a string primitive", '"answer"'],
    ["a number primitive", "42"],
    ["null", "null"],
  ])("rejects %s", (_description, input) => {
    expect(extractStructuredJsonObject(input).ok).toBe(false);
  });
});
