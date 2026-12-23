import { describe, expect, it } from "vitest";
import {
  QaTestIntelligenceInputSchema,
  QaAnalysisSchema,
  parseQaModelContribution,
} from "../../../src/orchestration/contracts/qa-test-intelligence";
import {
  SecurityAnalystInputSchema,
  SecurityAnalysisSchema,
  parseSecurityModelContribution,
} from "../../../src/orchestration/contracts/security-analyst";

describe("Stage 4.9 strict specialist-agent contracts", () => {
  it("rejects QA input without requirements or changed files", () => {
    expect(QaTestIntelligenceInputSchema.safeParse({
      requirementReferences: [],
      changedFiles: [],
    }).success).toBe(false);
  });

  it("accepts and rejects strict QA output", () => {
    const valid = {
      analysisId: "qa-1",
      requirementReferences: ["REQ-1"],
      changedFiles: ["src/a.ts"],
      affectedModules: ["src/a.ts"],
      existingTestReferences: [],
      proposedTestCases: [],
      coverageEvidence: { available: false, modules: [], detail: "not available" },
      executionResults: [],
      uncoveredRisks: [],
      regressionRisk: { level: "low", reason: "No significant risk observed" },
      recommendations: [],
      evidenceReferences: ["REQ-1"],
      confidence: 0.8,
    };
    expect(QaAnalysisSchema.safeParse(valid).success).toBe(true);
    expect(QaAnalysisSchema.safeParse({ ...valid, unexpected: true }).success).toBe(false);
  });

  it("rejects security input without scanned files", () => {
    expect(SecurityAnalystInputSchema.safeParse({ scannedFilePaths: [] }).success).toBe(false);
  });

  it("rejects Markdown-fenced model JSON at the contribution parser boundary", () => {
    expect(parseQaModelContribution("```json\n{}\n```").ok).toBe(false);
    expect(parseSecurityModelContribution("```json\n{}\n```").ok).toBe(false);
  });

  it("accepts and rejects strict security output", () => {
    const valid = {
      analysisId: "security-1",
      scannedFiles: ["src/a.ts"],
      findings: [],
      dependencyEvidenceAvailable: false,
      dependencyEvidenceDetail: "No dependency evidence supplied.",
      confidence: 0.8,
      evidenceReferences: ["src/a.ts"],
    };
    expect(SecurityAnalysisSchema.safeParse(valid).success).toBe(true);
    expect(SecurityAnalysisSchema.safeParse({ ...valid, unexpected: true }).success).toBe(false);
  });
});
