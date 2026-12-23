import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { AgentRegistry } from "../../../src/orchestration/agent-registry";
import { registerAllDevguardAgents } from "../../../src/orchestration/agent-definitions";
import { ENGINEERING_WORKFLOW_DEFINITION } from "../../../src/orchestration/engineering-workflow";
import { WorkflowStateSchema } from "../../../src/orchestration/contracts/workflow";
import { EngineeringWorkflowCoordinator } from "../../../src/orchestration/engineering-coordinator";
import { AgentExecutionAdapter } from "../../../src/orchestration/agent-execution-adapter";
import { FakeAgentExecutionBackend } from "../../../src/orchestration/execution/fake-agent-execution-backend";
import { OrchestrationTransactionCoordinator } from "../../../src/orchestration/persistence/orchestration-transaction-coordinator";
import { SqliteExecutionStore } from "../../../src/orchestration/persistence/sqlite-execution-store";
import { SqliteWorkflowStore } from "../../../src/orchestration/persistence/sqlite-store";
import { WorkflowExecutionOrchestrator } from "../../../src/orchestration/workflow-execution-orchestrator";
import { RecoveryReconciler } from "../../../src/orchestration/recovery-reconciler";

const OUTPUT_SCHEMA = z.object({ stepId: z.string() }).passthrough();
const DOWNSTREAM_STEPS = ENGINEERING_WORKFLOW_DEFINITION.steps.slice(4);

describe("EngineeringWorkflowCoordinator downstream continuation with SQLite", () => {
  let directory: string;
  let databasePath: string;
  let transaction: OrchestrationTransactionCoordinator | undefined;
  let executionNumber: number;
  let preDeveloperCalls: number;
  let downstreamStepCalls: string[];

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "devguard-coordinator-continuation-"));
    databasePath = join(directory, "workflow.db");
    transaction = undefined;
    executionNumber = 1;
    preDeveloperCalls = 0;
    downstreamStepCalls = [];
  });

  afterEach(() => {
    transaction?.close();
    rmSync(directory, { recursive: true, force: true });
  });

  function makeOrchestrator(
    registry: AgentRegistry,
    coordinator: OrchestrationTransactionCoordinator,
  ): WorkflowExecutionOrchestrator {
    return new WorkflowExecutionOrchestrator(
      registry,
      coordinator,
      () => new Date().toISOString(),
      () => `continuation-execution-${executionNumber++}`,
    );
  }

  async function seedDeveloperSuccess(): Promise<string> {
    transaction = new OrchestrationTransactionCoordinator(databasePath);
    const registry = new AgentRegistry();
    registerAllDevguardAgents(registry);
    const orchestrator = makeOrchestrator(registry, transaction);
    const backend = new FakeAgentExecutionBackend((request) => {
      preDeveloperCalls += 1;
      return { outcome: "succeeded", output: { stepId: request.stepId } };
    });
    const adapter = new AgentExecutionAdapter(orchestrator, backend);
    const engineering = new EngineeringWorkflowCoordinator({
      orchestrator,
      adapter,
      coordinator: transaction,
      backends: new Map(),
    });
    const workflowRunId = "continuation-run";
    const timestamp = new Date().toISOString();
    engineering.createWorkflow({
      workflowRunId,
      definition: ENGINEERING_WORKFLOW_DEFINITION,
      state: WorkflowStateSchema.parse({
        workflowId: ENGINEERING_WORKFLOW_DEFINITION.id,
        workflowRunId,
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
        startedAt: timestamp,
        updatedAt: timestamp,
      }),
    });

    for (const stepId of ["requirements", "architecture-impact", "manager-plan", "development"]) {
      const result = await adapter.execute({
        workflowRunId,
        stepId,
        correlationId: `seed-${stepId}`,
        input: { stepId },
      });
      expect(result.status).toBe("succeeded");
    }

    transaction.close();
    transaction = undefined;
    return workflowRunId;
  }

  function reopenWithDownstreamBackend(
    produce: (stepId: string) => { readonly outcome: "succeeded"; readonly output: Record<string, unknown> } |
      { readonly outcome: "failed"; readonly error: { readonly code: string; readonly message: string } },
  ) {
    transaction = new OrchestrationTransactionCoordinator(databasePath);
    const registry = new AgentRegistry();
    registerAllDevguardAgents(registry);
    const orchestrator = makeOrchestrator(registry, transaction);
    const backend = new FakeAgentExecutionBackend((request) => {
      downstreamStepCalls.push(request.stepId);
      return produce(request.stepId);
    });
    const adapter = new AgentExecutionAdapter(orchestrator, backend);
    const backends = new Map(DOWNSTREAM_STEPS.map((step) => [step.agentId, backend]));
    const outputSchemas = new Map(DOWNSTREAM_STEPS.map((step) => [step.agentId, OUTPUT_SCHEMA]));
    const workflowStore = new SqliteWorkflowStore(transaction.rawDatabase());
    const executionStore = new SqliteExecutionStore(transaction.rawDatabase());
    const recoveryReconciler = new RecoveryReconciler(transaction, workflowStore, executionStore);
    const engineering = new EngineeringWorkflowCoordinator({
      orchestrator,
      adapter,
      coordinator: transaction,
      backends,
      outputSchemas,
      recoveryReconciler,
    });
    return { engineering, orchestrator, backend, executionStore, workflowStore };
  }

  function continuationInput(workflowRunId: string, maxSteps?: number) {
    return {
      workflowRunId,
      correlationId: "downstream-continuation",
      inputForStep: (stepId: string) => ({ stepId }),
      ...(maxSteps === undefined ? {} : { maxSteps }),
    };
  }

  it("restarts at QA, persists QA, restarts at Security, and continues in order without replaying prior stages", async () => {
    const workflowRunId = await seedDeveloperSuccess();
    const expectedOrder = [
      "qa-validation",
      "security-validation",
      "performance-validation",
      "code-review",
      "release-validation",
      "recovery-documentation",
      "manager-final",
    ];
    const produce = (stepId: string) => ({
      outcome: "succeeded" as const,
      output: {
        stepId,
        ...(stepId === "security-validation" ? { findings: [] } : {}),
        ...(stepId === "code-review" ? { verdict: "APPROVE" } : {}),
      },
    });

    let harness = reopenWithDownstreamBackend(produce);
    expect(harness.engineering.reconstruct(workflowRunId).nextStepId).toBe("qa-validation");
    const qa = await harness.engineering.continueFromDeveloperSuccess(continuationInput(workflowRunId, 1));
    expect(qa.status).toBe("paused");
    expect(qa.steps.map((step) => step.stepId)).toEqual(["qa-validation"]);
    expect(qa.nextStepId).toBe("security-validation");
    expect(harness.backend.calls.map((call) => call.stepId)).toEqual(["qa-validation"]);
    const qaExecutionId = qa.steps[0].status === "succeeded" ? qa.steps[0].executionId : "";
    expect(harness.executionStore.getExecution(qaExecutionId).execution).toMatchObject({
      stepId: "qa-validation",
      status: "succeeded",
      attempt: 1,
    });
    harness.workflowStore.close();
    harness.executionStore.close();
    transaction?.close();
    transaction = undefined;

    harness = reopenWithDownstreamBackend(produce);
    expect(harness.engineering.reconstruct(workflowRunId).nextStepId).toBe("security-validation");
    const security = await harness.engineering.continueFromDeveloperSuccess(continuationInput(workflowRunId, 1));
    expect(security.status).toBe("paused");
    expect(security.steps.map((step) => step.stepId)).toEqual(["security-validation"]);
    expect(security.nextStepId).toBe("performance-validation");
    expect(harness.backend.calls.map((call) => call.stepId)).toEqual(["security-validation"]);
    const securityExecutionId = security.steps[0].status === "succeeded" ? security.steps[0].executionId : "";
    expect(harness.executionStore.getExecution(securityExecutionId).execution).toMatchObject({
      stepId: "security-validation",
      status: "succeeded",
      attempt: 1,
    });
    harness.workflowStore.close();
    harness.executionStore.close();
    transaction?.close();
    transaction = undefined;

    harness = reopenWithDownstreamBackend(produce);
    const remaining = await harness.engineering.continueFromDeveloperSuccess(continuationInput(workflowRunId));
    expect(remaining.status).toBe("completed");
    expect(remaining.steps.map((step) => step.stepId)).toEqual(expectedOrder.slice(2));
    expect(preDeveloperCalls).toBe(4);
    expect(downstreamStepCalls).toEqual(expectedOrder);
    expect(harness.backend.calls.map((call) => call.stepId)).toEqual(expectedOrder.slice(2));

    const finalState = transaction.runInTransaction((context) =>
      context.workflow.getWorkflowState(workflowRunId));
    expect(finalState.state.status).toBe("completed");
    expect(finalState.state.completedStepIds).toEqual(expectedOrder.reduce(
      (completed, stepId) => [...completed, stepId],
      ["requirements", "architecture-impact", "manager-plan", "development"],
    ));
    expect(transaction.runInTransaction((context) =>
      context.workflow.getLifecycleEvents(workflowRunId, 0).at(-1)?.type)).toBe("workflow.completed");
    const downstreamExecutions = transaction.runInTransaction((context) =>
      context.execution.listExecutionsByWorkflow(workflowRunId));
    expect(downstreamExecutions.map((stored) => stored.execution.stepId).sort()).toEqual([
      "requirements", "architecture-impact", "manager-plan", "development", ...expectedOrder,
    ].sort());
    expect(downstreamExecutions.slice(4).every((stored) =>
      stored.execution.status === "succeeded" &&
      stored.execution.attempt === 1 &&
      stored.execution.parentExecutionId === undefined)).toBe(true);
    expect(preDeveloperCalls).toBe(4);
  });

  it("blocks safely on an ambiguous running execution instead of retrying it", async () => {
    const workflowRunId = await seedDeveloperSuccess();
    let harness = reopenWithDownstreamBackend((stepId) => ({
      outcome: "succeeded",
      output: { stepId },
    }));
    const qa = await harness.engineering.continueFromDeveloperSuccess(continuationInput(workflowRunId, 1));
    expect(qa.steps.map((step) => step.stepId)).toEqual(["qa-validation"]);
    harness.workflowStore.close();
    harness.executionStore.close();
    transaction?.close();
    transaction = undefined;

    harness = reopenWithDownstreamBackend((stepId) => ({
      outcome: "succeeded",
      output: { stepId },
    }));
    const interrupted = harness.orchestrator.startStepExecution({
      workflowRunId,
      stepId: "security-validation",
      correlationId: "interrupted-security",
      input: { context: "simulated interrupted call" },
    });
    harness.workflowStore.close();
    harness.executionStore.close();
    transaction?.close();
    transaction = undefined;

    harness = reopenWithDownstreamBackend((stepId) => ({
      outcome: "succeeded",
      output: { stepId },
    }));
    const blocked = await harness.engineering.continueFromDeveloperSuccess(continuationInput(workflowRunId));
    expect(blocked.status).toBe("blocked");
    expect(blocked.detail).toContain("both running");
    expect(harness.backend.calls).toHaveLength(0);
    expect(harness.executionStore.getExecution(interrupted.execution.executionId).execution.status).toBe("running");
  });

  it("stops on schema-invalid QA output and does not invoke Security", async () => {
    const workflowRunId = await seedDeveloperSuccess();
    const harness = reopenWithDownstreamBackend((stepId) => ({
      outcome: "succeeded",
      output: { stepId: stepId === "qa-validation" ? 9 : stepId },
    }));
    const result = await harness.engineering.continueFromDeveloperSuccess(continuationInput(workflowRunId));
    expect(result.status).toBe("failed");
    expect(result.steps).toHaveLength(1);
    expect(result.steps[0]).toMatchObject({ status: "failed", stepId: "qa-validation" });
    expect(result.detail).toContain("INVALID_AGENT_OUTPUT");
    expect(harness.backend.calls.map((call) => call.stepId)).toEqual(["qa-validation"]);
    const workflow = transaction?.runInTransaction((context) =>
      context.workflow.getWorkflowState(workflowRunId));
    expect(workflow?.state.stepStates.find((step) => step.stepId === "qa-validation")?.status).toBe("failed");
  });

  it("stops after a real failed agent result without invoking the following step", async () => {
    const workflowRunId = await seedDeveloperSuccess();
    const harness = reopenWithDownstreamBackend((stepId) => stepId === "security-validation"
      ? { outcome: "failed", error: { code: "SECURITY_BACKEND_FAILED", message: "Analysis failed" } }
      : { outcome: "succeeded", output: { stepId } });
    const result = await harness.engineering.continueFromDeveloperSuccess(continuationInput(workflowRunId));
    expect(result.status).toBe("failed");
    expect(result.steps.map((step) => step.stepId)).toEqual(["qa-validation", "security-validation"]);
    expect(result.detail).toContain("SECURITY_BACKEND_FAILED");
    expect(harness.backend.calls.map((call) => call.stepId)).toEqual(["qa-validation", "security-validation"]);
  });

  it("blocks CI/CD release on a confirmed Critical security finding", async () => {
    const workflowRunId = await seedDeveloperSuccess();
    const harness = reopenWithDownstreamBackend((stepId) => ({
      outcome: "succeeded",
      output: {
        stepId,
        ...(stepId === "security-validation" ? {
          findings: [{
            severity: "Critical",
            confirmationStatus: "confirmed",
          }],
        } : {}),
        ...(stepId === "code-review" ? { verdict: "APPROVE" } : {}),
      },
    }));
    const result = await harness.engineering.continueFromDeveloperSuccess(continuationInput(workflowRunId));
    expect(result.status).toBe("blocked");
    expect(result.detail).toContain("confirmed Critical security finding");
    expect(harness.backend.calls.map((call) => call.stepId)).toEqual([
      "qa-validation",
      "security-validation",
      "performance-validation",
      "code-review",
    ]);
  });

  it("does not convert Code Review REQUEST_CHANGES into release approval", async () => {
    const workflowRunId = await seedDeveloperSuccess();
    const harness = reopenWithDownstreamBackend((stepId) => ({
      outcome: "succeeded",
      output: {
        stepId,
        ...(stepId === "security-validation" ? { findings: [] } : {}),
        ...(stepId === "code-review" ? { verdict: "REQUEST_CHANGES" } : {}),
      },
    }));

    const result = await harness.engineering.continueFromDeveloperSuccess(
      continuationInput(workflowRunId),
    );

    expect(result.status).toBe("blocked");
    expect(result.detail).toContain("did not approve the current diff");
    expect(harness.backend.calls.map((call) => call.stepId)).toEqual([
      "qa-validation",
      "security-validation",
      "performance-validation",
      "code-review",
    ]);
    const review = harness.executionStore.listExecutionsByWorkflow(workflowRunId)
      .find(({ execution }) => execution.stepId === "code-review");
    expect(review?.execution.output).toMatchObject({ verdict: "REQUEST_CHANGES" });
    expect(harness.executionStore.listExecutionsByWorkflow(workflowRunId)
      .some(({ execution }) => execution.stepId === "release-validation")).toBe(false);
  });

  it("runs QA again after a Developer retry succeeds", async () => {
    transaction = new OrchestrationTransactionCoordinator(databasePath);
    const registry = new AgentRegistry();
    registerAllDevguardAgents(registry);
    const orchestrator = makeOrchestrator(registry, transaction);
    const developerAttempts = new Map<string, number>();
    const backend = new FakeAgentExecutionBackend((request) => {
      if (request.stepId === "development") {
        const attempt = (developerAttempts.get(request.stepId) ?? 0) + 1;
        developerAttempts.set(request.stepId, attempt);
        return attempt === 1
          ? { outcome: "failed", error: { code: "PATCH_VALIDATION_FAILED", message: "Initial patch failed validation" } }
          : { outcome: "succeeded", output: { stepId: request.stepId, patchApplied: true } };
      }
      downstreamStepCalls.push(request.stepId);
      return { outcome: "succeeded", output: { stepId: request.stepId } };
    });
    const adapter = new AgentExecutionAdapter(orchestrator, backend);
    const workflowRunId = "remediation-revalidates";
    const timestamp = new Date(Date.now() - 10_000).toISOString();
    transaction.runInTransaction((context) => {
      context.workflow.createWorkflowRun({
        workflowRunId,
        definition: ENGINEERING_WORKFLOW_DEFINITION,
        state: WorkflowStateSchema.parse({
          workflowId: ENGINEERING_WORKFLOW_DEFINITION.id,
          workflowRunId,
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
          startedAt: timestamp,
          updatedAt: timestamp,
        }),
      });
    });

    for (const stepId of ["requirements", "architecture-impact", "manager-plan"]) {
      expect((await adapter.execute({
        workflowRunId,
        stepId,
        correlationId: `remediation-seed-${stepId}`,
        input: { stepId },
      })).status).toBe("succeeded");
    }
    const failedDeveloper = await adapter.execute({
      workflowRunId,
      stepId: "development",
      correlationId: "remediation-developer-first",
      input: { stepId: "development" },
    });
    expect(failedDeveloper.status).toBe("failed");
    if (failedDeveloper.status !== "failed") throw new Error("unreachable");

    const retry = orchestrator.retryStepExecution({
      workflowRunId,
      stepId: "development",
      correlationId: "remediation-developer-retry",
      remediationReason: "Replace the patch rejected by independent validation",
      input: { stepId: "development", remediation: true },
    });
    const retryResult = await backend.execute({
      workflowRunId,
      stepId: "development",
      executionId: retry.execution.executionId,
      agentId: retry.execution.agentId,
      correlationId: retry.execution.correlationId,
      input: retry.execution.input,
      signal: new AbortController().signal,
    });
    expect(retryResult.outcome).toBe("succeeded");
    if (retryResult.outcome !== "succeeded") throw new Error("unreachable");
    orchestrator.completeStepExecution({
      workflowRunId,
      stepId: "development",
      executionId: retry.execution.executionId,
      output: retryResult.output,
    });

    const workflowStore = new SqliteWorkflowStore(transaction.rawDatabase());
    const executionStore = new SqliteExecutionStore(transaction.rawDatabase());
    const engineering = new EngineeringWorkflowCoordinator({
      orchestrator,
      adapter,
      coordinator: transaction,
      backends: new Map(DOWNSTREAM_STEPS.map((step) => [step.agentId, backend])),
      outputSchemas: new Map(DOWNSTREAM_STEPS.map((step) => [step.agentId, OUTPUT_SCHEMA])),
      recoveryReconciler: new RecoveryReconciler(transaction, workflowStore, executionStore),
    });
    const continuation = await engineering.continueFromDeveloperSuccess(
      continuationInput(workflowRunId, 1),
    );

    expect(continuation.status).toBe("paused");
    expect(continuation.steps.map((step) => step.stepId)).toEqual(["qa-validation"]);
    expect(downstreamStepCalls).toEqual([
      "requirements",
      "architecture-impact",
      "manager-plan",
      "qa-validation",
    ]);
    const attempts = executionStore.listExecutionsByWorkflow(workflowRunId)
      .filter(({ execution }) => execution.stepId === "development")
      .map(({ execution }) => execution);
    expect(attempts.map((execution) => execution.attempt)).toEqual([1, 2]);
    expect(attempts[1]).toMatchObject({
      status: "succeeded",
      parentExecutionId: attempts[0].executionId,
      remediationReason: "Replace the patch rejected by independent validation",
    });
    workflowStore.close();
    executionStore.close();
  });
});
