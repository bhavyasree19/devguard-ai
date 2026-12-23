import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgentExecutionAdapter } from "../../../src/orchestration/agent-execution-adapter";
import { AgentRegistry } from "../../../src/orchestration/agent-registry";
import { registerAllDevguardAgents } from "../../../src/orchestration/agent-definitions";
import { WorkflowStateSchema } from "../../../src/orchestration/contracts/workflow";
import { EngineeringWorkflowCoordinator } from "../../../src/orchestration/engineering-coordinator";
import { ENGINEERING_WORKFLOW_DEFINITION } from "../../../src/orchestration/engineering-workflow";
import { FakeAgentExecutionBackend } from "../../../src/orchestration/execution/fake-agent-execution-backend";
import { OrchestrationTransactionCoordinator } from "../../../src/orchestration/persistence/orchestration-transaction-coordinator";
import { SqliteExecutionStore } from "../../../src/orchestration/persistence/sqlite-execution-store";
import { SqliteWorkflowStore } from "../../../src/orchestration/persistence/sqlite-store";
import { RecoveryReconciler } from "../../../src/orchestration/recovery-reconciler";
import {
  clearSixHourRunStop,
  createSixHourRunManifest,
  isSixHourRunStopRequested,
  requestSixHourRunStop,
  saveSixHourRunManifest,
  SixHourRunEventJournal,
  SixHourWorkflowRunner,
  verifySixHourRunDatabase,
  type SixHourRunManifest,
} from "../../../src/orchestration/six-hour-run-profile";
import { WorkflowExecutionOrchestrator } from "../../../src/orchestration/workflow-execution-orchestrator";

describe("six-hour run profile persistence and restart", () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "devguard-six-hour-"));
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  function createRunManifest(): SixHourRunManifest {
    const repositoryRoot = join(directory, "source");
    const worktreeRoot = join(directory, "worktree");
    return createSixHourRunManifest({
      runsRoot: join(directory, "runs"),
      runId: "test-six-hour-run",
      repositoryRoot,
      worktreeRoot,
      task: "Exercise the persisted ten-agent workflow.",
      durationMs: 60_000,
      mode: "fixture",
    });
  }

  function createRuntime(manifest: SixHourRunManifest, createWorkflow: boolean) {
    const coordinator = new OrchestrationTransactionCoordinator(manifest.databasePath);
    const database = coordinator.rawDatabase();
    const workflowStore = new SqliteWorkflowStore(database);
    const executionStore = new SqliteExecutionStore(database);
    const registry = new AgentRegistry();
    registerAllDevguardAgents(registry);
    const orchestrator = new WorkflowExecutionOrchestrator(registry, coordinator);
    const backend = new FakeAgentExecutionBackend((request) => ({
      outcome: "succeeded",
      output: {
        fixture: true,
        stepId: request.stepId,
        executionId: request.executionId,
      },
    }));
    const backends = new Map(ENGINEERING_WORKFLOW_DEFINITION.steps.map((step) => [
      step.agentId,
      backend,
    ]));
    const adapter = new AgentExecutionAdapter(orchestrator, backend);
    const recovery = new RecoveryReconciler(coordinator, workflowStore, executionStore);
    const engineering = new EngineeringWorkflowCoordinator({
      orchestrator,
      adapter,
      coordinator,
      backends,
      recoveryReconciler: recovery,
    });
    if (createWorkflow) {
      const now = new Date().toISOString();
      engineering.createWorkflow({
        workflowRunId: manifest.workflowRunId,
        definition: ENGINEERING_WORKFLOW_DEFINITION,
        state: WorkflowStateSchema.parse({
          workflowId: ENGINEERING_WORKFLOW_DEFINITION.id,
          workflowRunId: manifest.workflowRunId,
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
          startedAt: now,
          updatedAt: now,
        }),
      });
    }
    return {
      coordinator,
      workflowStore,
      executionStore,
      backend,
      engineering,
      recovery,
      close() {
        workflowStore.close();
        executionStore.close();
        coordinator.close();
      },
    };
  }

  it("checkpoints completed work and resumes pending steps without replay", async () => {
    const manifest = createRunManifest();
    saveSixHourRunManifest(manifest);
    const first = createRuntime(manifest, true);
    const firstResult = await new SixHourWorkflowRunner({
      manifest,
      coordinator: first.coordinator,
      engineering: first.engineering,
      recoveryReconciler: first.recovery,
      inputForStep: () => ({ task: manifest.task }),
      provenanceForAgent: () => ({ classification: "fixture", provider: "FakeAgentExecutionBackend" }),
      shouldStop: () => false,
      maxStepsPerSession: 1,
    }).run();

    expect(firstResult.status).toBe("paused");
    expect(firstResult.completedStepIds).toEqual(["requirements"]);
    expect(first.backend.calls.map((call) => call.stepId)).toEqual(["requirements"]);
    const initialCheckpoint = first.workflowStore.getLatestCheckpoint(manifest.workflowRunId);
    expect(initialCheckpoint?.state.completedStepIds).toEqual(["requirements"]);
    first.close();

    const resumed = createRuntime(manifest, false);
    const resumedResult = await new SixHourWorkflowRunner({
      manifest,
      coordinator: resumed.coordinator,
      engineering: resumed.engineering,
      recoveryReconciler: resumed.recovery,
      inputForStep: () => ({ task: manifest.task }),
      provenanceForAgent: () => ({ classification: "fixture", provider: "FakeAgentExecutionBackend" }),
      shouldStop: () => false,
    }).run();

    expect(resumedResult.status).toBe("completed");
    expect(resumedResult.completedStepIds).toEqual(
      ENGINEERING_WORKFLOW_DEFINITION.steps.map((step) => step.id),
    );
    const executions = resumed.executionStore.listExecutionsByWorkflow(manifest.workflowRunId);
    expect(executions).toHaveLength(ENGINEERING_WORKFLOW_DEFINITION.steps.length);
    expect(executions.filter(({ execution }) => execution.stepId === "requirements")).toHaveLength(1);
    expect(resumed.workflowStore.getLatestCheckpoint(manifest.workflowRunId)?.state.completedStepIds)
      .toEqual(ENGINEERING_WORKFLOW_DEFINITION.steps.map((step) => step.id));
    expect(verifySixHourRunDatabase(manifest.databasePath)).toEqual({
      integrity: "ok",
      foreignKeyViolations: 0,
    });

    const journal = new SixHourRunEventJournal(manifest);
    const events = journal.readAndVerify();
    expect(events.some((event) => event.type === "run.resumed")).toBe(true);
    expect(events.filter((event) => event.type === "step.completed")).toHaveLength(
      ENGINEERING_WORKFLOW_DEFINITION.steps.length,
    );
    expect(new Set(events.map((event) => event.eventId)).size).toBe(events.length);
    expect(resumed.backend.calls.some((call) => call.stepId === "requirements")).toBe(false);
    resumed.close();
  });

  it("observes a durable stop request between agent executions", async () => {
    const manifest = createRunManifest();
    const runtime = createRuntime(manifest, true);
    const result = await new SixHourWorkflowRunner({
      manifest,
      coordinator: runtime.coordinator,
      engineering: runtime.engineering,
      recoveryReconciler: runtime.recovery,
      inputForStep: () => ({ task: manifest.task }),
      provenanceForAgent: () => ({ classification: "fixture", provider: "FakeAgentExecutionBackend" }),
      shouldStop: () => false,
      maxStepsPerSession: 1,
    }).run();
    expect(result.status).toBe("paused");

    requestSixHourRunStop(manifest.runDirectory);
    expect(isSixHourRunStopRequested(manifest.runDirectory)).toBe(true);
    const stopped = await new SixHourWorkflowRunner({
      manifest,
      coordinator: runtime.coordinator,
      engineering: runtime.engineering,
      recoveryReconciler: runtime.recovery,
      inputForStep: () => ({ task: manifest.task }),
      provenanceForAgent: () => ({ classification: "fixture", provider: "FakeAgentExecutionBackend" }),
      shouldStop: () => isSixHourRunStopRequested(manifest.runDirectory),
    }).run();
    expect(stopped.status).toBe("stopped");
    expect(stopped.completedStepIds).toEqual(["requirements"]);
    clearSixHourRunStop(manifest.runDirectory);
    expect(isSixHourRunStopRequested(manifest.runDirectory)).toBe(false);
    runtime.close();
  });

  it("rejects tampered event records and refuses an existing run directory", () => {
    const manifest = createRunManifest();
    saveSixHourRunManifest(manifest);
    const journal = new SixHourRunEventJournal(manifest);
    journal.append("run.started", { mode: "fixture" });
    const logPath = join(manifest.runDirectory, "events.jsonl");
    const tampered = readFileSync(logPath, "utf8").replace('"fixture"', '"ollama-live"');
    writeFileSync(logPath, tampered, "utf8");
    expect(() => journal.readAndVerify()).toThrow(/hash-chain validation/);
    expect(() => createSixHourRunManifest({
      runsRoot: join(directory, "runs"),
      runId: manifest.runId,
      repositoryRoot: manifest.repositoryRoot,
      worktreeRoot: manifest.worktreeRoot,
      task: manifest.task,
      mode: "fixture",
    })).toThrow(/already exists/);
    expect(existsSync(manifest.databasePath)).toBe(false);
  });
});
