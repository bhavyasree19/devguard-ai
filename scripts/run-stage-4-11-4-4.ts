import "dotenv/config";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ZodType } from "zod";
import { registerAllDevguardAgents } from "../src/orchestration/agent-definitions";
import { AgentExecutionAdapter } from "../src/orchestration/agent-execution-adapter";
import { AgentRegistry } from "../src/orchestration/agent-registry";
import { ProductAnalystAnalysisSchema } from "../src/orchestration/contracts/product-analyst";
import { EngineeringWorkflowCoordinator } from "../src/orchestration/engineering-coordinator";
import type { AgentExecutionBackend } from "../src/orchestration/execution/agent-execution-backend";
import { ProductAnalystBackend } from "../src/orchestration/execution/product-analyst-backend";
import { OrchestrationTransactionCoordinator } from "../src/orchestration/persistence/orchestration-transaction-coordinator";
import { SqliteExecutionStore } from "../src/orchestration/persistence/sqlite-execution-store";
import { SqliteWorkflowStore } from "../src/orchestration/persistence/sqlite-store";
import { RecoveryReconciler } from "../src/orchestration/recovery-reconciler";
import { WorkflowExecutionOrchestrator } from "../src/orchestration/workflow-execution-orchestrator";

const ROOT = resolve(__dirname, "..");
const WORKFLOW_RUN_ID = "stage-4-11-4-pull-the-plug-20261222211312-5dbe7288";
const PRODUCT_ID = "60ba25f7-395a-4fc8-8f6c-5b6b9cf59551";
const FAILED_ARCH_ID = "99eae1ef-8744-4063-b0fa-f0094097b20e";
const RETRY_ARCH_ID = "7e43e3ee-7da2-4897-9caf-25532a4c48a3";
const OVERRIDE_ID = "1ee7b83c-49af-4e14-b143-87ec0a6a74b4";
const ACTIVE_DB = join(ROOT, "artifacts", "stage-4.11.4.2.8", "engineering-recovery-approval-copy-v6.sqlite");
const ORIGINAL_DB = join(ROOT, "artifacts", "stage-4.11.4", "engineering-recovery-20261222211312-5dbe7288.sqlite");
const OUT = join(ROOT, "artifacts", "stage-4.11.4.4");
const BASELINE_JSON = join(OUT, "baseline.json");
const BASELINE_DB = join(OUT, "baseline-pre-interrupted-analysis.sqlite");
const REQUIREMENT = [
  "Validate a password reset token without throwing.",
  "Return false for missing, non-string, blank, or invalid tokens.",
  "Return false for non-finite expiry and current-time values.",
  "Return true only when the token is valid and expiresAt is greater than now.",
].join(" ");

type Json = Record<string, unknown>;
interface Check { readonly name: string; readonly passed: boolean; readonly detail: string }

const sha = (s: string | Buffer): string => createHash("sha256").update(s).digest("hex");
const isRecord = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

function snapshot(dbPath: string): Json {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const wf = db.prepare("SELECT revision, state_json FROM workflow_runs WHERE workflow_run_id = ?").get(WORKFLOW_RUN_ID);
    const execs = db.prepare(
      "SELECT execution_id, step_id, attempt, status, execution_json FROM agent_executions WHERE workflow_run_id = ? ORDER BY created_at, execution_id",
    ).all(WORKFLOW_RUN_ID).map((r) => {
      const j = JSON.parse(String(r.execution_json)) as Json;
      return {
        executionId: r.execution_id, stepId: r.step_id, attempt: r.attempt, status: r.status,
        parentExecutionId: j.parentExecutionId ?? null, retryOverrideId: j.retryOverrideId ?? null,
        recordSha256: sha(String(r.execution_json)),
      };
    });
    const ov = db.prepare("SELECT consumed, consumed_at FROM retry_override_details WHERE override_id = ?").get(OVERRIDE_ID);
    const approval = db.prepare("SELECT outcome FROM workflow_approvals WHERE approval_id = ?").get(OVERRIDE_ID);
    const audit = db.prepare("SELECT signature, nonce FROM retry_override_approval_audit WHERE approval_id = ?").all(OVERRIDE_ID);
    const schema = db.prepare("SELECT schema_version FROM schema_metadata WHERE singleton_id = 1").get();
    const state = JSON.parse(String(wf?.state_json)) as Json;
    const events = db.prepare("SELECT COUNT(*) AS c FROM workflow_events WHERE workflow_run_id = ?").get(WORKFLOW_RUN_ID);
    return {
      schemaVersion: schema?.schema_version,
      revision: wf?.revision,
      status: state.status,
      nextStepId: state.nextStepId,
      completedStepIds: state.completedStepIds,
      stepStates: state.stepStates,
      executions: execs,
      override: { consumed: ov?.consumed, consumedAt: ov?.consumed_at },
      approvalOutcome: approval?.outcome,
      auditRows: audit.length,
      auditSha256: sha(JSON.stringify(audit)),
      eventCount: events?.c,
    };
  } finally { db.close(); }
}

function dbChecks(dbPath: string): Check[] {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const ic = db.prepare("PRAGMA integrity_check").all();
    const fk = db.prepare("PRAGMA foreign_key_check").all();
    return [
      { name: "integrity_check", passed: ic.length === 1 && Object.values(ic[0])[0] === "ok", detail: JSON.stringify(ic) },
      { name: "foreign_key_check", passed: fk.length === 0, detail: `${fk.length} violations` },
    ];
  } finally { db.close(); }
}

function baselineChecks(s: Json): Check[] {
  const ex = s.executions as { executionId: string; status: string; attempt: number; parentExecutionId: string | null }[];
  const byId = new Map(ex.map((e) => [e.executionId, e]));
  const steps = s.stepStates as Json[];
  const arch = steps.find((x) => x.stepId === "architecture-impact");
  const ia = steps.find((x) => x.stepId === "interrupted-analysis");
  return [
    { name: "schema v6", passed: s.schemaVersion === 6, detail: String(s.schemaVersion) },
    { name: "workflow running, next=interrupted-analysis", passed: s.status === "running" && s.nextStepId === "interrupted-analysis", detail: `${String(s.status)}/${String(s.nextStepId)}` },
    { name: "Product Analyst succeeded", passed: byId.get(PRODUCT_ID)?.status === "succeeded", detail: String(byId.get(PRODUCT_ID)?.status) },
    { name: "Architecture completed, attemptCount 2", passed: arch?.status === "completed" && arch.attemptCount === 2, detail: `${String(arch?.status)}/${String(arch?.attemptCount)}` },
    { name: "original failed attempt 1 failed", passed: byId.get(FAILED_ARCH_ID)?.status === "failed" && byId.get(FAILED_ARCH_ID)?.attempt === 1, detail: String(byId.get(FAILED_ARCH_ID)?.status) },
    { name: "retry succeeded, attempt 2, linked to original", passed: byId.get(RETRY_ARCH_ID)?.status === "succeeded" && byId.get(RETRY_ARCH_ID)?.attempt === 2 && byId.get(RETRY_ARCH_ID)?.parentExecutionId === FAILED_ARCH_ID, detail: "lineage ok" },
    { name: "override consumed exactly once", passed: (s.override as Json).consumed === 1, detail: JSON.stringify(s.override) },
    { name: "no third Architecture execution", passed: ex.filter((e) => e.attempt >= 3).length === 0 && ex.filter((e) => e.status !== undefined).length === 3, detail: `${ex.length} executions` },
    { name: "interrupted-analysis pending, no executions", passed: ia?.status === "pending" && ia.attemptCount === 0, detail: `${String(ia?.status)}/${String(ia?.attemptCount)}` },
    { name: "original retained DB not the active DB", passed: ORIGINAL_DB !== ACTIVE_DB, detail: "distinct" },
  ];
}

function table(checks: readonly Check[]): string {
  return ["| Check | Result | Detail |", "|---|---|---|",
    ...checks.map((c) => `| ${c.name} | ${c.passed ? "PASS" : "FAIL"} | ${c.detail.replace(/\|/g, "/")} |`)].join("\n");
}

async function main(): Promise<void> {
  const mode = process.argv[2];
  if (mode !== "baseline" && mode !== "execute") throw new Error("Usage: baseline | execute");
  mkdirSync(OUT, { recursive: true });

  if (mode === "baseline") {
    const snap = snapshot(ACTIVE_DB);
    const checks = [...baselineChecks(snap), ...dbChecks(ACTIVE_DB)];
    console.log(table(checks));
    if (!checks.every((c) => c.passed)) { console.error("BASELINE FAILED - stopping."); process.exitCode = 1; return; }
    if (existsSync(BASELINE_JSON)) throw new Error("Baseline already exists; refusing to overwrite");
    writeFileSync(BASELINE_JSON, `${JSON.stringify({ snapshot: snap, originalDbSha256: sha(readFileSync(ORIGINAL_DB)), takenAt: new Date().toISOString() }, null, 2)}\n`);
    copyFileSync(ACTIVE_DB, BASELINE_DB);
    console.log(`Baseline saved: ${BASELINE_JSON}`);
    return;
  }

  // execute: re-check baseline against the saved snapshot before any mutation.
  const saved = JSON.parse(readFileSync(BASELINE_JSON, "utf8")) as { snapshot: Json; originalDbSha256: string };
  const before = snapshot(ACTIVE_DB);
  if (JSON.stringify(before) !== JSON.stringify(saved.snapshot)) throw new Error("Active DB differs from the saved baseline; stopping");
  const pre = [...baselineChecks(before), ...dbChecks(ACTIVE_DB)];
  if (!pre.every((c) => c.passed)) throw new Error("Pre-execution checks failed; stopping");

  const response = await fetch("http://localhost:11434/api/tags", { signal: AbortSignal.timeout(5_000) });
  const tags: unknown = await response.json();
  if (!isRecord(tags) || !Array.isArray(tags.models) || !tags.models.some((m) => isRecord(m) && m.name === "qwen2.5-coder:7b")) {
    throw new Error("Local Ollama qwen2.5-coder:7b is unavailable");
  }

  const coordinator = new OrchestrationTransactionCoordinator(ACTIVE_DB);
  let stepResult: Json | null = null;
  let runError: string | null = null;
  const startedAt = new Date().toISOString();
  try {
    const registry = new AgentRegistry();
    registerAllDevguardAgents(registry);
    const orchestrator = new WorkflowExecutionOrchestrator(registry, coordinator);
    const backend = new ProductAnalystBackend();
    const adapter = new AgentExecutionAdapter(orchestrator, backend);
    const engineering = new EngineeringWorkflowCoordinator({
      orchestrator, adapter, coordinator,
      backends: new Map<string, AgentExecutionBackend>([["product-analyst", backend]]),
      outputSchemas: new Map<string, ZodType>([["product-analyst", ProductAnalystAnalysisSchema]]),
    });
    if (engineering.inspectNextStep(WORKFLOW_RUN_ID) !== "interrupted-analysis") throw new Error("interrupted-analysis is not the next eligible step");
    const result = await adapter.execute({
      workflowRunId: WORKFLOW_RUN_ID, stepId: "interrupted-analysis",
      correlationId: `${WORKFLOW_RUN_ID}:interrupted-analysis`, input: REQUIREMENT,
    }, { backend, outputSchema: ProductAnalystAnalysisSchema });
    stepResult = { status: result.status, executionId: result.executionId };
  } catch (error) {
    runError = error instanceof Error ? error.message : String(error);
  } finally { coordinator.close(); }

  // Phase D: reopen from scratch (workflow store, execution store, reconciler) and compare to baseline.
  const after = snapshot(ACTIVE_DB);
  const afterChecks: Check[] = [...dbChecks(ACTIVE_DB)];
  const add = (name: string, passed: boolean, detail: string): void => { afterChecks.push({ name, passed, detail }); };
  const bEx = saved.snapshot.executions as Json[];
  const aEx = after.executions as Json[];
  add("all baseline execution records byte-identical", bEx.every((b) => aEx.some((a) => a.executionId === b.executionId && a.recordSha256 === b.recordSha256)), `${bEx.length} baseline records`);
  const newExecs = aEx.filter((a) => !bEx.some((b) => b.executionId === a.executionId));
  add("exactly one new execution, for interrupted-analysis", newExecs.length === 1 && newExecs[0].stepId === "interrupted-analysis" && newExecs[0].attempt === 1, JSON.stringify(newExecs));
  add("no Architecture or Product re-run", aEx.filter((a) => a.stepId === "architecture-impact").length === 2 && aEx.filter((a) => a.stepId === "requirements").length === 1, "counts 2 / 1");
  add("override still consumed exactly once, unchanged", JSON.stringify(after.override) === JSON.stringify(saved.snapshot.override), JSON.stringify(after.override));
  add("approval and audit rows unchanged", after.approvalOutcome === saved.snapshot.approvalOutcome && after.auditSha256 === saved.snapshot.auditSha256, "same");
  const steps = after.stepStates as Json[];
  const bSteps = saved.snapshot.stepStates as Json[];
  add("completed steps not reset", ["requirements", "architecture-impact"].every((id) =>
    JSON.stringify(steps.find((s) => s.stepId === id)) === JSON.stringify(bSteps.find((s) => s.stepId === id))), "step states identical");
  add("workflow revision advanced", Number(after.revision) > Number(saved.snapshot.revision), `${String(saved.snapshot.revision)} -> ${String(after.revision)}`);
  const ia = steps.find((s) => s.stepId === "interrupted-analysis");
  const newStatus = newExecs[0]?.status;
  add("workflow state consistent with execution outcome",
    (newStatus === "succeeded" && ia?.status === "completed") || (newStatus === "failed" && ia?.status === "failed"),
    `exec=${String(newStatus)} step=${String(ia?.status)}`);

  // Reconciler on a fresh reopen: must not change anything.
  const ws = new SqliteWorkflowStore(ACTIVE_DB);
  const es = new SqliteExecutionStore(ACTIVE_DB);
  const rc = new OrchestrationTransactionCoordinator(ACTIVE_DB);
  let reconcileDetail: string;
  try {
    const reconciler = new RecoveryReconciler(rc, ws, es);
    const classification = reconciler.inspectRecoverableRuns().find((r) => r.workflowRunId === WORKFLOW_RUN_ID)?.classification ?? "not-listed";
    const outcome = reconciler.reconcileWorkflow(WORKFLOW_RUN_ID).outcome;
    reconcileDetail = `classification=${classification} reconcile=${outcome}`;
    add("fresh-reopen reconciler leaves state unchanged", outcome === "unchanged", reconcileDetail);
  } finally { ws.close(); es.close(); rc.close(); }
  const afterReconcile = snapshot(ACTIVE_DB);
  add("snapshot identical after reconcile", JSON.stringify(afterReconcile) === JSON.stringify(after), "same");
  const origSha = sha(readFileSync(ORIGINAL_DB));
  add("original retained DB unchanged", origSha === saved.originalDbSha256, origSha);

  const detail = (() => {
    const db = new DatabaseSync(ACTIVE_DB, { readOnly: true });
    try {
      const id = String(newExecs[0]?.executionId ?? "");
      const row = db.prepare("SELECT execution_json FROM agent_executions WHERE execution_id = ?").get(id);
      return row ? JSON.parse(String(row.execution_json)) as Json : null;
    } finally { db.close(); }
  })();

  const report = {
    stage: "4.11.4.4 (live step)", startedAt, finishedAt: new Date().toISOString(),
    activeDatabase: ACTIVE_DB, workflowRunId: WORKFLOW_RUN_ID, runError, stepResult,
    baseline: saved.snapshot, final: after, newExecutionDetail: detail,
    preChecks: pre, postChecks: afterChecks, reconcile: reconcileDetail,
  };
  writeFileSync(join(OUT, "live-step.json"), `${JSON.stringify(report, null, 2)}\n`);
  console.log(table(afterChecks));
  console.log(`stepResult=${JSON.stringify(stepResult)} runError=${String(runError)}`);
  console.log(`final: status=${String(after.status)} next=${String(after.nextStepId)} completed=${JSON.stringify(after.completedStepIds)}`);
  if (runError || !afterChecks.every((c) => c.passed)) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error("Stage 4.11.4.4 stopped:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
