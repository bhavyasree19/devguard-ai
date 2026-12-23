import "dotenv/config";
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ZodType } from "zod";
import { AgentRegistry } from "../src/orchestration/agent-registry";
import {
  CICD_RELEASE_AGENT_ID,
  CODE_REVIEW_DEBATE_AGENT_ID,
  ENGINEERING_MANAGER_AGENT_ID,
  PERFORMANCE_RESILIENCE_AGENT_ID,
  QA_TEST_INTELLIGENCE_AGENT_ID,
  RECOVERY_DOCUMENTATION_AGENT_ID,
  SECURITY_RED_TEAM_AGENT_ID,
  registerAllDevguardAgents,
} from "../src/orchestration/agent-definitions";
import { QaAnalysisSchema } from "../src/orchestration/contracts/qa-test-intelligence";
import { SecurityAnalysisSchema } from "../src/orchestration/contracts/security-analyst";
import {
  CicdReleaseOutputSchema,
  CodeReviewOutputSchema,
  EngineeringManagerOutputSchema,
  PerformanceResilienceOutputSchema,
  RecoveryDocumentationOutputSchema,
} from "../src/orchestration/contracts/stage-4-10";
import { EngineeringWorkflowCoordinator } from "../src/orchestration/engineering-coordinator";
import { ENGINEERING_WORKFLOW_DEFINITION } from "../src/orchestration/engineering-workflow";
import { CicdReleaseBackend } from "../src/orchestration/execution/cicd-release-backend";
import { CodeReviewDebateBackend } from "../src/orchestration/execution/code-review-debate-backend";
import { EngineeringManagerBackend } from "../src/orchestration/execution/engineering-manager-backend";
import { ExecutionJsonValueSchema } from "../src/orchestration/execution/execution-contracts";
import { PerformanceResilienceBackend } from "../src/orchestration/execution/performance-resilience-backend";
import { QaTestIntelligenceBackend } from "../src/orchestration/execution/qa-test-intelligence-backend";
import { RecoveryDocumentationBackend } from "../src/orchestration/execution/recovery-documentation-backend";
import { SecurityAnalystBackend } from "../src/orchestration/execution/security-analyst-backend";
import { AgentExecutionAdapter } from "../src/orchestration/agent-execution-adapter";
import { OrchestrationTransactionCoordinator } from "../src/orchestration/persistence/orchestration-transaction-coordinator";
import { SqliteExecutionStore } from "../src/orchestration/persistence/sqlite-execution-store";
import { SqliteWorkflowStore } from "../src/orchestration/persistence/sqlite-store";
import type { StoredExecution } from "../src/orchestration/persistence/execution-store";
import { WorkflowExecutionOrchestrator } from "../src/orchestration/workflow-execution-orchestrator";
import { RecoveryReconciler } from "../src/orchestration/recovery-reconciler";
import { buildRepositoryGraph } from "../src/tools/repository-graph/repository-graph";
import { redactSecrets } from "../src/tools/sonar/secret-redaction";

interface Runtime {
  readonly coordinator: OrchestrationTransactionCoordinator;
  readonly workflowStore: SqliteWorkflowStore;
  readonly executionStore: SqliteExecutionStore;
  readonly orchestrator: WorkflowExecutionOrchestrator;
  readonly engineering: EngineeringWorkflowCoordinator;
  readonly reviewBackend: CodeReviewDebateBackend;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function strings(value: unknown): string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string")
    ? [...value]
    : [];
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

function gitRevision(cwd: string): string | null {
  try {
    return git(["rev-parse", "--verify", "HEAD"], cwd);
  } catch (error) {
    if (isRecord(error) &&
      error.status === 128 &&
      typeof error.stderr === "string" &&
      error.stderr.trim() === "fatal: Needed a single revision") {
      return null;
    }
    throw error;
  }
}

function latestForStep(
  executions: readonly StoredExecution[],
  stepId: string,
): StoredExecution | undefined {
  return executions
    .filter((stored) => stored.execution.stepId === stepId)
    .sort((left, right) =>
      right.execution.attempt - left.execution.attempt ||
      (right.execution.startedAt ?? "").localeCompare(left.execution.startedAt ?? ""))[0];
}

function requireSuccessfulOutput(
  executions: readonly StoredExecution[],
  stepId: string,
): Record<string, unknown> {
  const stored = latestForStep(executions, stepId);
  if (!stored || stored.execution.status !== "succeeded" || !isRecord(stored.execution.output)) {
    throw new Error(`Persisted successful output for "${stepId}" is missing or invalid`);
  }
  return stored.execution.output;
}

function formatVerifiedTestResults(qaOutput: Record<string, unknown>): string[] {
  const executionResults = Array.isArray(qaOutput.executionResults) ? qaOutput.executionResults : [];
  const lines: string[] = [];
  for (const entry of executionResults) {
    if (!isRecord(entry) || typeof entry.testId !== "string" || typeof entry.status !== "string") continue;
    const cases = Array.isArray(entry.cases) ? entry.cases : [];
    const passedCount = cases.filter((c) => isRecord(c) && c.status === "passed").length;
    lines.push(`${entry.testId}: ${entry.status}${cases.length > 0 ? ` (${passedCount}/${cases.length} cases passed)` : ""}`);
  }
  return lines;
}

function validateSchemaVersion(databasePath: string): number {
  if (!existsSync(databasePath)) throw new Error(`SQLite database does not exist: ${databasePath}`);
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const row = database.prepare(
      "SELECT schema_version FROM schema_metadata WHERE singleton_id = 1",
    ).get();
    if (!row || typeof row.schema_version !== "number" || row.schema_version !== 4) {
      throw new Error(`Expected schema version 4, found ${String(row?.schema_version)}`);
    }
    return row.schema_version;
  } finally {
    database.close();
  }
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

function createRuntime(databasePath: string, repositoryRoot: string, diagnosticOutputDir: string): Runtime {
  const coordinator = new OrchestrationTransactionCoordinator(databasePath);
  const workflowStore = new SqliteWorkflowStore(coordinator.rawDatabase());
  const executionStore = new SqliteExecutionStore(coordinator.rawDatabase());
  const recoveryReconciler = new RecoveryReconciler(coordinator, workflowStore, executionStore);
  const registry = new AgentRegistry();
  registerAllDevguardAgents(registry);
  const orchestrator = new WorkflowExecutionOrchestrator(registry, coordinator);
  const graph = buildRepositoryGraph(repositoryRoot);
  const approvedTestIds = graph.files
    .filter((file) => file.kind === "test")
    .map((file) => file.id);
  const qaBackend = new QaTestIntelligenceBackend({ repositoryRoot, approvedTestIds });
  const securityBackend = new SecurityAnalystBackend({ repositoryRoot });
  const performanceBackend = new PerformanceResilienceBackend({ repositoryRoot });
  const reviewBackend = new CodeReviewDebateBackend({ repositoryRoot, diagnosticOutputDir });
  const releaseBackend = new CicdReleaseBackend({ repositoryRoot });
  const recoveryBackend = new RecoveryDocumentationBackend({
    workflowStore,
    executionStore,
    recoveryReconciler,
  });
  const managerBackend = new EngineeringManagerBackend({ executionStore });
  const backends = new Map([
    [QA_TEST_INTELLIGENCE_AGENT_ID, qaBackend],
    [SECURITY_RED_TEAM_AGENT_ID, securityBackend],
    [PERFORMANCE_RESILIENCE_AGENT_ID, performanceBackend],
    [CODE_REVIEW_DEBATE_AGENT_ID, reviewBackend],
    [CICD_RELEASE_AGENT_ID, releaseBackend],
    [RECOVERY_DOCUMENTATION_AGENT_ID, recoveryBackend],
    [ENGINEERING_MANAGER_AGENT_ID, managerBackend],
  ]);
  const outputSchemas = new Map<string, ZodType>([
    [QA_TEST_INTELLIGENCE_AGENT_ID, QaAnalysisSchema],
    [SECURITY_RED_TEAM_AGENT_ID, SecurityAnalysisSchema],
    [PERFORMANCE_RESILIENCE_AGENT_ID, PerformanceResilienceOutputSchema],
    [CODE_REVIEW_DEBATE_AGENT_ID, CodeReviewOutputSchema],
    [CICD_RELEASE_AGENT_ID, CicdReleaseOutputSchema],
    [RECOVERY_DOCUMENTATION_AGENT_ID, RecoveryDocumentationOutputSchema],
    [ENGINEERING_MANAGER_AGENT_ID, EngineeringManagerOutputSchema],
  ]);
  const engineering = new EngineeringWorkflowCoordinator({
    orchestrator,
    adapter: new AgentExecutionAdapter(orchestrator, qaBackend),
    coordinator,
    backends,
    outputSchemas,
    recoveryReconciler,
  });
  return { coordinator, workflowStore, executionStore, orchestrator, engineering, reviewBackend };
}

function closeRuntime(runtime: Runtime): void {
  runtime.workflowStore.close();
  runtime.executionStore.close();
  runtime.coordinator.close();
}

async function main(): Promise<void> {
  const [databaseArgument, workflowRunId, worktreeArgument] = process.argv.slice(2);
  if (!databaseArgument || !workflowRunId || !worktreeArgument) {
    throw new Error(
      "Usage: npx tsx scripts/resume-stage-4-11-3-7.ts <existing-schema-v4-db> <workflowRunId> <developer-worktree>",
    );
  }

  const databasePath = resolve(databaseArgument);
  const repositoryRoot = resolve(worktreeArgument);
  const diagnosticOutputDir = join(dirname(databasePath), "diagnostics");
  const schemaVersion = validateSchemaVersion(databasePath);
  const branch = git(["branch", "--show-current"], repositoryRoot);
  if (branch === "main" || branch === "master") {
    throw new Error("Resume refuses to run on main or master");
  }
  const commitSha = gitRevision(repositoryRoot) ?? "uncommitted-working-tree";
  const developerDiff = git(["diff", "--no-ext-diff", "--unified=3"], repositoryRoot);
  if (!developerDiff.trim()) throw new Error("No actual Developer Git diff is present in the retained worktree");

  let runtime: Runtime | undefined = createRuntime(databasePath, repositoryRoot, diagnosticOutputDir);
  let verification: OrchestrationTransactionCoordinator | undefined;
  try {
    const priorExecutions = runtime.executionStore.listExecutionsByWorkflow(workflowRunId);
    const completedBefore = [
      "requirements",
      "architecture-impact",
      "manager-plan",
      "development",
      "qa-validation",
      "security-validation",
      "performance-validation",
    ];
    const priorSnapshot = completedBefore.map((stepId) => {
      const stored = latestForStep(priorExecutions, stepId);
      if (!stored || stored.execution.status !== "succeeded") {
        throw new Error(`Expected completed execution for "${stepId}"`);
      }
      return {
        stepId,
        executionId: stored.execution.executionId,
        status: stored.execution.status,
        attempt: stored.execution.attempt,
        revision: stored.revision,
      };
    });

    const failedReview = latestForStep(priorExecutions, "code-review");
    if (!failedReview || failedReview.execution.status !== "failed") {
      throw new Error("Expected code-review to be in failed status before retrying");
    }

    const productOutput = requireSuccessfulOutput(priorExecutions, "requirements");
    const qaOutput = requireSuccessfulOutput(priorExecutions, "qa-validation");
    const developerOutput = requireSuccessfulOutput(priorExecutions, "development");
    const acceptanceCriteria = strings(productOutput.acceptanceCriteria);
    const requirementReferences = acceptanceCriteria.length > 0
      ? acceptanceCriteria
      : typeof productOutput.summary === "string"
        ? [productOutput.summary]
        : [];
    if (requirementReferences.length === 0) {
      throw new Error("No usable requirements found in persisted Product Analyst output");
    }
    const verifiedTestResults = formatVerifiedTestResults(qaOutput);

    const reviewInput = {
      commitOrDiffReference: `working-tree:${commitSha}`,
      diff: developerDiff,
      requirements: requirementReferences,
      ...(verifiedTestResults.length > 0 ? { verifiedTestResults } : {}),
    };

    // Phase 3: Retry Code Review via existing orchestrator retry semantics (new executionId, attempt+1, parentExecutionId).
    const startedRetry = runtime.orchestrator.retryStepExecution({
      workflowRunId,
      stepId: "code-review",
      correlationId: `stage-4-11-3-7-retry:${workflowRunId}:code-review`,
      remediationReason: "Retry Code Review using the persisted Developer diff and verified QA results",
      input: reviewInput,
    });
    const retryExecutionId = startedRetry.execution.executionId;
    const retryResult = await runtime.reviewBackend.execute({
      workflowRunId,
      stepId: "code-review",
      executionId: retryExecutionId,
      agentId: CODE_REVIEW_DEBATE_AGENT_ID,
      correlationId: `stage-4-11-3-7-retry:${workflowRunId}:code-review`,
      input: reviewInput,
      signal: new AbortController().signal,
    });

    let retryStatus: string;
    let retryError: { code: string; message: string } | null = null;
    let reviewOutput: Record<string, unknown> | null = null;
    if (retryResult.outcome === "succeeded") {
      const validated = CodeReviewOutputSchema.safeParse(retryResult.output);
      if (!validated.success) {
        const message = `Agent output failed CodeReviewOutputSchema: ${validated.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`;
        runtime.orchestrator.failStepExecution({
          workflowRunId,
          stepId: "code-review",
          executionId: retryExecutionId,
          error: { code: "INVALID_AGENT_OUTPUT", message },
        });
        retryStatus = "failed";
        retryError = { code: "INVALID_AGENT_OUTPUT", message };
      } else {
        const jsonOutput = ExecutionJsonValueSchema.parse(validated.data);
        runtime.orchestrator.completeStepExecution({
          workflowRunId,
          stepId: "code-review",
          executionId: retryExecutionId,
          output: jsonOutput,
        });
        retryStatus = "succeeded";
        reviewOutput = validated.data as unknown as Record<string, unknown>;
      }
    } else if (retryResult.outcome === "failed") {
      runtime.orchestrator.failStepExecution({
        workflowRunId,
        stepId: "code-review",
        executionId: retryExecutionId,
        error: retryResult.error,
      });
      retryStatus = "failed";
      retryError = retryResult.error;
    } else {
      throw new Error(`Code Review retry returned aborted: ${retryResult.reason}`);
    }

    // Phase 4: Continue downstream ONLY if Code Review succeeded.
    let continuation: {
      status: string;
      detail: string | null;
      steps: readonly { status: string; stepId: string; executionId?: string }[];
    } | null = null;
    if (retryStatus === "succeeded") {
      const cont = await runtime.engineering.continueFromDeveloperSuccess({
        workflowRunId,
        correlationId: `stage-4-11-3-7-downstream:${workflowRunId}`,
        inputForStep(stepId, executions) {
          const byStep = new Map(ENGINEERING_WORKFLOW_DEFINITION.steps.map((step) => [
            step.id,
            latestForStep(executions, step.id),
          ]));
          const stepOutput = (id: string) => requireSuccessfulOutput(executions, id);
          switch (stepId) {
            case "release-validation":
              return {
                repository: repositoryRoot,
                branch,
                commitSha,
                context: "Use only build, test and Sonar results produced by the fixed backend commands. The worktree is intentionally uncommitted.",
              };
            case "recovery-documentation":
              return { workflowRunId };
            case "manager-final": {
              const agentResults = ENGINEERING_WORKFLOW_DEFINITION.steps.map((step) => {
                const stored = byStep.get(step.id);
                const status = stored?.execution.status === "succeeded"
                  ? "completed" as const
                  : stored?.execution.status === "failed" || stored?.execution.status === "cancelled"
                    ? "failed" as const
                    : stored
                      ? "pending" as const
                      : "not_attempted" as const;
                return {
                  agentId: `${step.id}:${step.agentId}`,
                  executionId: stored?.execution.executionId ?? null,
                  status,
                  evidenceReferences: stored
                    ? [`execution:${stored.execution.executionId}:revision:${stored.revision}`]
                    : [],
                };
              });
              return {
                workflowRunId,
                agentResults,
                context: JSON.stringify({
                  product: stepOutput("requirements").summary,
                  architecture: stepOutput("architecture-impact").narrativeSummary,
                  developerExecutionId: developerOutput.taskId ?? null,
                }),
              };
            }
            default:
              throw new Error(`Unexpected downstream step "${stepId}"`);
          }
        },
      });
      continuation = {
        status: cont.status,
        detail: cont.detail ? redactDiagnostic(cont.detail) : null,
        steps: cont.steps,
      };
    }

    // Phase 5: Close and reopen SQLite for restart verification.
    closeRuntime(runtime);
    runtime = undefined;

    validateSchemaVersion(databasePath);
    verification = new OrchestrationTransactionCoordinator(databasePath);
    const finalWorkflow = verification.runInTransaction((ctx) =>
      ctx.workflow.getWorkflowState(workflowRunId));
    const allExecutions = verification.runInTransaction((ctx) =>
      ctx.execution.listExecutionsByWorkflow(workflowRunId));

    const unchangedChecks = priorSnapshot.map((expected) => {
      const matching = allExecutions.filter((e) => e.execution.stepId === expected.stepId);
      const exact = matching.length === 1 &&
        matching[0].execution.executionId === expected.executionId &&
        matching[0].execution.status === expected.status &&
        matching[0].execution.attempt === expected.attempt &&
        matching[0].revision === expected.revision;
      return { ...expected, unchanged: exact, count: matching.length };
    });

    const reviewExecutions = allExecutions
      .filter((e) => e.execution.stepId === "code-review")
      .sort((a, b) => a.execution.attempt - b.execution.attempt)
      .map((e) => ({
        executionId: e.execution.executionId,
        status: e.execution.status,
        attempt: e.execution.attempt,
        isRetry: e.execution.isRetry,
        parentExecutionId: e.execution.parentExecutionId ?? null,
        error: e.execution.error ?? null,
        verdict: isRecord(e.execution.output) ? e.execution.output.verdict ?? null : null,
      }));

    const downstreamExecutions = allExecutions
      .filter((e) => ["release-validation", "recovery-documentation", "manager-final"].includes(e.execution.stepId))
      .map((e) => ({
        stepId: e.execution.stepId,
        agentId: e.execution.agentId,
        executionId: e.execution.executionId,
        status: e.execution.status,
        attempt: e.execution.attempt,
        parentExecutionId: e.execution.parentExecutionId ?? null,
        output: e.execution.output ?? null,
        error: e.execution.error ?? null,
      }));

    const report = {
      databasePath,
      schemaVersion,
      workflowRunId,
      worktreePath: repositoryRoot,
      branch,
      originalFailedReviewExecutionId: failedReview.execution.executionId,
      retryReviewExecutionId: retryExecutionId,
      retryStatus,
      retryError,
      retryReviewVerdict: reviewOutput?.verdict ?? null,
      retryReviewOutput: reviewOutput,
      continuation,
      restartVerification: {
        databaseClosedAndReopened: true,
        allPriorExecutionsUnchanged: unchangedChecks.every((c) => c.unchanged),
        priorChecks: unchangedChecks,
        codeReviewHistory: reviewExecutions,
        downstreamExecutions,
        persistedWorkflowStatus: finalWorkflow.state.status,
        nextEligibleStep: finalWorkflow.state.status === "completed" ? null : finalWorkflow.state.nextStepId,
        completedStepIds: finalWorkflow.state.completedStepIds,
      },
    };
    const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
    const evidenceFile = join(dirname(databasePath), `stage-4-11-3-7-${stamp}-${retryExecutionId.slice(0, 8)}.json`);
    writeFileSync(evidenceFile, `${JSON.stringify(report, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    console.log(JSON.stringify({ ...report, evidenceFile }, null, 2));
    if (retryStatus !== "succeeded" || (continuation && continuation.status !== "completed")) {
      process.exitCode = 1;
    }
  } finally {
    if (runtime) closeRuntime(runtime);
    verification?.close();
  }
}

main().catch((error: unknown) => {
  console.error(redactDiagnostic(error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});

