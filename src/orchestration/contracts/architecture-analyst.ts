import { z } from "zod";
import { FileNodeSchema, DependencyEdgeSchema, UnresolvedImportSchema } from "../../tools/repository-graph/repository-graph";
import { extractStructuredJsonObject } from "./structured-json";

/**
 * Strict output contract for the Architecture & Impact Analyst agent.
 * Every structural field here (repository metadata, discoveredModules,
 * dependencyEdges, unresolvedImports, circularDependencies, coverage) is
 * populated entirely from the deterministic Codebase Digital Twin and a
 * real coverage report — never from the model. The model only ever
 * contributes `regressionRisks`, `recommendedValidationSteps`,
 * `narrativeSummary`, `confidence` and `evidenceReferences`, and even
 * those are cross-validated against the deterministic facts before this
 * backend ever reports success (see architecture-analyst-backend.ts).
 */

export const RepositoryMetadataSchema = z
  .object({
    root: z.literal("."),
    scannedAt: z.string().datetime({ offset: true }),
    fileCount: z.number().int().nonnegative(),
    moduleCount: z.number().int().nonnegative(),
    testCount: z.number().int().nonnegative(),
  })
  .strict();
export type RepositoryMetadata = z.infer<typeof RepositoryMetadataSchema>;

export const TestModuleMappingSchema = z
  .object({
    testId: z.string().trim().min(1),
    moduleIds: z.array(z.string().trim().min(1)),
  })
  .strict();
export type TestModuleMapping = z.infer<typeof TestModuleMappingSchema>;

export const ModuleCoverageSchema = z
  .object({
    moduleId: z.string().trim().min(1),
    linesFound: z.number().int().nonnegative(),
    linesHit: z.number().int().nonnegative(),
    coveragePercent: z.number().min(0).max(100),
  })
  .strict();
export type ModuleCoverage = z.infer<typeof ModuleCoverageSchema>;

export const CoverageEvidenceSchema = z
  .object({
    available: z.boolean(),
    modules: z.array(ModuleCoverageSchema),
    detail: z.string().trim().min(1),
  })
  .strict();
export type CoverageEvidence = z.infer<typeof CoverageEvidenceSchema>;

export const RegressionRiskSeveritySchema = z.enum(["critical", "high", "medium", "low"]);
export type RegressionRiskSeverity = z.infer<typeof RegressionRiskSeveritySchema>;

export const RegressionRiskSchema = z
  .object({
    moduleId: z.string().min(1),
    reason: z.string().trim().min(1).max(2000),
    severity: RegressionRiskSeveritySchema,
  })
  .strict();
export type RegressionRisk = z.infer<typeof RegressionRiskSchema>;

const MAX_LIST_ITEMS = 100;
const MAX_ITEM_LENGTH = 1000;
const listOf = (max = MAX_LIST_ITEMS) => z.array(z.string().trim().min(1).max(MAX_ITEM_LENGTH)).max(max);

export const ArchitectureImpactAnalysisSchema = z
  .object({
    requirementId: z.string().trim().min(1).max(200),
    repository: RepositoryMetadataSchema,
    discoveredModules: z.array(FileNodeSchema),
    dependencyEdges: z.array(DependencyEdgeSchema),
    unresolvedImports: z.array(UnresolvedImportSchema),
    circularDependencies: z.array(z.array(z.string().trim().min(1)).min(2)),
    impactedFiles: listOf(),
    impactedModules: listOf(),
    relatedTests: z.array(TestModuleMappingSchema),
    untestedModules: listOf(),
    coverage: CoverageEvidenceSchema,
    regressionRisks: z.array(RegressionRiskSchema).max(MAX_LIST_ITEMS),
    recommendedValidationSteps: listOf(),
    narrativeSummary: z.string().trim().min(1).max(4000),
    confidence: z.number().min(0).max(1),
    evidenceReferences: listOf(),
  })
  .strict();
export type ArchitectureImpactAnalysis = z.infer<typeof ArchitectureImpactAnalysisSchema>;

/** The subset the model is actually asked to produce; everything else comes from the deterministic twin. */
export const ArchitectureAnalystModelContributionSchema = z
  .object({
    requirementId: z.string().trim().min(1).max(200),
    regressionRisks: z.array(RegressionRiskSchema).max(MAX_LIST_ITEMS),
    recommendedValidationSteps: listOf(),
    narrativeSummary: z.string().trim().min(1).max(4000),
    confidence: z.number().min(0).max(1),
    evidenceReferences: listOf(),
  })
  .strict();
export type ArchitectureAnalystModelContribution = z.infer<typeof ArchitectureAnalystModelContributionSchema>;

export interface ParseModelContributionFailure {
  readonly ok: false;
  readonly reason: "malformed_json" | "schema_invalid";
  readonly detail: string;
}
export interface ParseModelContributionSuccess {
  readonly ok: true;
  readonly contribution: ArchitectureAnalystModelContribution;
}
export type ParseModelContributionResult = ParseModelContributionSuccess | ParseModelContributionFailure;

export function parseArchitectureAnalystModelContribution(rawText: string): ParseModelContributionResult {
  const extracted = extractStructuredJsonObject(rawText);
  if (!extracted.ok) {
    return { ok: false, reason: "malformed_json", detail: extracted.detail };
  }
  const result = ArchitectureAnalystModelContributionSchema.safeParse(extracted.value);
  if (!result.success) {
    return { ok: false, reason: "schema_invalid", detail: result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ") };
  }
  return { ok: true, contribution: result.data };
}
