import { z } from "zod";

const text = (max = 2000) => z.string().trim().min(1).max(max);
const evidenceReferences = z.array(text(1000)).max(500);
/** Code Review quotations are never trimmed or normalized: grounding must see exactly what the model produced. */
const exactQuote = (max: number) => z.string().min(1).max(max);

export const BenchmarkEvidenceSchema = z.object({
  samples: z.array(z.object({
    metric: z.string().trim().min(1).max(200),
    value: z.number().finite().nonnegative(),
    unit: z.string().trim().min(1).max(50),
  }).strict()).max(500),
  source: text(1000),
}).strict();
export type BenchmarkEvidence = z.infer<typeof BenchmarkEvidenceSchema>;

export const PerformanceResilienceInputSchema = z.object({
  scannedFiles: z.array(text(1000)).min(1).max(500),
  benchmarkEvidence: BenchmarkEvidenceSchema.optional(),
  context: text(10000).optional(),
}).strict();

export const PerformanceFindingSchema = z.object({
  findingId: text(200),
  kind: z.enum(["performance", "resilience"]),
  severity: z.enum(["Critical", "High", "Medium", "Low", "Informational"]),
  affectedFile: text(1000),
  evidenceSnippet: text(2000).nullable(),
  lineNumber: z.number().int().positive().nullable(),
  explanation: text(3000),
  measured: z.boolean(),
  remediation: text(3000),
}).strict();

export const PerformanceResilienceOutputSchema = z.object({
  analysisId: text(200),
  scannedFiles: z.array(text(1000)).max(500),
  impactedModules: z.array(text(1000)).max(500),
  performanceFindings: z.array(PerformanceFindingSchema).max(500),
  resilienceFindings: z.array(PerformanceFindingSchema).max(500),
  benchmarkEvidence: BenchmarkEvidenceSchema.nullable(),
  suspectedBottlenecks: z.array(text(2000)).max(200),
  recommendedTests: z.array(text(2000)).max(200),
  severity: z.enum(["Critical", "High", "Medium", "Low", "Informational"]),
  confidence: z.number().min(0).max(1),
  evidenceReferences,
}).strict();

export const CodeReviewEvidenceSourceSchema = z.enum([
  "git_diff",
  "requirement",
  "repository_file",
  "test_result",
]);
export type CodeReviewEvidenceSource = z.infer<typeof CodeReviewEvidenceSourceSchema>;

export const CodeReviewInputSchema = z.object({
  commitOrDiffReference: text(1000),
  diff: text(100000).optional(),
  requirements: z.array(text(3000)).max(100).optional(),
  verifiedTestResults: z.array(text(3000)).max(200).optional(),
  context: text(10000).optional(),
}).strict();

export const CodeReviewFindingSchema = z.object({
  findingId: text(200),
  kind: z.enum(["verified_finding", "suggestion"]),
  confirmationStatus: z.enum(["confirmed", "suggestion"]),
  severity: z.enum(["Critical", "High", "Medium", "Low", "Informational"]),
  category: z.enum(["correctness", "security", "performance", "tests", "other"]),
  affectedFile: text(1000),
  lineNumber: z.number().int().positive().nullable(),
  evidenceSource: CodeReviewEvidenceSourceSchema,
  /**
   * Which side of the diff a git_diff snippet and line number refer to. "new" (the default when omitted)
   * is the current post-change code; "old" is code the diff removed, which is NOT present now.
   * Ignored for other evidence sources.
   */
  diffSide: z.enum(["new", "old"]).optional(),
  evidenceSnippet: exactQuote(1000),
  explanation: text(3000),
  remediation: text(3000),
}).strict();

export const DebateRoundSchema = z.object({
  roundId: text(200),
  developerPosition: text(5000),
  qaChallenge: text(5000).nullable(),
  securityChallenge: text(5000).nullable(),
  evidencePresented: z.array(text(3000)).max(100),
  developerResponse: text(5000).nullable(),
  reviewerConclusion: text(5000),
}).strict();

export const CodeReviewOutputSchema = z.object({
  reviewId: text(200),
  commitOrDiffReference: text(1000),
  changedFiles: z.array(text(1000)).max(500),
  findings: z.array(CodeReviewFindingSchema).max(500),
  debateRounds: z.array(DebateRoundSchema).max(100),
  evidenceReferences: z.array(exactQuote(1000)).max(500),
  unresolvedDisagreements: z.array(text(3000)).max(100),
  verdict: z.enum(["APPROVE", "REQUEST_CHANGES", "NEEDS_HUMAN_REVIEW"]),
  confidence: z.number().min(0).max(1),
}).strict();

export const CicdReleaseInputSchema = z.object({
  repository: text(1000),
  branch: text(500),
  commitSha: text(200),
  sonarAnalysisId: text(200).nullable().optional(),
  qualityGateStatus: z.enum(["OK", "ERROR", "NONE"]).nullable().optional(),
  context: text(10000).optional(),
}).strict();

export const CicdReleaseOutputSchema = z.object({
  releaseAssessmentId: text(200),
  repository: text(1000),
  branch: text(500),
  commitSha: text(200),
  buildResult: z.enum(["passed", "failed", "not_run"]),
  testResult: z.enum(["passed", "failed", "not_run"]),
  coverageEvidence: z.unknown(),
  sonarAnalysisId: text(200).nullable(),
  qualityGateStatus: z.enum(["OK", "ERROR", "NONE"]),
  securityFindings: z.array(text(3000)).max(200),
  releaseBlockers: z.array(text(3000)).max(200),
  recommendations: z.array(text(3000)).max(200),
  evidenceReferences,
  readinessVerdict: z.enum(["READY", "BLOCKED", "NEEDS_HUMAN_APPROVAL"]),
}).strict();

export const RecoveryDocumentationInputSchema = z.object({
  workflowRunId: text(200),
  executionReferences: z.array(text(200)).max(500).optional(),
  context: text(10000).optional(),
}).strict();

export const RecoveryDocumentationOutputSchema = z.object({
  recoveryAssessmentId: text(200),
  workflowRunId: text(200),
  executionReferences: z.array(text(200)).max(500),
  completedSteps: z.array(text(200)).max(500),
  failedSteps: z.array(text(200)).max(500),
  interruptedSteps: z.array(text(200)).max(500),
  recoveryCandidates: z.array(text(200)).max(500),
  reconciliationResults: z.array(text(3000)).max(500),
  timeline: z.array(z.object({
    timestamp: text(100),
    event: text(500),
  }).strict()).max(1000),
  documentationReferences: z.array(text(1000)).max(500),
  unresolvedIssues: z.array(text(3000)).max(500),
  evidenceReferences,
}).strict();

export const EngineeringManagerInputSchema = z.object({
  workflowRunId: text(200),
  agentResults: z.array(z.object({
    agentId: text(200),
    executionId: text(200).nullable(),
    status: z.enum(["completed", "pending", "failed", "not_attempted"]),
    evidenceReferences: z.array(text(1000)).max(500),
  }).strict()).max(100),
  context: text(10000).optional(),
}).strict();

export const EngineeringManagerOutputSchema = z.object({
  reportId: text(200),
  workflowRunId: text(200),
  overallStatus: z.enum(["completed", "blocked", "needs_human_approval", "in_progress"]),
  completedAgents: z.array(text(200)).max(100),
  pendingAgents: z.array(text(200)).max(100),
  failedAgents: z.array(text(200)).max(100),
  engineeringSummary: text(10000),
  criticalRisks: z.array(text(3000)).max(200),
  highPriorityActions: z.array(text(3000)).max(200),
  qualityGateStatus: z.enum(["OK", "ERROR", "NONE", "UNKNOWN"]),
  testEvidence: z.array(text(1000)).max(500),
  securitySummary: text(5000),
  performanceSummary: text(5000),
  releaseReadiness: z.enum(["READY", "BLOCKED", "NEEDS_HUMAN_APPROVAL", "UNKNOWN"]),
  humanDecisionsRequired: z.array(text(3000)).max(200),
  timeline: z.array(z.object({ timestamp: text(100), event: text(500) }).strict()).max(1000),
  evidenceReferences,
}).strict();

export type PerformanceResilienceInput = z.infer<typeof PerformanceResilienceInputSchema>;
export type PerformanceResilienceOutput = z.infer<typeof PerformanceResilienceOutputSchema>;
export type CodeReviewInput = z.infer<typeof CodeReviewInputSchema>;
export type CodeReviewOutput = z.infer<typeof CodeReviewOutputSchema>;
export type CicdReleaseInput = z.infer<typeof CicdReleaseInputSchema>;
export type CicdReleaseOutput = z.infer<typeof CicdReleaseOutputSchema>;
export type RecoveryDocumentationInput = z.infer<typeof RecoveryDocumentationInputSchema>;
export type RecoveryDocumentationOutput = z.infer<typeof RecoveryDocumentationOutputSchema>;
export type EngineeringManagerInput = z.infer<typeof EngineeringManagerInputSchema>;
export type EngineeringManagerOutput = z.infer<typeof EngineeringManagerOutputSchema>;
