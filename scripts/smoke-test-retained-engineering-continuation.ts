import "dotenv/config";
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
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
import { ArchitectureImpactAnalysisSchema } from "../src/orchestration/contracts/architecture-analyst";
import { ProductAnalystAnalysisSchema } from "../src/orchestration/contracts/product-analyst";
import { SecurityAnalysisSchema } from "../src/orchestration/contracts/security-analyst";
import { QaAnalysisSchema } from "../src/orchestration/contracts/qa-test-intelligence";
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
  readonly engineering: EngineeringWorkflowCoordinator;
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

function validateSchemaVersion(databasePath: string): number {
  if (!existsSync(databasePath)) throw new Error(`SQLite database does not exist: ${databasePath}`);
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const row = database.prepare(
      "SELECT schema_version FROM schema_metadata WHERE singleton_id = 1",
    ).get();
    if (!row || typeof row.schema_version !== "number") {
      throw new Error("SQLite schema version metadata is missing");
    }
    if (row.schema_version !== 4) {
      throw new Error(`Expected schema version 4, found ${row.schema_version}`);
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

function createRuntime(databasePath: string, repositoryRoot: string): Runtime {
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
  const reviewBackend = new CodeReviewDebateBackend({ repositoryRoot });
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
  return { coordinator, workflowStore, executionStore, engineering };
}

function closeRuntime(runtime: Runtime): void {
  runtime.workflowStore.close();
  runtime.executionStore.close();
  runtime.coordinator.close();
}

function countByStep(executions: readonly StoredExecution[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const stored of executions) {
    counts.set(stored.execution.stepId, (counts.get(stored.execution.stepId) ?? 0) + 1);
  }
  return counts;
}

async function main(): Promise<void> {
  const [databaseArgument, workflowRunId, worktreeArgument] = process.argv.slice(2);
  if (!databaseArgument || !workflowRunId || !worktreeArgument) {
    throw new Error(
      "Usage: npx tsx scripts/smoke-test-retained-engineering-continuation.ts <existing-schema-v4-db> <workflowRunId> <developer-worktree>",
    );
  }

  const databasePath = resolve(databaseArgument);
  const repositoryRoot = resolve(worktreeArgument);
  const schemaVersion = validateSchemaVersion(databasePath);
  const branch = git(["branch", "--show-current"], repositoryRoot);
  if (branch === "main" || branch === "master") {
    throw new Error("Continuation refuses to run on main or master");
  }
  const commitSha = gitRevision(repositoryRoot) ?? "uncommitted-working-tree";
  const developerDiff = git(["diff", "--no-ext-diff", "--unified=3"], repositoryRoot);
  if (!developerDiff.trim()) throw new Error("No actual Developer Git diff is present in the retained worktree");

  const initialRuntime = createRuntime(databasePath, repositoryRoot);
  let runtime: Runtime | undefined = initialRuntime;
  let finalVerification: OrchestrationTransactionCoordinator | undefined;
  try {
    const initial = runtime.coordinator.runInTransaction((context) =>
      context.workflow.getWorkflowState(workflowRunId));
    const developerState = initial.state.stepStates.find((step) => step.stepId === "development");
    if (!developerState?.executionId || developerState.status !== "completed") {
      throw new Error("Persisted workflow does not contain a completed Developer step");
    }
    const developerExecution = runtime.coordinator.runInTransaction((context) =>
      context.execution.getExecution(developerState.executionId!));
    if (developerExecution.execution.status !== "succeeded" ||
      developerExecution.execution.workflowRunId !== workflowRunId ||
      developerExecution.execution.stepId !== "development") {
      throw new Error("Persisted Developer execution is not a successful record for this workflow step");
    }
    if (!isRecord(developerExecution.execution.output)) {
      throw new Error("Persisted Developer output is not an object");
    }
    const changedFiles = strings(developerExecution.execution.output.actualChangedFiles)
      .map((path) => path.replace(/\\/g, "/"))
      .sort();
    const changedByGit = git(["diff", "--name-only"], repositoryRoot)
      .split(/\r?\n/)
      .filter(Boolean)
      .map((path) => path.replace(/\\/g, "/"))
      .sort();
    if (changedFiles.length === 0 || JSON.stringify(changedFiles) !== JSON.stringify(changedByGit)) {
      throw new Error("Current Git diff paths do not exactly match persisted Developer changed-file evidence");
    }

    const initialExecutions = runtime.executionStore.listExecutionsByWorkflow(workflowRunId);
    const previouslyCompletedStepIds = ["requirements", "architecture-impact", "manager-plan", "development"];
    const previousExecutionIds = new Map<string, string>();
    for (const stepId of previouslyCompletedStepIds) {
      const stored = latestForStep(initialExecutions, stepId);
      if (!stored || stored.execution.status !== "succeeded") {
        throw new Error(`Required completed execution for "${stepId}" is missing`);
      }
      previousExecutionIds.set(stepId, stored.execution.executionId);
    }
    if (runtime.engineering.inspectNextStep(workflowRunId) !== "qa-validation") {
      throw new Error("QA is not the next eligible step after the persisted Developer success");
    }
    const productOutput = requireSuccessfulOutput(initialExecutions, "requirements");
    const acceptanceCriteria = strings(productOutput.acceptanceCriteria);
    const requirementReferences = acceptanceCriteria.length > 0
      ? acceptanceCriteria
      : typeof productOutput.summary === "string"
        ? [productOutput.summary]
        : [];
    if (requirementReferences.length === 0) {
      throw new Error("Persisted Product Analyst output contains no usable requirement references");
    }

    const inputForStep = (
      stepId: string,
      executions: readonly StoredExecution[],
    ) => {
      const byStep = new Map(ENGINEERING_WORKFLOW_DEFINITION.steps.map((step) => [
        step.id,
        latestForStep(executions, step.id),
      ]));
      const stepOutput = (id: string) => requireSuccessfulOutput(executions, id);
      switch (stepId) {
        case "qa-validation":
          return {
            requirementReferences,
            changedFiles,
            context: `Developer execution ${developerExecution.execution.executionId} succeeded. The supplied worktree contains the exact real Git diff.`,
          };
        case "security-validation":
          return {
            scannedFilePaths: changedFiles,
            context: `Analyze files changed by persisted Developer execution ${developerExecution.execution.executionId}.`,
          };
        case "performance-validation":
          return {
            scannedFiles: changedFiles,
            context: "No benchmark evidence is supplied; report measured performance only if persisted benchmark evidence exists.",
          };
        case "code-review":
          return {
            commitOrDiffReference: `working-tree:${commitSha}`,
            diff: developerDiff,
            requirements: requirementReferences,
          };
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
              developerExecutionId: developerExecution.execution.executionId,
            }),
          };
        }
        default:
          throw new Error(`No downstream input builder exists for "${stepId}"`);
      }
    };

    const firstContinuation = await runtime.engineering.continueFromDeveloperSuccess({
      workflowRunId,
      correlationId: `engineering-retained-continuation:${workflowRunId}`,
      inputForStep,
      maxSteps: 1,
    });
    const firstStep = firstContinuation.steps[0];
    if (!firstStep) throw new Error("Coordinator did not persist an execution attempt for the first downstream step");

    closeRuntime(runtime);
    runtime = undefined;

    validateSchemaVersion(databasePath);
    runtime = createRuntime(databasePath, repositoryRoot);
    const afterRestart = runtime.coordinator.runInTransaction((context) =>
      context.workflow.getWorkflowState(workflowRunId));
    const afterRestartExecutions = runtime.executionStore.listExecutionsByWorkflow(workflowRunId);
    const countsBeforeRestart = countByStep(initialExecutions);
    const countsAfterRestart = countByStep(afterRestartExecutions);
    const completedExecutionIdsUnchanged = previouslyCompletedStepIds.every((stepId) => {
      const persisted = latestForStep(afterRestartExecutions, stepId);
      return persisted?.execution.executionId === previousExecutionIds.get(stepId) &&
        countsAfterRestart.get(stepId) === countsBeforeRestart.get(stepId);
    });
    if (!completedExecutionIdsUnchanged) {
      throw new Error("A previously completed execution ID or attempt count changed across the restart");
    }
    const firstStepPersisted = latestForStep(afterRestartExecutions, firstStep.stepId);
    if (!firstStepPersisted || firstStepPersisted.execution.executionId !==
      (firstStep.status === "succeeded" || firstStep.status === "failed" ? firstStep.executionId : "")) {
      throw new Error("The first downstream execution did not survive the SQLite restart");
    }

    let nextEligibleAfterRestart: string | null = null;
    let continuation = firstContinuation;
    if (firstContinuation.status === "paused" &&
      firstStep.stepId === "qa-validation" &&
      firstStep.status === "succeeded") {
      nextEligibleAfterRestart = runtime.engineering.inspectNextStep(workflowRunId);
      if (nextEligibleAfterRestart !== "security-validation") {
        throw new Error(`Expected Security after restart, found "${nextEligibleAfterRestart}"`);
      }
      const restOfContinuation = await runtime.engineering.continueFromDeveloperSuccess({
        workflowRunId,
        correlationId: `engineering-retained-continuation-resumed:${workflowRunId}`,
        inputForStep,
      });
      continuation = {
        ...restOfContinuation,
        steps: [...firstContinuation.steps, ...restOfContinuation.steps],
      };
    }

    closeRuntime(runtime);
    runtime = undefined;

    validateSchemaVersion(databasePath);
    finalVerification = new OrchestrationTransactionCoordinator(databasePath);
    const finalWorkflow = finalVerification.runInTransaction((context) =>
      context.workflow.getWorkflowState(workflowRunId));
    const persistedExecutions = finalVerification.runInTransaction((context) =>
      context.execution.listExecutionsByWorkflow(workflowRunId));
    const finalCounts = countByStep(persistedExecutions);
    const noCompletedStepRepeated = previouslyCompletedStepIds.every((stepId) =>
      finalCounts.get(stepId) === countsBeforeRestart.get(stepId)) &&
      finalCounts.get("qa-validation") === 1;
    if (!noCompletedStepRepeated) {
      throw new Error("Restart verification found a repeated completed baseline or QA execution");
    }
    const downstreamIds = new Set(ENGINEERING_WORKFLOW_DEFINITION.steps.slice(4).map((step) => step.id));
    const downstreamExecutions = persistedExecutions
      .filter((stored) => downstreamIds.has(stored.execution.stepId))
      .map((stored) => ({
        stepId: stored.execution.stepId,
        agentId: stored.execution.agentId,
        executionId: stored.execution.executionId,
        status: stored.execution.status,
        attempt: stored.execution.attempt,
        parentExecutionId: stored.execution.parentExecutionId ?? null,
      }));
    const finalNextEligibleStep = finalWorkflow.state.status === "completed"
      ? null
      : finalWorkflow.state.nextStepId;
    const report = {
      databasePath,
      schemaVersion,
      workflowRunId,
      worktreePath: repositoryRoot,
      branch,
      baselineRevision: gitRevision(repositoryRoot),
      priorDeveloperExecution: {
        executionId: developerExecution.execution.executionId,
        status: developerExecution.execution.status,
        attempt: developerExecution.execution.attempt,
        parentExecutionId: developerExecution.execution.parentExecutionId ?? null,
        actualChangedFiles: changedFiles,
      },
      firstDownstreamExecution: {
        stepId: firstStep.stepId,
        executionId: firstStep.status === "succeeded" || firstStep.status === "failed"
          ? firstStep.executionId
          : null,
        status: firstStep.status,
      },
      restartVerification: {
        databaseClosedAndReopened: true,
        completedExecutionIdsUnchanged,
        nextEligibleAfterRestart,
        noCompletedStepRepeated,
      },
      continuationStatus: continuation.status,
      continuationDetail: continuation.detail ? redactDiagnostic(continuation.detail) : null,
      continuationStepOrder: continuation.steps.map((step) => step.stepId),
      persistedWorkflowStatus: finalWorkflow.state.status,
      finalNextEligibleStep,
      completedStepIds: finalWorkflow.state.completedStepIds,
      downstreamExecutions,
      developerDiff,
    };
    const evidenceFile = join(dirname(databasePath), `continuation-${workflowRunId}.json`);
    writeFileSync(evidenceFile, `${JSON.stringify(report, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
    });
    console.log(JSON.stringify({ ...report, evidenceFile }, null, 2));
    if (continuation.status !== "completed") process.exitCode = 1;
  } finally {
    if (runtime) closeRuntime(runtime);
    finalVerification?.close();
  }
}

main().catch((error: unknown) => {
  console.error(redactDiagnostic(error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
