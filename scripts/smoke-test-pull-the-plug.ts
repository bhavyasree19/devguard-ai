import "dotenv/config";
import { randomUUID } from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join, resolve } from "node:path";
import type { ZodType } from "zod";
import {
  ARCHITECTURE_ANALYST_AGENT_ID,
  PRODUCT_ANALYST_AGENT_ID,
  registerAllDevguardAgents,
} from "../src/orchestration/agent-definitions";
import {
  ArchitectureImpactAnalysisSchema,
} from "../src/orchestration/contracts/architecture-analyst";
import { ProductAnalystAnalysisSchema } from "../src/orchestration/contracts/product-analyst";
import {
  WorkflowDefinitionSchema,
  WorkflowStateSchema,
} from "../src/orchestration/contracts/workflow";
import { AgentRegistry } from "../src/orchestration/agent-registry";
import { AgentExecutionAdapter } from "../src/orchestration/agent-execution-adapter";
import { EngineeringWorkflowCoordinator } from "../src/orchestration/engineering-coordinator";
import { ArchitectureAnalystBackend } from "../src/orchestration/execution/architecture-analyst-backend";
import type {
  AgentExecutionBackend,
  AgentExecutionBackendRequest,
  AgentExecutionBackendResult,
} from "../src/orchestration/execution/agent-execution-backend";
import { ProductAnalystBackend } from "../src/orchestration/execution/product-analyst-backend";
import { OrchestrationTransactionCoordinator } from "../src/orchestration/persistence/orchestration-transaction-coordinator";
import { SqliteApprovalStore } from "../src/orchestration/persistence/sqlite-approval-store";
import { SqliteExecutionStore } from "../src/orchestration/persistence/sqlite-execution-store";
import { SqliteWorkflowStore } from "../src/orchestration/persistence/sqlite-store";
import { RecoveryReconciler } from "../src/orchestration/recovery-reconciler";
import { WorkflowExecutionOrchestrator } from "../src/orchestration/workflow-execution-orchestrator";
import { redactSecrets } from "../src/tools/sonar/secret-redaction";

const REFERENCE_RUN_ID = "engineering-stage-4-11-3-8-20261222204554-1ce7d114";
const REFERENCE_EVIDENCE_FILE = "stage-4-11-3-8-20261222204554-1ce7d114.json";
const REQUIREMENT = [
  "Validate a password reset token without throwing.",
  "Return false for missing, non-string, blank, or invalid tokens.",
  "Return false for non-finite expiry and current-time values.",
  "Return true only when the token is valid and expiresAt is greater than now.",
].join(" ");

const PULL_THE_PLUG_WORKFLOW = WorkflowDefinitionSchema.parse({
  id: "stage-4-11-4-pull-the-plug",
  name: "Stage 4.11.4 Pull-the-plug recovery",
  version: "1.0.0",
  description: "Deterministic recovery smoke workflow using the existing agent and persistence contracts.",
  steps: [
    { id: "requirements", name: "Product analysis", agentId: PRODUCT_ANALYST_AGENT_ID, dependencies: [] },
    {
      id: "architecture-impact",
      name: "Architecture analysis",
      agentId: ARCHITECTURE_ANALYST_AGENT_ID,
      dependencies: ["requirements"],
    },
    {
      id: "interrupted-analysis",
      name: "Interrupted Product analysis",
      agentId: PRODUCT_ANALYST_AGENT_ID,
      dependencies: ["architecture-impact"],
    },
  ],
});

const APPROVAL_INTERRUPTION_WORKFLOW = WorkflowDefinitionSchema.parse({
  id: "stage-4-11-4-approval-interruption",
  name: "Stage 4.11.4 approval interruption",
  version: "1.0.0",
  description: "Single approval-gated step for restart verification.",
  steps: [
    {
      id: "approval-gated-analysis",
      name: "Approval-gated analysis",
      agentId: PRODUCT_ANALYST_AGENT_ID,
      dependencies: [],
    },
  ],
});

interface Runtime {
  readonly coordinator: OrchestrationTransactionCoordinator;
  readonly workflowStore: SqliteWorkflowStore;
  readonly executionStore: SqliteExecutionStore;
  readonly approvalDatabase: DatabaseSync;
  readonly approvalStore: SqliteApprovalStore;
  readonly orchestrator: WorkflowExecutionOrchestrator;
  readonly adapter: AgentExecutionAdapter;
  readonly engineering: EngineeringWorkflowCoordinator;
  readonly recovery: RecoveryReconciler;
  readonly productBackend: ProductAnalystBackend;
  readonly architectureBackend: ArchitectureAnalystBackend;
}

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

function createDisposableWorktree(
  repositoryRoot: string,
  worktreeRoot: string,
  branch: string,
  projectRoot: string,
): void {
  mkdirSync(repositoryRoot);
  git(["init", "--initial-branch=stage-4-11-4-source"], repositoryRoot);
  git(["worktree", "add", "--orphan", "-b", branch, worktreeRoot], repositoryRoot);
  for (const root of [repositoryRoot, worktreeRoot]) {
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, "tests"), { recursive: true });
    writeFileSync(join(root, ".gitignore"), "node_modules/\ncoverage/\n", "utf8");
    writeFileSync(join(root, "package.json"), `${JSON.stringify({
      name: "devguard-stage-4-11-4-recovery-smoke",
      version: "1.0.0",
      private: true,
      scripts: { test: "vitest run" },
    }, null, 2)}\n`, "utf8");
    writeFileSync(join(root, "src", "password-reset.js"), [
      "\"use strict\";",
      "",
      "function validateResetToken(token, expiresAt, now = Date.now()) {",
      "  if (typeof token !== \"string\" || token.trim() === \"\") return false;",
      "  if (!Number.isFinite(expiresAt) || !Number.isFinite(now)) return false;",
      "  return expiresAt > now;",
      "}",
      "",
      "module.exports = { validateResetToken };",
      "",
    ].join("\n"), "utf8");
    writeFileSync(join(root, "tests", "password-reset.test.js"), [
      "import { describe, expect, it } from \"vitest\";",
      "import { validateResetToken } from \"../src/password-reset.js\";",
      "",
      "describe(\"validateResetToken\", () => {",
      "  it(\"rejects expired tokens\", () => {",
      "    expect(validateResetToken(\"token\", 10, 10)).toBe(false);",
      "  });",
      "});",
      "",
    ].join("\n"), "utf8");
    git(["add", "--", ".gitignore", "package.json", "src/password-reset.js", "tests/password-reset.test.js"], root);
  }

  const nodeModules = join(projectRoot, "node_modules");
  if (!existsSync(nodeModules)) throw new Error("Project node_modules is unavailable for disposable smoke worktree");
  symlinkSync(nodeModules, join(worktreeRoot, "node_modules"), "junction");
  const actualBranch = git(["branch", "--show-current"], worktreeRoot);
  if (actualBranch !== branch || actualBranch === "main" || actualBranch === "master") {
    throw new Error(`Refusing unexpected smoke worktree branch "${actualBranch}"`);
  }
}

function createRuntime(databasePath: string, repositoryRoot: string): Runtime {
  const coordinator = new OrchestrationTransactionCoordinator(databasePath);
  const workflowStore = new SqliteWorkflowStore(databasePath);
  const executionStore = new SqliteExecutionStore(databasePath);
  const approvalDatabase = new DatabaseSync(databasePath);
  const approvalStore = new SqliteApprovalStore(approvalDatabase);
  const registry = new AgentRegistry();
  registerAllDevguardAgents(registry);
  const orchestrator = new WorkflowExecutionOrchestrator(registry, coordinator);
  const productBackend = new ProductAnalystBackend();
  const architectureBackend = new ArchitectureAnalystBackend({ repositoryRoot });
  const backends = new Map<string, AgentExecutionBackend>([
    [PRODUCT_ANALYST_AGENT_ID, productBackend],
    [ARCHITECTURE_ANALYST_AGENT_ID, architectureBackend],
  ]);
  const outputSchemas = new Map<string, ZodType>([
    [PRODUCT_ANALYST_AGENT_ID, ProductAnalystAnalysisSchema],
    [ARCHITECTURE_ANALYST_AGENT_ID, ArchitectureImpactAnalysisSchema],
  ]);
  const adapter = new AgentExecutionAdapter(orchestrator, productBackend);
  const recovery = new RecoveryReconciler(coordinator, workflowStore, executionStore);
  const engineering = new EngineeringWorkflowCoordinator({
    orchestrator,
    adapter,
    coordinator,
    backends,
    outputSchemas,
    approvalStore,
    recoveryReconciler: recovery,
  });
  return {
    coordinator,
    workflowStore,
    executionStore,
    approvalDatabase,
    approvalStore,
    orchestrator,
    adapter,
    engineering,
    recovery,
    productBackend,
    architectureBackend,
  };
}

function closeRuntime(runtime: Runtime): void {
  runtime.approvalDatabase.close();
  runtime.workflowStore.close();
  runtime.executionStore.close();
  runtime.coordinator.close();
}

function createWorkflow(
  runtime: Runtime,
  workflowRunId: string,
  definition = PULL_THE_PLUG_WORKFLOW,
): void {
  const startedAt = new Date().toISOString();
  runtime.coordinator.runInTransaction((context) => {
    context.workflow.createWorkflowRun({
      workflowRunId,
      definition,
      state: WorkflowStateSchema.parse({
        workflowId: definition.id,
        workflowRunId,
        status: "running",
        currentStepId: null,
        nextStepId: definition.steps[0]?.id ?? null,
        completedStepIds: [],
        stepStates: definition.steps.map((step) => ({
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
}

function verifyReferenceEvidence(projectRoot: string): {
  readonly evidenceFile: string;
  readonly databasePath: string;
  readonly workflowRunId: string;
  readonly completedExecutionIds: readonly string[];
} {
  const evidenceFile = join(projectRoot, "artifacts", "stage-4.11.3.8", REFERENCE_EVIDENCE_FILE);
  if (!existsSync(evidenceFile)) throw new Error(`Stage 4.11.3.8 evidence file is missing: ${evidenceFile}`);
  const value: unknown = JSON.parse(readFileSync(evidenceFile, "utf8"));
  if (!isRecord(value) ||
    value.schemaVersion !== 4 ||
    value.originHistoryUnchanged !== true ||
    value.newWorkflowRunId !== REFERENCE_RUN_ID ||
    typeof value.databasePath !== "string") {
    throw new Error("Stage 4.11.3.8 reference report failed its expected evidence checks");
  }
  const databasePath = resolve(value.databasePath);
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const metadata = database.prepare(
      "SELECT schema_version FROM schema_metadata WHERE singleton_id = 1",
    ).get();
    if (!metadata || metadata.schema_version !== 4) {
      throw new Error("Stage 4.11.3.8 source database is not schema version 4");
    }
    const stateRow = database.prepare(
      "SELECT state_json FROM workflow_runs WHERE workflow_run_id = ?",
    ).get(REFERENCE_RUN_ID);
    if (!stateRow || typeof stateRow.state_json !== "string") {
      throw new Error("Stage 4.11.3.8 workflow state is absent from the source database");
    }
    const state: unknown = JSON.parse(stateRow.state_json);
    if (!isRecord(state) || !Array.isArray(state.completedStepIds) ||
      state.completedStepIds.length !== 8) {
      throw new Error("Stage 4.11.3.8 workflow does not contain the eight recorded completed steps");
    }
    const executions = database.prepare(`
      SELECT execution_id FROM agent_executions
      WHERE workflow_run_id = ? AND status = 'succeeded'
      ORDER BY created_at, execution_id
    `).all(REFERENCE_RUN_ID);
    if (executions.length !== 8 ||
      executions.some((row) => typeof row.execution_id !== "string")) {
      throw new Error("Stage 4.11.3.8 source execution evidence is incomplete");
    }
    return {
      evidenceFile,
      databasePath,
      workflowRunId: REFERENCE_RUN_ID,
      completedExecutionIds: executions.map((row) => String(row.execution_id)),
    };
  } finally {
    database.close();
  }
}

async function runInterruptedChild(
  projectRoot: string,
  databasePath: string,
  workflowRunId: string,
  repositoryRoot: string,
): Promise<{ readonly interruptedExecutionId: string; readonly exitCode: number | null }> {
  const scriptPath = resolve(projectRoot, "scripts", "smoke-test-pull-the-plug.ts");
  const child = spawn(process.execPath, [
    "--import",
    "tsx",
    scriptPath,
    "--crash-child",
    databasePath,
    workflowRunId,
    repositoryRoot,
  ], {
    cwd: projectRoot,
    windowsHide: true,
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });

  return new Promise((resolvePromise, rejectPromise) => {
    let message: unknown;
    const timeout = setTimeout(() => {
      if (child.pid !== undefined) child.kill();
      rejectPromise(new Error("Timed out waiting for the targeted crash-child process"));
    }, 180_000);
    child.on("message", (value: unknown) => { message = value; });
    child.on("error", (error) => {
      clearTimeout(timeout);
      rejectPromise(error);
    });
    child.on("exit", (exitCode) => {
      clearTimeout(timeout);
      if (!isRecord(message) || message.type !== "backend-invoked" ||
        typeof message.executionId !== "string" || exitCode !== 86) {
        rejectPromise(new Error(
          `Crash child did not stop at the intended backend boundary (exit=${String(exitCode)})`,
        ));
        return;
      }
      resolvePromise({ interruptedExecutionId: message.executionId, exitCode });
    });
  });
}

async function runCrashChild(
  databasePath: string,
  workflowRunId: string,
  repositoryRoot: string,
): Promise<void> {
  const runtime = createRuntime(databasePath, repositoryRoot);
  const backend: AgentExecutionBackend = {
    execute(request: AgentExecutionBackendRequest): Promise<AgentExecutionBackendResult> {
      const externalCall = runtime.productBackend.execute(request);
      void externalCall.then(() => undefined, () => undefined);
      if (typeof process.send !== "function") process.exit(87);
      process.send({ type: "backend-invoked", executionId: request.executionId }, (error) => {
        if (error) process.exit(88);
        setTimeout(() => process.exit(86), 1_000);
      });
      return new Promise<AgentExecutionBackendResult>(() => {});
    },
  };
  const operation = runtime.adapter.execute({
    workflowRunId,
    stepId: "interrupted-analysis",
    correlationId: `${workflowRunId}:interrupted-analysis`,
    input: REQUIREMENT,
  }, {
    backend,
    outputSchema: ProductAnalystAnalysisSchema,
  });
  void operation.catch(() => process.exit(89));
}

async function main(): Promise<void> {
  if (process.argv[2] === "--crash-child") {
    const [, , , databasePath, workflowRunId, repositoryRoot] = process.argv;
    if (!databasePath || !workflowRunId || !repositoryRoot) {
      throw new Error("Crash-child arguments are incomplete");
    }
    await runCrashChild(databasePath, workflowRunId, repositoryRoot);
    return;
  }

  const projectRoot = resolve(process.cwd());
  const reference = verifyReferenceEvidence(projectRoot);
  const artifactRoot = join(projectRoot, "artifacts", "stage-4.11.4");
  mkdirSync(artifactRoot, { recursive: true });
  const suffix = `${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${randomUUID().slice(0, 8)}`;
  const databasePath = join(artifactRoot, `engineering-recovery-${suffix}.sqlite`);
  const repositoryRoot = join(artifactRoot, `repository-${suffix}`);
  const worktreeRoot = join(dirname(projectRoot), `devguard-recovery-worktree-${suffix}`);
  const branch = `devguard-recovery-${suffix}`;
  const workflowRunId = `stage-4-11-4-pull-the-plug-${suffix}`;
  const approvalRunId = `stage-4-11-4-approval-interruption-${suffix}`;
  if (existsSync(databasePath) || existsSync(repositoryRoot) || existsSync(worktreeRoot)) {
    throw new Error("Refusing to overwrite an existing retained Stage 4.11.4 artifact path");
  }
  createDisposableWorktree(repositoryRoot, worktreeRoot, branch, projectRoot);

  let runtime: Runtime | undefined;
  try {
    runtime = createRuntime(databasePath, worktreeRoot);
    createWorkflow(runtime, workflowRunId);

    const product = await runtime.adapter.execute({
      workflowRunId,
      stepId: "requirements",
      correlationId: `${workflowRunId}:product-analyst`,
      input: REQUIREMENT,
    }, {
      backend: runtime.productBackend,
      outputSchema: ProductAnalystAnalysisSchema,
    });
    if (product.status !== "succeeded") {
      throw new Error(`Live Product Analyst did not complete successfully: ${product.execution.error?.code ?? "unknown"}`);
    }

    const architecture = await runtime.adapter.execute({
      workflowRunId,
      stepId: "architecture-impact",
      correlationId: `${workflowRunId}:architecture-analyst`,
      input: REQUIREMENT,
    }, {
      backend: runtime.architectureBackend,
      outputSchema: ArchitectureImpactAnalysisSchema,
    });
    if (architecture.status !== "succeeded") {
      throw new Error(`Live Architecture Analyst did not complete successfully: ${architecture.execution.error?.code ?? "unknown"}`);
    }
    const completedExecutionIds = [product.executionId, architecture.executionId];
    const previousState = runtime.engineering.reconstruct(workflowRunId);
    closeRuntime(runtime);
    runtime = undefined;

    runtime = createRuntime(databasePath, worktreeRoot);
    const reconstructed = runtime.engineering.reconstruct(workflowRunId);
    if (reconstructed.completedStepIds.length !== 2 ||
      reconstructed.nextStepId !== "interrupted-analysis") {
      throw new Error("Restart did not reconstruct Product and Architecture as completed before the interrupted step");
    }
    closeRuntime(runtime);
    runtime = undefined;

    const crash = await runInterruptedChild(
      projectRoot,
      databasePath,
      workflowRunId,
      worktreeRoot,
    );

    runtime = createRuntime(databasePath, worktreeRoot);
    const interruptedWorkflow = runtime.coordinator.runInTransaction((context) =>
      context.workflow.getWorkflowState(workflowRunId));
    const interruptedExecutions = runtime.executionStore.listExecutionsByWorkflow(workflowRunId);
    const beforeRecovery = {
      status: interruptedWorkflow.state.status,
      revision: interruptedWorkflow.revision,
      completedStepIds: interruptedWorkflow.state.completedStepIds,
      nextStepId: interruptedWorkflow.state.nextStepId,
      stepStates: interruptedWorkflow.state.stepStates,
      executionIds: interruptedExecutions.map(({ execution }) => execution.executionId),
    };
    const inspection = runtime.recovery.inspectRecoverableRuns()
      .find((run) => run.workflowRunId === workflowRunId);
    const reconciliation = runtime.recovery.reconcileWorkflow(workflowRunId);
    const afterRecovery = runtime.coordinator.runInTransaction((context) =>
      context.workflow.getWorkflowState(workflowRunId));
    const afterExecutions = runtime.executionStore.listExecutionsByWorkflow(workflowRunId);
    const earlierExecutionsUnchanged = completedExecutionIds.every((executionId) =>
      afterExecutions.some(({ execution }) =>
        execution.executionId === executionId && execution.status === "succeeded"));
    const interruptedExecution = runtime.executionStore.getExecution(crash.interruptedExecutionId).execution;
    const decision = {
      classification: inspection?.classification ?? "missing",
      findingReasons: inspection?.findings.map((finding) => finding.reason) ?? [],
      reconciliationOutcome: reconciliation.outcome,
      reconciliationDetail: redactDiagnostic(reconciliation.detail),
      interruptedExecutionId: crash.interruptedExecutionId,
      interruptedExecutionStatus: interruptedExecution.status,
      automaticRetry: false,
      humanInterventionRequired: interruptedExecution.status === "running",
    };

    if (!earlierExecutionsUnchanged ||
      reconciliation.outcome !== "unchanged" ||
      interruptedExecution.status !== "running" ||
      afterRecovery.state.completedStepIds.length !== 2 ||
      afterExecutions.length !== 3) {
      throw new Error("Recovery changed completed work or inferred an outcome for the interrupted backend call");
    }

    createWorkflow(runtime, approvalRunId, APPROVAL_INTERRUPTION_WORKFLOW);
    const approvalId = runtime.engineering.requestPlanningApproval(approvalRunId, "approval-gated-analysis", {
      reason: "Approval interruption scenario; no agent may proceed before a persisted decision.",
      requestedBy: "stage-4.11.4-smoke",
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });
    const approvalStateBeforeClose = runtime.engineering.reconstruct(approvalRunId);
    closeRuntime(runtime);
    runtime = undefined;

    runtime = createRuntime(databasePath, worktreeRoot);
    const approvalInspection = runtime.recovery.inspectRecoverableRuns()
      .find((run) => run.workflowRunId === approvalRunId);
    const approvalReconciliation = runtime.recovery.reconcileWorkflow(approvalRunId);
    const persistedApproval = runtime.approvalStore.get(approvalId);
    const approvalStateAfterReopen = runtime.engineering.reconstruct(approvalRunId);
    if (persistedApproval.outcome !== "pending" ||
      approvalStateAfterReopen.status !== "awaiting_approval" ||
      approvalReconciliation.outcome !== "unchanged" ||
      runtime.executionStore.listExecutionsByWorkflow(approvalRunId).length !== 0) {
      throw new Error("Pending approval did not remain blocked and unchanged after restart");
    }

    closeRuntime(runtime);
    runtime = undefined;
    const schema = new DatabaseSync(databasePath, { readOnly: true });
    let schemaVersion: number;
    try {
      const row = schema.prepare(
        "SELECT schema_version FROM schema_metadata WHERE singleton_id = 1",
      ).get();
      if (!row || typeof row.schema_version !== "number") throw new Error("Schema metadata is missing");
      schemaVersion = row.schema_version;
    } finally {
      schema.close();
    }
    if (schemaVersion !== 4) throw new Error(`Expected schema version 4, found ${schemaVersion}`);

    const report = {
      stage: "4.11.4",
      reference: {
        evidenceFile: reference.evidenceFile,
        sourceDatabasePath: reference.databasePath,
        workflowRunId: reference.workflowRunId,
        completedExecutionIds: reference.completedExecutionIds,
        sourceDatabaseModified: false,
      },
      databasePath: resolve(databasePath),
      schemaVersion,
      repositoryPath: resolve(repositoryRoot),
      worktreePath: resolve(worktreeRoot),
      branch,
      gitCommitsCreated: 0,
      workflowRunId,
      liveCompletedAgents: [
        { role: "Product Analyst", executionId: product.executionId, status: product.status },
        { role: "Architecture & Impact Analyst", executionId: architecture.executionId, status: architecture.status },
      ],
      beforeInterruption: {
        status: previousState.status,
        completedStepIds: previousState.completedStepIds,
        nextStepId: previousState.nextStepId,
      },
      afterChildExitBeforeRecovery: beforeRecovery,
      interruption: {
        childExitCode: crash.exitCode,
        boundary: "Product Analyst backend invoked through AgentExecutionAdapter; process exited before result persistence",
        executionId: crash.interruptedExecutionId,
      },
      recovery: {
        currentWorkflowStatus: afterRecovery.state.status,
        currentCompletedStepIds: afterRecovery.state.completedStepIds,
        remainingBlockedSteps: ["interrupted-analysis"],
        completedExecutionsUnchanged: earlierExecutionsUnchanged,
        decision,
        nextExecutionPermitted: false,
      },
      approvalInterruption: {
        workflowRunId: approvalRunId,
        approvalId,
        stateBeforeClose: approvalStateBeforeClose,
        stateAfterReopen: approvalStateAfterReopen,
        outcome: persistedApproval.outcome,
        classification: approvalInspection?.classification ?? "missing",
        reconciliationOutcome: approvalReconciliation.outcome,
        humanDecisionStillRequired: true,
        executionCount: 0,
      },
    };
    const reportPath = join(artifactRoot, `pull-the-plug-${suffix}.json`);
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
    });
    console.log(JSON.stringify({ ...report, reportPath: resolve(reportPath) }, null, 2));
  } finally {
    if (runtime) closeRuntime(runtime);
  }
}

main().catch((error: unknown) => {
  console.error(redactDiagnostic(error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
