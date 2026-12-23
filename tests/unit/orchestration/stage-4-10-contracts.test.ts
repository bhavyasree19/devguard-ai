import { describe, expect, it } from "vitest";
import {
  PerformanceResilienceInputSchema,
  CodeReviewInputSchema,
  CicdReleaseInputSchema,
  RecoveryDocumentationInputSchema,
  EngineeringManagerInputSchema,
} from "../../../src/orchestration/contracts/stage-4-10";

describe("Stage 4.10 specialist contracts", () => {
  it("accepts valid specialist inputs", () => {
    expect(PerformanceResilienceInputSchema.safeParse({ scannedFiles: ["src/a.ts"] }).success).toBe(true);
    expect(CodeReviewInputSchema.safeParse({ commitOrDiffReference: "HEAD~1", diff: "diff --git a/a b/a" }).success).toBe(true);
    expect(CicdReleaseInputSchema.safeParse({ repository: "repo", branch: "main", commitSha: "abc" }).success).toBe(true);
    expect(RecoveryDocumentationInputSchema.safeParse({ workflowRunId: "run-1" }).success).toBe(true);
    expect(EngineeringManagerInputSchema.safeParse({ workflowRunId: "run-1", agentResults: [] }).success).toBe(true);
  });

  it("rejects missing required fields and unexpected properties", () => {
    expect(PerformanceResilienceInputSchema.safeParse({}).success).toBe(false);
    expect(CodeReviewInputSchema.safeParse({
      commitOrDiffReference: "HEAD~1", diff: "diff", unexpected: true,
    }).success).toBe(false);
  });
});
