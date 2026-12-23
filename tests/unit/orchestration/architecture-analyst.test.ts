import { describe, expect, it } from "vitest";
import { parseArchitectureAnalystModelContribution } from "../../../src/orchestration/contracts/architecture-analyst";

function validContributionJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    requirementId: "req-1",
    regressionRisks: [{ moduleId: "src/billing.ts", reason: "Core billing logic change.", severity: "high" }],
    recommendedValidationSteps: ["Run the billing unit test suite."],
    narrativeSummary: "Billing module is directly impacted.",
    confidence: 0.75,
    evidenceReferences: ["billing"],
    ...overrides,
  });
}

describe("parseArchitectureAnalystModelContribution", () => {
  it("accepts a valid contribution", () => {
    expect(parseArchitectureAnalystModelContribution(validContributionJson()).ok).toBe(true);
  });

  it("rejects malformed (non-JSON) text", () => {
    const result = parseArchitectureAnalystModelContribution("not json");
    expect(result).toMatchObject({ ok: false, reason: "malformed_json" });
  });

  it("accepts a single markdown-fenced JSON object", () => {
    const result = parseArchitectureAnalystModelContribution("```json\n" + validContributionJson() + "\n```");
    expect(result.ok).toBe(true);
  });

  it("rejects schema-invalid JSON after extracting a valid fence", () => {
    const result = parseArchitectureAnalystModelContribution(
      "```json\n" + validContributionJson({ confidence: 2 }) + "\n```",
    );
    expect(result).toMatchObject({ ok: false, reason: "schema_invalid" });
  });

  it("rejects an invalid severity value", () => {
    const result = parseArchitectureAnalystModelContribution(
      validContributionJson({ regressionRisks: [{ moduleId: "src/billing.ts", reason: "x", severity: "catastrophic" }] }),
    );
    expect(result).toMatchObject({ ok: false, reason: "schema_invalid" });
  });

  it("rejects a confidence value outside [0,1]", () => {
    const result = parseArchitectureAnalystModelContribution(validContributionJson({ confidence: 2 }));
    expect(result).toMatchObject({ ok: false, reason: "schema_invalid" });
  });

  it("rejects an unknown top-level field (.strict())", () => {
    const malformed = JSON.parse(validContributionJson()) as Record<string, unknown>;
    malformed.discoveredModules = []; // the model must never supply this — it's deterministic, not model-produced
    const result = parseArchitectureAnalystModelContribution(JSON.stringify(malformed));
    expect(result).toMatchObject({ ok: false, reason: "schema_invalid" });
  });

  it("accepts an empty regressionRisks array (no risk identified is a valid answer)", () => {
    const result = parseArchitectureAnalystModelContribution(validContributionJson({ regressionRisks: [] }));
    expect(result.ok).toBe(true);
  });
});
