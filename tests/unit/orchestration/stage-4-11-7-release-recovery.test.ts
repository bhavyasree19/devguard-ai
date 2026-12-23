import { beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as OmegaSdk from "@future-agi/omega-sdk";
import type * as ChildProcess from "node:child_process";

const omegaMocks = vi.hoisted(() => ({ runJson: vi.fn() }));
const processMocks = vi.hoisted(() => ({ execFileSync: vi.fn() }));
const sonarMocks = vi.hoisted(() => ({ runSonarAnalysis: vi.fn() }));

vi.mock("@future-agi/omega-sdk", async () => {
  const actual = await vi.importActual<typeof OmegaSdk>("@future-agi/omega-sdk");
  return {
    ...actual,
    agent: vi.fn((options: Record<string, unknown>) => ({ spec: options })),
    createOmega: vi.fn(() => ({ runJson: omegaMocks.runJson })),
  };
});
vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof ChildProcess>("node:child_process");
  return { ...actual, execFileSync: processMocks.execFileSync };
});
vi.mock("../../../src/tools/sonar/sonar-analysis-runner", () => ({ runSonarAnalysis: sonarMocks.runSonarAnalysis }));

const { CicdReleaseBackend, parseVitestTestCounts } = await import("../../../src/orchestration/execution/cicd-release-backend");
const { RecoveryDocumentationBackend } = await import("../../../src/orchestration/execution/recovery-documentation-backend");
const { EngineeringManagerBackend } = await import("../../../src/orchestration/execution/engineering-manager-backend");

function req(input: unknown) {
  return { workflowRunId: "run-1", stepId: "step", executionId: "exec-1", agentId: "a", correlationId: "c", input, signal: new AbortController().signal };
}
function releaseModel(overrides: Record<string, unknown> = {}) {
  return {
    releaseAssessmentId: "exec-1", repository: "repo", branch: "b", commitSha: "abc",
    buildResult: "passed", testResult: "passed",
    coverageEvidence: { fabricated: "99% coverage" },
    sonarAnalysisId: null, qualityGateStatus: "NONE",
    securityFindings: [], releaseBlockers: [], recommendations: [], evidenceReferences: ["x"],
    readinessVerdict: "READY", ...overrides,
  };
}
const INPUT = { repository: "repo", branch: "b", commitSha: "abc" };

describe("parseVitestTestCounts", () => {
  it("reads passed, failed and skipped counts, and null when no summary exists", () => {
    expect(parseVitestTestCounts("  Tests  893 passed | 3 skipped (896)")).toEqual({ passed: 893, failed: 0, skipped: 3 });
    expect(parseVitestTestCounts("      Tests  1 failed | 3 passed (4)")).toEqual({ passed: 3, failed: 1, skipped: 0 });
    expect(parseVitestTestCounts("no summary here")).toEqual({ passed: null, failed: null, skipped: null });
  });
});

describe("CI/CD release evidence (Stage 4.11.7)", () => {
  beforeEach(() => {
    omegaMocks.runJson.mockReset();
    processMocks.execFileSync.mockReset();
    sonarMocks.runSonarAnalysis.mockReset();
    for (const key of ["SONAR_TOKEN", "SONAR_PROJECT_KEY", "SONAR_ORGANIZATION"]) delete process.env[key];
  });

  it("captures real exit status, test counts and output; ignores model-fabricated coverage; never READY without a quality gate", async () => {
    processMocks.execFileSync
      .mockReturnValueOnce("build ok")
      .mockReturnValueOnce("      Tests  4 passed | 1 skipped (5)\n");
    omegaMocks.runJson.mockResolvedValue({ json: releaseModel() });
    const result = await new CicdReleaseBackend({ repositoryRoot: process.cwd() }).execute(req(INPUT));
    expect(result.outcome).toBe("succeeded");
    if (result.outcome !== "succeeded") return;
    const output = result.output as Record<string, unknown>;
    const evidence = output.coverageEvidence as Record<string, unknown>;
    expect(evidence.testCounts).toEqual({ passed: 4, failed: 0, skipped: 1 });
    expect(evidence.sonar).toBe("NOT_RUN");
    expect(evidence.coverage).toMatchObject({ status: "not_run" });
    expect(JSON.stringify(evidence)).not.toContain("99%");
    expect((evidence.commands as { name: string; exitCode: number }[]).map((c) => `${c.name}:${c.exitCode}`)).toEqual(["build:0", "test:0"]);
    // Build and tests passed, but release is not READY without an OK quality gate.
    expect(output.readinessVerdict).toBe("NEEDS_HUMAN_APPROVAL");
    expect(output.releaseBlockers).toContain("SonarQube quality gate was not run, so release quality is unverified.");
    expect(output.evidenceReferences).toContain("cicd:build:passed:exit=0");
  });

  it("records failing commands with their exit code and forces BLOCKED", async () => {
    processMocks.execFileSync
      .mockReturnValueOnce("ok")
      .mockImplementationOnce(() => { throw Object.assign(new Error("fail"), { status: 1, stdout: "Tests  1 failed | 2 passed (3)", stderr: "boom" }); });
    omegaMocks.runJson.mockResolvedValue({ json: releaseModel({ readinessVerdict: "READY" }) });
    const result = await new CicdReleaseBackend({ repositoryRoot: process.cwd() }).execute(req(INPUT));
    expect(result.outcome).toBe("succeeded");
    if (result.outcome !== "succeeded") return;
    const output = result.output as Record<string, unknown>;
    const evidence = output.coverageEvidence as { commands: { name: string; status: string; exitCode: number }[]; testCounts: unknown };
    expect(output).toMatchObject({ testResult: "failed", readinessVerdict: "BLOCKED" });
    expect(evidence.commands[1]).toMatchObject({ name: "test", status: "failed", exitCode: 1 });
    expect(evidence.testCounts).toEqual({ passed: 2, failed: 1, skipped: 0 });
    expect(output.releaseBlockers).toContain("Test command failed.");
  });

  it("collects overall coverage only when a coverage script is configured and reports the LCOV file", async () => {
    const root = mkdtempSync(join(tmpdir(), "devguard-cicd-cov-"));
    try {
      mkdirSync(join(root, "coverage"), { recursive: true });
      writeFileSync(join(root, "coverage", "coverage-summary.json"), JSON.stringify({
        total: { statements: { pct: 80 }, branches: { pct: 70 }, functions: { pct: 90 }, lines: { pct: 85 } },
      }));
      writeFileSync(join(root, "coverage", "lcov.info"), "TN:\n");
      processMocks.execFileSync.mockReturnValue("      Tests  2 passed (2)");
      omegaMocks.runJson.mockResolvedValue({ json: releaseModel() });
      const result = await new CicdReleaseBackend({ repositoryRoot: root, coverageScript: "test:coverage" }).execute(req(INPUT));
      expect(result.outcome).toBe("succeeded");
      if (result.outcome !== "succeeded") return;
      const evidence = (result.output as Record<string, unknown>).coverageEvidence as { coverage: Record<string, unknown>; commands: { name: string }[] };
      expect(evidence.commands.map((c) => c.name)).toEqual(["build", "test", "coverage"]);
      expect(evidence.coverage).toMatchObject({ status: "collected", lcovReportExists: true, overall: { linesPct: 85, statementsPct: 80 } });
      expect(String(evidence.coverage.scope)).toContain("NOT changed-code coverage");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("Recovery & Documentation evidence (Stage 4.11.7)", () => {
  const workflowStore = {
    getWorkflowState: () => ({
      revision: 9,
      state: { stepStates: [
        { stepId: "development", status: "completed" },
        { stepId: "code-review", status: "failed" },
        { stepId: "release-validation", status: "pending" },
      ] },
    }),
    getLifecycleEvents: () => [],
    getLatestCheckpoint: () => null,
  };
  const exec = (id: string, stepId: string, status: string, attempt: number, extra: Record<string, unknown> = {}) =>
    ({ revision: 1, execution: { executionId: id, stepId, status, attempt, ...extra } });
  const model = { json: {
    recoveryAssessmentId: "x", workflowRunId: "run-1", executionReferences: [], completedSteps: [], failedSteps: [],
    interruptedSteps: [], recoveryCandidates: [], reconciliationResults: [], timeline: [],
    documentationReferences: [], unresolvedIssues: ["model invented issue"], evidenceReferences: [],
  } };

  beforeEach(() => omegaMocks.runJson.mockReset());

  it("derives unresolved issues and persistence facts only from persisted records, separating historical from current failures", async () => {
    omegaMocks.runJson.mockResolvedValue(model);
    const executionStore = { listExecutionsByWorkflow: () => [
      exec("dev-1", "development", "failed", 1),
      exec("dev-2", "development", "succeeded", 2),
      exec("cr-1", "code-review", "failed", 1, { error: { code: "UNGROUNDED_REVIEW_EVIDENCE" } }),
    ] };
    const backend = new RecoveryDocumentationBackend({
      workflowStore: workflowStore as never, executionStore: executionStore as never,
      persistenceProbe: () => ({
        integrityCheck: "ok", foreignKeyViolations: 0, retryOverrideCount: 1,
        approvals: [{ approvalId: "ap-1", stepId: "manager-plan", outcome: "pending", decidedBy: null }],
      }),
    });
    const result = await backend.execute(req({ workflowRunId: "run-1" }));
    expect(result.outcome).toBe("succeeded");
    if (result.outcome !== "succeeded") return;
    const output = result.output as { unresolvedIssues: string[]; reconciliationResults: string[] };
    expect(output.unresolvedIssues).toEqual(expect.arrayContaining([
      "CURRENT failure: code-review execution cr-1 (UNGROUNDED_REVIEW_EVIDENCE)",
      "historical (superseded by a later successful attempt): development execution dev-1",
      "no execution recorded for step release-validation (status pending)",
      "a required approval is still pending",
    ]));
    expect(output.unresolvedIssues).not.toContain("model invented issue");
    expect(output.reconciliationResults).toEqual(expect.arrayContaining([
      "sqlite integrity_check=ok", "sqlite foreign_key_violations=0", "retry_override_rows=1",
      "approval ap-1 step=manager-plan outcome=pending decidedBy=(none)",
    ]));
  });

  it("reports an inconsistent database and a missing probe instead of assuming health", async () => {
    omegaMocks.runJson.mockResolvedValue(model);
    const executionStore = { listExecutionsByWorkflow: () => [] };
    const bad = new RecoveryDocumentationBackend({
      workflowStore: workflowStore as never, executionStore: executionStore as never,
      persistenceProbe: () => ({ integrityCheck: "row 3 missing", foreignKeyViolations: 2, retryOverrideCount: 0, approvals: [] }),
    });
    const badResult = await bad.execute(req({ workflowRunId: "run-1" }));
    if (badResult.outcome !== "succeeded") throw new Error("expected success");
    expect((badResult.output as { unresolvedIssues: string[] }).unresolvedIssues)
      .toContain("DATABASE INCONSISTENCY: integrity_check=row 3 missing, foreign_key_violations=2");
    const none = new RecoveryDocumentationBackend({ workflowStore: workflowStore as never, executionStore: executionStore as never });
    const noneResult = await none.execute(req({ workflowRunId: "run-1" }));
    if (noneResult.outcome !== "succeeded") throw new Error("expected success");
    expect((noneResult.output as { unresolvedIssues: string[] }).unresolvedIssues).toContain("persistence health could not be verified");
  });
});

describe("Engineering Manager final-report caveats (Stage 4.11.7)", () => {
  it("never presents empty findings or a zero-confidence result as proof of safety or performance", async () => {
    omegaMocks.runJson.mockResolvedValue({ json: {
      reportId: "x", workflowRunId: "run-1", overallStatus: "completed", completedAgents: [], pendingAgents: [], failedAgents: [],
      engineeringSummary: "s", criticalRisks: [], highPriorityActions: [], qualityGateStatus: "OK", testEvidence: [],
      securitySummary: "s", performanceSummary: "p", releaseReadiness: "READY", humanDecisionsRequired: [], timeline: [], evidenceReferences: [],
    } });
    const executionStore = { listExecutionsByWorkflow: () => [
      { revision: 1, execution: { executionId: "s-1", stepId: "security-validation", agentId: "security-red-team", attempt: 1, startedAt: "2026-01-01T00:00:00.000Z", status: "succeeded", output: { findings: [] } } },
      { revision: 1, execution: { executionId: "p-1", stepId: "performance-validation", agentId: "performance-resilience", attempt: 1, startedAt: "2026-01-01T00:01:00.000Z", status: "succeeded", output: { performanceFindings: [], resilienceFindings: [], benchmarkEvidence: null, confidence: 0 } } },
    ] };
    const result = await new EngineeringManagerBackend({ executionStore: executionStore as never })
      .execute(req({ workflowRunId: "run-1", agentResults: [] }));
    if (result.outcome !== "succeeded") throw new Error("expected success");
    const output = result.output as { securitySummary: string; performanceSummary: string; releaseReadiness: string; pendingAgents: string[] };
    expect(output.securitySummary).toContain("Absence of findings is not proof of safety");
    expect(output.securitySummary).toContain("not a semantically verified claim");
    expect(output.performanceSummary).toContain("confidence of 0 is not a positive performance conclusion");
    expect(output.releaseReadiness).toBe("UNKNOWN");
    expect(output.pendingAgents).toContain("UNEXECUTED: release-validation (cicd-release)");
  });
});
