import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { registerAllDevguardAgents } from "../src/orchestration/agent-definitions";
import { AgentExecutionAdapter } from "../src/orchestration/agent-execution-adapter";
import { AgentRegistry } from "../src/orchestration/agent-registry";
import { EngineeringWorkflowCoordinator } from "../src/orchestration/engineering-coordinator";
import type { AgentExecutionBackend } from "../src/orchestration/execution/agent-execution-backend";
import { OrchestrationTransactionCoordinator } from "../src/orchestration/persistence/orchestration-transaction-coordinator";
import { SqliteExecutionStore } from "../src/orchestration/persistence/sqlite-execution-store";
import { SqliteWorkflowStore } from "../src/orchestration/persistence/sqlite-store";
import { RecoveryReconciler } from "../src/orchestration/recovery-reconciler";
import { WorkflowExecutionOrchestrator } from "../src/orchestration/workflow-execution-orchestrator";

const ROOT = resolve(__dirname, "..");
const RUN = "stage-4-11-4-pull-the-plug-20261222211312-5dbe7288";
const PRODUCT = "60ba25f7-395a-4fc8-8f6c-5b6b9cf59551";
const FAILED = "99eae1ef-8744-4063-b0fa-f0094097b20e";
const RETRY = "7e43e3ee-7da2-4897-9caf-25532a4c48a3";
const IA = "21f1021b-23fc-4414-b49a-7973ff50c133";
const OVERRIDE = "1ee7b83c-49af-4e14-b143-87ec0a6a74b4";
const ACTIVE_DB = join(ROOT, "artifacts", "stage-4.11.4.2.8", "engineering-recovery-approval-copy-v6.sqlite");
const ORIGINAL_DB = join(ROOT, "artifacts", "stage-4.11.4", "engineering-recovery-20261222211312-5dbe7288.sqlite");
const PRIOR_BASELINE = join(ROOT, "artifacts", "stage-4.11.4.4", "baseline.json");
const OUT = join(ROOT, "artifacts", "stage-4.11.4.5");

type Json = Record<string, unknown>;
interface Check { readonly name: string; readonly passed: boolean; readonly detail: string }
const sha = (s: string | Buffer): string => createHash("sha256").update(s).digest("hex");

function snapshot(): Json {
  const db = new DatabaseSync(ACTIVE_DB, { readOnly: true });
  try {
    const wf = db.prepare("SELECT revision, state_json FROM workflow_runs WHERE workflow_run_id = ?").get(RUN);
    const state = JSON.parse(String(wf?.state_json)) as Json;
    const executions = db.prepare(
      "SELECT execution_id, step_id, attempt, status, execution_json FROM agent_executions WHERE workflow_run_id = ? ORDER BY created_at, execution_id",
    ).all(RUN).map((r) => ({
      executionId: r.execution_id, stepId: r.step_id, attempt: r.attempt, status: r.status,
      recordSha256: sha(String(r.execution_json)),
    }));
    const ov = db.prepare("SELECT consumed, consumed_at FROM retry_override_details WHERE override_id = ?").get(OVERRIDE);
    const audit = db.prepare("SELECT * FROM retry_override_approval_audit WHERE approval_id = ?").all(OVERRIDE);
    const approval = db.prepare("SELECT * FROM workflow_approvals WHERE approval_id = ?").get(OVERRIDE);
    const completedEvents = db.prepare(
      "SELECT COUNT(*) AS c FROM workflow_events WHERE workflow_run_id = ? AND event_type = 'workflow.completed'",
    ).get(RUN);
    const schema = db.prepare("SELECT schema_version FROM schema_metadata WHERE singleton_id = 1").get();
    return {
      schemaVersion: schema?.schema_version, revision: wf?.revision, status: state.status,
      completedAt: state.completedAt ?? null, nextStepId: state.nextStepId,
      completedStepIds: state.completedStepIds, stepStates: state.stepStates, executions,
      override: { consumed: ov?.consumed, consumedAt: ov?.consumed_at },
      approvalSha256: sha(JSON.stringify(approval)), auditSha256: sha(JSON.stringify(audit)),
      workflowCompletedEventCount: completedEvents?.c,
    };
  } finally { db.close(); }
}

function dbChecks(): Check[] {
  const db = new DatabaseSync(ACTIVE_DB, { readOnly: true });
  try {
    const ic = db.prepare("PRAGMA integrity_check").all();
    const fk = db.prepare("PRAGMA foreign_key_check").all();
    return [
      { name: "integrity_check", passed: ic.length === 1 && Object.values(ic[0])[0] === "ok", detail: JSON.stringify(ic) },
      { name: "foreign_key_check", passed: fk.length === 0, detail: `${fk.length} violations` },
    ];
  } finally { db.close(); }
}

function baselineChecks(s: Json, originalSha: string, recordedSha: string): Check[] {
  const ex = s.executions as { executionId: string; stepId: string; attempt: number; status: string }[];
  const get = (id: string) => ex.find((e) => e.executionId === id);
  const steps = s.stepStates as Json[];
  return [
    { name: "schema v6", passed: s.schemaVersion === 6, detail: String(s.schemaVersion) },
    { name: "workflow ID exact and status running", passed: s.status === "running", detail: String(s.status) },
    { name: "Product Analyst succeeded", passed: get(PRODUCT)?.status === "succeeded", detail: String(get(PRODUCT)?.status) },
    { name: "Architecture attempt 1 failed", passed: get(FAILED)?.status === "failed" && get(FAILED)?.attempt === 1, detail: String(get(FAILED)?.status) },
    { name: "Architecture attempt 2 succeeded", passed: get(RETRY)?.status === "succeeded" && get(RETRY)?.attempt === 2, detail: String(get(RETRY)?.status) },
    { name: "interrupted-analysis succeeded", passed: get(IA)?.status === "succeeded", detail: String(get(IA)?.status) },
    { name: "exactly three completed steps", passed: (s.completedStepIds as string[]).length === 3 && steps.every((x) => x.status === "completed"), detail: JSON.stringify(s.completedStepIds) },
    { name: "no third Architecture attempt, 4 executions", passed: ex.filter((e) => e.stepId === "architecture-impact").length === 2 && ex.length === 4, detail: `${ex.length} executions` },
    { name: "override consumed exactly once", passed: (s.override as Json).consumed === 1, detail: JSON.stringify(s.override) },
    { name: "no workflow.completed event yet", passed: s.workflowCompletedEventCount === 0, detail: String(s.workflowCompletedEventCount) },
    { name: "original retained DB hash matches recorded", passed: originalSha === recordedSha, detail: originalSha },
  ];
}

const table = (checks: readonly Check[]): string =>
  ["| Check | Result | Detail |", "|---|---|---|",
    ...checks.map((c) => `| ${c.name} | ${c.passed ? "PASS" : "FAIL"} | ${c.detail.replace(/\|/g, "/").slice(0, 150)} |`)].join("\n");

function main(): void {
  const mode = process.argv[2];
  if (mode !== "baseline" && mode !== "finalize") throw new Error("Usage: baseline | finalize");
  mkdirSync(OUT, { recursive: true });
  const recorded = (JSON.parse(readFileSync(PRIOR_BASELINE, "utf8")) as { originalDbSha256: string }).originalDbSha256;
  const originalSha = sha(readFileSync(ORIGINAL_DB));
  const before = snapshot();
  const baseline = [...baselineChecks(before, originalSha, recorded), ...dbChecks()];
  console.log(table(baseline));
  if (!baseline.every((c) => c.passed)) { console.error("BASELINE FAILED - stopping."); process.exitCode = 1; return; }
  if (mode === "baseline") { console.log("BASELINE PASSED (read-only)."); return; }

  const coordinator = new OrchestrationTransactionCoordinator(ACTIVE_DB);
  let finalization: unknown = null;
  let runError: string | null = null;
  try {
    const registry = new AgentRegistry();
    registerAllDevguardAgents(registry);
    const orchestrator = new WorkflowExecutionOrchestrator(registry, coordinator);
    // The finalization path never calls a backend; this one throws if anything tries.
    const forbidden: AgentExecutionBackend = {
      execute(): never { throw new Error("Finalization must not invoke any agent backend"); },
    };
    const adapter = new AgentExecutionAdapter(orchestrator, forbidden);
    const engineering = new EngineeringWorkflowCoordinator({
      orchestrator, adapter, coordinator, backends: new Map([["product-analyst", forbidden]]),
    });
    finalization = engineering.finalizeWorkflow(RUN);
    // Idempotency evidence on the real database.
    const second = engineering.finalizeWorkflow(RUN);
    (finalization as Json).secondCall = second;
  } catch (error) {
    runError = error instanceof Error ? error.message : String(error);
  } finally { coordinator.close(); }

  // Fresh reopen through independent stores + reconciler.
  const after = snapshot();
  const ws = new SqliteWorkflowStore(ACTIVE_DB);
  const es = new SqliteExecutionStore(ACTIVE_DB);
  const rc = new OrchestrationTransactionCoordinator(ACTIVE_DB);
  let reconcile: string;
  try {
    const reconciler = new RecoveryReconciler(rc, ws, es);
    const outcome = reconciler.reconcileWorkflow(RUN).outcome;
    reconcile = outcome;
  } finally { ws.close(); es.close(); rc.close(); }
  const afterReconcile = snapshot();

  const post: Check[] = [...dbChecks()];
  const add = (name: string, passed: boolean, detail: string): void => { post.push({ name, passed, detail }); };
  add("workflow status completed", after.status === "completed", String(after.status));
  add("completion timestamp persisted", typeof after.completedAt === "string", String(after.completedAt));
  add("exactly one workflow.completed event", after.workflowCompletedEventCount === 1, String(after.workflowCompletedEventCount));
  add("second finalize call was a no-op", (finalization as Json | null)?.secondCall !== undefined &&
    ((finalization as Json).secondCall as Json).status === "already_completed" && afterReconcile.revision === after.revision, `revision ${String(after.revision)}`);
  add("all three steps still completed", JSON.stringify(after.completedStepIds) === JSON.stringify(before.completedStepIds), JSON.stringify(after.completedStepIds));
  add("execution records byte-identical, still 4", JSON.stringify(after.executions) === JSON.stringify(before.executions), `${(after.executions as unknown[]).length} executions`);
  add("override consumed exactly once, unchanged", JSON.stringify(after.override) === JSON.stringify(before.override), JSON.stringify(after.override));
  add("approval and audit rows unchanged", after.approvalSha256 === before.approvalSha256 && after.auditSha256 === before.auditSha256, "same hashes");
  add("revision advanced", Number(after.revision) > Number(before.revision), `${String(before.revision)} -> ${String(after.revision)}`);
  add("reconciler leaves completed workflow unchanged", afterReconcile.revision === after.revision, `reconcile=${reconcile}`);
  add("original retained DB SHA-256 unchanged", sha(readFileSync(ORIGINAL_DB)) === recorded, sha(readFileSync(ORIGINAL_DB)));
  add("no Ollama/agent call needed", runError === null, "forbidden backend never invoked");

  const live = { startedAt: new Date().toISOString(), activeDatabase: ACTIVE_DB, runError, finalization, baselineChecks: baseline, baseline: before, final: afterReconcile, postChecks: post, originalDbSha256: recorded };
  writeFileSync(join(OUT, "live-finalization.json"), `${JSON.stringify(live, null, 2)}\n`);
  console.log(table(post));
  console.log(`finalization=${JSON.stringify(finalization)} runError=${String(runError)}`);
  if (runError || !post.every((c) => c.passed) || !existsSync(ORIGINAL_DB)) process.exitCode = 1;
}

try { main(); } catch (error) {
  console.error("Stage 4.11.4.5 stopped:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
