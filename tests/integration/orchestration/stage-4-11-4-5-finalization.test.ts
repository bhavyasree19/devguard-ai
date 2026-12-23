import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { registerAllDevguardAgents } from "../../../src/orchestration/agent-definitions";
import { AgentExecutionAdapter } from "../../../src/orchestration/agent-execution-adapter";
import { AgentRegistry } from "../../../src/orchestration/agent-registry";
import {
  EngineeringWorkflowCoordinator,
  WorkflowFinalizationError,
} from "../../../src/orchestration/engineering-coordinator";
import type { AgentExecutionBackend } from "../../../src/orchestration/execution/agent-execution-backend";
import { OrchestrationTransactionCoordinator } from "../../../src/orchestration/persistence/orchestration-transaction-coordinator";
import { WorkflowExecutionOrchestrator } from "../../../src/orchestration/workflow-execution-orchestrator";
import { FIXTURE_OVERRIDE_ID, FIXTURE_RUN_ID, seedStage4114Workflow } from "./helpers/stage-4-11-4-fixture";

const STEP = "interrupted-analysis";

describe("EngineeringWorkflowCoordinator.finalizeWorkflow", () => {
  let directory: string;
  let dbPath: string;
  let handles: OrchestrationTransactionCoordinator[];
  let backendCalls: number;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "devguard-finalize-"));
    dbPath = join(directory, "fixture.sqlite");
    handles = [];
    backendCalls = 0;
  });
  afterEach(() => {
    for (const handle of handles) {
      try { handle.close(); } catch { /* already closed to simulate restart */ }
    }
    rmSync(directory, { recursive: true, force: true });
  });

  function open(): { coordinator: OrchestrationTransactionCoordinator; orchestrator: WorkflowExecutionOrchestrator; engineering: EngineeringWorkflowCoordinator; adapter: AgentExecutionAdapter } {
    const coordinator = new OrchestrationTransactionCoordinator(dbPath);
    handles.push(coordinator);
    const registry = new AgentRegistry();
    registerAllDevguardAgents(registry);
    const orchestrator = new WorkflowExecutionOrchestrator(registry, coordinator);
    const backend: AgentExecutionBackend = {
      async execute() { backendCalls += 1; return { outcome: "succeeded", output: { simulated: true } }; },
    };
    const adapter = new AgentExecutionAdapter(orchestrator, backend);
    const engineering = new EngineeringWorkflowCoordinator({
      orchestrator, adapter, coordinator, backends: new Map([["product-analyst", backend]]),
    });
    return { coordinator, orchestrator, engineering, adapter };
  }
  function reopen(): ReturnType<typeof open> {
    for (const handle of handles) { try { handle.close(); } catch { /* ignore */ } }
    handles = [];
    return open();
  }
  function read<T>(fn: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try { return fn(db); } finally { db.close(); }
  }
  const executions = (): unknown => read((db) =>
    db.prepare("SELECT execution_id, status, execution_json FROM agent_executions ORDER BY execution_id").all());
  const override = (): unknown => read((db) =>
    db.prepare("SELECT * FROM retry_override_details WHERE override_id = ?").get(FIXTURE_OVERRIDE_ID));
  const audit = (): unknown => read((db) =>
    db.prepare("SELECT * FROM retry_override_approval_audit").all());
  const completedEvents = (): number => read((db) => Number(db.prepare(
    "SELECT COUNT(*) AS c FROM workflow_events WHERE workflow_run_id = ? AND event_type = 'workflow.completed'",
  ).get(FIXTURE_RUN_ID)?.c));
  const state = (): { status: string; completedAt?: string; completedStepIds: string[] } => JSON.parse(String(read((db) =>
    db.prepare("SELECT state_json FROM workflow_runs WHERE workflow_run_id = ?").get(FIXTURE_RUN_ID)?.state_json)));

  it("finalizes when every required step is completed with a succeeded execution", () => {
    seedStage4114Workflow(dbPath, { completeInterruptedAnalysis: true });
    const before = { executions: executions(), override: override(), audit: audit() };
    const { engineering } = open();
    const result = engineering.finalizeWorkflow(FIXTURE_RUN_ID);
    expect(result.status).toBe("finalized");
    expect(state()).toMatchObject({ status: "completed" });
    expect(state().completedAt).toBe(result.completedAt);
    expect(state().completedStepIds).toEqual(["requirements", "architecture-impact", STEP]);
    expect(completedEvents()).toBe(1);
    expect(executions()).toEqual(before.executions);
    expect(override()).toEqual(before.override);
    expect(audit()).toEqual(before.audit);
    expect(backendCalls).toBe(0);
  });

  it("is idempotent: repeated finalization writes nothing and creates no duplicate event", () => {
    seedStage4114Workflow(dbPath, { completeInterruptedAnalysis: true });
    const { engineering, coordinator } = open();
    const first = engineering.finalizeWorkflow(FIXTURE_RUN_ID);
    const revision = coordinator.runInTransaction((c) => c.workflow.getWorkflowState(FIXTURE_RUN_ID).revision);
    const second = engineering.finalizeWorkflow(FIXTURE_RUN_ID);
    const third = engineering.finalizeWorkflow(FIXTURE_RUN_ID);
    expect(second.status).toBe("already_completed");
    expect(third.status).toBe("already_completed");
    expect(second.completedAt).toBe(first.completedAt);
    expect(coordinator.runInTransaction((c) => c.workflow.getWorkflowState(FIXTURE_RUN_ID).revision)).toBe(revision);
    expect(completedEvents()).toBe(1);
  });

  it("persists the terminal state across a SQLite reopen and stays idempotent", () => {
    seedStage4114Workflow(dbPath, { completeInterruptedAnalysis: true });
    const first = open().engineering.finalizeWorkflow(FIXTURE_RUN_ID);
    const reopened = reopen();
    expect(reopened.engineering.reconstruct(FIXTURE_RUN_ID)).toMatchObject({
      status: "completed", completedStepIds: ["requirements", "architecture-impact", STEP],
    });
    const again = reopened.engineering.finalizeWorkflow(FIXTURE_RUN_ID);
    expect(again).toMatchObject({ status: "already_completed", completedAt: first.completedAt });
    expect(completedEvents()).toBe(1);
    expect(read((db) => Number(db.prepare("SELECT consumed FROM retry_override_details").get()?.consumed))).toBe(1);
  });

  it("rejects finalization while a required step is still pending", () => {
    seedStage4114Workflow(dbPath);
    const { engineering } = open();
    expect(() => engineering.finalizeWorkflow(FIXTURE_RUN_ID)).toThrow(WorkflowFinalizationError);
    expect(state().status).toBe("running");
    expect(completedEvents()).toBe(0);
  });

  it("rejects finalization while a required step is running", () => {
    seedStage4114Workflow(dbPath);
    const { engineering, orchestrator } = open();
    orchestrator.startStepExecution({ workflowRunId: FIXTURE_RUN_ID, stepId: STEP, correlationId: "x", input: "r" });
    expect(() => engineering.finalizeWorkflow(FIXTURE_RUN_ID)).toThrow(WorkflowFinalizationError);
    expect(state().status).toBe("running");
    expect(completedEvents()).toBe(0);
  });

  it("rejects finalization when a required execution failed", () => {
    seedStage4114Workflow(dbPath);
    const { engineering, orchestrator } = open();
    const started = orchestrator.startStepExecution({ workflowRunId: FIXTURE_RUN_ID, stepId: STEP, correlationId: "x", input: "r" });
    orchestrator.failStepExecution({
      workflowRunId: FIXTURE_RUN_ID, stepId: STEP, executionId: started.execution.executionId,
      error: { code: "SIMULATED", message: "simulated failure" },
    });
    expect(() => engineering.finalizeWorkflow(FIXTURE_RUN_ID)).toThrow(WorkflowFinalizationError);
    expect(state().status).toBe("running");
    expect(completedEvents()).toBe(0);
  });

  it("rejects an approval-pending workflow", () => {
    seedStage4114Workflow(dbPath, { completeInterruptedAnalysis: true });
    const { engineering } = open();
    engineering.pauseForApproval(FIXTURE_RUN_ID, "approval-1");
    expect(() => engineering.finalizeWorkflow(FIXTURE_RUN_ID)).toThrow(WorkflowFinalizationError);
    expect(completedEvents()).toBe(0);
  });

  it("never invokes an agent, creates an execution, or consumes another override", () => {
    seedStage4114Workflow(dbPath, { completeInterruptedAnalysis: true });
    const before = read((db) => Number(db.prepare("SELECT COUNT(*) AS c FROM agent_executions").get()?.c));
    const overrideBefore = override();
    const { engineering } = open();
    engineering.finalizeWorkflow(FIXTURE_RUN_ID);
    engineering.finalizeWorkflow(FIXTURE_RUN_ID);
    expect(backendCalls).toBe(0);
    expect(read((db) => Number(db.prepare("SELECT COUNT(*) AS c FROM agent_executions").get()?.c))).toBe(before);
    expect(override()).toEqual(overrideBefore);
  });

  it("does not let the finalized workflow be restarted or extended", async () => {
    seedStage4114Workflow(dbPath, { completeInterruptedAnalysis: true });
    const { engineering, orchestrator } = open();
    engineering.finalizeWorkflow(FIXTURE_RUN_ID);
    expect(() => orchestrator.startStepExecution({
      workflowRunId: FIXTURE_RUN_ID, stepId: STEP, correlationId: "x", input: "r",
    })).toThrow();
    expect(read((db) => Number(db.prepare("SELECT COUNT(*) AS c FROM agent_executions").get()?.c))).toBe(4);
  });
});
