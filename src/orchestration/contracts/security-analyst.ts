import { z } from "zod";

export const SecurityAnalystInputSchema = z.object({
  scannedFilePaths: z.array(z.string().trim().min(1).max(1000)).min(1).max(500),
  dependencyAuditJson: z.string().trim().min(1).max(2_000_000).optional(),
  context: z.string().trim().min(1).max(10000).optional(),
}).strict();
export type SecurityAnalystInput = z.infer<typeof SecurityAnalystInputSchema>;

/**
 * Strict output contract for the Security & Red-Team agent. Every finding
 * must trace back to a real, verbatim snippet from a real scanned file
 * (cross-checked by security-analyst-backend.ts, never trusted from the
 * model as-is). `confirmationStatus` is always assigned by the backend,
 * never accepted verbatim from the model: "confirmed" means DEVGUARD's
 * own deterministic pattern scan (static-analyzer.ts) found this exact
 * file/line; "suspected" means the model proposed it beyond that set.
 */

export const SecuritySeveritySchema = z.enum(["Critical", "High", "Medium", "Low", "Informational"]);
export type SecuritySeverity = z.infer<typeof SecuritySeveritySchema>;

export const SecurityCategorySchema = z.enum([
  "Authentication", "Authorization", "Injection", "Secrets", "InputValidation",
  "DataExposure", "Configuration", "Dependencies", "Other",
]);
export type SecurityCategory = z.infer<typeof SecurityCategorySchema>;

export const ConfirmationStatusSchema = z.enum(["confirmed", "suspected"]);
export type ConfirmationStatus = z.infer<typeof ConfirmationStatusSchema>;

const listOf = (max: number) => z.array(z.string().trim().min(1).max(1000)).max(max);

export const SecurityFindingSchema = z
  .object({
    findingId: z.string().trim().min(1).max(200),
    severity: SecuritySeveritySchema,
    category: SecurityCategorySchema,
    affectedFile: z.string().trim().min(1).max(1000),
    evidenceSnippet: z.string().trim().min(1).max(2000),
    lineNumber: z.number().int().positive().nullable(),
    explanation: z.string().trim().min(1).max(2000),
    attackPreconditions: listOf(20),
    potentialImpact: z.string().trim().min(1).max(2000),
    remediation: z.string().trim().min(1).max(2000),
    confirmationStatus: ConfirmationStatusSchema,
    confidence: z.number().min(0).max(1),
  })
  .strict();
export type SecurityFinding = z.infer<typeof SecurityFindingSchema>;

export const SecurityAnalysisSchema = z
  .object({
    analysisId: z.string().trim().min(1).max(200),
    scannedFiles: listOf(500),
    findings: z.array(SecurityFindingSchema).max(500),
    dependencyEvidenceAvailable: z.boolean(),
    dependencyEvidenceDetail: z.string().trim().min(1).max(2000),
    confidence: z.number().min(0).max(1),
    evidenceReferences: listOf(100),
  })
  .strict();
export type SecurityAnalysis = z.infer<typeof SecurityAnalysisSchema>;

/** A single finding as the model is asked to produce it — severity/category/text/evidence only; confirmationStatus is reassigned by the backend regardless of what's here. */
export const SecurityFindingContributionSchema = z
  .object({
    findingId: z.string().trim().min(1).max(200),
    severity: SecuritySeveritySchema,
    category: SecurityCategorySchema,
    affectedFile: z.string().trim().min(1).max(1000),
    evidenceSnippet: z.string().trim().min(1).max(2000),
    lineNumber: z.number().int().positive().nullable(),
    explanation: z.string().trim().min(1).max(2000),
    attackPreconditions: listOf(20),
    potentialImpact: z.string().trim().min(1).max(2000),
    remediation: z.string().trim().min(1).max(2000),
    confidence: z.number().min(0).max(1),
  })
  .strict();
export type SecurityFindingContribution = z.infer<typeof SecurityFindingContributionSchema>;

export const SecurityModelContributionSchema = z
  .object({
    analysisId: z.string().trim().min(1).max(200),
    findings: z.array(SecurityFindingContributionSchema).max(500),
    evidenceReferences: listOf(100),
    confidence: z.number().min(0).max(1),
  })
  .strict();
export type SecurityModelContribution = z.infer<typeof SecurityModelContributionSchema>;

export interface ParseSecurityContributionFailure {
  readonly ok: false;
  readonly reason: "malformed_json" | "schema_invalid";
  readonly detail: string;
}
export interface ParseSecurityContributionSuccess {
  readonly ok: true;
  readonly contribution: SecurityModelContribution;
}
export type ParseSecurityContributionResult = ParseSecurityContributionSuccess | ParseSecurityContributionFailure;

export function parseSecurityModelContribution(rawText: string): ParseSecurityContributionResult {
  let candidate: unknown;
  try {
    candidate = JSON.parse(rawText);
  } catch (error) {
    return { ok: false, reason: "malformed_json", detail: `Model reply was not valid JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
  const result = SecurityModelContributionSchema.safeParse(candidate);
  if (!result.success) {
    return { ok: false, reason: "schema_invalid", detail: result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ") };
  }
  return { ok: true, contribution: result.data };
}
