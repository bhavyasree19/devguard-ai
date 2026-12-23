import "dotenv/config";
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import type { ZodType } from "zod";
import { AgentRegistry } from "../src/orchestration/agent-registry";
import {
  CICD_RELEASE_AGENT_ID,
  CODE_REVIEW_DEBATE_AGENT_ID,
  DEVELOPER_AGENT_ID,
  ENGINEERING_MANAGER_AGENT_ID,
  PERFORMANCE_RESILIENCE_AGENT_ID,
  QA_TEST_INTELLIGENCE_AGENT_ID,
  RECOVERY_DOCUMENTATION_AGENT_ID,
  SECURITY_RED_TEAM_AGENT_ID,
  registerAllDevguardAgents,
} from "../src/orchestration/agent-definitions";
import { WorkflowDefinitionSchema, WorkflowStateSchema } from "../src/orchestration/contracts/workflow";
import { QaAnalysisSchema } from "../src/orchestration/contracts/qa-test-intelligence";
import { SecurityAnalysisSchema } from "../src/orchestration/contracts/security-analyst";
import {
  CicdReleaseOutputSchema,
  CodeReviewOutputSchema,
  EngineeringManagerOutputSchema,
  PerformanceResilienceOutputSchema,
  RecoveryDocumentationOutputSchema,
} from "../src/orchestration/contracts/stage-4-10";
import { AgentExecutionAdapter } from "../src/orchestration/agent-execution-adapter";
import { CodeReviewDebateBackend } from "../src/orchestration/execution/code-review-debate-backend";
import { EngineeringManagerBackend } from "../src/orchestration/execution/engineering-manager-backend";
import { PerformanceResilienceBackend } from "../src/orchestration/execution/performance-resilience-backend";
import { QaTestIntelligenceBackend } from "../src/orchestration/execution/qa-test-intelligence-backend";
import { RecoveryDocumentationBackend } from "../src/orchestration/execution/recovery-documentation-backend";
import { SecurityAnalystBackend } from "../src/orchestration/execution/security-analyst-backend";
import { OrchestrationTransactionCoordinator } from "../src/orchestration/persistence/orchestration-transaction-coordinator";
import { SqliteExecutionStore } from "../src/orchestration/persistence/sqlite-execution-store";
import { SqliteWorkflowStore } from "../src/orchestration/persistence/sqlite-store";
import { RecoveryReconciler } from "../src/orchestration/recovery-reconciler";
import { WorkflowExecutionOrchestrator } from "../src/orchestration/workflow-execution-orchestrator";
import { buildRepositoryGraph } from "../src/tools/repository-graph/repository-graph";
import { redactSecrets } from "../src/tools/sonar/secret-redaction";

const ORIGIN_WORKFLOW_RUN_ID = "engineering-stage-4-11-3-6-20261222200753-c0abab84";
const ORIGIN_DEVELOPER_EXECUTION_ID = "75442200-d144-421c-8068-fa5b902fa08c";
const ORIGIN_FAILED_REVIEW_EXECUTION_ID = "4702ca02-5641-4bee-8960-638bd3d72eb6";
const ORIGIN_REVIEW_EXECUTION_ID = "47cf80f3-50ec-4c85-91c8-f77d4f8e2594";

const REMEDIATION_REQUIREMENTS = [
  "Return false without throwing for a missing, non-string, or blank token.",
  "Return false without throwing for non-finite expiry or current-time values, including now = -Infinity, now = Infinity, now = NaN, and null/string/undefined expiry.",
  "Return true only when the token is valid and expiresAt is greater than now.",
  "When now is supplied, compare expiresAt against that supplied value; do not compare it against Date.now().",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function git(args: readonly string[], cwd: string): string {
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30_000,
    maxBuffer: 2 * 1024 * 1024,
  }).trim();
}

function redactDiagnostic(message: string): string {
  const secretValues = Object.entries(process.env)
    .filter(([name, value]) => value && /TOKEN|SECRET|PASSWORD|API[_-]?KEY|PRIVATE[_-]?KEY/i.test(name))
    .map(([, value]) => value)
    .filter((value): value is string => Boolean(value));
  return redactSecrets(message, secretValues)
    .replace(/(Bearer\s+)[^\s,;]+/gi, "$1[REDACTED]")
    .replace(/((?:token|secret|password|api[_-]?key)\s*[=:]\s*)[^\s,;]+/gi, "$1[REDACTED]");
}

function validateSchemaVersion(databasePath: string): number {
  if (!existsSync(databasePath)) throw new Error(`SQLite database does not exist: ${databasePath}`);
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const row = db.prepare("SELECT schema_version FROM schema_metadata WHERE singleton_id = 1").get();
    if (!row || row.schema_version !== 4) throw new Error(`Expected schema v4, found ${String(row?.schema_version)}`);
    return 4;
  } finally {
    db.close();
  }
}

function formatVerifiedTestResults(output: unknown): string[] {
  if (!isRecord(output) || !Array.isArray(output.executionResults)) return [];
  const lines: string[] = [];
  for (const entry of output.executionResults) {
    if (!isRecord(entry) || typeof entry.testId !== "string" || typeof entry.status !== "string") continue;
    const cases = Array.isArray(entry.cases) ? entry.cases : [];
    const passed = cases.filter((c) => isRecord(c) && c.status === "passed").length;
    lines.push(`${entry.testId}: ${entry.status}${cases.length > 0 ? ` (${passed}/${cases.length} cases passed)` : ""}`);
  }
  return lines;
}

const REMEDIATION_WORKFLOW_DEFINITION = WorkflowDefinitionSchema.parse({
  id: "devguard-remediation-workflow",
  name: "DEVGUARD Remediation Workflow",
  version: "1.0.0",
  description: "Linked remediation workflow preserving prior terminal workflow history while validating a new Developer diff.",
  steps: [
    { id: "development", name: "Remediation Development", agentId: DEVELOPER_AGENT_ID, dependencies: [] },
    { id: "qa-validation", name: "QA Validation", agentId: QA_TEST_INTELLIGENCE_AGENT_ID, dependencies: ["development"] },
    { id: "security-validation", name: "Security Validation", agentId: SECURITY_RED_TEAM_AGENT_ID, dependencies: ["qa-validation"] },
    { id: "performance-validation", name: "Performance Validation", agentId: PERFORMANCE_RESILIENCE_AGENT_ID, dependencies: ["security-validation"] },
    { id: "code-review", name: "Code Review & Debate", agentId: CODE_REVIEW_DEBATE_AGENT_ID, dependencies: ["performance-validation"] },
    { id: "release-validation", name: "CI/CD & Release Checks", agentId: CICD_RELEASE_AGENT_ID, dependencies: ["code-review"] },
    { id: "recovery-documentation", name: "Recovery & Documentation", agentId: RECOVERY_DOCUMENTATION_AGENT_ID, dependencies: ["release-validation"] },
    { id: "manager-final", name: "Engineering Manager Final Report", agentId: ENGINEERING_MANAGER_AGENT_ID, dependencies: ["recovery-documentation"] },
  ],
});

function runAllowlistedNodeCheck(kind: "build" | "test:coverage", cwd: string): { status: "passed" | "failed"; exitCode: number; summary: string } {
  const args = kind === "build"
    ? ["--check", "src/password-reset.js"]
    : [join(cwd, "node_modules", "vitest", "vitest.mjs"), "run", "--coverage"];
  try {
    const stdout = execFileSync(process.execPath, args, {
      cwd,
      encoding: "utf8",
      windowsHide: true,
      timeout: 120_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    return { status: "passed", exitCode: 0, summary: stdout.trim().slice(-600) };
  } catch (error) {
    const exitCode = isRecord(error) && typeof error.status === "number" ? error.status : 1;
    const message = error instanceof Error ? error.message : String(error);
    return { status: "failed", exitCode, summary: redactDiagnostic(message).slice(-600) };
  }
}

async function main(): Promise<void> {
  const [databaseArg, worktreeArg] = process.argv.slice(2);
  if (!databaseArg || !worktreeArg) {
    throw new Error("Usage: npx tsx scripts/run-stage-4-11-3-8.ts <sqlite-db> <remediation-worktree>");
  }

  const databasePath = resolve(databaseArg);
  const repositoryRoot = resolve(worktreeArg);
  const artifactDir = resolve(dirname(databasePath), "..", "stage-4.11.3.8");
  const diagnosticOutputDir = join(artifactDir, "diagnostics");
  const schemaVersion = validateSchemaVersion(databasePath);

  const branch = git(["branch", "--show-current"], repositoryRoot);
  if (branch === "main" || branch === "master") {
    throw new Error("Remediation validation refuses to run on main or master");
  }
  const commitSha = git(["rev-parse", "HEAD"], repositoryRoot);
  const diff = git(["diff", "--no-ext-diff", "--unified=3"], repositoryRoot);
  const changedFiles = git(["diff", "--name-only"], repositoryRoot).split(/\r?\n/).filter(Boolean).map((p) => p.replace(/\\/g, "/"));
  if (!diff.trim() || !changedFiles.includes("src/password-reset.js")) {
    throw new Error("Expected a real diff modifying src/password-reset.js in the remediation worktree");
  }

  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  const shortId = randomUUID().slice(0, 8);
  const workflowRunId = `engineering-stage-4-11-3-8-${stamp}-${shortId}`;

  const coordinator = new OrchestrationTransactionCoordinator(databasePath);
  const workflowStore = new SqliteWorkflowStore(coordinator.rawDatabase());
  const executionStore = new SqliteExecutionStore(coordinator.rawDatabase());
  const recoveryReconciler = new RecoveryReconciler(coordinator, workflowStore, executionStore);
  let verification: OrchestrationTransactionCoordinator | undefined;

  try {
    // Snapshot original retained workflow counts before any writes.
    const originBefore = executionStore.listExecutionsByWorkflow(ORIGIN_WORKFLOW_RUN_ID);
    const originSnapshot = originBefore.map((e) => ({
      executionId: e.execution.executionId,
      stepId: e.execution.stepId,
      status: e.execution.status,
      attempt: e.execution.attempt,
      revision: e.revision,
    }));

    const registry = new AgentRegistry();
    registerAllDevguardAgents(registry);
    const orchestrator = new WorkflowExecutionOrchestrator(registry, coordinator);
    const startedAt = new Date().toISOString();

    // Create linked remediation workflow run (original retained run untouched).
    coordinator.runInTransaction((ctx) => {
      ctx.workflow.createWorkflowRun({
        workflowRunId,
        definition: REMEDIATION_WORKFLOW_DEFINITION,
        state: WorkflowStateSchema.parse({
          workflowId: REMEDIATION_WORKFLOW_DEFINITION.id,
          workflowRunId,
          status: "running",
          currentStepId: null,
          nextStepId: "development",
          completedStepIds: [],
          stepStates: REMEDIATION_WORKFLOW_DEFINITION.steps.map((step) => ({
            stepId: step.id,
            status: "pending",
            attemptCount: 0,
          })),
          pendingApprovalId: null,
          startedAt,
          updatedAt: startedAt,
        }),
      });
    });

    // Record Phase 2 deterministic remediation execution with explicit cross-workflow lineage.
    const devStart = orchestrator.startStepExecution({
      workflowRunId,
      stepId: "development",
      correlationId: `stage-4-11-3-8:${workflowRunId}:development`,
      input: {
        mode: "deterministic-remediation",
        originWorkflowRunId: ORIGIN_WORKFLOW_RUN_ID,
        originDeveloperExecutionId: ORIGIN_DEVELOPER_EXECUTION_ID,
        originFailedCodeReviewExecutionId: ORIGIN_FAILED_REVIEW_EXECUTION_ID,
        originCodeReviewExecutionId: ORIGIN_REVIEW_EXECUTION_ID,
        bugSummary: "validateResetToken accepted now = -Infinity and expiresAt = null (when now = -1) because only isNaN(expiresAt)/!isFinite(expiresAt) was checked.",
        requirements: REMEDIATION_REQUIREMENTS,
      },
    });
    const devExecutionId = devStart.execution.executionId;
    const devBuild = runAllowlistedNodeCheck("build", repositoryRoot);
    const devTests = runAllowlistedNodeCheck("test:coverage", repositoryRoot);
    if (devBuild.status !== "passed" || devTests.status !== "passed") {
      orchestrator.failStepExecution({
        workflowRunId,
        stepId: "development",
        executionId: devExecutionId,
        error: { code: "REMEDIATION_VERIFICATION_FAILED", message: "Build or regression tests failed in remediation worktree" },
      });
      throw new Error("Remediation build or regression tests failed");
    }
    orchestrator.completeStepExecution({
      workflowRunId,
      stepId: "development",
      executionId: devExecutionId,
      output: {
        originWorkflowRunId: ORIGIN_WORKFLOW_RUN_ID,
        originDeveloperExecutionId: ORIGIN_DEVELOPER_EXECUTION_ID,
        originFailedCodeReviewExecutionId: ORIGIN_FAILED_REVIEW_EXECUTION_ID,
        originCodeReviewExecutionId: ORIGIN_REVIEW_EXECUTION_ID,
        actualChangedFiles: changedFiles,
        patchApplied: true,
        diff,
        buildResult: devBuild.status,
        testResult: devTests.status,
        testSummary: devTests.summary,
      },
    });

    // Build backends against the NEW remediation worktree (local Ollama only).
    const graph = buildRepositoryGraph(repositoryRoot);
    const approvedTestIds = graph.files.filter((file) => file.kind === "test").map((file) => file.id);
    const qaBackend = new QaTestIntelligenceBackend({ repositoryRoot, approvedTestIds });
    const securityBackend = new SecurityAnalystBackend({ repositoryRoot });
    const performanceBackend = new PerformanceResilienceBackend({ repositoryRoot });
    const reviewBackend = new CodeReviewDebateBackend({ repositoryRoot, diagnosticOutputDir });
    const recoveryBackend = new RecoveryDocumentationBackend({ workflowStore, executionStore, recoveryReconciler });
    const managerBackend = new EngineeringManagerBackend({ executionStore });
    const adapter = new AgentExecutionAdapter(orchestrator, qaBackend);

    // Phase 3.1 — QA & Test Intelligence
    const qaRes = await adapter.execute(
      {
        workflowRunId,
        stepId: "qa-validation",
        correlationId: `stage-4-11-3-8:${workflowRunId}:qa-validation`,
        input: {
          requirementReferences: REMEDIATION_REQUIREMENTS,
          changedFiles,
          context: `Linked remediation workflow from ${ORIGIN_WORKFLOW_RUN_ID}. Developer remediation execution ${devExecutionId} fixed non-finite now and null/string expiresAt checks and added regression tests.`,
        },
      },
      { backend: qaBackend, outputSchema: QaAnalysisSchema },
    );
    if (qaRes.status !== "succeeded") {
      throw new Error(`QA validation failed: ${qaRes.execution.error?.code}: ${qaRes.execution.error?.message}`);
    }
    const verifiedTestResults = formatVerifiedTestResults(qaRes.execution.output);

    // Phase 3.2 — Security & Red-Team
    const securityRes = await adapter.execute(
      {
        workflowRunId,
        stepId: "security-validation",
        correlationId: `stage-4-11-3-8:${workflowRunId}:security-validation`,
        input: {
          scannedFilePaths: ["src/password-reset.js"],
          context: `Analyze remediated src/password-reset.js from execution ${devExecutionId} (linked to ${ORIGIN_WORKFLOW_RUN_ID}).`,
        },
      },
      { backend: securityBackend, outputSchema: SecurityAnalysisSchema },
    );
    if (securityRes.status !== "succeeded") {
      throw new Error(`Security validation failed: ${securityRes.execution.error?.code}: ${securityRes.execution.error?.message}`);
    }

    // Phase 3.3 — Performance & Resilience (no fabricated benchmark evidence)
    const perfRes = await adapter.execute(
      {
        workflowRunId,
        stepId: "performance-validation",
        correlationId: `stage-4-11-3-8:${workflowRunId}:performance-validation`,
        input: {
          scannedFiles: ["src/password-reset.js"],
          context: "No benchmark evidence is supplied; report measured performance only if persisted benchmark evidence exists.",
        },
      },
      { backend: performanceBackend, outputSchema: PerformanceResilienceOutputSchema },
    );
    if (perfRes.status !== "succeeded") {
      throw new Error(`Performance validation failed: ${perfRes.execution.error?.code}: ${perfRes.execution.error?.message}`);
    }

    // Phase 3.4 — Code Review & Debate (actual diff + requirements + verified test results)
    const reviewRes = await adapter.execute(
      {
        workflowRunId,
        stepId: "code-review",
        correlationId: `stage-4-11-3-8:${workflowRunId}:code-review`,
        input: {
          commitOrDiffReference: `worktree:${branch}@${commitSha.slice(0, 12)}`,
          diff,
          requirements: REMEDIATION_REQUIREMENTS,
          ...(verifiedTestResults.length > 0 ? { verifiedTestResults } : {}),
        },
      },
      { backend: reviewBackend, outputSchema: CodeReviewOutputSchema },
    );
    if (reviewRes.status !== "succeeded") {
      throw new Error(`Code Review failed: ${reviewRes.execution.error?.code}: ${reviewRes.execution.error?.message}`);
    }
    const reviewOutput = isRecord(reviewRes.execution.output) ? reviewRes.execution.output : {};
    const reviewVerdict = typeof reviewOutput.verdict === "string" ? reviewOutput.verdict : "UNKNOWN";

    // Strict blocking check: REQUEST_CHANGES or NEEDS_HUMAN_REVIEW blocks release progression.
    let releaseStatus: string = "blocked_by_code_review";
    let releaseExecId: string | null = null;
    let recoveryExecId: string | null = null;
    let managerExecId: string | null = null;

    if (reviewVerdict === "APPROVE") {
      // Phase 5 — Honest CI/CD checks inside the remediation worktree (no overwrite of main repo's SonarCloud dashboard).
      const relStart = orchestrator.startStepExecution({
        workflowRunId,
        stepId: "release-validation",
        correlationId: `stage-4-11-3-8:${workflowRunId}:release-validation`,
        input: {
          repository: repositoryRoot,
          branch,
          commitSha,
          sonarAnalysisId: null,
          qualityGateStatus: "NONE",
          context: "Disposable worktree runs build, test, and coverage locally; SonarQube Cloud analysis is run separately against devguard-ai so bhavyasree19 dashboard history is not overwritten.",
        },
      });
      releaseExecId = relStart.execution.executionId;
      const relBuild = runAllowlistedNodeCheck("build", repositoryRoot);
      const relTest = runAllowlistedNodeCheck("test:coverage", repositoryRoot);
      const lcovExists = existsSync(join(repositoryRoot, "coverage", "lcov.info"));
      const relOutput = CicdReleaseOutputSchema.parse({
        releaseAssessmentId: releaseExecId,
        repository: repositoryRoot,
        branch,
        commitSha,
        buildResult: relBuild.status,
        testResult: relTest.status,
        coverageEvidence: { lcovAvailable: lcovExists, file: lcovExists ? "coverage/lcov.info" : null },
        sonarAnalysisId: null,
        qualityGateStatus: "NONE",
        securityFindings: Array.isArray((securityRes.execution.output as Record<string, unknown>)?.findings)
          ? ((securityRes.execution.output as Record<string, unknown>).findings as Array<Record<string, unknown>>).map((f) => `${String(f.severity)}: ${String(f.findingId)} (${String(f.confirmationStatus)})`)
          : [],
        releaseBlockers: [
          ...(relBuild.status !== "passed" ? ["Build failed"] : []),
          ...(relTest.status !== "passed" ? ["Tests failed"] : []),
          "Dedicated SonarQube Cloud project key is not configured for disposable worktree (main project bhavyasree19 analyzed separately).",
        ],
        recommendations: ["Run SonarQube Cloud analysis against devguard-ai main repo; configure a separate project key if scanning disposable fixtures remotely."],
        evidenceReferences: [
          `build:${relBuild.status}`,
          `test:${relTest.status}`,
          `coverage:${lcovExists ? "coverage/lcov.info" : "unavailable"}`,
        ],
        readinessVerdict: relBuild.status === "passed" && relTest.status === "passed" ? "NEEDS_HUMAN_APPROVAL" : "BLOCKED",
      });
      orchestrator.completeStepExecution({
        workflowRunId,
        stepId: "release-validation",
        executionId: releaseExecId,
        output: relOutput,
      });
      releaseStatus = relOutput.readinessVerdict;

      const recRes = await adapter.execute(
        {
          workflowRunId,
          stepId: "recovery-documentation",
          correlationId: `stage-4-11-3-8:${workflowRunId}:recovery-documentation`,
          input: { workflowRunId },
        },
        { backend: recoveryBackend, outputSchema: RecoveryDocumentationOutputSchema },
      );
      if (recRes.status === "succeeded") recoveryExecId = recRes.executionId;

      const allNow = executionStore.listExecutionsByWorkflow(workflowRunId);
      const mgrRes = await adapter.execute(
        {
          workflowRunId,
          stepId: "manager-final",
          correlationId: `stage-4-11-3-8:${workflowRunId}:manager-final`,
          input: {
            workflowRunId,
            agentResults: REMEDIATION_WORKFLOW_DEFINITION.steps.map((step) => {
              const stored = allNow.find((e) => e.execution.stepId === step.id);
              const status = stored?.execution.status === "succeeded" ? "completed" as const
                : stored?.execution.status === "failed" ? "failed" as const
                : stored ? "pending" as const : "not_attempted" as const;
              return {
                agentId: `${step.id}:${step.agentId}`,
                executionId: stored?.execution.executionId ?? null,
                status,
                evidenceReferences: stored ? [`execution:${stored.execution.executionId}:revision:${stored.revision}`] : [],
              };
            }),
            context: JSON.stringify({ originWorkflowRunId: ORIGIN_WORKFLOW_RUN_ID, originCodeReviewExecutionId: ORIGIN_REVIEW_EXECUTION_ID }),
          },
        },
        { backend: managerBackend, outputSchema: EngineeringManagerOutputSchema },
      );
      if (mgrRes.status === "succeeded") managerExecId = mgrRes.executionId;
    }

    // Close and reopen SQLite for restart verification.
    workflowStore.close();
    executionStore.close();
    coordinator.close();

    verification = new OrchestrationTransactionCoordinator(databasePath);
    const originAfter = verification.runInTransaction((ctx) =>
      ctx.execution.listExecutionsByWorkflow(ORIGIN_WORKFLOW_RUN_ID));
    const originUnchanged = originAfter.length === originSnapshot.length &&
      originSnapshot.every((expected, i) => {
        const actual = originAfter[i];
        return actual.execution.executionId === expected.executionId &&
          actual.execution.status === expected.status &&
          actual.execution.attempt === expected.attempt &&
          actual.revision === expected.revision;
      });
    const newWfState = verification.runInTransaction((ctx) =>
      ctx.workflow.getWorkflowState(workflowRunId));
    const newExecutions = verification.runInTransaction((ctx) =>
      ctx.execution.listExecutionsByWorkflow(workflowRunId));

    const summary = {
      databasePath,
      schemaVersion,
      originWorkflowRunId: ORIGIN_WORKFLOW_RUN_ID,
      originHistoryUnchanged: originUnchanged,
      newWorkflowRunId: workflowRunId,
      worktreePath: repositoryRoot,
      branch,
      baselineCommitSha: commitSha,
      remediationExecutionId: devExecutionId,
      lineage: {
        parentWorkflowRunId: ORIGIN_WORKFLOW_RUN_ID,
        originDeveloperExecutionId: ORIGIN_DEVELOPER_EXECUTION_ID,
        originFailedCodeReviewExecutionId: ORIGIN_FAILED_REVIEW_EXECUTION_ID,
        originCodeReviewExecutionId: ORIGIN_REVIEW_EXECUTION_ID,
      },
      diff,
      changedFiles,
      qa: { executionId: qaRes.executionId, status: qaRes.status, output: qaRes.execution.output },
      security: { executionId: securityRes.executionId, status: securityRes.status, output: securityRes.execution.output },
      performance: { executionId: perfRes.executionId, status: perfRes.status, output: perfRes.execution.output },
      codeReview: { executionId: reviewRes.executionId, status: reviewRes.status, verdict: reviewVerdict, output: reviewRes.execution.output },
      release: { executionId: releaseExecId, status: releaseStatus },
      recoveryDocumentation: { executionId: recoveryExecId },
      engineeringManager: { executionId: managerExecId },
      persistedWorkflowStatus: newWfState.state.status,
      completedStepIds: newWfState.state.completedStepIds,
      nextEligibleStep: newWfState.state.nextStepId,
      executionCount: newExecutions.length,
    };
    const evidenceFile = join(artifactDir, `stage-4-11-3-8-${stamp}-${shortId}.json`);
    writeFileSync(evidenceFile, `${JSON.stringify(summary, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    console.log(JSON.stringify({ ...summary, evidenceFile }, null, 2));
  } finally {
    try { workflowStore.close(); } catch { /* already closed */ }
    try { executionStore.close(); } catch { /* already closed */ }
    try { coordinator.close(); } catch { /* already closed */ }
    verification?.close();
  }
}

main().catch((error: unknown) => {
  console.error(redactDiagnostic(error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
