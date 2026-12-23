import "dotenv/config";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ZodType } from "zod";
import {
  ARCHITECTURE_ANALYST_AGENT_ID,
  ARCHITECTURE_ANALYST_DEFINITION,
} from "../src/orchestration/agent-definitions";
import { AgentExecutionAdapter } from "../src/orchestration/agent-execution-adapter";
import { AgentRegistry } from "../src/orchestration/agent-registry";
import { ArchitectureImpactAnalysisSchema } from "../src/orchestration/contracts/architecture-analyst";
import { EngineeringWorkflowCoordinator } from "../src/orchestration/engineering-coordinator";
import { ArchitectureAnalystBackend } from "../src/orchestration/execution/architecture-analyst-backend";
import type { AgentExecutionBackend } from "../src/orchestration/execution/agent-execution-backend";
import { WorkflowExecutionOrchestrator } from "../src/orchestration/workflow-execution-orchestrator";
import { OrchestrationTransactionCoordinator } from "../src/orchestration/persistence/orchestration-transaction-coordinator";
import { SqliteApprovalStore } from "../src/orchestration/persistence/sqlite-approval-store";
import {
  SignedRetryApprovalSchema,
  TrustedApproverRegistry,
  verifySignedRetryApproval,
} from "../src/orchestration/retry-approval-signatures";
import {
  computeImpactedFiles,
  computeImpactedModules,
} from "../src/tools/repository-graph/impact-analysis";
import { buildRepositoryGraph } from "../src/tools/repository-graph/repository-graph";

const ROOT = resolve(__dirname, "..");
const WORKFLOW_RUN_ID = "stage-4-11-4-pull-the-plug-20261222211312-5dbe7288";
const PRODUCT_EXECUTION_ID = "60ba25f7-395a-4fc8-8f6c-5b6b9cf59551";
const FAILED_EXECUTION_ID = "99eae1ef-8744-4063-b0fa-f0094097b20e";
const APPROVAL_ID = "1ee7b83c-49af-4e14-b143-87ec0a6a74b4";
const KEY_ID = "ed25519-sha256:da5eb27b2ca33262eb5b8c8de25a8d8f3cfc97a99ec568adc748603c3daf6f88";
const AUDIT_EVENT_ID = "0c4eaffa-0eb2-4aac-bf6d-6512141b8516";
const EVIDENCE_SHA256 = "b1c414caaf708d83a1b8f223d89647b1c37331e7479958f20212b3a7014c3b10";
const REMEDIATION_REASON =
  "Architecture repository-grounding defect was corrected after the original failed attempt. Human authorization granted for one additional validation attempt.";
const ACTIVE_DB = join(ROOT, "artifacts", "stage-4.11.4.2.8",
  "engineering-recovery-approval-copy-v6.sqlite");
const ORIGINAL_DB = join(ROOT, "artifacts", "stage-4.11.4",
  "engineering-recovery-20261222211312-5dbe7288.sqlite");
const ORIGINAL_DB_SHA_RECORD = join(ROOT, "artifacts", "stage-4.11.4.2.8", "original-db.sha256");
const EVIDENCE_FILE = join(ROOT, "artifacts", "stage-4.11.4",
  "pull-the-plug-failure-20261222211312-5dbe7288.json");
const SIGNED_APPROVAL = join(ROOT, "artifacts", "stage-4.11.4.2.8", "retry-approval-signed.json");
const REGISTRY_PATH = join(ROOT, "config", "trusted-approvers.json");
const OLLAMA_URL = "http://localhost:11434";
const OLLAMA_MODEL = "qwen2.5-coder:7b";
const REPORT_DIR = join(ROOT, "artifacts", "stage-4.11.4.3");

type Json = Record<string, unknown>;
interface Check { readonly name: string; readonly passed: boolean; readonly detail: string }

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}
function sameDatabase(a: string, b: string): boolean {
  return realpathSync(a).toLowerCase() === realpathSync(b).toLowerCase();
}

function snapshotRows(db: DatabaseSync, executionIds: readonly string[]): Json {
  const out: Json = {};
  for (const id of executionIds) {
    const row = db.prepare("SELECT execution_json FROM agent_executions WHERE execution_id = ?").get(id);
    out[id] = row ? createHash("sha256").update(String(row.execution_json)).digest("hex") : null;
  }
  return out;
}

function pragmaChecks(db: DatabaseSync): Check[] {
  const integrity = db.prepare("PRAGMA integrity_check").all();
  const fk = db.prepare("PRAGMA foreign_key_check").all();
  return [
    {
      name: "sqlite integrity_check",
      passed: integrity.length === 1 && Object.values(integrity[0])[0] === "ok",
      detail: JSON.stringify(integrity),
    },
    { name: "sqlite foreign_key_check", passed: fk.length === 0, detail: `${fk.length} violations` },
  ];
}

function preflight(): { checks: Check[]; baseline: Json; failureMessage: string } {
  const checks: Check[] = [];
  const add = (name: string, passed: boolean, detail: string): void => {
    checks.push({ name, passed, detail });
  };
  const empty = { checks, baseline: {} as Json, failureMessage: "" };

  const exists = existsSync(ACTIVE_DB);
  add("1 v6 database exists", exists, ACTIVE_DB);
  if (!exists) return empty;
  add("0 active DB is not the original retained DB", !sameDatabase(ACTIVE_DB, ORIGINAL_DB), "distinct files");

  const db = new DatabaseSync(ACTIVE_DB, { readOnly: true });
  try {
    const schema = db.prepare("SELECT schema_version FROM schema_metadata WHERE singleton_id = 1").get();
    add("2 schema version is 6", schema?.schema_version === 6, String(schema?.schema_version));
    checks.push(...pragmaChecks(db));

    const wf = db.prepare("SELECT workflow_run_id, state_json FROM workflow_runs WHERE workflow_run_id = ?")
      .get(WORKFLOW_RUN_ID);
    add("5 workflow ID matches", wf?.workflow_run_id === WORKFLOW_RUN_ID, String(wf?.workflow_run_id));

    const product = db.prepare(
      "SELECT status, attempt, step_id FROM agent_executions WHERE execution_id = ?",
    ).get(PRODUCT_EXECUTION_ID);
    add("6 Product Analyst succeeded", product?.status === "succeeded", String(product?.status));

    const failedRow = db.prepare(
      "SELECT status, attempt, step_id, agent_id, execution_json FROM agent_executions WHERE execution_id = ?",
    ).get(FAILED_EXECUTION_ID);
    add("7+9 Architecture attempt 1 failed, exact ID",
      failedRow?.status === "failed" && failedRow.attempt === 1 &&
        failedRow.agent_id === ARCHITECTURE_ANALYST_AGENT_ID,
      `${String(failedRow?.status)} attempt ${String(failedRow?.attempt)}`);
    const archCount = db.prepare(
      "SELECT COUNT(*) AS c, MAX(attempt) AS m FROM agent_executions WHERE workflow_run_id = ? AND step_id = 'architecture-impact'",
    ).get(WORKFLOW_RUN_ID);
    add("8 no Architecture attempt 2", archCount?.c === 1 && archCount.m === 1,
      `count=${String(archCount?.c)} max attempt=${String(archCount?.m)}`);
    add("10 maxAttempts is 1",
      ARCHITECTURE_ANALYST_DEFINITION.executionPolicy.maxAttempts === 1,
      String(ARCHITECTURE_ANALYST_DEFINITION.executionPolicy.maxAttempts));

    const failedJson: unknown = failedRow ? JSON.parse(String(failedRow.execution_json)) : null;
    const failureMessage = isRecord(failedJson) && isRecord(failedJson.error)
      ? String(failedJson.error.message) : "";

    // Cryptographic verification of the signed approval and of the DB audit copy.
    const registry = TrustedApproverRegistry.fromJsonFile(REGISTRY_PATH);
    const signed = SignedRetryApprovalSchema.parse(JSON.parse(readFileSync(SIGNED_APPROVAL, "utf8")) as unknown);
    let verified: ReturnType<typeof verifySignedRetryApproval> | null = null;
    try {
      verified = verifySignedRetryApproval(signed, registry);
      add("11+12 signature valid, key active/scoped/unrevoked, unexpired", true,
        `${verified.actorReference} expires ${verified.payload.expiresAt}`);
    } catch (error) {
      add("11+12 signature valid, key active/scoped/unrevoked, unexpired", false,
        error instanceof Error ? error.message : String(error));
    }
    if (verified) {
      const p = verified.payload;
      add("13 payload bound to workflow, execution, failure, reason, allowance",
        p.workflowRunId === WORKFLOW_RUN_ID && p.failedExecutionId === FAILED_EXECUTION_ID &&
          p.agentId === ARCHITECTURE_ANALYST_AGENT_ID &&
          p.originalFailureCode === "HALLUCINATED_MODULE_REFERENCE" &&
          p.originalFailureMessage === failureMessage &&
          p.remediationReason === REMEDIATION_REASON &&
          p.authorizedAdditionalAttempts === 1 && p.originalConfiguredMaximumAttempts === 1 &&
          p.retryOverrideId === APPROVAL_ID && p.approvalRequestId === APPROVAL_ID,
        "all payload fields compared with persisted failure");
      add("16 payload has no DB path/identity binding",
        !/sqlite|\.db|[A-Za-z]:\\|\/Users\//i.test(JSON.stringify(p)),
        "payload contains no file path");
      const audit = db.prepare(
        "SELECT canonical_payload, signature, nonce, key_fingerprint FROM retry_override_approval_audit WHERE approval_id = ?",
      ).all(APPROVAL_ID);
      add("14 nonce/signature not replayed (single audit row, matches signed file)",
        audit.length === 1 && audit[0].nonce === p.nonce &&
          audit[0].signature === signed.signature && audit[0].key_fingerprint === KEY_ID,
        `${audit.length} audit row(s)`);
      const sameNonce = db.prepare(
        "SELECT COUNT(*) AS c FROM retry_override_approval_audit WHERE nonce = ?",
      ).get(p.nonce);
      add("14b nonce unique", sameNonce?.c === 1, String(sameNonce?.c));
    }

    const approval = db.prepare("SELECT outcome FROM workflow_approvals WHERE approval_id = ?").get(APPROVAL_ID);
    add("11b approval outcome approved", approval?.outcome === "approved", String(approval?.outcome));
    const ov = db.prepare(
      "SELECT consumed, failed_execution_id, original_max_attempts, authorized_additional_attempts FROM retry_override_details WHERE override_id = ?",
    ).get(APPROVAL_ID);
    add("15 override unused", ov?.consumed === 0, `consumed=${String(ov?.consumed)}`);
    add("15b override scoped to failed execution, limits",
      ov?.failed_execution_id === FAILED_EXECUTION_ID && ov.original_max_attempts === 1 &&
        ov.authorized_additional_attempts === 1, "scope row matches");
    const overrideCount = db.prepare("SELECT COUNT(*) AS c FROM retry_override_details").get();
    add("15c exactly one override", overrideCount?.c === 1, String(overrideCount?.c));

    const auditEvents = JSON.parse(readFileSync(REGISTRY_PATH, "utf8")) as { auditEvents?: Json[] };
    add("12b trusted-key provisioning audit event present",
      Boolean(auditEvents.auditEvents?.some((e) => e.eventId === AUDIT_EVENT_ID && e.keyId === KEY_ID)),
      AUDIT_EVENT_ID);

    const originalSha = sha256File(ORIGINAL_DB);
    const recorded = readFileSync(ORIGINAL_DB_SHA_RECORD, "utf8").split(/\s+/)[0];
    add("17 original retained DB SHA-256 matches recorded value", originalSha === recorded, originalSha);
    add("17b original failure evidence hash", sha256File(EVIDENCE_FILE) === EVIDENCE_SHA256,
      sha256File(EVIDENCE_FILE));

    const baseline: Json = {
      originalDbSha256: originalSha,
      executionHashes: snapshotRows(db, [PRODUCT_EXECUTION_ID, FAILED_EXECUTION_ID]),
      evidenceSha256: sha256File(EVIDENCE_FILE),
    };
    return { checks, baseline, failureMessage };
  } finally {
    db.close();
  }
}

async function verifyOllama(): Promise<void> {
  const response = await fetch(`${OLLAMA_URL}/api/tags`, { signal: AbortSignal.timeout(5_000) });
  const value: unknown = await response.json();
  if (!response.ok || !isRecord(value) || !Array.isArray(value.models) ||
    !value.models.some((m) => isRecord(m) && m.name === OLLAMA_MODEL)) {
    throw new Error(`Local Ollama ${OLLAMA_MODEL} is not available`);
  }
}

function assertExactGrounding(repositoryRoot: string, requirementText: string, output: unknown): string[] {
  const notes: string[] = [];
  if (!isRecord(output) || !Array.isArray(output.discoveredModules) ||
    !Array.isArray(output.impactedFiles) || !Array.isArray(output.impactedModules) ||
    !Array.isArray(output.regressionRisks)) {
    throw new Error("Architecture output is missing deterministic repository evidence");
  }
  const graph = buildRepositoryGraph(repositoryRoot);
  const ids = (list: unknown[]): string[] =>
    list.filter((x): x is string => typeof x === "string").sort();
  const discovered = output.discoveredModules.filter(isRecord)
    .map((m) => m.id).filter((id): id is string => typeof id === "string").sort();
  const expectedIds = graph.files.map((f) => f.id).sort();
  const expectedFiles = computeImpactedFiles(graph, requirementText);
  const expectedModules = computeImpactedModules(graph, expectedFiles);
  if (JSON.stringify(discovered) !== JSON.stringify(expectedIds)) {
    throw new Error("discoveredModules differ from the actual repository graph");
  }
  notes.push(`discoveredModules == graph (${expectedIds.length} ids, exact match)`);
  if (JSON.stringify(ids(output.impactedFiles)) !== JSON.stringify([...expectedFiles].sort())) {
    throw new Error("impactedFiles differ from deterministic impact analysis");
  }
  notes.push("impactedFiles == deterministic impact analysis");
  if (JSON.stringify(ids(output.impactedModules)) !== JSON.stringify([...expectedModules].sort())) {
    throw new Error("impactedModules differ from deterministic impact analysis");
  }
  notes.push("impactedModules == deterministic impact analysis");
  const known = new Set(expectedModules);
  if (output.regressionRisks.some((r) => !isRecord(r) || typeof r.moduleId !== "string" || !known.has(r.moduleId))) {
    throw new Error("regressionRisks reference module IDs outside the impacted set");
  }
  notes.push("every regression-risk moduleId is in the exact impacted set");
  return notes;
}

function postVerify(baseline: Json, retryId: string): { checks: Check[]; facts: Json } {
  const checks: Check[] = [];
  const add = (name: string, passed: boolean, detail: string): void => {
    checks.push({ name, passed, detail });
  };
  const db = new DatabaseSync(ACTIVE_DB, { readOnly: true });
  try {
    const approval = db.prepare("SELECT outcome FROM workflow_approvals WHERE approval_id = ?").get(APPROVAL_ID);
    add("approval remains approved", approval?.outcome === "approved", String(approval?.outcome));
    const audit = db.prepare(
      "SELECT signature, nonce, key_fingerprint, audit_metadata FROM retry_override_approval_audit WHERE approval_id = ?",
    ).all(APPROVAL_ID);
    add("signature/nonce/audit metadata intact", audit.length === 1 && audit[0].key_fingerprint === KEY_ID &&
      Boolean(audit[0].signature) && Boolean(audit[0].nonce), `${audit.length} row`);
    const ov = db.prepare("SELECT consumed, consumed_at FROM retry_override_details WHERE override_id = ?").get(APPROVAL_ID);
    add("override consumed exactly once", ov?.consumed === 1 && Boolean(ov.consumed_at), `consumed_at=${String(ov?.consumed_at)}`);
    const arch = db.prepare(
      "SELECT execution_id, attempt, status, execution_json FROM agent_executions WHERE workflow_run_id = ? AND step_id = 'architecture-impact' ORDER BY attempt",
    ).all(WORKFLOW_RUN_ID);
    add("exactly one retry (2 Architecture rows)", arch.length === 2, `${arch.length} rows`);
    const retry = arch.find((r) => r.execution_id === retryId);
    add("retry ID differs from original", retryId !== FAILED_EXECUTION_ID, retryId);
    add("retry attempt is 2", retry?.attempt === 2, String(retry?.attempt));
    const retryJson: unknown = retry ? JSON.parse(String(retry.execution_json)) : null;
    add("retry parent is original failed execution",
      isRecord(retryJson) && retryJson.parentExecutionId === FAILED_EXECUTION_ID,
      isRecord(retryJson) ? String(retryJson.parentExecutionId) : "n/a");
    add("retry carries override ID and remediation reason",
      isRecord(retryJson) && retryJson.retryOverrideId === APPROVAL_ID &&
        retryJson.remediationReason === REMEDIATION_REASON, "matches");
    add("no third attempt", !arch.some((r) => Number(r.attempt) >= 3), "max attempt " + String(arch[arch.length - 1]?.attempt));
    const hashes = snapshotRows(db, [PRODUCT_EXECUTION_ID, FAILED_EXECUTION_ID]);
    add("original failed + Product Analyst records unchanged",
      JSON.stringify(hashes) === JSON.stringify(baseline.executionHashes), JSON.stringify(hashes));
    add("original failure evidence hash unchanged", sha256File(EVIDENCE_FILE) === EVIDENCE_SHA256, sha256File(EVIDENCE_FILE));
    const wf = db.prepare("SELECT state_json FROM workflow_runs WHERE workflow_run_id = ?").get(WORKFLOW_RUN_ID);
    const state: unknown = wf ? JSON.parse(String(wf.state_json)) : null;
    const archStep = isRecord(state) && Array.isArray(state.stepStates)
      ? (state.stepStates as Json[]).find((s) => s.stepId === "architecture-impact") : undefined;
    const consistent = retry?.status === "succeeded"
      ? archStep?.status === "completed" && archStep.executionId === retryId
      : archStep?.status === "failed" && archStep.executionId === retryId;
    add("workflow state consistent with execution outcome", Boolean(consistent),
      `retry=${String(retry?.status)} step=${String(archStep?.status)} attemptCount=${String(archStep?.attemptCount)}`);
    checks.push(...pragmaChecks(db));
    const finalState = isRecord(state)
      ? { status: state.status, nextStepId: state.nextStepId, completedStepIds: state.completedStepIds } : null;
    return {
      checks,
      facts: {
        retryStatus: retry?.status,
        retryJson,
        workflowState: finalState,
        archStep,
        originalDbShaAfter: sha256File(ORIGINAL_DB),
      },
    };
  } finally {
    db.close();
  }
}

function writeReports(report: Json, markdown: string): string {
  mkdirSync(REPORT_DIR, { recursive: true });
  writeFileSync(join(REPORT_DIR, "stage-4.11.4.3-report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  const mdPath = join(REPORT_DIR, "stage-4.11.4.3-report.md");
  writeFileSync(mdPath, markdown, "utf8");
  return mdPath;
}

function table(checks: readonly Check[]): string {
  return ["| Check | Result | Detail |", "|---|---|---|",
    ...checks.map((c) => `| ${c.name} | ${c.passed ? "PASS" : "FAIL"} | ${c.detail.replace(/\|/g, "/")} |`)].join("\n");
}

async function main(): Promise<void> {
  const mode = process.argv[2] ?? "preflight";
  if (mode !== "preflight" && mode !== "execute") throw new Error("Usage: preflight | execute");
  const pre = preflight();
  console.log(table(pre.checks));
  if (!pre.checks.every((c) => c.passed)) {
    console.error("PREFLIGHT FAILED - stopping without consuming the override.");
    process.exitCode = 1;
    return;
  }
  if (mode === "preflight") { console.log("PREFLIGHT PASSED (read-only, nothing mutated)."); return; }

  await verifyOllama();
  const reportMeta = JSON.parse(readFileSync(join(ROOT, "artifacts", "stage-4.11.4",
    "pull-the-plug-failure-20261222211312-5dbe7288.json"), "utf8")) as Json;
  const repositoryPath = resolve(String(reportMeta.repositoryPath));
  if (!existsSync(repositoryPath)) throw new Error(`Retained repository missing: ${repositoryPath}`);

  const coordinator = new OrchestrationTransactionCoordinator(ACTIVE_DB);
  let retryResult: { executionId: string; status: string } | null = null;
  let originalInput = "";
  let runError: string | null = null;
  const startedAt = new Date().toISOString();
  try {
    const registry = new AgentRegistry();
    registry.register(ARCHITECTURE_ANALYST_DEFINITION);
    const orchestrator = new WorkflowExecutionOrchestrator(registry, coordinator);
    const backend = new ArchitectureAnalystBackend({
      repositoryRoot: repositoryPath, model: OLLAMA_MODEL, baseUrl: OLLAMA_URL,
    });
    const adapter = new AgentExecutionAdapter(orchestrator, backend);
    const engineering = new EngineeringWorkflowCoordinator({
      orchestrator, adapter, coordinator,
      backends: new Map<string, AgentExecutionBackend>([[ARCHITECTURE_ANALYST_AGENT_ID, backend]]),
      outputSchemas: new Map<string, ZodType>([[ARCHITECTURE_ANALYST_AGENT_ID, ArchitectureImpactAnalysisSchema]]),
    });
    const original = coordinator.runInTransaction((c) => c.execution.getExecution(FAILED_EXECUTION_ID)).execution;
    if (typeof original.input !== "string") throw new Error("Original input is not the expected string");
    originalInput = original.input;
    // Revalidate override is unused immediately before the atomic consume+create.
    const store = new SqliteApprovalStore(coordinator.rawDatabase());
    const ov = store.getRetryOverride(APPROVAL_ID);
    if (ov.approvalStatus !== "approved" || ov.consumptionStatus !== "unused") {
      throw new Error("Override is not approved/unused; stopping");
    }
    const result = await engineering.retryStep({
      workflowRunId: WORKFLOW_RUN_ID, stepId: "architecture-impact",
      correlationId: original.correlationId, remediationReason: REMEDIATION_REASON,
      retryOverrideId: APPROVAL_ID, input: original.input,
      timeoutMs: ARCHITECTURE_ANALYST_DEFINITION.executionPolicy.timeoutMs,
    });
    retryResult = { executionId: result.executionId, status: result.status };
  } catch (error) {
    runError = error instanceof Error ? error.message : String(error);
  } finally {
    coordinator.close();
  }

  // Phase D: source of truth is the reopened database.
  let post: { checks: Check[]; facts: Json } | null = null;
  let grounding: { passed: boolean; notes: string[]; error: string | null } = { passed: false, notes: [], error: null };
  if (retryResult) {
    post = postVerify(pre.baseline, retryResult.executionId);
    const db = new DatabaseSync(ACTIVE_DB, { readOnly: true });
    try {
      const row = db.prepare("SELECT execution_json FROM agent_executions WHERE execution_id = ?")
        .get(retryResult.executionId);
      const persisted: unknown = row ? JSON.parse(String(row.execution_json)) : null;
      if (isRecord(persisted) && persisted.status === "succeeded") {
        try {
          grounding = { passed: true, notes: assertExactGrounding(repositoryPath, originalInput, persisted.output), error: null };
        } catch (error) {
          grounding = { passed: false, notes: [], error: error instanceof Error ? error.message : String(error) };
        }
      } else {
        grounding.error = "Retry did not succeed; grounding not applicable";
      }
    } finally { db.close(); }
  }

  const report: Json = {
    stage: "4.11.4.3", startedAt, finishedAt: new Date().toISOString(),
    activeDatabase: ACTIVE_DB, workflowRunId: WORKFLOW_RUN_ID, approvalRequestId: APPROVAL_ID,
    auditEventId: AUDIT_EVENT_ID, trustedKeyFingerprint: KEY_ID,
    originalDbShaBefore: pre.baseline.originalDbSha256,
    originalDbShaAfter: sha256File(ORIGINAL_DB),
    preflight: pre.checks, runError, retryResult, postVerification: post, grounding,
  };
  const md = [
    "# Stage 4.11.4.3 - Human-Approved One-Time Architecture Retry", "",
    "Provisioning of the approver key was **self-authorized and self-verified, not independently verified**.", "",
    `- Active database: \`${ACTIVE_DB}\` (schema v6)`,
    `- Original DB SHA-256 before: \`${String(pre.baseline.originalDbSha256)}\``,
    `- Original DB SHA-256 after: \`${sha256File(ORIGINAL_DB)}\``,
    `- Approval request ID: \`${APPROVAL_ID}\`; audit event: \`${AUDIT_EVENT_ID}\``,
    `- Trusted key: \`${KEY_ID}\``,
    `- Run error: ${runError ?? "none"}`,
    `- Retry: ${retryResult ? `${retryResult.executionId} (${retryResult.status})` : "not created"}`, "",
    "## Preflight", table(pre.checks), "",
    "## Post-run verification (reopened database)", post ? table(post.checks) : "n/a", "",
    "## Grounding validation", grounding.passed ? grounding.notes.map((n) => `- ${n}`).join("\n") : `FAILED / n/a: ${grounding.error ?? "n/a"}`, "",
    "## Persisted state", "```json", JSON.stringify(post?.facts ?? {}, null, 2), "```", "",
  ].join("\n");
  const mdPath = writeReports(report, md);
  console.log(table(post?.checks ?? []));
  console.log(`retry=${JSON.stringify(retryResult)} runError=${String(runError)} grounding=${grounding.passed}`);
  console.log(`report: ${mdPath}`);
  if (runError || !post?.checks.every((c) => c.passed) || retryResult?.status !== "succeeded" || !grounding.passed) {
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error("Stage 4.11.4.3 stopped:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
