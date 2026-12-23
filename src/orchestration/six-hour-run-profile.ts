import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  writeSync,
  writeFileSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { WorkflowRunId, WorkflowState } from "./contracts/workflow";
import type { EngineeringWorkflowCoordinator } from "./engineering-coordinator";
import type { ExecutionJsonValue } from "./execution/execution-contracts";
import type { OrchestrationTransactionCoordinator } from "./persistence/orchestration-transaction-coordinator";
import type { StoredExecution } from "./persistence/execution-store";
import type { RecoveryReconciler } from "./recovery-reconciler";

export const DEFAULT_SIX_HOUR_RUN_DURATION_MS = 6 * 60 * 60 * 1000;
export const MAX_SIX_HOUR_RUN_DURATION_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_RUN_EVENT_LOG_BYTES = 25 * 1024 * 1024;
const ZERO_HASH = "0".repeat(64);

export type SixHourExecutionMode = "ollama-live" | "fixture";
export type SixHourRunStatus =
  | "created"
  | "running"
  | "paused"
  | "awaiting_approval"
  | "stopped"
  | "completed"
  | "failed"
  | "blocked"
  | "duration_elapsed";

export interface SixHourRunManifest {
  readonly profileVersion: 1;
  readonly runId: string;
  readonly workflowRunId: WorkflowRunId;
  readonly databasePath: string;
  readonly runDirectory: string;
  readonly repositoryRoot: string;
  readonly worktreeRoot: string;
  readonly mode: SixHourExecutionMode;
  readonly task: string;
  readonly durationMs: number;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly endedAt: string | null;
  readonly status: SixHourRunStatus;
}

export interface SixHourRunEvent {
  readonly sequence: number;
  readonly eventId: string;
  readonly runId: string;
  readonly timestamp: string;
  readonly type:
    | "run.started"
    | "run.resumed"
    | "run.stop_requested"
    | "run.stopped"
    | "run.completed"
    | "run.failed"
    | "run.blocked"
    | "run.duration_elapsed"
    | "run.paused"
    | "run.heartbeat"
    | "workflow.completed"
    | "step.completed"
    | "step.failed"
    | "step.approval_required"
    | "checkpoint.saved"
    | "recovery.reconciled";
  readonly payload: Readonly<Record<string, unknown>>;
  readonly previousHash: string;
  readonly hash: string;
}

export interface SixHourRunResult {
  readonly status: SixHourRunStatus;
  readonly completedStepIds: readonly string[];
  readonly nextStepId: string | null;
  readonly executionsThisSession: number;
  readonly detail?: string;
}

export interface SixHourWorkflowRunnerOptions {
  readonly manifest: SixHourRunManifest;
  readonly coordinator: OrchestrationTransactionCoordinator;
  readonly engineering: EngineeringWorkflowCoordinator;
  readonly recoveryReconciler: RecoveryReconciler;
  readonly inputForStep: (
    stepId: string,
    executions: readonly StoredExecution[],
  ) => ExecutionJsonValue;
  readonly provenanceForAgent: (agentId: string) => {
    readonly classification: "ollama-generated" | "deterministic-analysis" | "fixture";
    readonly provider: string;
    readonly model?: string;
  };
  readonly shouldStop: () => boolean;
  readonly onApprovalRequired?: (stepId: string, approvalId: string) => void;
  readonly clock?: () => string;
  readonly maxStepsPerSession?: number;
}

interface HashableRunEvent {
  readonly sequence: number;
  readonly eventId: string;
  readonly runId: string;
  readonly timestamp: string;
  readonly type: SixHourRunEvent["type"];
  readonly payload: Readonly<Record<string, unknown>>;
  readonly previousHash: string;
}

function hashJson(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function atomicWriteJson(path: string, value: unknown): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  renameSync(temporary, path);
}

export function createSixHourRunManifest(input: {
  readonly runsRoot: string;
  readonly runId?: string;
  readonly workflowRunId?: string;
  readonly repositoryRoot: string;
  readonly worktreeRoot: string;
  readonly databasePath?: string;
  readonly task: string;
  readonly durationMs?: number;
  readonly mode: SixHourExecutionMode;
  readonly now?: string;
}): SixHourRunManifest {
  const runId = input.runId ?? `stage-4-14-1-${new Date().toISOString().replace(/[-:.TZ]/g, "")}-${randomUUID().slice(0, 8)}`;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(runId)) {
    throw new Error("Run ID must contain only letters, numbers, dot, underscore or hyphen");
  }
  const task = input.task.trim();
  if (!task) throw new Error("A non-empty engineering task is required");
  const durationMs = input.durationMs ?? DEFAULT_SIX_HOUR_RUN_DURATION_MS;
  if (!Number.isSafeInteger(durationMs) || durationMs < 1 || durationMs > MAX_SIX_HOUR_RUN_DURATION_MS) {
    throw new Error(`Duration must be between 1 ms and ${MAX_SIX_HOUR_RUN_DURATION_MS} ms`);
  }

  const runsRoot = resolve(input.runsRoot);
  const runDirectory = join(runsRoot, runId);
  if (existsSync(runDirectory)) throw new Error(`Run directory already exists: ${runDirectory}`);
  const databasePath = resolve(input.databasePath ?? join(runDirectory, "workflow.sqlite"));
  const databaseRelativePath = relative(runDirectory, databasePath);
  if (isAbsolute(databaseRelativePath) ||
    databaseRelativePath === ".." ||
    databaseRelativePath.startsWith(`..${sep}`)) {
    throw new Error("Run database must be located inside its dedicated run directory");
  }
  mkdirSync(runsRoot, { recursive: true });
  mkdirSync(runDirectory);
  const now = input.now ?? new Date().toISOString();
  return {
    profileVersion: 1,
    runId,
    workflowRunId: input.workflowRunId ?? runId,
    databasePath,
    runDirectory,
    repositoryRoot: resolve(input.repositoryRoot),
    worktreeRoot: resolve(input.worktreeRoot),
    mode: input.mode,
    task,
    durationMs,
    startedAt: now,
    updatedAt: now,
    endedAt: null,
    status: "created",
  };
}

export function saveSixHourRunManifest(manifest: SixHourRunManifest): void {
  atomicWriteJson(join(manifest.runDirectory, "run.json"), manifest);
}

export function loadSixHourRunManifest(runDirectory: string): SixHourRunManifest {
  const manifestPath = join(resolve(runDirectory), "run.json");
  const value: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (!isRecord(value) ||
    value.profileVersion !== 1 ||
    typeof value.runId !== "string" ||
    typeof value.workflowRunId !== "string" ||
    typeof value.databasePath !== "string" ||
    typeof value.runDirectory !== "string" ||
    typeof value.repositoryRoot !== "string" ||
    typeof value.worktreeRoot !== "string" ||
    (value.mode !== "ollama-live" && value.mode !== "fixture") ||
    typeof value.task !== "string" ||
    typeof value.durationMs !== "number" ||
    typeof value.startedAt !== "string" ||
    typeof value.updatedAt !== "string" ||
    !(value.endedAt === null || typeof value.endedAt === "string") ||
    !["created", "running", "paused", "awaiting_approval", "stopped", "completed", "failed", "blocked", "duration_elapsed"].includes(String(value.status))) {
    throw new Error(`Run manifest is invalid: ${manifestPath}`);
  }
  if (resolve(value.runDirectory) !== resolve(runDirectory)) {
    throw new Error("Run manifest directory does not match the requested run directory");
  }
  return value as unknown as SixHourRunManifest;
}

export class SixHourRunEventJournal {
  private readonly path: string;

  constructor(
    private readonly manifest: SixHourRunManifest,
    private readonly maxBytes = MAX_RUN_EVENT_LOG_BYTES,
  ) {
    this.path = join(manifest.runDirectory, "events.jsonl");
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1024) {
      throw new Error("Event journal size limit must be at least 1024 bytes");
    }
  }

  readAndVerify(): readonly SixHourRunEvent[] {
    if (!existsSync(this.path)) return [];
    const text = readFileSync(this.path, "utf8");
    if (Buffer.byteLength(text, "utf8") > this.maxBytes) {
      throw new Error(`Run event log exceeds its ${this.maxBytes}-byte limit`);
    }
    if (text.length > 0 && !text.endsWith("\n")) {
      throw new Error("Run event log ends with a truncated record");
    }
    const lines = text.split("\n").filter((line) => line.length > 0);
    const events: SixHourRunEvent[] = [];
    const eventIds = new Set<string>();
    let previousHash = ZERO_HASH;
    for (let index = 0; index < lines.length; index += 1) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(lines[index]);
      } catch (error) {
        throw new Error(
          `Run event ${index + 1} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
      if (!isRecord(parsed) ||
        typeof parsed.sequence !== "number" ||
        typeof parsed.eventId !== "string" ||
        parsed.runId !== this.manifest.runId ||
        typeof parsed.timestamp !== "string" ||
        typeof parsed.type !== "string" ||
        !isRecord(parsed.payload) ||
        typeof parsed.previousHash !== "string" ||
        typeof parsed.hash !== "string") {
        throw new Error(`Run event ${index + 1} has an invalid shape`);
      }
      const { hash, ...hashable } = parsed;
      if (parsed.sequence !== index + 1 || parsed.previousHash !== previousHash ||
        eventIds.has(parsed.eventId) || hashJson(hashable) !== hash) {
        throw new Error(`Run event ${index + 1} failed sequence, duplicate-ID, or hash-chain validation`);
      }
      previousHash = hash;
      eventIds.add(parsed.eventId);
      events.push(parsed as unknown as SixHourRunEvent);
    }
    return events;
  }

  append(
    type: SixHourRunEvent["type"],
    payload: Readonly<Record<string, unknown>>,
    timestamp = new Date().toISOString(),
  ): SixHourRunEvent {
    const events = this.readAndVerify();
    const eventId = `${this.manifest.runId}:${events.length + 1}:${type}`;
    const hashable: HashableRunEvent = {
      sequence: events.length + 1,
      eventId,
      runId: this.manifest.runId,
      timestamp,
      type,
      payload,
      previousHash: events.at(-1)?.hash ?? ZERO_HASH,
    };
    const event: SixHourRunEvent = { ...hashable, hash: hashJson(hashable) };
    const line = `${JSON.stringify(event)}\n`;
    const newSize = (existsSync(this.path) ? statSync(this.path).size : 0) + Buffer.byteLength(line, "utf8");
    if (newSize > this.maxBytes) {
      throw new Error(`Run event log reached its ${this.maxBytes}-byte limit; refusing to discard evidence`);
    }
    const descriptor = openSync(this.path, "a", 0o600);
    try {
    writeSync(descriptor, line);
      fsyncSync(descriptor);
    } finally {
    closeSync(descriptor);
    }
    return event;
  }
}

export function requestSixHourRunStop(runDirectory: string, requestedAt = new Date().toISOString()): void {
  const path = join(resolve(runDirectory), "control.json");
  atomicWriteJson(path, { request: "stop", requestedAt });
}

export function clearSixHourRunStop(runDirectory: string): void {
  const path = join(resolve(runDirectory), "control.json");
  atomicWriteJson(path, { request: null, clearedAt: new Date().toISOString() });
}

export function isSixHourRunStopRequested(runDirectory: string): boolean {
  const path = join(resolve(runDirectory), "control.json");
  if (!existsSync(path)) return false;
  const value: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isRecord(value) || !(value.request === null || value.request === "stop")) {
    throw new Error(`Run control file is invalid: ${path}`);
  }
  return value.request === "stop";
}

export function verifySixHourRunDatabase(databasePath: string): {
  readonly integrity: string;
  readonly foreignKeyViolations: number;
} {
  const database = new DatabaseSync(resolve(databasePath), { readOnly: true });
  try {
    const integrityRows = database.prepare("PRAGMA integrity_check").all();
    const integrity = integrityRows.map((row) => String(Object.values(row)[0])).join("; ");
    const foreignKeyViolations = database.prepare("PRAGMA foreign_key_check").all().length;
    if (integrity !== "ok" || foreignKeyViolations > 0) {
      throw new Error(`SQLite integrity verification failed: integrity=${integrity}; foreignKeyViolations=${foreignKeyViolations}`);
    }
    return { integrity, foreignKeyViolations };
  } finally {
    database.close();
  }
}

export class SixHourWorkflowRunner {
  private readonly journal: SixHourRunEventJournal;
  private readonly clock: () => string;

  constructor(private readonly options: SixHourWorkflowRunnerOptions) {
    this.journal = new SixHourRunEventJournal(options.manifest);
    this.clock = options.clock ?? (() => new Date().toISOString());
  }

  async run(): Promise<SixHourRunResult> {
    const { manifest } = this.options;
    let executionsThisSession = 0;
    const deadline = new Date(manifest.startedAt).getTime() + manifest.durationMs;
    const events = this.journal.readAndVerify();
    if (events.length === 0) {
      this.journal.append("run.started", {
        mode: manifest.mode,
        durationMs: manifest.durationMs,
        taskHash: hashJson(manifest.task),
        workflowRunId: manifest.workflowRunId,
      }, this.clock());
    } else {
      this.journal.append("run.resumed", {
        mode: manifest.mode,
        workflowRunId: manifest.workflowRunId,
      }, this.clock());
    }
    this.ensureInitialCheckpoint();

    while (true) {
      const record = this.options.coordinator.runInTransaction((context) =>
        context.workflow.getWorkflowState(manifest.workflowRunId));
      const state = record.state;
      if (state.status === "completed") return this.finish("completed", state, executionsThisSession);
      if (state.status === "failed" || state.status === "cancelled") {
        return this.finish("failed", state, executionsThisSession, `Workflow state is ${state.status}`);
      }
      if (state.status === "awaiting_approval" || state.pendingApprovalId !== null) {
        return this.finish("awaiting_approval", state, executionsThisSession, "Workflow is awaiting human approval");
      }
      if (Date.now() >= deadline) {
        return this.finish("duration_elapsed", state, executionsThisSession, "Configured run duration elapsed");
      }
      if (this.options.shouldStop()) {
        this.journal.append("run.stop_requested", { nextStepId: state.nextStepId }, this.clock());
        return this.finish("stopped", state, executionsThisSession, "Graceful stop observed between agent executions");
      }

      const runningSteps = state.stepStates.filter((step) => step.status === "running");
      if (runningSteps.length > 0) {
        const inspection = this.options.recoveryReconciler.inspectRecoverableRuns()
          .find((candidate) => candidate.workflowRunId === manifest.workflowRunId);
        if (!inspection || inspection.classification !== "safely-reconcilable") {
          return this.finish(
            "blocked",
            state,
            executionsThisSession,
            inspection?.findings.map((finding) => finding.reason).join("; ") ??
              "An interrupted execution cannot be classified safely; automatic replay is prohibited",
          );
        }
        const reconciliation = this.options.recoveryReconciler.reconcileWorkflow(manifest.workflowRunId);
        this.journal.append("recovery.reconciled", {
          outcome: reconciliation.outcome,
          detail: reconciliation.detail,
        }, this.clock());
        if (reconciliation.outcome !== "recovered" && reconciliation.outcome !== "unchanged") {
          return this.finish("blocked", state, executionsThisSession, reconciliation.detail);
        }
        continue;
      }

      const nextStepId = this.options.engineering.inspectNextStep(manifest.workflowRunId);
      if (nextStepId === null) {
        this.options.engineering.finalizeWorkflow(manifest.workflowRunId);
        const completed = this.options.coordinator.runInTransaction((context) =>
          context.workflow.getWorkflowState(manifest.workflowRunId));
        this.saveCheckpoint("workflow-finalization", "workflow-finalized");
        return this.finish("completed", completed.state, executionsThisSession);
      }

      const executions = this.options.coordinator.runInTransaction((context) =>
        context.execution.listExecutionsByWorkflow(manifest.workflowRunId));
      const result = await this.options.engineering.executeStep({
        workflowRunId: manifest.workflowRunId,
        stepId: nextStepId,
        correlationId: `${manifest.runId}:${nextStepId}`,
        stepInput: this.options.inputForStep(nextStepId, executions),
      });

      if (result.status === "approval_required") {
        this.options.onApprovalRequired?.(result.stepId, result.approvalId);
        this.journal.append("step.approval_required", {
          stepId: result.stepId,
          approvalId: result.approvalId,
          agentId: this.agentForStep(nextStepId),
        }, this.clock());
        const current = this.options.coordinator.runInTransaction((context) =>
          context.workflow.getWorkflowState(manifest.workflowRunId));
        return this.finish("awaiting_approval", current.state, executionsThisSession, "Human approval is required");
      }

      executionsThisSession += 1;
      const stored = this.options.coordinator.runInTransaction((context) =>
        context.execution.getExecution(result.executionId));
      const execution = stored.execution;
      const provenance = this.options.provenanceForAgent(execution.agentId);
      const payload = {
        taskId: `${manifest.runId}:${execution.stepId}`,
        stepId: execution.stepId,
        agentId: execution.agentId,
        executionId: execution.executionId,
        attempt: execution.attempt,
        retryCount: Math.max(0, execution.attempt - 1),
        status: execution.status,
        startedAt: execution.startedAt,
        completedAt: execution.completedAt ?? null,
        durationMs: execution.startedAt && execution.completedAt
          ? Math.max(0, Date.parse(execution.completedAt) - Date.parse(execution.startedAt))
          : null,
        provenance,
        error: execution.error ?? null,
        evidenceReference: `sqlite://agent_executions/${execution.executionId}`,
        evidenceHash: `sha256:${hashJson(execution)}`,
      };
      this.journal.append(
        result.status === "succeeded" ? "step.completed" : "step.failed",
        payload,
        this.clock(),
      );
      this.saveCheckpoint(execution.stepId, execution.executionId);

      if (result.status === "failed") {
        const current = this.options.coordinator.runInTransaction((context) =>
          context.workflow.getWorkflowState(manifest.workflowRunId));
        return this.finish("failed", current.state, executionsThisSession, execution.error?.message ?? "Agent execution failed");
      }
      if (this.options.maxStepsPerSession !== undefined &&
        executionsThisSession >= this.options.maxStepsPerSession) {
        const current = this.options.coordinator.runInTransaction((context) =>
          context.workflow.getWorkflowState(manifest.workflowRunId));
        return this.finish("paused", current.state, executionsThisSession, "Per-session execution limit reached");
      }
    }
  }

  private agentForStep(stepId: string): string {
    const record = this.options.coordinator.runInTransaction((context) =>
      context.workflow.getWorkflowState(this.options.manifest.workflowRunId));
    const step = record.definition.steps.find((candidate) => candidate.id === stepId);
    if (!step) throw new Error(`Unknown workflow step "${stepId}"`);
    return step.agentId;
  }

  private saveCheckpoint(stepId: string, executionId: string): void {
    const checkpointEvidence = this.options.coordinator.runInTransaction((context) => {
      const record = context.workflow.getWorkflowState(this.options.manifest.workflowRunId);
      const previous = context.workflow.getLatestCheckpoint(this.options.manifest.workflowRunId);
      if (previous?.stateRevision === record.revision) return null;
      const checkpoint = {
        id: `${this.options.manifest.runId}-checkpoint-${(previous?.version ?? 0) + 1}`,
        workflowId: record.state.workflowId,
        workflowRunId: record.state.workflowRunId,
        version: (previous?.version ?? 0) + 1,
        stateRevision: record.revision,
        state: record.state,
        createdAt: this.clock(),
      };
      context.workflow.saveCheckpoint({ checkpoint, expectedRevision: record.revision });
      return checkpoint;
    });
    if (!checkpointEvidence) return;
    const checkpointHash = `sha256:${hashJson(checkpointEvidence)}`;
    this.journal.append("checkpoint.saved", {
      stepId,
      executionId,
      version: checkpointEvidence.version,
      stateRevision: checkpointEvidence.stateRevision,
      evidenceHash: checkpointHash,
    }, this.clock());
  }

  private ensureInitialCheckpoint(): void {
    const saved = this.options.coordinator.runInTransaction((context) => {
      const record = context.workflow.getWorkflowState(this.options.manifest.workflowRunId);
      if (context.workflow.getLatestCheckpoint(this.options.manifest.workflowRunId)) return null;
      const checkpoint = {
        id: `${this.options.manifest.runId}-checkpoint-1`,
        workflowId: record.state.workflowId,
        workflowRunId: record.state.workflowRunId,
        version: 1,
        stateRevision: record.revision,
        state: record.state,
        createdAt: this.clock(),
      };
      context.workflow.saveCheckpoint({ checkpoint, expectedRevision: record.revision });
      return checkpoint;
    });
    if (saved) {
      this.journal.append("checkpoint.saved", {
        reason: "initial-workflow-state",
        version: saved.version,
        stateRevision: saved.stateRevision,
        evidenceHash: `sha256:${hashJson(saved)}`,
      }, this.clock());
    }
  }

  private finish(
    status: SixHourRunStatus,
    state: WorkflowState,
    executionsThisSession: number,
    detail?: string,
  ): SixHourRunResult {
    const eventType = status === "completed"
      ? "workflow.completed"
      : status === "failed"
        ? "run.failed"
        : status === "blocked"
          ? "run.blocked"
          : status === "duration_elapsed"
            ? "run.duration_elapsed"
            : status === "stopped"
              ? "run.stopped"
              : status === "paused"
                ? "run.paused"
              : null;
    if (eventType) {
      this.journal.append(eventType, {
        status,
        completedStepIds: state.completedStepIds,
        nextStepId: state.nextStepId,
        detail: detail ?? null,
      }, this.clock());
    }
    return {
      status,
      completedStepIds: [...state.completedStepIds],
      nextStepId: state.nextStepId,
      executionsThisSession,
      ...(detail ? { detail } : {}),
    };
  }
}
