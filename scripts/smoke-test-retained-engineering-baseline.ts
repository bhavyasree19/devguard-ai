import "dotenv/config";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { dirname, join, resolve } from "node:path";
import type { ZodType } from "zod";
import { z } from "zod";
import { AgentRegistry } from "../src/orchestration/agent-registry";
import {
  ARCHITECTURE_ANALYST_AGENT_ID,
  DEVELOPER_AGENT_ID,
  ENGINEERING_MANAGER_AGENT_ID,
  PRODUCT_ANALYST_AGENT_ID,
  registerAllDevguardAgents,
} from "../src/orchestration/agent-definitions";
import { ProductAnalystAnalysisSchema } from "../src/orchestration/contracts/product-analyst";
import { ArchitectureImpactAnalysisSchema } from "../src/orchestration/contracts/architecture-analyst";
import {
  EngineeringManagerOutputSchema,
} from "../src/orchestration/contracts/stage-4-10";
import { WorkflowStateSchema } from "../src/orchestration/contracts/workflow";
import { AgentExecutionAdapter } from "../src/orchestration/agent-execution-adapter";
import { EngineeringWorkflowCoordinator } from "../src/orchestration/engineering-coordinator";
import { ENGINEERING_WORKFLOW_DEFINITION } from "../src/orchestration/engineering-workflow";
import { ArchitectureAnalystBackend } from "../src/orchestration/execution/architecture-analyst-backend";
import { EngineeringManagerBackend } from "../src/orchestration/execution/engineering-manager-backend";
import { ProductAnalystBackend } from "../src/orchestration/execution/product-analyst-backend";
import { StructuredEditCodingBackend } from "../src/orchestration/execution/structured-edit-coding-backend";
import { OrchestrationTransactionCoordinator } from "../src/orchestration/persistence/orchestration-transaction-coordinator";
import { SqliteApprovalStore } from "../src/orchestration/persistence/sqlite-approval-store";
import { SqliteExecutionStore } from "../src/orchestration/persistence/sqlite-execution-store";
import type { StoredExecution } from "../src/orchestration/persistence/execution-store";
import { WorkflowExecutionOrchestrator } from "../src/orchestration/workflow-execution-orchestrator";
import { redactSecrets } from "../src/tools/sonar/secret-redaction";
import { QaTestRunner } from "../src/tools/test-runner/qa-test-runner";

const DeveloperExecutionEvidenceSchema = z.object({
  taskId: z.string().min(1),
  workflowRunId: z.string().min(1),
  executionId: z.string().min(1),
  provider: z.literal("ollama"),
  model: z.string().min(1),
  modelResponseValid: z.literal(true),
  proposedFiles: z.array(z.string().min(1)),
  actualChangedFiles: z.array(z.string().min(1)).min(1),
  patchApplied: z.literal(true),
  patchSizeBytes: z.number().int().positive(),
  durationMs: z.number().nonnegative(),
}).strict();

const REQUIREMENT = [
  "Implement validateResetToken in src/password-reset.js.",
  "Return false without throwing for a missing, non-string, or blank token.",
  "Return false without throwing for non-finite expiry or current-time values, or when expiresAt is less than or equal to now.",
  "Return true only when the token is valid and expiresAt is greater than now.",
  "When now is supplied, compare expiresAt against that supplied value; do not compare it against Date.now().",
  "Keep the CommonJS module export unchanged and add no external dependencies.",
  "Exact acceptance sentence: Return false without throwing for a missing, non-string, or blank token.",
  "Exact acceptance sentence: Return true only when the token is valid and expiresAt is greater than now.",
  "Exact acceptance sentence: When now is supplied, compare expiresAt against that supplied value; do not compare it against Date.now().",
].join(" ");

interface Runtime {
  readonly coordinator: OrchestrationTransactionCoordinator;
  readonly executionStore: SqliteExecutionStore;
  readonly approvalStore: SqliteApprovalStore;
  readonly engineering: EngineeringWorkflowCoordinator;
  readonly adapter: AgentExecutionAdapter;
  readonly productBackend: ProductAnalystBackend;
  readonly architectureBackend: ArchitectureAnalystBackend;
  readonly managerBackend: EngineeringManagerBackend;
  readonly developerBackend: StructuredEditCodingBackend;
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

function redactedDiagnostic(message: string): string {
  const secretValues = Object.entries(process.env)
    .filter(([name, value]) => value && /TOKEN|SECRET|PASSWORD|API[_-]?KEY|PRIVATE[_-]?KEY/i.test(name))
    .map(([, value]) => value)
    .filter((value): value is string => Boolean(value));
  return redactSecrets(message, secretValues)
    .replace(/(Bearer\s+)[^\s,;]+/gi, "$1[REDACTED]")
    .replace(/((?:token|secret|password|api[_-]?key)\s*[=:]\s*)[^\s,;]+/gi, "$1[REDACTED]");
}

function writeBaselineFiles(root: string): void {
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "tests"), { recursive: true });
  writeFileSync(join(root, ".gitignore"), "node_modules/\n", "utf8");
  writeFileSync(join(root, "package.json"), `${JSON.stringify({
    name: "devguard-stage-4-11-3-6-disposable",
    version: "1.0.0",
    private: true,
    scripts: {
      build: "node --check src/password-reset.js",
      test: "vitest run",
    },
  }, null, 2)}\n`, "utf8");
  writeFileSync(
    join(root, "src", "password-reset.js"),
    [
      "\"use strict\";",
      "",
      "function validateResetToken(token, expiresAt, now = Date.now()) {",
      "return true;",
      "}",
      "",
      "module.exports = { validateResetToken };",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(root, "tests", "password-reset.test.js"),
    [
      "import { describe, expect, it } from \"vitest\";",
      "import { validateResetToken } from \"../src/password-reset.js\";",
      "",
      "describe(\"validateResetToken\", () => {",
      "  it(\"accepts a non-empty token before its expiry\", () => {",
      "    expect(validateResetToken(\"reset-token\", 20, 10)).toBe(true);",
      "  });",
      "",
      "  it(\"rejects an expired token\", () => {",
      "    expect(validateResetToken(\"reset-token\", 10, 10)).toBe(false);",
      "  });",
      "",
      "  it(\"rejects a missing token\", () => {",
      "    expect(validateResetToken(\"\", 20, 10)).toBe(false);",
      "  });",
      "",
      "  it(\"rejects a non-string or blank token\", () => {",
      "    expect(validateResetToken(null, 20, 10)).toBe(false);",
      "    expect(validateResetToken(\"   \", 20, 10)).toBe(false);",
      "  });",
      "",
      "  it(\"rejects non-finite expiry or current time\", () => {",
      "    expect(validateResetToken(\"reset-token\", Number.NaN, 10)).toBe(false);",
      "    expect(validateResetToken(\"reset-token\", 20, Number.POSITIVE_INFINITY)).toBe(false);",
      "  });",
      "});",
      "",
    ].join("\n"),
    "utf8",
  );
}

function createDisposableRepository(
  repositoryRoot: string,
  worktreeRoot: string,
  worktreeBranch: string,
  projectRoot: string,
): void {
  mkdirSync(repositoryRoot);
  git(["init", "--initial-branch=stage-4-11-3-6-source"], repositoryRoot);
  git(["config", "core.autocrlf", "false"], repositoryRoot);
  git(["worktree", "add", "--orphan", "-b", worktreeBranch, worktreeRoot], repositoryRoot);

  writeBaselineFiles(repositoryRoot);
  writeBaselineFiles(worktreeRoot);
  const baselinePaths = [".gitignore", "package.json", "src/password-reset.js", "tests/password-reset.test.js"];
  git(["add", "--", ...baselinePaths], repositoryRoot);
  git(["add", "--", ...baselinePaths], worktreeRoot);

  const dependencyPath = join(projectRoot, "node_modules");
  if (!existsSync(dependencyPath)) {
    throw new Error("The project node_modules directory is unavailable for the disposable Vitest worktree");
  }
  symlinkSync(dependencyPath, join(worktreeRoot, "node_modules"), "junction");

  const branch = git(["branch", "--show-current"], worktreeRoot);
  if (branch !== worktreeBranch || branch === "main" || branch === "master") {
    throw new Error(`Disposable worktree is on an unexpected or disallowed branch "${branch}"`);
  }
}

function createRuntime(
  databasePath: string,
  repositoryRoot: string,
  worktreeRoot: string,
  runId: string,
  initializeWorkflow = false,
): Runtime {
  const registry = new AgentRegistry();
  registerAllDevguardAgents(registry);
  const coordinator = new OrchestrationTransactionCoordinator(databasePath);
  const executionStore = new SqliteExecutionStore(coordinator.rawDatabase());
  const approvalStore = new SqliteApprovalStore(coordinator.rawDatabase());
  const orchestrator = new WorkflowExecutionOrchestrator(registry, coordinator);
  const productBackend = new ProductAnalystBackend();
  const architectureBackend = new ArchitectureAnalystBackend({ repositoryRoot });
  const managerBackend = new EngineeringManagerBackend({ executionStore });
  const developerBackend = new StructuredEditCodingBackend({
    workspaceRoot: worktreeRoot,
    repositoryRoot,
    approvedPaths: ["src/password-reset.js"],
    expectedBehavior:
      "Replace the exact existing text return true; (it occurs once and has no leading indentation) with validation that returns false without throwing for invalid tokens or times and returns true only for a non-blank token and finite expiry/current-time values where expiresAt is greater than now. When now is passed as an argument, compare expiry to that argument only; do not compare expiry to Date.now(). The deterministic case validateResetToken('reset-token', 20, 10) must return true.",
    acceptanceCriteria: [
      "Expired tokens return false, including when expiresAt equals now.",
      "Missing, non-string, and blank tokens return false without throwing.",
      "Non-finite expiry and current-time values return false without throwing.",
      "When now is passed, compare expiresAt against that argument; validateResetToken('reset-token', 20, 10) returns true even though 20 is before the current wall-clock time.",
      "The existing CommonJS export remains available.",
    ],
  });
  const adapter = new AgentExecutionAdapter(orchestrator, productBackend);
  const backends = new Map([
    [PRODUCT_ANALYST_AGENT_ID, productBackend],
    [ARCHITECTURE_ANALYST_AGENT_ID, architectureBackend],
    [ENGINEERING_MANAGER_AGENT_ID, managerBackend],
    [DEVELOPER_AGENT_ID, developerBackend],
  ]);
  const outputSchemas = new Map<string, ZodType>([
    [PRODUCT_ANALYST_AGENT_ID, ProductAnalystAnalysisSchema],
    [ARCHITECTURE_ANALYST_AGENT_ID, ArchitectureImpactAnalysisSchema],
    [ENGINEERING_MANAGER_AGENT_ID, EngineeringManagerOutputSchema],
    [DEVELOPER_AGENT_ID, DeveloperExecutionEvidenceSchema],
  ]);
  const engineering = new EngineeringWorkflowCoordinator({
    orchestrator,
    adapter,
    coordinator,
    backends,
    approvalStore,
    approvalRequiredStepId: "manager-plan",
    approvalFactory: (workflowRunId, stepId) => `${workflowRunId}-${stepId}-approval`,
  });

  if (initializeWorkflow) {
    engineering.createWorkflow({
      workflowRunId: runId,
      definition: ENGINEERING_WORKFLOW_DEFINITION,
      state: WorkflowStateSchema.parse({
        workflowId: ENGINEERING_WORKFLOW_DEFINITION.id,
        workflowRunId: runId,
        status: "running",
        currentStepId: null,
        nextStepId: "requirements",
        completedStepIds: [],
        stepStates: ENGINEERING_WORKFLOW_DEFINITION.steps.map((step) => ({
          stepId: step.id,
          status: "pending",
          attemptCount: 0,
        })),
        pendingApprovalId: null,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    });
  }

  return {
    coordinator,
    executionStore,
    approvalStore,
    engineering,
    adapter,
    productBackend,
    architectureBackend,
    managerBackend,
    developerBackend,
  };
}

function closeRuntime(runtime: Runtime): void {
  runtime.executionStore.close();
  runtime.coordinator.close();
}

function readSchemaVersion(databasePath: string): number {
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const row = database.prepare(
      "SELECT schema_version FROM schema_metadata WHERE singleton_id = 1",
    ).get();
    if (!row || typeof row.schema_version !== "number") {
      throw new Error("SQLite schema version metadata is missing");
    }
    return row.schema_version;
  } finally {
    database.close();
  }
}

function managerAgentResults(
  executions: readonly StoredExecution[],
): Array<{
  agentId: string;
  executionId: string | null;
  status: "completed" | "pending" | "failed" | "not_attempted";
  evidenceReferences: string[];
}> {
  return ENGINEERING_WORKFLOW_DEFINITION.steps.map((step) => {
    const stored = latestForStep(executions, step.id);
    const executionStatus = stored?.execution.status;
    const status = executionStatus === "succeeded"
      ? "completed" as const
      : executionStatus === "failed" || executionStatus === "cancelled"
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
}

async function main(): Promise<void> {
  const projectRoot = resolve(process.cwd());
  const artifactRoot = join(projectRoot, "artifacts", "stage-4.11.3.6");
  const databasePath = join(artifactRoot, "engineering-workflow.sqlite");
  const suffix = `${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${randomUUID().slice(0, 8)}`;
  const runId = `engineering-stage-4-11-3-6-${suffix}`;
  const repositoryRoot = join(artifactRoot, `repository-${suffix}`);
  const worktreeRoot = join(dirname(projectRoot), `devguard-stage-4-11-3-6-worktree-${suffix}`);
  const worktreeBranch = `devguard-stage-4-11-3-6-${suffix}`;

  mkdirSync(artifactRoot, { recursive: true });
  if (existsSync(repositoryRoot) || existsSync(worktreeRoot)) {
    throw new Error("The generated disposable repository or worktree path already exists; refusing to overwrite evidence");
  }
  createDisposableRepository(repositoryRoot, worktreeRoot, worktreeBranch, projectRoot);

  let runtime: Runtime | undefined;
  try {
    runtime = createRuntime(databasePath, repositoryRoot, worktreeRoot, runId, true);
    const product = await runtime.engineering.executeStep({
      workflowRunId: runId,
      stepId: "requirements",
      correlationId: `${runId}:product-analyst`,
      stepInput: REQUIREMENT,
    });
    if (product.status !== "succeeded") {
      const failed = product.status === "failed"
        ? runtime.executionStore.getExecution(product.executionId).execution.error
        : undefined;
      throw new Error(`Product Analyst failed${failed ? ` (${failed.code}): ${failed.message}` : ""}`);
    }

    const architecture = await runtime.engineering.executeStep({
      workflowRunId: runId,
      stepId: "architecture-impact",
      correlationId: `${runId}:architecture-analyst`,
      stepInput: REQUIREMENT,
    });
    if (architecture.status !== "succeeded") {
      const failed = architecture.status === "failed"
        ? runtime.executionStore.getExecution(architecture.executionId).execution.error
        : undefined;
      throw new Error(`Architecture Analyst failed${failed ? ` (${failed.code}): ${failed.message}` : ""}`);
    }

    const planInput = {
      workflowRunId: runId,
      agentResults: managerAgentResults(runtime.executionStore.listExecutionsByWorkflow(runId)),
      context: "Planning boundary before Developer. Prepare planning decisions using only persisted Product Analyst and Architecture & Impact Analyst evidence. No downstream stage has executed yet.",
    };
    const planning = await runtime.adapter.execute({
      workflowRunId: runId,
      stepId: "manager-plan",
      correlationId: `${runId}:engineering-manager-plan`,
      input: planInput,
    }, {
      backend: runtime.managerBackend,
      outputSchema: EngineeringManagerOutputSchema,
    });
    if (planning.status !== "succeeded") {
      const failed = planning.status === "failed" ? planning.execution.error : undefined;
      throw new Error(`Engineering Manager planning failed${failed ? ` (${failed.code}): ${failed.message}` : ""}`);
    }
    const planningOutput = planning.execution.output;
    if (!isRecord(planningOutput) ||
      !Array.isArray(planningOutput.evidenceReferences) ||
      planningOutput.evidenceReferences.length < 2 ||
      !Array.isArray(planningOutput.highPriorityActions) ||
      planningOutput.highPriorityActions.length === 0) {
      throw new Error("Engineering Manager planning output lacked persisted evidence references or planning actions");
    }

    const approvalId = runtime.engineering.requestPlanningApproval(
      runId,
      "manager-plan",
      {
        reason: "Planning outputs are persisted; Developer execution requires operator approval.",
        requestedBy: "engineering-manager",
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      },
    );
    if (runtime.engineering.reconstruct(runId).status !== "awaiting_approval") {
      throw new Error("Workflow did not persist its approval-blocked state");
    }
    closeRuntime(runtime);
    runtime = undefined;

    runtime = createRuntime(databasePath, repositoryRoot, worktreeRoot, runId);
    const pendingApproval = runtime.approvalStore.get(approvalId);
    if (pendingApproval.outcome !== "pending" || pendingApproval.workflowRunId !== runId) {
      throw new Error("Approval request was not pending after reopening SQLite");
    }
    runtime.approvalStore.decide({
      approvalId,
      outcome: "approved",
      decidedBy: "stage-4.11.3.6-user-instruction",
      decidedAt: new Date().toISOString(),
      decisionReason: "The Stage 4.11.3.6 request authorizes continuation after persisted planning approval.",
    });
    runtime.engineering.resumeAfterApproval(runId, approvalId);
    if (runtime.engineering.inspectNextStep(runId) !== "development") {
      throw new Error("Developer is not the next eligible step after the persisted approval decision");
    }

    const productExecution = latestForStep(runtime.executionStore.listExecutionsByWorkflow(runId), "requirements");
    if (!productExecution || !isRecord(productExecution.execution.output)) {
      throw new Error("Persisted Product Analyst output is unavailable for Developer acceptance criteria");
    }
    const acceptanceCriteria = Array.isArray(productExecution.execution.output.acceptanceCriteria)
      ? productExecution.execution.output.acceptanceCriteria.filter(
        (value): value is string => typeof value === "string",
      )
      : [];
    if (acceptanceCriteria.length === 0) {
      throw new Error("Persisted Product Analyst output has no validated acceptance criteria");
    }
    const developer = await runtime.engineering.executeStep({
      workflowRunId: runId,
      stepId: "development",
      correlationId: `${runId}:developer`,
      stepInput: {
        requirement: REQUIREMENT,
        acceptanceCriteria,
        instructions: "Implement the validated requirements in the approved source file only.",
      },
    });
    if (developer.status !== "succeeded") {
      const failed = developer.status === "failed"
        ? runtime.executionStore.getExecution(developer.executionId).execution.error
        : undefined;
      throw new Error(`Developer failed${failed ? ` (${failed.code}): ${failed.message}` : ""}`);
    }

    const developerStored = runtime.executionStore.getExecution(developer.executionId);
    if (developerStored.execution.status !== "succeeded" ||
      !isRecord(developerStored.execution.output)) {
      throw new Error("Developer execution was not persisted as a successful validated result");
    }
    const actualChangedFiles = Array.isArray(developerStored.execution.output.actualChangedFiles)
      ? developerStored.execution.output.actualChangedFiles.filter(
        (value): value is string => typeof value === "string",
      )
      : [];
    const actualGitFiles = git(["diff", "--name-only"], worktreeRoot)
      .split(/\r?\n/)
      .filter(Boolean)
      .map((path) => path.replace(/\\/g, "/"))
      .sort();
    if (actualChangedFiles.length === 0 ||
      JSON.stringify([...actualChangedFiles].sort()) !== JSON.stringify(actualGitFiles)) {
      throw new Error("Persisted Developer changed-file evidence does not match the actual Git diff paths");
    }
    const developerDiff = git(["diff", "--no-ext-diff", "--unified=3"], worktreeRoot);
    const expectedSource = readFileSync(join(worktreeRoot, "src", "password-reset.js"), "utf8");
    const baselineSource = readFileSync(join(repositoryRoot, "src", "password-reset.js"), "utf8");
    if (!developerDiff.trim() ||
      expectedSource === baselineSource) {
      throw new Error("No actual password-reset implementation change is present in the Developer worktree diff");
    }
    const developerTests = await new QaTestRunner({
      repositoryRoot: worktreeRoot,
      approvedTestIds: ["tests/password-reset.test.js"],
    }).runApprovedTests(["tests/password-reset.test.js"]);
    if (developerTests.exitCode !== 0 ||
      developerTests.results.length !== 1 ||
      developerTests.results.some((result) => result.status !== "passed" ||
        result.cases.some((testCase) => testCase.status !== "passed"))) {
      throw new Error(
        `Developer change failed fixed approved behavior tests (exit=${developerTests.exitCode ?? "none"}): ${
          developerTests.results.flatMap((result) => {
            const failedCases = result.cases
              .filter((testCase) => testCase.status === "failed")
              .map((testCase) => `${testCase.fullName ?? testCase.testId}: ${testCase.failureMessage ?? "no failure detail"}`);
            return failedCases.length > 0
              ? failedCases
              : result.status !== "passed"
                ? [`${result.testId}: ${result.note ?? result.status}`]
                : [];
          }).join(" | ") || "no test detail was produced"
        }`,
      );
    }
    const completedStepsBeforeRestart = runtime.coordinator.runInTransaction((context) =>
      context.workflow.getWorkflowState(runId).state.completedStepIds);
    if (!["requirements", "architecture-impact", "manager-plan", "development"]
      .every((stepId) => completedStepsBeforeRestart.includes(stepId))) {
      throw new Error("One or more required baseline workflow steps were not completed");
    }
    const approval = runtime.approvalStore.get(approvalId);
    closeRuntime(runtime);
    runtime = undefined;

    const schemaVersion = readSchemaVersion(databasePath);
    if (schemaVersion !== 4) throw new Error(`Expected SQLite schema version 4, found ${schemaVersion}`);

    runtime = createRuntime(databasePath, repositoryRoot, worktreeRoot, runId);
    const persistedWorkflow = runtime.coordinator.runInTransaction((context) =>
      context.workflow.getWorkflowState(runId));
    const persistedExecutions = runtime.executionStore.listExecutionsByWorkflow(runId);
    const persistedApproval = runtime.approvalStore.get(approvalId);
    const persistedProduct = latestForStep(persistedExecutions, "requirements");
    const persistedArchitecture = latestForStep(persistedExecutions, "architecture-impact");
    const persistedPlanning = latestForStep(persistedExecutions, "manager-plan");
    const persistedDeveloper = latestForStep(persistedExecutions, "development");
    if (!persistedProduct || !persistedArchitecture || !persistedPlanning || !persistedDeveloper ||
      [persistedProduct, persistedArchitecture, persistedPlanning, persistedDeveloper]
        .some((stored) => stored.execution.status !== "succeeded")) {
      throw new Error("A required persisted baseline execution is missing or unsuccessful after SQLite reopen");
    }
    if (persistedApproval.outcome !== "approved" || persistedApproval.workflowRunId !== runId) {
      throw new Error("The approved planning decision did not survive SQLite reopen");
    }
    const developerStepState = persistedWorkflow.state.stepStates.find(
      (step) => step.stepId === "development",
    );
    if (developerStepState?.status !== "completed" ||
      developerStepState.executionId !== persistedDeveloper.execution.executionId ||
      !persistedWorkflow.state.completedStepIds.includes("development")) {
      throw new Error("Persisted Developer workflow state does not match its successful execution record");
    }
    const persistedDeveloperOutput = persistedDeveloper.execution.output;
    if (!isRecord(persistedDeveloperOutput) ||
      JSON.stringify(persistedDeveloperOutput.actualChangedFiles) !==
        JSON.stringify(developerStored.execution.output.actualChangedFiles)) {
      throw new Error("Persisted Developer output changed during SQLite reopen");
    }
    const finalGitDiff = git(["diff", "--no-ext-diff", "--unified=3"], worktreeRoot);
    if (finalGitDiff !== developerDiff) {
      throw new Error("Developer Git diff changed after database reopen");
    }

    const report = {
      databasePath: resolve(databasePath),
      schemaVersion,
      workflowRunId: runId,
      repositoryPath: resolve(repositoryRoot),
      worktreePath: resolve(worktreeRoot),
      worktreeBranch,
      gitCommitsCreated: 0,
      productAnalyst: {
        executionId: persistedProduct.execution.executionId,
        status: persistedProduct.execution.status,
        attempt: persistedProduct.execution.attempt,
        parentExecutionId: persistedProduct.execution.parentExecutionId ?? null,
      },
      architectureAnalyst: {
        executionId: persistedArchitecture.execution.executionId,
        status: persistedArchitecture.execution.status,
        attempt: persistedArchitecture.execution.attempt,
        parentExecutionId: persistedArchitecture.execution.parentExecutionId ?? null,
      },
      engineeringManagerPlanning: {
        executionId: persistedPlanning.execution.executionId,
        status: persistedPlanning.execution.status,
        attempt: persistedPlanning.execution.attempt,
        parentExecutionId: persistedPlanning.execution.parentExecutionId ?? null,
      },
      approval: {
        approvalId,
        outcome: approval.outcome,
        decidedBy: approval.decidedBy,
        decidedAt: approval.decidedAt,
      },
      developer: {
        executionId: persistedDeveloper.execution.executionId,
        status: persistedDeveloper.execution.status,
        attempt: persistedDeveloper.execution.attempt,
        parentExecutionId: persistedDeveloper.execution.parentExecutionId ?? null,
        actualChangedFiles,
      },
      developerBehaviorTests: {
        exitCode: developerTests.exitCode,
        durationMs: developerTests.durationMs,
        results: developerTests.results.map((result) => ({
          testId: result.testId,
          status: result.status,
          cases: result.cases.map((testCase) => ({
            testId: testCase.testId,
            status: testCase.status,
          })),
        })),
      },
      completedStepIds: persistedWorkflow.state.completedStepIds,
      nextStepId: persistedWorkflow.state.nextStepId,
      gitDiffSummary: git(["diff", "--stat"], worktreeRoot),
      gitDiff: finalGitDiff,
    };
    const evidenceFile = join(artifactRoot, `baseline-${suffix}.json`);
    writeFileSync(evidenceFile, `${JSON.stringify(report, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    console.log(JSON.stringify({ ...report, evidenceFile: resolve(evidenceFile) }, null, 2));
  } finally {
    if (runtime) closeRuntime(runtime);
  }
}

main().catch((error: unknown) => {
  console.error(redactedDiagnostic(error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
