import { z } from "zod";

/**
 * Strict evidence contract for one SonarQube Cloud analysis attempt.
 * Deliberately distinguishes DEVGUARD's own "we don't actually know"
 * wrapper statuses (NOT_RUN / FAILED / UNKNOWN) from SonarQube's real,
 * reported quality-gate statuses (OK / ERROR / NONE) — the two must never
 * be conflated. A passing gate is only ever "OK", and only ever set from a
 * real, successfully parsed project_status API response.
 */

export const ScannerEvidenceStatusSchema = z.enum([
  "NOT_RUN",
  "SUCCEEDED",
  "FAILED",
  "TIMEOUT",
  "NETWORK_FAILURE",
]);
export type ScannerEvidenceStatus = z.infer<typeof ScannerEvidenceStatusSchema>;

/**
 * NOT_RUN: the scanner never produced an analysis to check a gate for.
 * FAILED: a quality-gate retrieval attempt was made but failed (auth/API/
 *   network/malformed response) — DEVGUARD could not get a real answer.
 * UNKNOWN: the scanner succeeded but the resulting analysis could not be
 *   confirmed processed in time (e.g. the Compute Engine task never
 *   reached SUCCESS within the allotted polling budget) — genuinely
 *   indeterminate, not a retrieval failure and not a real gate result.
 * OK / ERROR / NONE: SonarQube's own real, reported `projectStatus.status`
 *   values, passed through verbatim from a real API response.
 */
export const QualityGateEvidenceStatusSchema = z.enum([
  "NOT_RUN",
  "FAILED",
  "UNKNOWN",
  "OK",
  "ERROR",
  "NONE",
]);
export type QualityGateEvidenceStatus = z.infer<typeof QualityGateEvidenceStatusSchema>;

export const QualityGateConditionSchema = z
  .object({
    metricKey: z.string().trim().min(1),
    status: z.string().trim().min(1),
    comparator: z.string().trim().min(1).optional(),
    errorThreshold: z.string().trim().min(1).optional(),
    actualValue: z.string().trim().min(1).optional(),
  })
  .strict();
export type QualityGateCondition = z.infer<typeof QualityGateConditionSchema>;

export const SonarEvidenceErrorSchema = z
  .object({
    stage: z.enum(["scanner", "quality_gate"]),
    code: z.string().trim().min(1),
    /** Already sanitized — callers must never put a raw secret in here. */
    message: z.string().trim().min(1).max(4000),
  })
  .strict();
export type SonarEvidenceError = z.infer<typeof SonarEvidenceErrorSchema>;

export const SonarAnalysisEvidenceSchema = z
  .object({
    projectKey: z.string().trim().min(1),
    organization: z.string().trim().min(1),
    analysisId: z.string().trim().min(1).nullable(),
    ceTaskId: z.string().trim().min(1).nullable(),
    scannerStatus: ScannerEvidenceStatusSchema,
    qualityGateStatus: QualityGateEvidenceStatusSchema,
    conditions: z.array(QualityGateConditionSchema).max(200).default([]),
    startedAt: z.string().datetime({ offset: true }).nullable(),
    completedAt: z.string().datetime({ offset: true }).nullable(),
    durationMs: z.number().int().nonnegative().nullable(),
    branch: z.string().trim().min(1).max(500).nullable(),
    commitSha: z.string().trim().min(1).max(100).nullable(),
    error: SonarEvidenceErrorSchema.nullable(),
  })
  .strict()
  .superRefine((evidence, ctx) => {
    const addIssue = (path: string, message: string): void => {
      ctx.addIssue({ code: "custom", path: [path], message });
    };

    if (evidence.startedAt && evidence.completedAt &&
      new Date(evidence.completedAt).getTime() < new Date(evidence.startedAt).getTime()) {
      addIssue("completedAt", "completedAt must not precede startedAt");
    }

    if (evidence.scannerStatus === "NOT_RUN") {
      if (evidence.qualityGateStatus !== "NOT_RUN") {
        addIssue("qualityGateStatus", "A quality gate cannot be known when the scanner never ran");
      }
      if (evidence.analysisId !== null) addIssue("analysisId", "No analysis can exist when the scanner never ran");
      if (evidence.ceTaskId !== null) addIssue("ceTaskId", "No CE task can exist when the scanner never ran");
      if (evidence.completedAt !== null) addIssue("completedAt", "A run that never started cannot have completed");
    }

    if (["FAILED", "TIMEOUT", "NETWORK_FAILURE"].includes(evidence.scannerStatus)) {
      if (!["NOT_RUN", "UNKNOWN"].includes(evidence.qualityGateStatus)) {
        addIssue("qualityGateStatus", "A quality gate cannot be a real result when the scanner itself did not succeed");
      }
      if (evidence.error === null) addIssue("error", "A failed/timed-out/network-failed scanner run requires error detail");
    }

    if (evidence.qualityGateStatus === "FAILED" && evidence.error === null) {
      addIssue("error", "A failed quality-gate retrieval requires error detail");
    }

    if (["OK", "ERROR", "NONE"].includes(evidence.qualityGateStatus) && evidence.scannerStatus !== "SUCCEEDED") {
      addIssue("qualityGateStatus", "A real quality-gate status requires a successful scanner run");
    }
  });
export type SonarAnalysisEvidence = z.infer<typeof SonarAnalysisEvidenceSchema>;
