import { z } from "zod";
import { CoverageEvidenceSchema, TestModuleMappingSchema } from "./architecture-analyst";
import { PriorityLevelSchema } from "./product-analyst";

export const QaTestIntelligenceInputSchema = z.object({
  requirementReferences: z.array(z.string().trim().min(1).max(1000)).min(1).max(50),
  changedFiles: z.array(z.string().trim().min(1).max(1000)).min(1).max(200),
  context: z.string().trim().min(1).max(10000).optional(),
}).strict();
export type QaTestIntelligenceInput = z.infer<typeof QaTestIntelligenceInputSchema>;

/**
 * Strict output contract for the QA & Test Intelligence agent. Structural
 * facts (affectedModules, existingTestReferences, coverageEvidence,
 * executionResults) are always populated from the deterministic Codebase
 * Digital Twin and the real, controlled QaTestRunner — never from the
 * model. The model's only contribution is proposedTestCases,
 * recommendedTestsToRun (cross-validated against real existing tests),
 * uncoveredRisks, regressionRisk, recommendations and evidenceReferences.
 */

export const TestCaseCategorySchema = z.enum(["positive", "negative", "boundary", "edge_case"]);
export type TestCaseCategory = z.infer<typeof TestCaseCategorySchema>;

const listOf = (max: number) => z.array(z.string().trim().min(1).max(1000)).max(max);

export const ProposedTestCaseSchema = z
  .object({
    testCaseId: z.string().trim().min(1).max(200),
    title: z.string().trim().min(1).max(500),
    preconditions: listOf(20),
    steps: listOf(50),
    expectedResult: z.string().trim().min(1).max(1000),
    priority: PriorityLevelSchema,
    category: TestCaseCategorySchema,
  })
  .strict();
export type ProposedTestCase = z.infer<typeof ProposedTestCaseSchema>;

export const TestExecutionStatusSchema = z.enum(["passed", "failed", "skipped", "not_run"]);
export type TestExecutionStatus = z.infer<typeof TestExecutionStatusSchema>;

export const TestCaseExecutionResultSchema = z
  .object({
    testId: z.string().trim().min(1),
    status: TestExecutionStatusSchema,
    fullName: z.string().trim().min(1).nullable(),
    durationMs: z.number().nonnegative().nullable(),
    failureMessage: z.string().trim().min(1).max(2000).nullable(),
  })
  .strict();
export type TestCaseExecutionResult = z.infer<typeof TestCaseExecutionResultSchema>;

export const TestFileExecutionResultSchema = z
  .object({
    testId: z.string().trim().min(1),
    status: TestExecutionStatusSchema,
    note: z.string().trim().min(1).max(2000).nullable(),
    cases: z.array(TestCaseExecutionResultSchema),
  })
  .strict();
export type TestFileExecutionResult = z.infer<typeof TestFileExecutionResultSchema>;

export const RegressionRiskLevelSchema = z.enum(["critical", "high", "medium", "low"]);
export type RegressionRiskLevel = z.infer<typeof RegressionRiskLevelSchema>;

export const RegressionRiskSchema = z
  .object({ level: RegressionRiskLevelSchema, reason: z.string().trim().min(1).max(2000) })
  .strict();
export type RegressionRisk = z.infer<typeof RegressionRiskSchema>;

export const QaAnalysisSchema = z
  .object({
    analysisId: z.string().trim().min(1).max(200),
    requirementReferences: listOf(50),
    changedFiles: listOf(200),
    affectedModules: listOf(200),
    existingTestReferences: z.array(TestModuleMappingSchema),
    proposedTestCases: z.array(ProposedTestCaseSchema).max(100),
    coverageEvidence: CoverageEvidenceSchema,
    executionResults: z.array(TestFileExecutionResultSchema).max(200),
    uncoveredRisks: listOf(50),
    regressionRisk: RegressionRiskSchema,
    recommendations: listOf(50),
    evidenceReferences: listOf(100),
    confidence: z.number().min(0).max(1),
  })
  .strict();
export type QaAnalysis = z.infer<typeof QaAnalysisSchema>;

/** The subset the model is actually asked to produce; everything else is deterministic. */
export const QaModelContributionSchema = z
  .object({
    analysisId: z.string().trim().min(1).max(200),
    proposedTestCases: z.array(ProposedTestCaseSchema).max(100),
    recommendedTestsToRun: listOf(100),
    uncoveredRisks: listOf(50),
    regressionRisk: RegressionRiskSchema,
    recommendations: listOf(50),
    evidenceReferences: listOf(100),
    confidence: z.number().min(0).max(1),
  })
  .strict();
export type QaModelContribution = z.infer<typeof QaModelContributionSchema>;

export interface ParseQaContributionFailure {
  readonly ok: false;
  readonly reason: "malformed_json" | "schema_invalid";
  readonly detail: string;
}
export interface ParseQaContributionSuccess {
  readonly ok: true;
  readonly contribution: QaModelContribution;
}
export type ParseQaContributionResult = ParseQaContributionSuccess | ParseQaContributionFailure;

export function parseQaModelContribution(rawText: string): ParseQaContributionResult {
  let candidate: unknown;
  try {
    candidate = JSON.parse(rawText);
  } catch (error) {
    return { ok: false, reason: "malformed_json", detail: `Model reply was not valid JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
  const result = QaModelContributionSchema.safeParse(candidate);
  if (!result.success) {
    return { ok: false, reason: "schema_invalid", detail: result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ") };
  }
  return { ok: true, contribution: result.data };
}
