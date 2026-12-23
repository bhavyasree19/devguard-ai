import { describe, expect, it } from "vitest";
import { parseProductAnalystAnalysis, verifyEvidenceGrounding, type ProductAnalystAnalysis } from "../../../src/orchestration/contracts/product-analyst";

function validAnalysisJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    requirementId: "req-1",
    summary: "Users need to reset their password via email.",
    functionalRequirements: ["Send a reset email with a one-time link."],
    nonFunctionalRequirements: ["The reset link must expire within 1 hour."],
    acceptanceCriteria: ["Given a valid email, a reset link is sent within 60 seconds."],
    ambiguities: ["It is unclear what happens if the email does not exist."],
    assumptions: ["Users have access to their registered email inbox."],
    priority: "P1",
    severity: "high",
    dependencies: ["Email delivery service"],
    risks: [{ category: "security", description: "Reset tokens must be single-use and time-limited." }],
    confidence: 0.8,
    evidenceReferences: ["reset their password via email"],
    ...overrides,
  });
}

const REQUIREMENT_TEXT = "Users need to reset their password via email. The link must expire quickly.";

describe("parseProductAnalystAnalysis", () => {
  it("accepts a valid, complete analysis", () => {
    const result = parseProductAnalystAnalysis(validAnalysisJson());
    expect(result.ok).toBe(true);
  });

  it("rejects malformed (non-JSON) text", () => {
    const result = parseProductAnalystAnalysis("not json at all");
    expect(result).toMatchObject({ ok: false, reason: "malformed_json" });
  });

  it("accepts a single markdown-fenced JSON object", () => {
    const result = parseProductAnalystAnalysis("```json\n" + validAnalysisJson() + "\n```");
    expect(result.ok).toBe(true);
  });

  it("rejects schema-invalid JSON after extracting a valid fence", () => {
    const result = parseProductAnalystAnalysis(
      "```json\n" + validAnalysisJson({ priority: "URGENT" }) + "\n```",
    );
    expect(result).toMatchObject({ ok: false, reason: "schema_invalid" });
  });

  it("rejects an invalid priority value", () => {
    const result = parseProductAnalystAnalysis(validAnalysisJson({ priority: "URGENT" }));
    expect(result).toMatchObject({ ok: false, reason: "schema_invalid" });
  });

  it("rejects an invalid severity value", () => {
    const result = parseProductAnalystAnalysis(validAnalysisJson({ severity: "catastrophic" }));
    expect(result).toMatchObject({ ok: false, reason: "schema_invalid" });
  });

  it("rejects a confidence value outside [0,1]", () => {
    const result = parseProductAnalystAnalysis(validAnalysisJson({ confidence: 1.5 }));
    expect(result).toMatchObject({ ok: false, reason: "schema_invalid" });
  });

  it("rejects an invalid risk category", () => {
    const result = parseProductAnalystAnalysis(validAnalysisJson({ risks: [{ category: "financial", description: "x" }] }));
    expect(result).toMatchObject({ ok: false, reason: "schema_invalid" });
  });

  it("rejects an unknown top-level field (.strict())", () => {
    const malformed = JSON.parse(validAnalysisJson()) as Record<string, unknown>;
    malformed.extraField = "not allowed";
    const result = parseProductAnalystAnalysis(JSON.stringify(malformed));
    expect(result).toMatchObject({ ok: false, reason: "schema_invalid" });
  });

  it("accepts empty arrays for missing requirements/ambiguities — marking unknowns is valid, not an error", () => {
    const result = parseProductAnalystAnalysis(validAnalysisJson({ functionalRequirements: [], ambiguities: [] }));
    expect(result.ok).toBe(true);
  });
});

describe("verifyEvidenceGrounding", () => {
  function analysisWith(evidenceReferences: string[]): ProductAnalystAnalysis {
    const result = parseProductAnalystAnalysis(validAnalysisJson({ evidenceReferences }));
    if (!result.ok) throw new Error("test setup failure: expected a valid analysis");
    return result.analysis;
  }

  it("accepts evidence that appears verbatim in the original text", () => {
    const analysis = analysisWith(["reset their password via email"]);
    expect(verifyEvidenceGrounding(analysis, REQUIREMENT_TEXT)).toEqual({ ok: true });
  });

  it("rejects evidence that does not appear verbatim — a paraphrase is not grounding", () => {
    const analysis = analysisWith(["users must be able to recover their account somehow"]);
    const result = verifyEvidenceGrounding(analysis, REQUIREMENT_TEXT);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.invalidReferences).toEqual(["users must be able to recover their account somehow"]);
  });

  it("rejects evidence that is entirely fabricated and unrelated to the source text", () => {
    const analysis = analysisWith(["the system must support biometric login"]);
    const result = verifyEvidenceGrounding(analysis, REQUIREMENT_TEXT);
    expect(result.ok).toBe(false);
  });

  it("accepts an analysis with no evidence references at all", () => {
    const analysis = analysisWith([]);
    expect(verifyEvidenceGrounding(analysis, REQUIREMENT_TEXT)).toEqual({ ok: true });
  });
});
