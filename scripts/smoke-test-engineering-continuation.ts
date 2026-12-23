import "dotenv/config";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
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
import { ENGINEERING_WORKFLOW_DEFINITION } from "../src/orchestration/engineering-workflow";
import { EngineeringWorkflowCoordinator } from "../src/orchestration/engineering-coordinator";
import { AgentExecutionAdapter } from "../src/orchestration/agent-execution-adapter";
import { WorkflowExecutionOrchestrator } from "../src/orchestration/workflow-execution-orchestrator";
import { RecoveryReconciler } from "../src/orchestration/recovery-reconciler";
import { buildRepositoryGraph } from "../src/tools/repository-graph/repository-graph";
import { QaAnalysisSchema } from "../src/orchestration/contracts/qa-test-intelligence";
import { SecurityAnalysisSchema } from "../src/orchestration/contracts/security-analyst";
import {
  CodeReviewOutputSchema,
  CicdReleaseOutputSchema,
  EngineeringManagerOutputSchema,
  PerformanceResilienceOutputSchema,
  RecoveryDocumentationOutputSchema,
} from "../src/orchestration/contracts/stage-4-10";
import { QaTestIntelligenceBackend } from "../src/orchestration/execution/qa-test-intelligence-backend";
import { SecurityAnalystBackend } from "../src/orchestration/execution/security-analyst-backend";
import { PerformanceResilienceBackend } from "../src/orchestration/execution/performance-resilience-backend";
import { CodeReviewDebateBackend } from "../src/orchestration/execution/code-review-debate-backend";
import { CicdReleaseBackend } from "../src/orchestration/execution/cicd-release-backend";
import { RecoveryDocumentationBackend } from "../src/orchestration/execution/recovery-documentation-backend";
import { EngineeringManagerBackend } from "../src/orchestration/execution/engineering-manager-backend";
import { OrchestrationTransactionCoordinator } from "../src/orchestration/persistence/orchestration-transaction-coordinator";
import { SqliteExecutionStore } from "../src/orchestration/persistence/sqlite-execution-store";
import { SqliteWorkflowStore } from "../src/orchestration/persistence/sqlite-store";
import type { StoredExecution } from "../src/orchestration/persistence/execution-store";
import { redactSecrets } from "../src/tools/sonar/secret-redaction";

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
  }).trim();
}

function gitRevision(cwd: string): string | null {
  try {
    return git(["rev-parse", "--verify", "HEAD"], cwd);
  } catch (error) {
    if (isRecord(error) && error.status === 1) return null;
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
      right.execution.startedAt.localeCompare(left.execution.startedAt))[0];
}

function requireSuccessfulOutput(
  executions: readonly StoredExecution[],
  stepId: string,
): Record<string, unknown> {
  const stored = latestForStep(executions, stepId);
  if (!stored || stored.execution.status !== "succeeded" || !isRecord(stored.execution.output)) {
    throw new Error(`Required persisted successful output for "${stepId}" is missing or invalid`);
  }
  return stored.execution.output;
}

function validateExistingSchemaV4(databasePath: string): void {
  if (!existsSync(databasePath)) {
    throw new Error(`Persisted SQLite database does not exist: ${databasePath}`);
  }
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const workflowStore = new SqliteWorkflowStore(database);
    workflowStore.close();
    const executionStore = new SqliteExecutionStore(database);
    executionStore.close();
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

async function main(): Promise<void> {
  const [databaseArgument, workflowRunId, repositoryArgument] = process.argv.slice(2);
  if (!databaseArgument || !workflowRunId || !repositoryArgument) {
    throw new Error(
      "Usage: npx tsx scripts/smoke-test-engineering-continuation.ts <existing-schema-v4-db> <workflowRunId> <developer-worktree>",
    );
  }

  const databasePath = resolve(databaseArgument);
  const repositoryRoot = resolve(repositoryArgument);
  validateExistingSchemaV4(databasePath);

  const branch = git(["branch", "--show-current"], repositoryRoot);
  if (branch === "main" || branch === "master") {
    throw new Error("Continuation smoke refuses to run on main or master");
  }
  const commitSha = gitRevision(repositoryRoot) ?? "uncommitted-working-tree";
  const diff = git(["diff", "--no-ext-diff", "--unified=3"], repositoryRoot);
  if (!diff.trim()) throw new Error("No actual Developer Git diff is present in the supplied worktree");

  let coordinator: OrchestrationTransactionCoordinator | undefined;
  let workflowStore: SqliteWorkflowStore | undefined;
  let executionStore: SqliteExecutionStore | undefined;
  let persistedVerification: OrchestrationTransactionCoordinator | undefined;
  try {
    coordinator = new OrchestrationTransactionCoordinator(databasePath);
    const initial = coordinator.runInTransaction((context) =>
      context.workflow.getWorkflowState(workflowRunId));
    const developerState = initial.state.stepStates.find((step) => step.stepId === "development");
    if (!developerState?.executionId || developerState.status !== "completed") {
      throw new Error("Persisted workflow does not contain a completed Developer step");
    }
    const developerExecution = coordinator.runInTransaction((context) =>
      context.execution.getExecution(developerState.executionId!));
    if (developerExecution.execution.status !== "succeeded") {
      throw new Error("Persisted Developer execution is not succeeded");
    }
    const developerOutput = developerExecution.execution.output;
    if (!isRecord(developerOutput)) throw new Error("Persisted Developer output is not an object");
    const changedFiles = strings(developerOutput.actualChangedFiles);
    if (changedFiles.length === 0) {
      throw new Error("Persisted Developer output contains no actualChangedFiles");
    }

    const changedByGit = git(["diff", "--name-only"], repositoryRoot)
      .split(/\r?\n/)
      .filter(Boolean)
      .map((path) => path.replace(/\\/g, "/"))
      .sort();
    const changedByDeveloper = changedFiles.map((path) => path.replace(/\\/g, "/")).sort();
    if (JSON.stringify(changedByGit) !== JSON.stringify(changedByDeveloper)) {
      throw new Error("Current worktree diff paths do not exactly match persisted Developer changed-file evidence");
    }

    workflowStore = new SqliteWorkflowStore(coordinator.rawDatabase());
    executionStore = new SqliteExecutionStore(coordinator.rawDatabase());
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

    const productOutput = requireSuccessfulOutput(
      coordinator.runInTransaction((context) => context.execution.listExecutionsByWorkflow(workflowRunId)),
      "requirements",
    );
    const acceptanceCriteria = strings(productOutput.acceptanceCriteria);
    const requirementReferences = acceptanceCriteria.length > 0
      ? acceptanceCriteria
      : typeof productOutput.summary === "string"
        ? [productOutput.summary]
        : [];
    if (requirementReferences.length === 0) {
      throw new Error("Persisted Product Analyst output contains no usable requirement references");
    }

    const latestExecutions = (executions: readonly StoredExecution[]) =>
      new Map(ENGINEERING_WORKFLOW_DEFINITION.steps.map((step) => [
        step.id,
        latestForStep(executions, step.id),
      ]));

    const continuation = await engineering.continueFromDeveloperSuccess({
      workflowRunId,
      correlationId: `engineering-continuation-${workflowRunId}`,
      inputForStep(stepId, executions) {
        const byStep = latestExecutions(executions);
        const stepOutput = (id: string) => requireSuccessfulOutput(executions, id);
        switch (stepId) {
          case "qa-validation":
            return {
              requirementReferences,
              changedFiles,
              context: `Developer execution ${developerExecution.execution.executionId} succeeded. Real diff is present in the supplied worktree.`,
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
              diff,
              requirements: requirementReferences,
            };
          case "release-validation":
            return {
              repository: repositoryRoot,
              branch,
              commitSha,
              context: "Use only build, test and Sonar results produced by the fixed backend commands.",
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
      },
    });

    workflowStore.close();
    workflowStore = undefined;
    executionStore.close();
    executionStore = undefined;
    coordinator.close();
    coordinator = undefined;

    persistedVerification = new OrchestrationTransactionCoordinator(databasePath);
    const finalWorkflow = persistedVerification.runInTransaction((context) =>
      context.workflow.getWorkflowState(workflowRunId));
    const persistedExecutions = persistedVerification.runInTransaction((context) =>
      context.execution.listExecutionsByWorkflow(workflowRunId));
    const downstreamIds = new Set(ENGINEERING_WORKFLOW_DEFINITION.steps.slice(4).map((step) => step.id));
    const downstreamResults = persistedExecutions
      .filter((stored) => downstreamIds.has(stored.execution.stepId))
      .map((stored) => ({
        stepId: stored.execution.stepId,
        agentId: stored.execution.agentId,
        executionId: stored.execution.executionId,
        status: stored.execution.status,
        attempt: stored.execution.attempt,
        parentExecutionId: stored.execution.parentExecutionId ?? null,
      }));

    const report = {
      workflowRunId,
      priorDeveloperExecution: {
        executionId: developerExecution.execution.executionId,
        status: developerExecution.execution.status,
        attempt: developerExecution.execution.attempt,
        parentExecutionId: developerExecution.execution.parentExecutionId ?? null,
      },
      continuationStatus: continuation.status,
      continuationDetail: continuation.detail ? redactDiagnostic(continuation.detail) : null,
      continuationStepOrder: continuation.steps.map((step) => step.stepId),
      persistedWorkflowStatus: finalWorkflow.state.status,
      nextStepId: finalWorkflow.state.nextStepId,
      completedStepIds: finalWorkflow.state.completedStepIds,
      downstreamExecutions: downstreamResults,
    };
    console.log(JSON.stringify(report, null, 2));
    if (continuation.status !== "completed") process.exitCode = 1;
  } finally {
    workflowStore?.close();
    executionStore?.close();
    coordinator?.close();
    persistedVerification?.close();
  }
}

main().catch((error: unknown) => {
  console.error(redactDiagnostic(error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
