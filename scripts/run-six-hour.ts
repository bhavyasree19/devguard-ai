import "dotenv/config";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ZodType } from "zod";
import {
  ARCHITECTURE_ANALYST_AGENT_ID,
  CICD_RELEASE_AGENT_ID,
  CODE_REVIEW_DEBATE_AGENT_ID,
  DEVELOPER_AGENT_ID,
  ENGINEERING_MANAGER_AGENT_ID,
  PERFORMANCE_RESILIENCE_AGENT_ID,
  PRODUCT_ANALYST_AGENT_ID,
  QA_TEST_INTELLIGENCE_AGENT_ID,
  RECOVERY_DOCUMENTATION_AGENT_ID,
  SECURITY_RED_TEAM_AGENT_ID,
  registerAllDevguardAgents,
} from "../src/orchestration/agent-definitions";
import { AgentExecutionAdapter } from "../src/orchestration/agent-execution-adapter";
import { AgentRegistry } from "../src/orchestration/agent-registry";
import { WorkflowStateSchema } from "../src/orchestration/contracts/workflow";
import { ProductAnalystAnalysisSchema } from "../src/orchestration/contracts/product-analyst";
import { ArchitectureImpactAnalysisSchema } from "../src/orchestration/contracts/architecture-analyst";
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
import type { AgentExecutionBackend } from "../src/orchestration/execution/agent-execution-backend";
import { ArchitectureAnalystBackend } from "../src/orchestration/execution/architecture-analyst-backend";
import { CicdReleaseBackend } from "../src/orchestration/execution/cicd-release-backend";
import { CodeReviewDebateBackend } from "../src/orchestration/execution/code-review-debate-backend";
import { EngineeringManagerBackend } from "../src/orchestration/execution/engineering-manager-backend";
import { FakeAgentExecutionBackend } from "../src/orchestration/execution/fake-agent-execution-backend";
import { PerformanceResilienceBackend } from "../src/orchestration/execution/performance-resilience-backend";
import { ProductAnalystBackend } from "../src/orchestration/execution/product-analyst-backend";
import { QaTestIntelligenceBackend } from "../src/orchestration/execution/qa-test-intelligence-backend";
import { RecoveryDocumentationBackend } from "../src/orchestration/execution/recovery-documentation-backend";
import { SecurityAnalystBackend } from "../src/orchestration/execution/security-analyst-backend";
import { StructuredEditCodingBackend } from "../src/orchestration/execution/structured-edit-coding-backend";
import type { ExecutionJsonValue } from "../src/orchestration/execution/execution-contracts";
import type { StoredExecution } from "../src/orchestration/persistence/execution-store";
import { OrchestrationTransactionCoordinator } from "../src/orchestration/persistence/orchestration-transaction-coordinator";
import { SqliteExecutionStore } from "../src/orchestration/persistence/sqlite-execution-store";
import { SqliteWorkflowStore } from "../src/orchestration/persistence/sqlite-store";
import { RecoveryReconciler } from "../src/orchestration/recovery-reconciler";
import {
  clearSixHourRunStop,
  createSixHourRunManifest,
  isSixHourRunStopRequested,
  loadSixHourRunManifest,
  requestSixHourRunStop,
  saveSixHourRunManifest,
  SixHourRunEventJournal,
  SixHourWorkflowRunner,
  verifySixHourRunDatabase,
  type SixHourExecutionMode,
  type SixHourRunManifest,
  type SixHourRunStatus,
} from "../src/orchestration/six-hour-run-profile";
import { WorkflowExecutionOrchestrator } from "../src/orchestration/workflow-execution-orchestrator";
import { buildRepositoryGraph } from "../src/tools/repository-graph/repository-graph";

const ROOT = resolve(__dirname, "..");
const RUNS_ROOT = join(ROOT, "runs");
const MODEL = "qwen2.5-coder:7b";

interface Runtime {
  readonly coordinator: OrchestrationTransactionCoordinator;
  readonly workflowStore: SqliteWorkflowStore;
  readonly executionStore: SqliteExecutionStore;
  readonly recovery: RecoveryReconciler;
  readonly engineering: EngineeringWorkflowCoordinator;
  readonly worktreeRoot: string;
  close(): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function latestExecution(executions: readonly StoredExecution[], stepId: string): StoredExecution | undefined {
  return [...executions]
    .filter((stored) => stored.execution.stepId === stepId)
    .sort((left, right) =>
      right.execution.attempt - left.execution.attempt ||
      (right.execution.startedAt ?? "").localeCompare(left.execution.startedAt ?? ""))[0];
}

function outputFor(executions: readonly StoredExecution[], stepId: string): Record<string, unknown> {
  const stored = latestExecution(executions, stepId);
  if (!stored || stored.execution.status !== "succeeded" || !isRecord(stored.execution.output)) {
    throw new Error(`Persisted successful output for "${stepId}" is missing`);
  }
  return stored.execution.output;
}

function git(args: readonly string[], cwd: string): string {
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30_000,
    maxBuffer: 4 * 1024 * 1024,
  }).trim();
}

function assertCleanRepository(repositoryRoot: string): void {
  const status = git(["status", "--porcelain", "--untracked-files=all"], repositoryRoot);
  if (status) {
    throw new Error("Live runs require a clean source checkout; use an isolated clean clone or commit/stage no work for this run");
  }
}

function createWorktree(manifest: SixHourRunManifest): void {
  if (existsSync(manifest.worktreeRoot)) {
    throw new Error(`Refusing to overwrite existing candidate worktree: ${manifest.worktreeRoot}`);
  }
  mkdirSync(manifest.runDirectory, { recursive: true });
  git(["worktree", "add", "-b", `devguard-${manifest.runId}`, manifest.worktreeRoot, "HEAD"], manifest.repositoryRoot);
  const actualRoot = resolve(git(["rev-parse", "--show-toplevel"], manifest.worktreeRoot));
  if (actualRoot !== resolve(manifest.worktreeRoot)) {
    throw new Error("Created worktree identity does not match the run manifest");
  }
}

function validateApprovedPaths(worktreeRoot: string, paths: readonly string[]): readonly string[] {
  if (paths.length === 0) throw new Error("Live runs require at least one explicit --allow repository-relative path");
  const normalized = [...new Set(paths.map((path) => path.replace(/\\/g, "/")))];
  for (const path of normalized) {
    if (!path || path.startsWith("/") || /^[A-Za-z]:/.test(path) ||
      path.split("/").some((part) => part === "..") ||
      !existsSync(join(worktreeRoot, path))) {
      throw new Error(`Invalid or missing authorized path "${path}"`);
    }
  }
  return normalized;
}

function createRuntime(manifest: SixHourRunManifest, approvedPaths: readonly string[]): Runtime {
  const coordinator = new OrchestrationTransactionCoordinator(manifest.databasePath);
  const database = coordinator.rawDatabase();
  const workflowStore = new SqliteWorkflowStore(database);
  const executionStore = new SqliteExecutionStore(database);
  const registry = new AgentRegistry();
  registerAllDevguardAgents(registry);
  const orchestrator = new WorkflowExecutionOrchestrator(registry, coordinator);
  const recovery = new RecoveryReconciler(coordinator, workflowStore, executionStore);
  const worktreeRoot = manifest.worktreeRoot;
  const backends = new Map<string, AgentExecutionBackend>();
  const outputSchemas = new Map<string, ZodType>();

  if (manifest.mode === "fixture") {
    const fixture = new FakeAgentExecutionBackend((request) => ({
      outcome: "succeeded",
      output: {
        executionMode: "fixture",
        agentId: request.agentId,
        stepId: request.stepId,
        executionId: request.executionId,
      },
    }));
    for (const step of ENGINEERING_WORKFLOW_DEFINITION.steps) {
      backends.set(step.agentId, fixture);
    }
  } else {
    const approvedTests = buildRepositoryGraph(worktreeRoot).files
      .filter((file) => file.kind === "test")
      .map((file) => file.id);
    backends.set(PRODUCT_ANALYST_AGENT_ID, new ProductAnalystBackend({ model: MODEL }));
    backends.set(ARCHITECTURE_ANALYST_AGENT_ID, new ArchitectureAnalystBackend({
      repositoryRoot: worktreeRoot,
      model: MODEL,
    }));
    backends.set(ENGINEERING_MANAGER_AGENT_ID, new EngineeringManagerBackend({
      executionStore,
      model: MODEL,
    }));
    backends.set(DEVELOPER_AGENT_ID, new StructuredEditCodingBackend({
      workspaceRoot: worktreeRoot,
      repositoryRoot: manifest.repositoryRoot,
      approvedPaths,
      expectedBehavior: manifest.task,
      acceptanceCriteria: [manifest.task],
    }));
    backends.set(QA_TEST_INTELLIGENCE_AGENT_ID, new QaTestIntelligenceBackend({
      repositoryRoot: worktreeRoot,
      approvedTestIds: approvedTests,
      model: MODEL,
    }));
    backends.set(SECURITY_RED_TEAM_AGENT_ID, new SecurityAnalystBackend({
      repositoryRoot: worktreeRoot,
      model: MODEL,
    }));
    backends.set(PERFORMANCE_RESILIENCE_AGENT_ID, new PerformanceResilienceBackend({
      repositoryRoot: worktreeRoot,
      model: MODEL,
    }));
    backends.set(CODE_REVIEW_DEBATE_AGENT_ID, new CodeReviewDebateBackend({
      repositoryRoot: worktreeRoot,
      model: MODEL,
      diagnosticOutputDir: join(manifest.runDirectory, "diagnostics"),
    }));
    backends.set(CICD_RELEASE_AGENT_ID, new CicdReleaseBackend({
      repositoryRoot: worktreeRoot,
      model: MODEL,
      coverageScript: "test:coverage",
    }));
    backends.set(RECOVERY_DOCUMENTATION_AGENT_ID, new RecoveryDocumentationBackend({
      workflowStore,
      executionStore,
      recoveryReconciler: recovery,
    }));
    outputSchemas.set(PRODUCT_ANALYST_AGENT_ID, ProductAnalystAnalysisSchema);
    outputSchemas.set(ARCHITECTURE_ANALYST_AGENT_ID, ArchitectureImpactAnalysisSchema);
    outputSchemas.set(ENGINEERING_MANAGER_AGENT_ID, EngineeringManagerOutputSchema);
    outputSchemas.set(QA_TEST_INTELLIGENCE_AGENT_ID, QaAnalysisSchema);
    outputSchemas.set(SECURITY_RED_TEAM_AGENT_ID, SecurityAnalysisSchema);
    outputSchemas.set(PERFORMANCE_RESILIENCE_AGENT_ID, PerformanceResilienceOutputSchema);
    outputSchemas.set(CODE_REVIEW_DEBATE_AGENT_ID, CodeReviewOutputSchema);
    outputSchemas.set(CICD_RELEASE_AGENT_ID, CicdReleaseOutputSchema);
    outputSchemas.set(RECOVERY_DOCUMENTATION_AGENT_ID, RecoveryDocumentationOutputSchema);
  }

  const adapter = new AgentExecutionAdapter(orchestrator, backends.get(PRODUCT_ANALYST_AGENT_ID)!);
  const engineering = new EngineeringWorkflowCoordinator({
    orchestrator,
    adapter,
    coordinator,
    backends,
    outputSchemas,
    recoveryReconciler: recovery,
  });
  return {
    coordinator,
    workflowStore,
    executionStore,
    recovery,
    engineering,
    worktreeRoot,
    close() {
      workflowStore.close();
      executionStore.close();
      coordinator.close();
    },
  };
}

function inputForStep(
  manifest: SixHourRunManifest,
  worktreeRoot: string,
  stepId: string,
  executions: readonly StoredExecution[],
): ExecutionJsonValue {
  const requirementsOutput = stepId === "requirements"
    ? undefined
    : outputFor(executions, "requirements");
  const acceptanceCriteria = strings(requirementsOutput?.acceptanceCriteria);
  const developerOutput = latestExecution(executions, "development")?.execution.output;
  const changedFiles = isRecord(developerOutput) ? strings(developerOutput.actualChangedFiles) : [];
  const requirements = acceptanceCriteria.length > 0 ? acceptanceCriteria : [manifest.task];
  const diff = manifest.mode === "fixture"
    ? "fixture: no source diff is produced in fixture mode"
    : git(["diff", "--no-ext-diff", "--unified=3", "HEAD"], worktreeRoot);
  switch (stepId) {
    case "requirements":
    case "architecture-impact":
      return manifest.task;
    case "manager-plan":
    case "manager-final":
      return {
        workflowRunId: manifest.workflowRunId,
        agentResults: ENGINEERING_WORKFLOW_DEFINITION.steps.map((step) => {
          const stored = latestExecution(executions, step.id);
          const status = stored?.execution.status;
          return {
            agentId: `${step.id}:${step.agentId}`,
            executionId: stored?.execution.executionId ?? null,
            status: status === "succeeded"
              ? "completed"
              : status === "failed" || status === "cancelled"
                ? "failed"
                : stored
                  ? "pending"
                  : "not_attempted",
            evidenceReferences: stored
              ? [`execution:${stored.execution.executionId}:revision:${stored.revision}`]
              : [],
          };
        }),
        context: `Autonomous run ${manifest.runId}. Task: ${manifest.task}`,
      };
    case "development":
      return {
        requirement: manifest.task,
        acceptanceCriteria: requirements,
        instructions: "Implement the task only in explicitly authorized files. Preserve unrelated behavior.",
      };
    case "qa-validation":
      return {
        requirementReferences: requirements,
        changedFiles,
        context: "Validate persisted Developer output and real changed-file evidence.",
      };
    case "security-validation":
      return {
        scannedFilePaths: changedFiles,
        context: "Analyze only files changed by the persisted Developer execution.",
      };
    case "performance-validation":
      return {
        scannedFiles: changedFiles,
        context: "Do not claim measured performance unless persisted benchmark evidence exists.",
      };
    case "code-review":
      return {
        commitOrDiffReference: `run:${manifest.runId}`,
        diff,
        requirements,
        verifiedTestResults: [],
      };
    case "release-validation":
      return {
        repository: worktreeRoot,
        branch: git(["branch", "--show-current"], worktreeRoot),
        commitSha: git(["rev-parse", "HEAD"], worktreeRoot),
        context: "Report only build, test, coverage, and quality-gate evidence produced by this run.",
      };
    case "recovery-documentation":
      return {
        workflowRunId: manifest.workflowRunId,
        context: "Read persisted run evidence. Do not recommend automatic retries for uncertain executions.",
      };
    default:
      throw new Error(`No input builder for workflow step "${stepId}"`);
  }
}

function provenanceForAgent(manifest: SixHourRunManifest, agentId: string) {
  if (manifest.mode === "fixture") {
    return { classification: "fixture" as const, provider: "FakeAgentExecutionBackend" };
  }
  if (agentId === RECOVERY_DOCUMENTATION_AGENT_ID) {
    return { classification: "deterministic-analysis" as const, provider: "in-process" };
  }
  return {
    classification: "ollama-generated" as const,
    provider: "ollama",
    model: MODEL,
  };
}

function createWorkflow(runtime: Runtime, manifest: SixHourRunManifest): void {
  const now = new Date().toISOString();
  runtime.engineering.createWorkflow({
    workflowRunId: manifest.workflowRunId,
    definition: ENGINEERING_WORKFLOW_DEFINITION,
    state: WorkflowStateSchema.parse({
      workflowId: ENGINEERING_WORKFLOW_DEFINITION.id,
      workflowRunId: manifest.workflowRunId,
      status: "running",
      currentStepId: null,
      nextStepId: ENGINEERING_WORKFLOW_DEFINITION.steps[0]?.id ?? null,
      completedStepIds: [],
      stepStates: ENGINEERING_WORKFLOW_DEFINITION.steps.map((step) => ({
        stepId: step.id,
        status: "pending",
        attemptCount: 0,
      })),
      pendingApprovalId: null,
      startedAt: now,
      updatedAt: now,
    }),
  });
}

function updateManifest(manifest: SixHourRunManifest, status: SixHourRunStatus): SixHourRunManifest {
  const now = new Date().toISOString();
  const terminal = ["completed", "failed", "blocked", "duration_elapsed", "stopped"].includes(status);
  const updated: SixHourRunManifest = {
    ...manifest,
    status,
    updatedAt: now,
    endedAt: terminal || status === "paused" || status === "awaiting_approval" ? now : null,
  };
  saveSixHourRunManifest(updated);
  return updated;
}

function acquireRunLock(runDirectory: string): () => void {
  const lockPath = join(runDirectory, "runner.lock");
  try {
    const descriptor = openSync(lockPath, "wx", 0o600);
    writeFileSync(descriptor, `${JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() })}\n`);
    closeSync(descriptor);
  } catch (error) {
    if (!isRecord(error) || error.code !== "EEXIST") throw error;
    let lock: { pid?: number };
    try {
      lock = JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: number };
    } catch (probeError) {
      throw new Error(
        `Could not read existing run lock: ${probeError instanceof Error ? probeError.message : String(probeError)}`,
        { cause: probeError },
      );
    }
    if (typeof lock.pid !== "number") {
      throw new Error("Existing run lock has no valid process ID", { cause: error });
    }
    try {
      process.kill(lock.pid, 0);
    } catch (probeError) {
      if (!(probeError instanceof Error) ||
        (probeError as NodeJS.ErrnoException).code !== "ESRCH") {
        const detail = probeError instanceof Error ? probeError.message : String(probeError);
        throw new Error(`Could not verify existing run lock: ${detail}`, { cause: probeError });
      }
      unlinkSync(lockPath);
      return acquireRunLock(runDirectory);
    }
    throw new Error("A runner process is already active for this run", { cause: error });
  }
  return () => {
    if (!existsSync(lockPath)) return;
    const lock = JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: number };
    if (lock.pid === process.pid) unlinkSync(lockPath);
  };
}

function getOption(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
}

function getRepeatedOptions(args: readonly string[], name: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === name) {
      const value = args[index + 1];
      if (!value) throw new Error(`${name} requires a value`);
      values.push(value);
    }
  }
  return values;
}

function getManifest(runId: string): SixHourRunManifest {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(runId)) throw new Error("Invalid run ID");
  return loadSixHourRunManifest(join(RUNS_ROOT, runId));
}

async function runSession(
  manifestInput: SixHourRunManifest,
  approvedPaths: readonly string[],
  create: boolean,
): Promise<void> {
  let manifest = manifestInput;
  const releaseLock = acquireRunLock(manifest.runDirectory);
  let runtime: Runtime | undefined;
  const stopOnSignal = (): void => requestSixHourRunStop(manifest.runDirectory);
  process.on("SIGINT", stopOnSignal);
  process.on("SIGTERM", stopOnSignal);
  try {
    if (manifest.mode === "ollama-live") {
      if (create) assertCleanRepository(manifest.repositoryRoot);
      if (create) createWorktree(manifest);
      if (!existsSync(manifest.worktreeRoot)) throw new Error("Run worktree is missing");
      const actualRoot = resolve(git(["rev-parse", "--show-toplevel"], manifest.worktreeRoot));
      if (actualRoot !== resolve(manifest.worktreeRoot)) throw new Error("Run worktree identity verification failed");
      if (create) writeAuthorizedPaths(manifest, approvedPaths);
    }
    clearSixHourRunStop(manifest.runDirectory);
    runtime = createRuntime(manifest, approvedPaths);
    if (create) createWorkflow(runtime, manifest);
    else verifySixHourRunDatabase(manifest.databasePath);
    manifest = updateManifest(manifest, "running");
    const journal = new SixHourRunEventJournal(manifest);
    journal.readAndVerify();
    const runner = new SixHourWorkflowRunner({
      manifest,
      coordinator: runtime.coordinator,
      engineering: runtime.engineering,
      recoveryReconciler: runtime.recovery,
      shouldStop: () => isSixHourRunStopRequested(manifest.runDirectory),
      provenanceForAgent: (agentId) => provenanceForAgent(manifest, agentId),
      inputForStep: (stepId, executions) => inputForStep(manifest, runtime!.worktreeRoot, stepId, executions),
    });
    let result = await runner.run();
    if (result.status === "completed") {
      manifest = updateManifest(manifest, "running");
      const durationStatus = await waitForRunDuration(manifest);
      if (durationStatus !== "completed") {
        result = { ...result, status: durationStatus, detail: "Workflow completed; run stopped before its configured duration elapsed" };
      }
    }
    verifySixHourRunDatabase(manifest.databasePath);
    manifest = updateManifest(manifest, result.status);
    console.log(JSON.stringify({
      runId: manifest.runId,
      mode: manifest.mode,
      status: result.status,
      completedStepIds: result.completedStepIds,
      nextStepId: result.nextStepId,
      executionsThisSession: result.executionsThisSession,
      detail: result.detail ?? null,
      databasePath: manifest.databasePath,
      eventsPath: join(manifest.runDirectory, "events.jsonl"),
    }, null, 2));
  } catch (error) {
    try {
      new SixHourRunEventJournal(manifest).append("run.failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      updateManifest(manifest, "failed");
    } catch {
      // Preserve the original operational failure; SQLite and event journal are independently verifiable.
    }
    throw error;
  } finally {
    process.off("SIGINT", stopOnSignal);
    process.off("SIGTERM", stopOnSignal);
    runtime?.close();
    releaseLock();
  }
}

async function waitForRunDuration(manifest: SixHourRunManifest): Promise<"completed" | "stopped"> {
  const journal = new SixHourRunEventJournal(manifest);
  const deadline = Date.parse(manifest.startedAt) + manifest.durationMs;
  let nextHeartbeatAt = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (isSixHourRunStopRequested(manifest.runDirectory)) {
      journal.append("run.stop_requested", {
        workflowCompleted: true,
        completedStepIds: ENGINEERING_WORKFLOW_DEFINITION.steps.map((step) => step.id),
      });
      journal.append("run.stopped", {
        status: "stopped",
        workflowCompleted: true,
        durationElapsedMs: Math.max(0, Date.now() - Date.parse(manifest.startedAt)),
      });
      return "stopped";
    }
    const now = Date.now();
    if (now >= nextHeartbeatAt) {
      journal.append("run.heartbeat", {
        status: "running",
        workflowCompleted: true,
        durationElapsedMs: Math.max(0, now - Date.parse(manifest.startedAt)),
      });
      nextHeartbeatAt = now + 60_000;
    }
    await new Promise<void>((resolvePromise) => {
      setTimeout(resolvePromise, Math.min(1_000, Math.max(1, deadline - now)));
    });
  }
  journal.append("run.duration_elapsed", {
    workflowCompleted: true,
    durationMs: manifest.durationMs,
    endedAt: new Date().toISOString(),
  });
  journal.append("run.completed", {
    status: "completed",
    workflowCompleted: true,
    durationMs: manifest.durationMs,
  });
  return "completed";
}

function start(args: readonly string[]): Promise<void> {
  const task = getOption(args, "--task");
  if (!task) throw new Error("start requires --task <engineering request>");
  const mode = (getOption(args, "--mode") ?? "ollama-live") as SixHourExecutionMode;
  if (mode !== "ollama-live" && mode !== "fixture") throw new Error("--mode must be ollama-live or fixture");
  const durationMinutes = Number(getOption(args, "--duration-minutes") ?? 360);
  if (!Number.isFinite(durationMinutes) || durationMinutes <= 0) throw new Error("--duration-minutes must be positive");
  const approvedPaths = getRepeatedOptions(args, "--allow");
  if (mode === "ollama-live" && approvedPaths.length === 0) {
    throw new Error("Live runs require explicit --allow paths");
  }

  const repositoryRoot = resolve(git(["rev-parse", "--show-toplevel"], ROOT));
  if (mode === "ollama-live") assertCleanRepository(repositoryRoot);
  const runId = `stage-4-14-1-${new Date().toISOString().replace(/[-:.TZ]/g, "")}-${randomUUID().slice(0, 8)}`;
  const runDirectory = join(RUNS_ROOT, runId);
  const worktreeRoot = mode === "fixture" ? repositoryRoot : join(runDirectory, "worktree");
  const manifest = createSixHourRunManifest({
    runsRoot: RUNS_ROOT,
    runId,
    repositoryRoot,
    worktreeRoot,
    task,
    durationMs: Math.floor(durationMinutes * 60_000),
    mode,
  });
  saveSixHourRunManifest(manifest);
  console.log(JSON.stringify({
    runId: manifest.runId,
    mode: manifest.mode,
    status: "starting",
    durationMs: manifest.durationMs,
    databasePath: manifest.databasePath,
  }));
  return runSession(manifest, approvedPaths, true);
}

async function resume(runId: string): Promise<void> {
  let manifest = getManifest(runId);
  if (manifest.status === "completed" || manifest.status === "failed" ||
    manifest.status === "duration_elapsed") {
    throw new Error(`Run "${runId}" is terminal (${manifest.status}) and cannot be resumed`);
  }
  const events = new SixHourRunEventJournal(manifest).readAndVerify();
  if (events.length === 0) throw new Error("Run event journal is empty; refusing resume");
  verifySixHourRunDatabase(manifest.databasePath);
  if (manifest.mode === "ollama-live") {
    const currentPaths = strings(JSON.parse(readFileSync(join(manifest.runDirectory, "authorized-paths.json"), "utf8")));
    validateApprovedPaths(manifest.worktreeRoot, currentPaths);
  }
  if (manifest.endedAt) {
    manifest = { ...manifest, endedAt: null, updatedAt: new Date().toISOString() };
    saveSixHourRunManifest(manifest);
  }
  const approvedPaths = manifest.mode === "ollama-live"
    ? strings(JSON.parse(readFileSync(join(manifest.runDirectory, "authorized-paths.json"), "utf8")))
    : [];
  console.log(JSON.stringify({
    runId: manifest.runId,
    mode: manifest.mode,
    status: "resuming",
    durationMs: manifest.durationMs,
  }));
  await runSession(manifest, approvedPaths, false);
}

function stop(runId: string): void {
  const manifest = getManifest(runId);
  if (["completed", "failed", "duration_elapsed"].includes(manifest.status)) {
    throw new Error(`Run "${runId}" is terminal (${manifest.status})`);
  }
  requestSixHourRunStop(manifest.runDirectory);
  console.log(`Stop requested for ${runId}; the active agent call will settle before the runner exits.`);
}

function status(runId: string): void {
  const manifest = getManifest(runId);
  const events = new SixHourRunEventJournal(manifest).readAndVerify();
  const integrity = verifySixHourRunDatabase(manifest.databasePath);
  const database = new DatabaseSync(manifest.databasePath, { readOnly: true });
  try {
    const workflow = database.prepare(
      "SELECT state_json, revision FROM workflow_runs WHERE workflow_run_id = ?",
    ).get(manifest.workflowRunId) as { state_json: string; revision: number } | undefined;
    if (!workflow) throw new Error(`Workflow run ${manifest.workflowRunId} was not found`);
    const state = JSON.parse(workflow.state_json) as { completedStepIds: string[]; nextStepId: string | null };
    const executionCount = Number((database.prepare(
      "SELECT COUNT(*) AS count FROM agent_executions WHERE workflow_run_id = ?",
    ).get(manifest.workflowRunId) as { count: number }).count);
    const failures = database.prepare(
      "SELECT execution_id, execution_json FROM agent_executions WHERE workflow_run_id = ? AND status = 'failed' ORDER BY created_at, execution_id",
    ).all(manifest.workflowRunId).map((row) => {
      const executionRow = row as { execution_id: string; execution_json: string };
      const execution = JSON.parse(executionRow.execution_json) as {
        stepId?: string;
        agentId?: string;
        attempt?: number;
        error?: { code?: string; message?: string };
      };
      return {
        executionId: executionRow.execution_id,
        stepId: execution.stepId ?? null,
        agentId: execution.agentId ?? null,
        attempt: execution.attempt ?? null,
        error: execution.error ?? null,
      };
    });
    const checkpoint = database.prepare(
      "SELECT version, state_revision, created_at FROM workflow_checkpoints WHERE workflow_run_id = ? ORDER BY version DESC LIMIT 1",
    ).get(manifest.workflowRunId) as { version: number; state_revision: number; created_at: string } | undefined;
    console.log(JSON.stringify({
      runId,
      mode: manifest.mode,
      status: manifest.status,
      startedAt: manifest.startedAt,
      updatedAt: manifest.updatedAt,
      endedAt: manifest.endedAt,
      durationMs: manifest.durationMs,
      durationSatisfied: manifest.endedAt !== null &&
        Date.parse(manifest.endedAt) - Date.parse(manifest.startedAt) >= manifest.durationMs,
      workflowStatus: (JSON.parse(workflow.state_json) as { status?: string }).status ?? "unknown",
      completedStepIds: state.completedStepIds,
      totalSteps: ENGINEERING_WORKFLOW_DEFINITION.steps.length,
      nextStepId: state.nextStepId,
      workflowRevision: workflow.revision,
      executionCount,
      failures,
      latestCheckpoint: checkpoint ?? null,
      eventCount: events.length,
      latestEvent: events.at(-1) ?? null,
      integrity,
    }, null, 2));
  } finally {
    database.close();
  }
}

function writeAuthorizedPaths(manifest: SixHourRunManifest, paths: readonly string[]): void {
  if (manifest.mode !== "ollama-live") return;
  const resolvedPaths = validateApprovedPaths(manifest.worktreeRoot, paths);
  writeFileSync(join(manifest.runDirectory, "authorized-paths.json"), `${JSON.stringify(resolvedPaths, null, 2)}\n`, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
}

async function main(): Promise<void> {
  const [command, runId, ...args] = process.argv.slice(2);
  if (command === "start") return start([runId ?? "", ...args].filter(Boolean));
  if (command === "resume" && runId) return resume(runId);
  if (command === "stop" && runId) return stop(runId);
  if (command === "status" && runId) return status(runId);
  throw new Error("Usage: run-six-hour.ts start --task <text> [--mode ollama-live|fixture] [--duration-minutes 360] [--allow path] | resume|stop|status <runId>");
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
