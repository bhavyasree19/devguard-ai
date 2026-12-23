import { describe, expect, it, vi, beforeEach } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A repository whose current src/index.ts matches the sample diff's new side, so the review context is consistent. */
function consistentRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "devguard-review-backend-"));
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "index.ts"), "new\n", "utf8");
  return root;
}

const omegaMocks = vi.hoisted(() => ({
  runJson: vi.fn(),
}));
const sonarMocks = vi.hoisted(() => ({
  runSonarAnalysis: vi.fn(),
}));
const processMocks = vi.hoisted(() => ({
  execFileSync: vi.fn(),
}));

vi.mock("@future-agi/omega-sdk", async () => {
  const actual = await vi.importActual<typeof import("@future-agi/omega-sdk")>("@future-agi/omega-sdk");
  return {
    ...actual,
    agent: vi.fn((options: Record<string, unknown>) => ({ spec: options })),
    createOmega: vi.fn(() => ({ runJson: omegaMocks.runJson })),
  };
});
vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return { ...actual, execFileSync: processMocks.execFileSync };
});
vi.mock("../../../src/tools/sonar/sonar-analysis-runner", () => ({
  runSonarAnalysis: sonarMocks.runSonarAnalysis,
}));

const { PerformanceResilienceBackend } = await import("../../../src/orchestration/execution/performance-resilience-backend");
const { CodeReviewDebateBackend } = await import("../../../src/orchestration/execution/code-review-debate-backend");
const { RecoveryDocumentationBackend } = await import("../../../src/orchestration/execution/recovery-documentation-backend");
const { EngineeringManagerBackend } = await import("../../../src/orchestration/execution/engineering-manager-backend");
const { CicdReleaseBackend } = await import("../../../src/orchestration/execution/cicd-release-backend");

function request(input: unknown, agentId: string) {
  return {
    workflowRunId: "run-1",
    stepId: "step",
    executionId: "exec-1",
    agentId,
    correlationId: "corr",
    input,
    signal: new AbortController().signal,
  };
}

describe("Stage 4.10 direct backend tests", () => {
  beforeEach(() => {
    omegaMocks.runJson.mockReset();
    sonarMocks.runSonarAnalysis.mockReset();
    processMocks.execFileSync.mockReset();
  });

  it("rejects invalid performance benchmark metrics", async () => {
    const backend = new PerformanceResilienceBackend({ repositoryRoot: process.cwd() });
    const result = await backend.execute(request({
      scannedFiles: ["src/index.ts"],
      benchmarkEvidence: { source: "test", samples: [{ metric: "latency", value: -1, unit: "ms" }] },
    }, "performance-resilience"));
    expect(result.outcome).toBe("failed");
  });

  it("rejects performance hallucinated file findings", async () => {
    omegaMocks.runJson.mockResolvedValue({ json: {
      analysisId: "exec-1",
      scannedFiles: ["src/index.ts"],
      impactedModules: ["src/index.ts"],
      performanceFindings: [{
        findingId: "f1", kind: "performance", severity: "Low", affectedFile: "src/not-scanned.ts",
        evidenceSnippet: "x", lineNumber: 1, explanation: "test", measured: false, remediation: "test",
      }],
      resilienceFindings: [],
      benchmarkEvidence: { source: "test", samples: [] },
      suspectedBottlenecks: [],
      recommendedTests: [],
      severity: "Low",
      confidence: 0.5,
      evidenceReferences: [],
    } });
    const backend = new PerformanceResilienceBackend({ repositoryRoot: process.cwd() });
    const result = await backend.execute(request({
      scannedFiles: ["src/index.ts"],
    }, "performance-resilience"));
    expect(result).toMatchObject({ outcome: "failed", error: { code: "HALLUCINATED_FILE_REFERENCE" } });
  });

  it("rejects code-review finding for an unchanged file", async () => {
    omegaMocks.runJson.mockResolvedValue({ json: {
      reviewId: "exec-1",
      commitOrDiffReference: "HEAD",
      changedFiles: ["src/index.ts"],
      findings: [{
        findingId: "f1", kind: "verified_finding", confirmationStatus: "confirmed",
        severity: "Low", category: "other", affectedFile: "src/unchanged.ts",
        lineNumber: 1, evidenceSource: "git_diff", evidenceSnippet: "new",
        explanation: "test", remediation: "test",
      }],
      debateRounds: [],
      evidenceReferences: [],
      unresolvedDisagreements: [],
      verdict: "APPROVE",
      confidence: 0.5,
    } });
    const backend = new CodeReviewDebateBackend({ repositoryRoot: consistentRepo() });
    const result = await backend.execute(request({
      commitOrDiffReference: "HEAD",
      diff: "diff --git a/src/index.ts b/src/index.ts\n--- a/src/index.ts\n+++ b/src/index.ts\n@@ -1 +1 @@\n-old\n+new\n",
    }, "code-review-debate"));
    expect(result).toMatchObject({ outcome: "failed", error: { code: "HALLUCINATED_FILE_REFERENCE" } });
  });

  it("rejects code-review evidence references not present in the actual diff or requirements", async () => {
    omegaMocks.runJson.mockResolvedValue({ json: {
      reviewId: "exec-1",
      commitOrDiffReference: "HEAD",
      changedFiles: ["src/index.ts"],
      findings: [],
      debateRounds: [],
      evidenceReferences: ["invented evidence"],
      unresolvedDisagreements: [],
      verdict: "APPROVE",
      confidence: 0.5,
    } });
    const backend = new CodeReviewDebateBackend({ repositoryRoot: consistentRepo() });
    const result = await backend.execute(request({
      commitOrDiffReference: "HEAD",
      diff: "diff --git a/src/index.ts b/src/index.ts\n--- a/src/index.ts\n+++ b/src/index.ts\n@@ -1 +1 @@\n-old\n+new\n",
    }, "code-review-debate"));
    expect(result).toMatchObject({
      outcome: "failed",
      error: {
        code: "UNGROUNDED_REVIEW_EVIDENCE",
        message: expect.stringContaining("invented evidence"),
      },
    });
  });

  it("requires persistence for recovery and engineering manager backends", async () => {
    const recovery = new RecoveryDocumentationBackend({});
    expect((await recovery.execute(request({ workflowRunId: "run-1" }, "recovery-documentation")))
      .outcome).toBe("failed");
    const manager = new EngineeringManagerBackend({});
    expect((await manager.execute(request({
      workflowRunId: "run-1", agentResults: [],
    }, "engineering-manager"))).outcome).toBe("failed");
  });

  it("CI/CD reports actual build, test and Sonar evidence", async () => {
    processMocks.execFileSync.mockReturnValue("");
    sonarMocks.runSonarAnalysis.mockResolvedValue({
      analysisId: "sonar-1", scannerStatus: "SUCCEEDED", qualityGateStatus: "OK",
    });
    omegaMocks.runJson.mockResolvedValue({ json: {
      releaseAssessmentId: "exec-1",
      repository: "repo", branch: "main", commitSha: "abc",
      buildResult: "passed", testResult: "passed", coverageEvidence: {},
      sonarAnalysisId: "sonar-1", qualityGateStatus: "OK",
      securityFindings: [], releaseBlockers: [], recommendations: [],
      evidenceReferences: ["sonar-1"], readinessVerdict: "READY",
    } });
    const backend = new CicdReleaseBackend({ repositoryRoot: process.cwd() });
    const result = await backend.execute(request({
      repository: "repo", branch: "main", commitSha: "abc",
    }, "cicd-release"));
    expect(result.outcome).toBe("succeeded");
  });

  it("CI/CD rejects invalid input", async () => {
    const backend = new CicdReleaseBackend({ repositoryRoot: process.cwd() });
    const result = await backend.execute(request({ repository: "repo" }, "cicd-release"));
    expect(result.outcome).toBe("failed");
  });

  it("recovery backend uses workflow, execution and reconciliation evidence", async () => {
    const workflowStore = {
      getWorkflowState: () => ({
        revision: 2,
        state: {
          workflowId: "w", workflowRunId: "run-1", status: "running",
          stepStates: [
            { stepId: "done", status: "completed" },
            { stepId: "failed", status: "failed" },
          ],
        },
      }),
      getLifecycleEvents: () => [{ type: "step.completed", timestamp: "2026-01-01T00:00:00Z", eventId: "event-1", sequence: 1 }],
      getLatestCheckpoint: () => ({ version: 1 }),
    };
    const executionStore = {
      listExecutionsByWorkflow: () => [{
        revision: 1,
        execution: { executionId: "exec-running", status: "running" },
      }],
    };
    const reconciler = {
      inspectRecoverableRuns: () => [{ workflowRunId: "run-1", classification: "running" }],
    };
    omegaMocks.runJson.mockResolvedValue({ json: {
      recoveryAssessmentId: "exec-1", workflowRunId: "run-1",
      executionReferences: ["exec-running"], completedSteps: ["done"], failedSteps: ["failed"],
      interruptedSteps: ["exec-running"], recoveryCandidates: [], reconciliationResults: [],
      timeline: [{ timestamp: "2026-01-01T00:00:00Z", event: "step.completed" }],
      documentationReferences: [], unresolvedIssues: [], evidenceReferences: [],
    } });
    const backend = new RecoveryDocumentationBackend({
      workflowStore: workflowStore as never,
      executionStore: executionStore as never,
      recoveryReconciler: reconciler as never,
    });
    const result = await backend.execute(request({ workflowRunId: "run-1" }, "recovery-documentation"));
    expect(result.outcome).toBe("succeeded");
  });

  it("engineering manager derives stage status and release blocks from persisted evidence", async () => {
    const executionStore = {
      listExecutionsByWorkflow: () => [
        { revision: 1, execution: {
          executionId: "qa-1", stepId: "qa-validation", agentId: "qa-test-intelligence",
          attempt: 1, startedAt: "2025-01-01T00:00:00.000Z", status: "succeeded",
          output: { executionResults: [{ testId: "unit suite", status: "passed" }] },
        } },
        { revision: 1, execution: {
          executionId: "security-1", stepId: "security-validation", agentId: "security-red-team",
          attempt: 1, startedAt: "2025-01-01T00:01:00.000Z", status: "succeeded",
          output: { findings: [
            { findingId: "critical-1", severity: "Critical", confirmationStatus: "confirmed", affectedFile: "src/a.ts" },
            { findingId: "suspected-1", severity: "High", confirmationStatus: "suspected", affectedFile: "src/b.ts" },
          ] },
        } },
        { revision: 1, execution: {
          executionId: "performance-1", stepId: "performance-validation", agentId: "performance-resilience",
          attempt: 1, startedAt: "2025-01-01T00:02:00.000Z", status: "succeeded",
          output: { performanceFindings: [{ measured: true }], resilienceFindings: [], benchmarkEvidence: null },
        } },
        { revision: 1, execution: {
          executionId: "release-1", stepId: "release-validation", agentId: "cicd-release",
          attempt: 1, startedAt: "2025-01-01T00:03:00.000Z", status: "succeeded",
          output: { buildResult: "passed", testResult: "passed", qualityGateStatus: "OK", readinessVerdict: "READY" },
        } },
      ],
    };
    omegaMocks.runJson.mockResolvedValue({ json: {
      reportId: "exec-1", workflowRunId: "run-1",
      overallStatus: "blocked", completedAgents: ["qa-test-intelligence"],
      pendingAgents: [], failedAgents: ["security-red-team"],
      engineeringSummary: "Partial evidence.", criticalRisks: [], highPriorityActions: [],
      qualityGateStatus: "UNKNOWN", testEvidence: [], securitySummary: "Failed.", performanceSummary: "Not assessed.",
      releaseReadiness: "UNKNOWN", humanDecisionsRequired: [], timeline: [],
      evidenceReferences: [],
    } });
    const backend = new EngineeringManagerBackend({ executionStore: executionStore as never });
    const result = await backend.execute(request({
      workflowRunId: "run-1", agentResults: [],
    }, "engineering-manager"));
    if (result.outcome !== "succeeded") console.log(result);
    expect(result.outcome).toBe("succeeded");
    if (result.outcome !== "succeeded") return;
    expect(result.output).toMatchObject({
      overallStatus: "blocked",
      completedAgents: [
        "qa-validation (qa-test-intelligence)",
        "security-validation (security-red-team)",
        "performance-validation (performance-resilience)",
        "release-validation (cicd-release)",
      ],
      pendingAgents: expect.arrayContaining(["UNEXECUTED: requirements (product-analyst)"]),
      failedAgents: [],
      qualityGateStatus: "OK",
      testEvidence: ["unit suite: passed", "CI/CD test command: passed"],
      securitySummary: expect.stringContaining("1 confirmed and 1 suspected"),
      performanceSummary: expect.stringContaining("1 performance/resilience finding(s)"),
      releaseReadiness: "BLOCKED",
      criticalRisks: ["src/a.ts: confirmed Critical security finding critical-1"],
    });
  });

  it("does not report READY without persisted build, test, and Sonar gate success", async () => {
    const executionStore = {
      listExecutionsByWorkflow: () => [{
        revision: 1,
        execution: {
          executionId: "release-1", stepId: "release-validation", agentId: "cicd-release",
          attempt: 1, startedAt: "2025-01-01T00:00:00.000Z", status: "succeeded",
          output: {
            buildResult: "passed", testResult: "passed", qualityGateStatus: "NONE",
            readinessVerdict: "READY",
          },
        },
      }],
    };
    omegaMocks.runJson.mockResolvedValue({ json: {
      reportId: "exec-1", workflowRunId: "run-1", overallStatus: "completed",
      completedAgents: [], pendingAgents: [], failedAgents: [],
      engineeringSummary: "Report.", criticalRisks: [], highPriorityActions: [],
      qualityGateStatus: "NONE", testEvidence: [], securitySummary: "Not available.",
      performanceSummary: "Not available.", releaseReadiness: "READY",
      humanDecisionsRequired: [], timeline: [], evidenceReferences: [],
    } });
    const backend = new EngineeringManagerBackend({ executionStore: executionStore as never });
    const result = await backend.execute(request({
      workflowRunId: "run-1", agentResults: [],
    }, "engineering-manager"));
    expect(result.outcome).toBe("succeeded");
    if (result.outcome !== "succeeded") return;
    expect(result.output).toMatchObject({
      overallStatus: "blocked",
      qualityGateStatus: "NONE",
      releaseReadiness: "BLOCKED",
    });
  });

});
