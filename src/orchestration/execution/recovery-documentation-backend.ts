import { createOllamaChatProvider, OLLAMA_DEFAULT_BASE_URL } from "@future-agi/omega-core";
import { ExecutionJsonValueSchema } from "./execution-contracts";
import type { AgentExecutionBackend, AgentExecutionBackendRequest, AgentExecutionBackendResult } from "./agent-execution-backend";
import { RecoveryDocumentationInputSchema, RecoveryDocumentationOutputSchema } from "../contracts/stage-4-10";
import { assertLocalOllamaBaseUrl } from "./local-ollama";
import { runStage410Structured } from "./stage-4-10-omega";
import type { WorkflowStore } from "../persistence/workflow-store";
import type { ExecutionStore } from "../persistence/execution-store";
import type { RecoveryReconciler } from "../recovery-reconciler";

/** Read-only facts about the persistence layer, supplied by the caller; the backend never opens or changes the database. */
export interface RecoveryPersistenceProbe {
  readonly integrityCheck: string;
  readonly foreignKeyViolations: number;
  readonly approvals: readonly {
    readonly approvalId: string;
    readonly stepId: string;
    readonly outcome: string;
    readonly decidedBy: string | null;
  }[];
  readonly retryOverrideCount: number;
}

export class RecoveryDocumentationBackend implements AgentExecutionBackend {
  private readonly provider;
  private readonly workflowStore?: WorkflowStore;
  private readonly executionStore?: ExecutionStore;
  private readonly recoveryReconciler?: RecoveryReconciler;
  private readonly persistenceProbe?: (workflowRunId: string) => RecoveryPersistenceProbe;
  constructor(options: {
    model?: string;
    baseUrl?: string;
    workflowStore?: WorkflowStore;
    executionStore?: ExecutionStore;
    recoveryReconciler?: RecoveryReconciler;
    persistenceProbe?: (workflowRunId: string) => RecoveryPersistenceProbe;
  }) {
    this.persistenceProbe = options.persistenceProbe;
    this.workflowStore = options.workflowStore;
    this.executionStore = options.executionStore;
    this.recoveryReconciler = options.recoveryReconciler;
    const baseUrl = options.baseUrl ?? OLLAMA_DEFAULT_BASE_URL;
    assertLocalOllamaBaseUrl(baseUrl);
    const model = options.model ?? "qwen2.5-coder:7b";
    this.provider = createOllamaChatProvider({ model, baseUrl, id: `ollama:${model}` });
  }
  async execute(request: AgentExecutionBackendRequest): Promise<AgentExecutionBackendResult> {
    const input = RecoveryDocumentationInputSchema.safeParse(request.input);
    if (!input.success) return { outcome: "failed", error: { code: "INVALID_INPUT", message: "Invalid recovery input" } };
    if (!this.workflowStore || !this.executionStore) {
      return { outcome: "failed", error: { code: "PERSISTENCE_NOT_CONFIGURED", message: "Recovery documentation requires WorkflowStore and ExecutionStore" } };
    }
    let workflow;
    let executions;
    try {
      workflow = this.workflowStore.getWorkflowState(input.data.workflowRunId);
      executions = this.executionStore.listExecutionsByWorkflow(input.data.workflowRunId);
    } catch (error) {
      return { outcome: "failed", error: { code: "PERSISTENCE_READ_FAILED", message: error instanceof Error ? error.message : "Could not read persisted recovery state" } };
    }
    const events = this.workflowStore.getLifecycleEvents(input.data.workflowRunId, 0);
    const checkpoint = this.workflowStore.getLatestCheckpoint(input.data.workflowRunId);
    const reconciliations = this.recoveryReconciler?.inspectRecoverableRuns()
      .filter((inspection) => inspection.workflowRunId === input.data.workflowRunId)
      .map((inspection) => JSON.stringify(inspection)) ?? [];
    const completedSteps = workflow.state.stepStates.filter((step) => step.status === "completed").map((step) => step.stepId);
    const failedSteps = workflow.state.stepStates.filter((step) => step.status === "failed").map((step) => step.stepId);
    const interruptedSteps = executions.filter((stored) => stored.execution.status === "running" || stored.execution.status === "pending")
      .map((stored) => stored.execution.executionId);
    // Deterministic, read-only findings derived only from persisted records.
    const latestByStep = new Map<string, (typeof executions)[number]>();
    for (const stored of executions) {
      const current = latestByStep.get(stored.execution.stepId);
      if (!current || stored.execution.attempt > current.execution.attempt) latestByStep.set(stored.execution.stepId, stored);
    }
    const historicalFailures = executions
      .filter((stored) => stored.execution.status === "failed" && latestByStep.get(stored.execution.stepId)?.execution.status === "succeeded")
      .map((stored) => `historical (superseded by a later successful attempt): ${stored.execution.stepId} execution ${stored.execution.executionId}`);
    const currentFailures = [...latestByStep.values()]
      .filter((stored) => stored.execution.status === "failed" || stored.execution.status === "cancelled")
      .map((stored) => `CURRENT failure: ${stored.execution.stepId} execution ${stored.execution.executionId} (${stored.execution.error?.code ?? "no error code"})`);
    const unexecutedSteps = workflow.state.stepStates
      .filter((step) => !executions.some((stored) => stored.execution.stepId === step.stepId))
      .map((step) => `no execution recorded for step ${step.stepId} (status ${step.status})`);
    let probe: RecoveryPersistenceProbe | undefined;
    let probeError: string | undefined;
    if (this.persistenceProbe) {
      try { probe = this.persistenceProbe(input.data.workflowRunId); } catch (error) {
        probeError = error instanceof Error ? error.message : "persistence probe failed";
      }
    }
    const persistenceFacts = probe
      ? [
        `sqlite integrity_check=${probe.integrityCheck}`,
        `sqlite foreign_key_violations=${probe.foreignKeyViolations}`,
        `retry_override_rows=${probe.retryOverrideCount}`,
        ...(probe.approvals.length === 0 ? ["approvals: none recorded for this workflow"] : probe.approvals.map((approval) =>
          `approval ${approval.approvalId} step=${approval.stepId} outcome=${approval.outcome} decidedBy=${approval.decidedBy ?? "(none)"}`)),
      ]
      : [probeError ? `persistence probe failed: ${probeError}` : "persistence health was not probed (no probe configured)"];
    const deterministicIssues = [
      ...currentFailures,
      ...historicalFailures,
      ...unexecutedSteps,
      ...(probe && (probe.integrityCheck !== "ok" || probe.foreignKeyViolations > 0)
        ? [`DATABASE INCONSISTENCY: integrity_check=${probe.integrityCheck}, foreign_key_violations=${probe.foreignKeyViolations}`]
        : []),
      ...(probe?.approvals.some((approval) => approval.outcome === "pending") ? ["a required approval is still pending"] : []),
      ...(probe === undefined ? ["persistence health could not be verified"] : []),
    ];
    const prompt = `Recovery assessment: ${request.executionId}\nWorkflow run: ${input.data.workflowRunId}\nPersisted workflow revision=${workflow.revision}\nCompleted=${completedSteps.join(",") || "(none)"}\nFailed=${failedSteps.join(",") || "(none)"}\nInterrupted=${interruptedSteps.join(",") || "(none)"}\nEvents=${events.length}\nCheckpoint=${checkpoint ? checkpoint.version : "none"}\nReconciliation=${reconciliations.join(";") || "(none)"}\nPersistence facts=${persistenceFacts.join("; ")}\nCurrent and historical issues=${deterministicIssues.join("; ") || "(none)"}\nNever invent completed work or retry ambiguous executions.`;
    try {
      const result = await runStage410Structured(this.provider, request,
        "You document persisted workflow recovery evidence. Preserve existing lineage and timestamps.",
        prompt, RecoveryDocumentationOutputSchema);
      const parsed = RecoveryDocumentationOutputSchema.safeParse({
        ...(result.json as object),
        recoveryAssessmentId: request.executionId,
        workflowRunId: input.data.workflowRunId,
        executionReferences: executions.map((stored) => stored.execution.executionId),
        completedSteps,
        failedSteps,
        interruptedSteps,
        reconciliationResults: [...reconciliations, ...persistenceFacts],
        unresolvedIssues: deterministicIssues,
        timeline: events.map((event) => ({ timestamp: event.timestamp, event: event.type })),
        evidenceReferences: [
          `workflow:${input.data.workflowRunId}:revision:${workflow.revision}`,
          ...executions.map((stored) => `execution:${stored.execution.executionId}:revision:${stored.revision}`),
          ...events.map((event) => `event:${event.eventId}:${event.sequence}`),
        ],
      });
      if (!parsed.success) throw new Error("Invalid model output");
      const output = parsed.data;
      return { outcome: "succeeded", output: ExecutionJsonValueSchema.parse(output) };
    } catch (error) {
      if (request.signal.aborted) return { outcome: "aborted", confirmed: false, reason: error instanceof Error ? error.message : "Aborted" };
      return { outcome: "failed", error: { code: "OMEGA_PROVIDER_ERROR", message: error instanceof Error ? error.message : "Model execution failed" } };
    }
  }
}
