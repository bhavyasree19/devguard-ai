import {
  WorkflowDefinitionSchema,
  WorkflowStateSchema,
  type WorkflowDefinition,
  type WorkflowState,
  type WorkflowStatus,
  type WorkflowStepStatus,
  type WorkflowStepState,
  type StepExecutionHistoryEntry,
} from "./contracts/workflow";

/** Base class for workflow state-machine domain failures. */
export class WorkflowStateMachineError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "WorkflowStateMachineError";
    this.code = code;
  }
}

export class InvalidWorkflowTransition extends WorkflowStateMachineError {
  readonly fromStatus: WorkflowStatus;
  readonly toStatus: WorkflowStatus;
  readonly workflowRunId: string;

  constructor(
    workflowRunId: string,
    fromStatus: WorkflowStatus,
    toStatus: WorkflowStatus,
  ) {
    super(
      "INVALID_WORKFLOW_TRANSITION",
      `Invalid workflow transition for run "${workflowRunId}" from "${fromStatus}" to "${toStatus}"`,
    );
    this.name = "InvalidWorkflowTransition";
    this.fromStatus = fromStatus;
    this.toStatus = toStatus;
    this.workflowRunId = workflowRunId;
  }
}

export class InvalidStepTransition extends WorkflowStateMachineError {
  readonly stepId: string;
  readonly fromStatus: WorkflowStepStatus;
  readonly toStatus: WorkflowStepStatus;

  constructor(
    stepId: string,
    fromStatus: WorkflowStepStatus,
    toStatus: WorkflowStepStatus,
  ) {
    super(
      "INVALID_STEP_TRANSITION",
      `Invalid step transition for "${stepId}" from "${fromStatus}" to "${toStatus}"`,
    );
    this.name = "InvalidStepTransition";
    this.stepId = stepId;
    this.fromStatus = fromStatus;
    this.toStatus = toStatus;
  }
}

export class UnknownStep extends WorkflowStateMachineError {
  readonly stepId: string;

  constructor(stepId: string) {
    super("UNKNOWN_STEP", `Unknown workflow step "${stepId}"`);
    this.name = "UnknownStep";
    this.stepId = stepId;
  }
}

export class DependenciesNotSatisfied extends WorkflowStateMachineError {
  readonly stepId: string;
  readonly unmetDependencies: string[];

  constructor(stepId: string, unmetDependencies: string[]) {
    super(
      "DEPENDENCIES_NOT_SATISFIED",
      `Dependencies not satisfied for step "${stepId}": ${unmetDependencies.join(", ")}`,
    );
    this.name = "DependenciesNotSatisfied";
    this.stepId = stepId;
    this.unmetDependencies = [...unmetDependencies];
  }
}

export class InvalidWorkflowCompletion extends WorkflowStateMachineError {
  readonly workflowRunId: string;
  readonly unfinishedStepIds: string[];
  readonly pendingApprovalId: string | null;

  constructor(
    workflowRunId: string,
    unfinishedStepIds: string[],
    pendingApprovalId: string | null,
  ) {
    const reason = pendingApprovalId
      ? `pending approval "${pendingApprovalId}"`
      : unfinishedStepIds.length > 0
        ? `unfinished steps: ${unfinishedStepIds.join(", ")}`
        : "workflow completion constraints are not satisfied";
    super(
      "INVALID_WORKFLOW_COMPLETION",
      `Workflow run "${workflowRunId}" cannot complete: ${reason}`,
    );
    this.name = "InvalidWorkflowCompletion";
    this.workflowRunId = workflowRunId;
    this.unfinishedStepIds = [...unfinishedStepIds];
    this.pendingApprovalId = pendingApprovalId;
  }
}

export class InvalidWorkflowDefinition extends WorkflowStateMachineError {
    readonly issues: string[];

    constructor(message: string, issues: string[] = []) {
      super("INVALID_WORKFLOW_DEFINITION", message);
      this.name = "InvalidWorkflowDefinition";
      this.issues = [...issues];
    }
}

export class InvalidWorkflowLifecycle extends WorkflowStateMachineError {
    readonly workflowRunId: string;
    readonly status: WorkflowStatus;
    readonly stepId: string;

    constructor(workflowRunId: string, status: WorkflowStatus, stepId: string) {
      super(
        "INVALID_WORKFLOW_LIFECYCLE",
        `Step "${stepId}" cannot execute in workflow run "${workflowRunId}" while status is "${status}"`,
      );
      this.name = "InvalidWorkflowLifecycle";
      this.workflowRunId = workflowRunId;
      this.status = status;
      this.stepId = stepId;
    }
}

export class InvalidExecutionId extends WorkflowStateMachineError {
    readonly executionId: string;

    constructor(executionId: string) {
      super("INVALID_EXECUTION_ID", `Execution ID "${executionId}" is duplicated or already used`);
      this.name = "InvalidExecutionId";
      this.executionId = executionId;
    }
}

export class InvalidTimestamp extends WorkflowStateMachineError {
    readonly timestamp: string;
    readonly previousTimestamp: string;

    constructor(timestamp: string, previousTimestamp: string) {
      super(
        "INVALID_TIMESTAMP",
        `Timestamp "${timestamp}" precedes "${previousTimestamp}"`,
      );
      this.name = "InvalidTimestamp";
      this.timestamp = timestamp;
      this.previousTimestamp = previousTimestamp;
    }
}

export class ConcurrentStepExecution extends WorkflowStateMachineError {
      readonly runningStepId: string;
      readonly requestedStepId: string;

      constructor(requestedStepId: string, runningStepId: string) {
        super(
          "CONCURRENT_STEP_EXECUTION",
          `Cannot start step "${requestedStepId}" because step "${runningStepId}" is already running`,
        );
        this.name = "ConcurrentStepExecution";
        this.runningStepId = runningStepId;
        this.requestedStepId = requestedStepId;
      }
}

export interface WorkflowTransitionOptions {
  operation?: "resume" | "retry";
}

export interface StepTransitionOptions {
  operation?: "retry";
  executionId?: string;
  errorSummary?: string;
}

const workflowTransitions: Record<WorkflowStatus, readonly WorkflowStatus[]> = {
  pending: ["running", "cancelled"],
  running: ["awaiting_approval", "completed", "failed", "cancelled"],
  awaiting_approval: ["running", "failed", "cancelled"],
  failed: ["running"],
  completed: [],
  cancelled: [],
};

const stepTransitions: Record<WorkflowStepStatus, readonly WorkflowStepStatus[]> = {
  pending: ["running", "skipped", "cancelled"],
  running: ["completed", "failed", "cancelled"],
  failed: ["running"],
  completed: [],
  skipped: [],
  cancelled: [],
};

function assertChronologicalTimestamp(timestamp: string, previous: string): void {
  if (new Date(timestamp).getTime() < new Date(previous).getTime()) {
    throw new InvalidTimestamp(timestamp, previous);
  }
}

function validateWorkflowDefinition(
  definition: WorkflowDefinition,
): void {
  const result = WorkflowDefinitionSchema.safeParse(definition);
  if (!result.success) {
    throw new InvalidWorkflowDefinition(
      "Workflow definition is invalid",
      result.error.issues.map((issue) => issue.message),
    );
  }
}

function getUsedExecutionIds(state: WorkflowState): Set<string> {
  const executionIds = new Set<string>();
  for (const stepState of state.stepStates) {
    if (stepState.executionId) executionIds.add(stepState.executionId);
    for (const entry of stepState.executionHistory) {
      executionIds.add(entry.executionId);
    }
  }
  return executionIds;
}

/** Return a new workflow state after applying an explicit legal workflow transition. */
export function transitionWorkflow(
  definition: WorkflowDefinition,
  state: WorkflowState,
  toStatus: WorkflowStatus,
  timestamp: string,
  options: WorkflowTransitionOptions = {},
): WorkflowState {
  validateWorkflowDefinition(definition);
  assertChronologicalTimestamp(timestamp, state.updatedAt);

  if (!workflowTransitions[state.status].includes(toStatus)) {
    throw new InvalidWorkflowTransition(
      state.workflowRunId,
      state.status,
      toStatus,
    );
  }

  if (state.status === "failed" && toStatus === "running" &&
    options.operation !== "resume" && options.operation !== "retry") {
    throw new InvalidWorkflowTransition(
      state.workflowRunId,
      state.status,
      toStatus,
    );
  }

  if (toStatus === "completed") {
    if (state.pendingApprovalId !== null) {
      throw new InvalidWorkflowCompletion(
        state.workflowRunId,
        [],
        state.pendingApprovalId,
      );
    }

    const stepStateById = new Map(
      state.stepStates.map((stepState) => [stepState.stepId, stepState]),
    );
    const unfinishedStepIds = definition.steps
      .filter((step) => stepStateById.get(step.id)?.status !== "completed")
      .map((step) => step.id);

    if (unfinishedStepIds.length > 0) {
      throw new InvalidWorkflowCompletion(
        state.workflowRunId,
        unfinishedStepIds,
        null,
      );
    }
  }

  const isTerminal = toStatus === "completed" ||
    toStatus === "failed" ||
    toStatus === "cancelled";

  return WorkflowStateSchema.parse({
    ...state,
    status: toStatus,
    updatedAt: timestamp,
    completedAt: isTerminal ? timestamp : undefined,
    currentStepId: isTerminal ? null : state.currentStepId,
    nextStepId: isTerminal ? null : state.nextStepId,
  });
}

/** Return whether a workflow step exists, is startable, and has completed dependencies. */
export function canStartStep(
  definition: WorkflowDefinition,
  state: WorkflowState,
  stepId: string,
  operation?: "retry",
): boolean {
  validateWorkflowDefinition(definition);
  if (state.status !== "running") {
    return false;
  }

  const step = definition.steps.find((candidate) => candidate.id === stepId);
  if (!step) {
    throw new UnknownStep(stepId);
  }

  const stepState = state.stepStates.find((candidate) => candidate.stepId === stepId);
  const status = stepState?.status ?? "pending";
  if (status === "running" || status === "completed" ||
    status === "cancelled" || status === "skipped") {
    return false;
  }
  if (status === "failed") {
    return operation === "retry";
  }

  const completedIds = new Set(
    state.stepStates
      .filter((candidate) => candidate.status === "completed")
      .map((candidate) => candidate.stepId),
  );
  return step.dependencies.every((dependency) => completedIds.has(dependency));
}

/** Return workflow steps that are ready to start in workflow-definition order. */
export function getReadySteps(
  definition: WorkflowDefinition,
  state: WorkflowState,
): string[] {
  if (state.status !== "running") {
    return [];
  }

  return definition.steps
    .filter((step) => canStartStep(definition, state, step.id))
    .map((step) => step.id);
}

/** Apply an immutable step transition and update workflow step references. */
export function transitionStep(
  definition: WorkflowDefinition,
  state: WorkflowState,
  stepId: string,
  toStatus: WorkflowStepStatus,
  timestamp: string,
  options: StepTransitionOptions = {},
): WorkflowState {
  validateWorkflowDefinition(definition);

  const stepDefinition = definition.steps.find((step) => step.id === stepId);
  if (!stepDefinition) {
    throw new UnknownStep(stepId);
  }

  if (state.status === "pending" ||
    state.status === "awaiting_approval" ||
    state.status === "completed" ||
    state.status === "cancelled" ||
    state.status === "failed") {
    throw new InvalidWorkflowLifecycle(
      state.workflowRunId,
      state.status,
      stepId,
    );
  }

  const existing = state.stepStates.find((step) => step.stepId === stepId);
  const fromStatus = existing?.status ?? "pending";

  if (toStatus === "running") {
    const alreadyRunning = state.stepStates.find(
      (step) => step.status === "running" && step.stepId !== stepId,
    );
    if (alreadyRunning) {
      throw new ConcurrentStepExecution(stepId, alreadyRunning.stepId);
    }
  }

  if (!stepTransitions[fromStatus].includes(toStatus)) {
    throw new InvalidStepTransition(stepId, fromStatus, toStatus);
  }

  if (toStatus === "running") {
    if (fromStatus === "pending") {
      if (!canStartStep(definition, state, stepId)) {
        const completedIds = new Set(
          state.stepStates
            .filter((candidate) => candidate.status === "completed")
            .map((candidate) => candidate.stepId),
        );
        const unmet = stepDefinition.dependencies.filter(
          (dependency) => !completedIds.has(dependency),
        );
        if (unmet.length > 0) {
          throw new DependenciesNotSatisfied(stepId, unmet);
        }
      }
    }

    if (fromStatus === "failed" && options.operation !== "retry") {
      throw new InvalidStepTransition(stepId, fromStatus, toStatus);
    }
  }

  assertChronologicalTimestamp(timestamp, state.updatedAt);
  const latestExecution = existing?.executionHistory
    ? [...existing.executionHistory].reverse()[0]
    : undefined;
  if (latestExecution && toStatus !== "running") {
    assertChronologicalTimestamp(timestamp, latestExecution.startedAt);
  }

  let nextStep: WorkflowStepState;

  if (toStatus === "running") {
    const retrying = fromStatus === "failed";
    if (!options.executionId) {
      throw new InvalidStepTransition(stepId, fromStatus, toStatus);
    }
    if (getUsedExecutionIds(state).has(options.executionId)) {
      throw new InvalidExecutionId(options.executionId);
    }

    const executionHistory = existing?.executionHistory ?? [];
    let parentExecutionId: string | undefined;
    if (retrying) {
      const latestFailed = [...executionHistory].reverse().find(
        (entry) => entry.outcome === "failed",
      );
      parentExecutionId = latestFailed?.executionId ?? existing?.executionId;
      if (!parentExecutionId) {
        throw new InvalidStepTransition(stepId, fromStatus, toStatus);
      }
      const previousCompletion = latestFailed?.completedAt ?? existing?.completedAt;
      if (!previousCompletion) {
        throw new InvalidTimestamp(timestamp, state.updatedAt);
      }
      assertChronologicalTimestamp(timestamp, previousCompletion);
    }

    if (retrying && !options.executionId) {
      throw new InvalidStepTransition(stepId, fromStatus, toStatus);
    }

    const attempt = retrying
      ? existing!.attemptCount + 1
      : (existing?.attemptCount ?? 0) === 0
        ? 1
        : existing!.attemptCount;
    const historyEntry: StepExecutionHistoryEntry = {
      executionId: options.executionId,
      attempt,
      startedAt: timestamp,
      outcome: "running",
      parentExecutionId,
    };

    nextStep = {
      stepId,
      status: "running",
      startedAt: timestamp,
      executionId: options.executionId,
      attemptCount: attempt,
      executionHistory: [...executionHistory, historyEntry],
    };
  } else if (toStatus === "completed") {
    const executionHistory = (existing?.executionHistory ?? []).map((entry, index, entries) =>
      index === entries.length - 1 && entry.outcome === "running"
        ? { ...entry, outcome: "succeeded" as const, completedAt: timestamp }
        : entry);
    nextStep = {
      stepId,
      status: "completed",
      startedAt: existing?.startedAt,
      completedAt: timestamp,
      executionId: existing?.executionId,
      attemptCount: existing?.attemptCount ?? 0,
      executionHistory,
    };
  } else if (toStatus === "failed") {
    if (!options.errorSummary) {
      throw new InvalidStepTransition(stepId, fromStatus, toStatus);
    }
    const executionHistory = (existing?.executionHistory ?? []).map((entry, index, entries) =>
      index === entries.length - 1 && entry.outcome === "running"
        ? { ...entry, outcome: "failed" as const, completedAt: timestamp }
        : entry);
    nextStep = {
      stepId,
      status: "failed",
      startedAt: existing?.startedAt,
      completedAt: timestamp,
      executionId: existing?.executionId,
      attemptCount: existing?.attemptCount ?? 0,
      errorSummary: options.errorSummary,
      executionHistory,
    };
  } else if (toStatus === "cancelled") {
    const executionHistory = (existing?.executionHistory ?? []).map((entry, index, entries) =>
      index === entries.length - 1 && entry.outcome === "running"
        ? { ...entry, outcome: "cancelled" as const, completedAt: timestamp }
        : entry);
    nextStep = {
      stepId,
      status: "cancelled",
      startedAt: existing?.startedAt,
      completedAt: timestamp,
      executionId: existing?.executionId,
      attemptCount: existing?.attemptCount ?? 0,
      errorSummary: options.errorSummary,
      executionHistory,
    };
  } else {
    nextStep = {
      stepId,
      status: "skipped",
      attemptCount: existing?.attemptCount ?? 0,
      startedAt: undefined,
      completedAt: undefined,
      executionId: existing?.executionId,
      executionHistory: existing?.executionHistory ?? [],
    };
  }

  const stepStates = existing
    ? state.stepStates.map((candidate) =>
      candidate.stepId === stepId ? nextStep : candidate)
    : [...state.stepStates, nextStep];

  const completedStepIds = toStatus === "completed"
    ? Array.from(new Set([...state.completedStepIds, stepId]))
    : state.completedStepIds.filter((completedId) => completedId !== stepId);

  const readyStepIds = getReadySteps(
    definition,
    {
      ...state,
      stepStates,
      updatedAt: timestamp,
    },
  );

  const nextStepId = state.currentStepId === stepId && toStatus !== "running"
    ? readyStepIds[0] ?? null
    : toStatus === "running"
      ? (state.nextStepId === stepId ? null : state.nextStepId)
      : state.nextStepId;

  const currentStepId = toStatus === "running"
    ? stepId
    : state.currentStepId === stepId
      ? null
      : state.currentStepId;

  return WorkflowStateSchema.parse({
    ...state,
    stepStates,
    completedStepIds,
    currentStepId,
    nextStepId: nextStepId ?? readyStepIds[0] ?? null,
    updatedAt: timestamp,
  });
}
