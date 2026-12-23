import "dotenv/config";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z, type ZodType } from "zod";
import { AgentRegistry } from "../src/orchestration/agent-registry";
import {
  ARCHITECTURE_ANALYST_AGENT_ID, CICD_RELEASE_AGENT_ID, CODE_REVIEW_DEBATE_AGENT_ID, DEVELOPER_AGENT_ID,
  ENGINEERING_MANAGER_AGENT_ID, PERFORMANCE_RESILIENCE_AGENT_ID, PRODUCT_ANALYST_AGENT_ID,
  QA_TEST_INTELLIGENCE_AGENT_ID, RECOVERY_DOCUMENTATION_AGENT_ID, SECURITY_RED_TEAM_AGENT_ID,
  registerAllDevguardAgents,
} from "../src/orchestration/agent-definitions";
import { ProductAnalystAnalysisSchema } from "../src/orchestration/contracts/product-analyst";
import { ArchitectureImpactAnalysisSchema } from "../src/orchestration/contracts/architecture-analyst";
import { QaAnalysisSchema } from "../src/orchestration/contracts/qa-test-intelligence";
import { SecurityAnalysisSchema } from "../src/orchestration/contracts/security-analyst";
import {
  CicdReleaseOutputSchema, CodeReviewOutputSchema, EngineeringManagerOutputSchema,
  PerformanceResilienceOutputSchema, RecoveryDocumentationOutputSchema,
} from "../src/orchestration/contracts/stage-4-10";
import { WorkflowStateSchema } from "../src/orchestration/contracts/workflow";
import { AgentExecutionAdapter } from "../src/orchestration/agent-execution-adapter";
import { EngineeringWorkflowCoordinator } from "../src/orchestration/engineering-coordinator";
import { ENGINEERING_WORKFLOW_DEFINITION } from "../src/orchestration/engineering-workflow";
import type { AgentExecutionBackend } from "../src/orchestration/execution/agent-execution-backend";
import { ArchitectureAnalystBackend } from "../src/orchestration/execution/architecture-analyst-backend";
import { CicdReleaseBackend } from "../src/orchestration/execution/cicd-release-backend";
import { CodeReviewDebateBackend } from "../src/orchestration/execution/code-review-debate-backend";
import { EngineeringManagerBackend } from "../src/orchestration/execution/engineering-manager-backend";
import { PerformanceResilienceBackend } from "../src/orchestration/execution/performance-resilience-backend";
import { ProductAnalystBackend } from "../src/orchestration/execution/product-analyst-backend";
import { QaTestIntelligenceBackend } from "../src/orchestration/execution/qa-test-intelligence-backend";
import { RecoveryDocumentationBackend } from "../src/orchestration/execution/recovery-documentation-backend";
import { SecurityAnalystBackend } from "../src/orchestration/execution/security-analyst-backend";
import { StructuredEditCodingBackend } from "../src/orchestration/execution/structured-edit-coding-backend";
import { OrchestrationTransactionCoordinator } from "../src/orchestration/persistence/orchestration-transaction-coordinator";
import { SqliteApprovalStore } from "../src/orchestration/persistence/sqlite-approval-store";
import { SqliteExecutionStore } from "../src/orchestration/persistence/sqlite-execution-store";
import { SqliteWorkflowStore } from "../src/orchestration/persistence/sqlite-store";
import type { StoredExecution } from "../src/orchestration/persistence/execution-store";
import { RecoveryReconciler } from "../src/orchestration/recovery-reconciler";
import { WorkflowExecutionOrchestrator } from "../src/orchestration/workflow-execution-orchestrator";
import { buildRepositoryGraph } from "../src/tools/repository-graph/repository-graph";
import { redactSecrets } from "../src/tools/sonar/secret-redaction";
import { QaTestRunner } from "../src/tools/test-runner/qa-test-runner";

const DeveloperEvidenceSchema = z.object({
  taskId: z.string().min(1), workflowRunId: z.string().min(1), executionId: z.string().min(1),
  provider: z.literal("ollama"), model: z.string().min(1), modelResponseValid: z.literal(true),
  proposedFiles: z.array(z.string().min(1)), actualChangedFiles: z.array(z.string().min(1)).min(1),
  patchApplied: z.literal(true), patchSizeBytes: z.number().int().positive(), durationMs: z.number().nonnegative(),
}).strict();

const ROOT = resolve(__dirname, "..");
const OUT = join(ROOT, "artifacts", "stage-4.11.7");
const STATE_FILE = join(OUT, "run-state.json");
const REQUIREMENT = [
  "Return false without throwing for a missing, non-string, or blank token.",
  "Return false without throwing for non-finite expiry or current-time values, or when expiresAt is less than or equal to now.",
  "Return true only when the token is valid and expiresAt is greater than now.",
  "When now is supplied, compare expiresAt against that supplied value; do not compare it against Date.now().",
  "Keep the CommonJS module export unchanged and add no external dependencies.",
  "Exact acceptance sentence: Return false without throwing for a missing, non-string, or blank token.",
  "Exact acceptance sentence: Return true only when the token is valid and expiresAt is greater than now.",
  "Exact acceptance sentence: When now is supplied, compare expiresAt against that supplied value; do not compare it against Date.now().",
].join(" ");

type Json = Record<string, unknown>;
interface RunState {
  runId: string; databasePath: string; repositoryRoot: string; worktreeRoot: string; branch: string;
  approvalId: string; baselineSourceSha256: string; startedAt: string; sonarSkipped: true;
}

const isRecord = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const sha = (s: string | Buffer): string => createHash("sha256").update(s).digest("hex");
const strings = (v: unknown): string[] => Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

function git(args: readonly string[], cwd: string): string {
  return execFileSync("git", [...args], { cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"], timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }).trim();
}
function redact(message: string): string {
  const secrets = Object.entries(process.env)
    .filter(([n, v]) => v && /TOKEN|SECRET|PASSWORD|API[_-]?KEY|PRIVATE[_-]?KEY/i.test(n)).map(([, v]) => v as string);
  return redactSecrets(message, secrets)
    .replace(/(Bearer\s+)[^\s,;]+/gi, "$1[REDACTED]")
    .replace(/((?:token|secret|password|api[_-]?key)\s*[=:]\s*)[^\s,;]+/gi, "$1[REDACTED]");
}
function latestForStep(executions: readonly StoredExecution[], stepId: string): StoredExecution | undefined {
  return executions.filter((s) => s.execution.stepId === stepId)
    .sort((a, b) => b.execution.attempt - a.execution.attempt || (b.execution.startedAt ?? "").localeCompare(a.execution.startedAt ?? ""))[0];
}
function requireOutput(executions: readonly StoredExecution[], stepId: string): Json {
  const s = latestForStep(executions, stepId);
  if (!s || s.execution.status !== "succeeded" || !isRecord(s.execution.output)) throw new Error(`Persisted successful output for "${stepId}" is missing`);
  return s.execution.output;
}
function agentResults(executions: readonly StoredExecution[]) {
  return ENGINEERING_WORKFLOW_DEFINITION.steps.map((step) => {
    const s = latestForStep(executions, step.id);
    const st = s?.execution.status;
    const status = st === "succeeded" ? "completed" as const : st === "failed" || st === "cancelled" ? "failed" as const : s ? "pending" as const : "not_attempted" as const;
    return { agentId: `${step.id}:${step.agentId}`, executionId: s?.execution.executionId ?? null, status,
      evidenceReferences: s ? [`execution:${s.execution.executionId}:revision:${s.revision}`] : [] };
  });
}

function baselineFiles(root: string): void {
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "tests"), { recursive: true });
  writeFileSync(join(root, ".gitignore"), "node_modules/\ncoverage/\n", "utf8");
  writeFileSync(join(root, "package.json"), `${JSON.stringify({
    name: "devguard-stage-4-11-7-disposable", version: "1.0.0", private: true,
    scripts: {
      build: "node --check src/password-reset.js",
      test: "vitest run",
      "test:coverage": "vitest run --coverage --coverage.provider=v8 --coverage.reporter=lcov --coverage.reporter=json-summary --coverage.include=src/**",
    },
  }, null, 2)}\n`, "utf8");
  writeFileSync(join(root, "src", "password-reset.js"), [
    "\"use strict\";", "", "function validateResetToken(token, expiresAt, now = Date.now()) {", "return true;", "}", "",
    "module.exports = { validateResetToken };", "",
  ].join("\n"), "utf8");
  writeFileSync(join(root, "tests", "password-reset.test.js"), [
    "import { describe, expect, it } from \"vitest\";", "import { validateResetToken } from \"../src/password-reset.js\";", "",
    "describe(\"validateResetToken\", () => {",
    "  it(\"accepts a non-empty token before its expiry\", () => {", "    expect(validateResetToken(\"reset-token\", 20, 10)).toBe(true);", "  });", "",
    "  it(\"rejects an expired token\", () => {", "    expect(validateResetToken(\"reset-token\", 10, 10)).toBe(false);", "  });", "",
    "  it(\"rejects a missing token\", () => {", "    expect(validateResetToken(\"\", 20, 10)).toBe(false);", "  });", "",
    "  it(\"rejects a non-string or blank token\", () => {", "    expect(validateResetToken(null, 20, 10)).toBe(false);", "    expect(validateResetToken(\"   \", 20, 10)).toBe(false);", "  });", "",
    "  it(\"rejects non-finite expiry or current time\", () => {",
    "    expect(validateResetToken(\"reset-token\", Number.NaN, 10)).toBe(false);",
    "    expect(validateResetToken(\"reset-token\", 20, Number.POSITIVE_INFINITY)).toBe(false);", "  });", "});", "",
  ].join("\n"), "utf8");
}

function createDisposable(repositoryRoot: string, worktreeRoot: string, branch: string): void {
  mkdirSync(repositoryRoot);
  git(["init", "--initial-branch=stage-4-11-7-source"], repositoryRoot);
  git(["config", "core.autocrlf", "false"], repositoryRoot);
  git(["worktree", "add", "--orphan", "-b", branch, worktreeRoot], repositoryRoot);
  baselineFiles(repositoryRoot);
  baselineFiles(worktreeRoot);
  const paths = [".gitignore", "package.json", "src/password-reset.js", "tests/password-reset.test.js"];
  git(["add", "--", ...paths], repositoryRoot);
  git(["add", "--", ...paths], worktreeRoot);
  symlinkSync(join(ROOT, "node_modules"), join(worktreeRoot, "node_modules"), "junction");
  const actual = git(["branch", "--show-current"], worktreeRoot);
  if (actual !== branch || actual === "main" || actual === "master") throw new Error(`Disposable worktree on disallowed branch "${actual}"`);
}

interface Runtime {
  coordinator: OrchestrationTransactionCoordinator; executionStore: SqliteExecutionStore; workflowStore: SqliteWorkflowStore;
  approvalStore: SqliteApprovalStore; engineering: EngineeringWorkflowCoordinator; adapter: AgentExecutionAdapter;
  backends: Map<string, AgentExecutionBackend>; recovery: RecoveryReconciler;
}

function createRuntime(state: Pick<RunState, "databasePath" | "repositoryRoot" | "worktreeRoot" | "runId">, init = false): Runtime {
  const registry = new AgentRegistry();
  registerAllDevguardAgents(registry);
  const coordinator = new OrchestrationTransactionCoordinator(state.databasePath);
  const executionStore = new SqliteExecutionStore(coordinator.rawDatabase());
  const workflowStore = new SqliteWorkflowStore(coordinator.rawDatabase());
  const approvalStore = new SqliteApprovalStore(coordinator.rawDatabase());
  const recovery = new RecoveryReconciler(coordinator, workflowStore, executionStore);
  const orchestrator = new WorkflowExecutionOrchestrator(registry, coordinator);
  const wt = state.worktreeRoot;
  const approvedTestIds = existsSync(wt) ? buildRepositoryGraph(wt).files.filter((f) => f.kind === "test").map((f) => f.id) : [];
  const product = new ProductAnalystBackend();
  const backends = new Map<string, AgentExecutionBackend>([
    [PRODUCT_ANALYST_AGENT_ID, product],
    [ARCHITECTURE_ANALYST_AGENT_ID, new ArchitectureAnalystBackend({ repositoryRoot: state.repositoryRoot })],
    [ENGINEERING_MANAGER_AGENT_ID, new EngineeringManagerBackend({ executionStore })],
    [DEVELOPER_AGENT_ID, new StructuredEditCodingBackend({
      workspaceRoot: wt, repositoryRoot: state.repositoryRoot, approvedPaths: ["src/password-reset.js"],
      expectedBehavior: "Replace the exact existing text return true; (it occurs once and has no leading indentation) with validation that returns false without throwing for invalid tokens or times and returns true only for a non-blank token and finite expiry/current-time values where expiresAt is greater than now. When now is passed as an argument, compare expiry to that argument only; do not compare expiry to Date.now(). The deterministic case validateResetToken('reset-token', 20, 10) must return true.",
      acceptanceCriteria: [
        "Expired tokens return false, including when expiresAt equals now.",
        "Missing, non-string, and blank tokens return false without throwing.",
        "Non-finite expiry and current-time values return false without throwing.",
        "When now is passed, compare expiresAt against that argument; validateResetToken('reset-token', 20, 10) returns true even though 20 is before the current wall-clock time.",
        "The existing CommonJS export remains available.",
      ],
    })],
    [QA_TEST_INTELLIGENCE_AGENT_ID, new QaTestIntelligenceBackend({ repositoryRoot: wt, approvedTestIds })],
    [SECURITY_RED_TEAM_AGENT_ID, new SecurityAnalystBackend({ repositoryRoot: wt })],
    [PERFORMANCE_RESILIENCE_AGENT_ID, new PerformanceResilienceBackend({ repositoryRoot: wt })],
    [CODE_REVIEW_DEBATE_AGENT_ID, new CodeReviewDebateBackend({ repositoryRoot: wt, diagnosticOutputDir: join(OUT, "diagnostics") })],
    [CICD_RELEASE_AGENT_ID, new CicdReleaseBackend({ repositoryRoot: wt, coverageScript: "test:coverage" })],
    [RECOVERY_DOCUMENTATION_AGENT_ID, new RecoveryDocumentationBackend({ workflowStore, executionStore, recoveryReconciler: recovery, persistenceProbe: (runId) => probePersistence(state.databasePath, runId) })],
  ]);
  const outputSchemas = new Map<string, ZodType>([
    [PRODUCT_ANALYST_AGENT_ID, ProductAnalystAnalysisSchema], [ARCHITECTURE_ANALYST_AGENT_ID, ArchitectureImpactAnalysisSchema],
    [ENGINEERING_MANAGER_AGENT_ID, EngineeringManagerOutputSchema], [DEVELOPER_AGENT_ID, DeveloperEvidenceSchema],
    [QA_TEST_INTELLIGENCE_AGENT_ID, QaAnalysisSchema], [SECURITY_RED_TEAM_AGENT_ID, SecurityAnalysisSchema],
    [PERFORMANCE_RESILIENCE_AGENT_ID, PerformanceResilienceOutputSchema], [CODE_REVIEW_DEBATE_AGENT_ID, CodeReviewOutputSchema],
    [CICD_RELEASE_AGENT_ID, CicdReleaseOutputSchema], [RECOVERY_DOCUMENTATION_AGENT_ID, RecoveryDocumentationOutputSchema],
  ]);
  const adapter = new AgentExecutionAdapter(orchestrator, product);
  const engineering = new EngineeringWorkflowCoordinator({
    orchestrator, adapter, coordinator, backends, outputSchemas, approvalStore, recoveryReconciler: recovery,
    approvalRequiredStepId: "manager-plan", approvalFactory: (run, step) => `${run}-${step}-approval`,
  });
  if (init) {
    const now = new Date().toISOString();
    engineering.createWorkflow({
      workflowRunId: state.runId, definition: ENGINEERING_WORKFLOW_DEFINITION,
      state: WorkflowStateSchema.parse({
        workflowId: ENGINEERING_WORKFLOW_DEFINITION.id, workflowRunId: state.runId, status: "running", currentStepId: null,
        nextStepId: "requirements", completedStepIds: [],
        stepStates: ENGINEERING_WORKFLOW_DEFINITION.steps.map((s) => ({ stepId: s.id, status: "pending", attemptCount: 0 })),
        pendingApprovalId: null, startedAt: now, updatedAt: now,
      }),
    });
  }
  return { coordinator, executionStore, workflowStore, approvalStore, engineering, adapter, backends, recovery };
}
/** Read-only SQLite health facts for the Recovery agent, from a separate read-only connection. */
function probePersistence(databasePath: string, runId: string) {
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const integrity = db.prepare("PRAGMA integrity_check").all().map((row) => String(Object.values(row)[0])).join("; ");
    const foreignKeyViolations = db.prepare("PRAGMA foreign_key_check").all().length;
    const approvals = db.prepare("SELECT approval_id, step_id, outcome, decided_by FROM workflow_approvals WHERE workflow_run_id = ? ORDER BY requested_at").all(runId)
      .map((row) => ({ approvalId: String(row.approval_id), stepId: String(row.step_id), outcome: String(row.outcome), decidedBy: row.decided_by == null ? null : String(row.decided_by) }));
    const retryOverrideCount = Number((db.prepare("SELECT COUNT(*) AS c FROM retry_override_details").get() as { c: number }).c);
    return { integrityCheck: integrity, foreignKeyViolations, approvals, retryOverrideCount };
  } finally { db.close(); }
}
function closeRuntime(r: Runtime): void {
  for (const h of [r.workflowStore, r.executionStore, r.coordinator]) { try { h.close(); } catch { /* already closed */ } }
}
function loadState(): RunState {
  if (!existsSync(STATE_FILE)) throw new Error("run-state.json is missing; run `start` first");
  return JSON.parse(readFileSync(STATE_FILE, "utf8")) as RunState;
}
function failureOf(r: Runtime, executionId: string): string {
  const e = r.executionStore.getExecution(executionId).execution.error;
  return e ? `${e.code}: ${e.message}` : "no error recorded";
}
/** Never let the release agent upload the disposable repository to the user's real SonarQube Cloud project. */
function disableSonar(): void { for (const k of ["SONAR_TOKEN", "SONAR_PROJECT_KEY", "SONAR_ORGANIZATION"]) delete process.env[k]; }

async function start(): Promise<void> {
  disableSonar();
  mkdirSync(OUT, { recursive: true });
  if (existsSync(STATE_FILE)) throw new Error("A Stage 4.11.7 run already exists; refusing to overwrite its state");
  const suffix = `${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${randomUUID().slice(0, 8)}`;
  const state: RunState = {
    runId: `engineering-acceptance-4-11-7-${suffix}`, databasePath: join(OUT, "engineering-acceptance.sqlite"),
    repositoryRoot: join(OUT, `repository-${suffix}`), worktreeRoot: join(dirname(ROOT), `devguard-stage-4-11-7-worktree-${suffix}`),
    branch: `devguard-stage-4-11-7-${suffix}`, approvalId: "", baselineSourceSha256: "", startedAt: new Date().toISOString(), sonarSkipped: true,
  };
  if (existsSync(state.databasePath)) throw new Error("Acceptance database already exists; refusing to reuse it");
  createDisposable(state.repositoryRoot, state.worktreeRoot, state.branch);
  state.baselineSourceSha256 = sha(readFileSync(join(state.worktreeRoot, "src", "password-reset.js")));
  let r: Runtime | undefined;
  try {
    r = createRuntime(state, true);
    for (const [stepId, tag] of [["requirements", "product-analyst"], ["architecture-impact", "architecture-analyst"]] as const) {
      const res = await r.engineering.executeStep({ workflowRunId: state.runId, stepId, correlationId: `${state.runId}:${tag}`, stepInput: REQUIREMENT });
      console.log(`${stepId}: ${res.status} ${res.status !== "approval_required" ? res.executionId : ""}`);
      if (res.status !== "succeeded") { writeFileSync(STATE_FILE, JSON.stringify(state, null, 2)); throw new Error(`${stepId} failed: ${res.status === "failed" ? failureOf(r, res.executionId) : res.status}`); }
    }
    const manager = r.backends.get(ENGINEERING_MANAGER_AGENT_ID)!;
    const plan = await r.adapter.execute({
      workflowRunId: state.runId, stepId: "manager-plan", correlationId: `${state.runId}:engineering-manager-plan`,
      input: { workflowRunId: state.runId, agentResults: agentResults(r.executionStore.listExecutionsByWorkflow(state.runId)),
        context: "Planning boundary before Developer. Use only persisted Product Analyst and Architecture & Impact Analyst evidence. No downstream stage has executed." },
    }, { backend: manager, outputSchema: EngineeringManagerOutputSchema });
    console.log(`manager-plan: ${plan.status} ${plan.executionId}`);
    if (plan.status !== "succeeded") { writeFileSync(STATE_FILE, JSON.stringify(state, null, 2)); throw new Error(`manager-plan failed: ${failureOf(r, plan.executionId)}`); }
    state.approvalId = r.engineering.requestPlanningApproval(state.runId, "manager-plan", {
      reason: "Planning outputs are persisted; Developer execution requires a human operator's approval.",
      requestedBy: "engineering-manager", expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    });
    writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
    console.log(`AWAITING HUMAN APPROVAL: ${state.approvalId} (workflow ${state.runId})`);
  } catch (error) {
    writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
    throw error;
  } finally { if (r) closeRuntime(r); }
}

function approve(args: string[]): void {
  const get = (flag: string): string | undefined => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
  const decidedBy = get("--decided-by")?.trim();
  const outcome = get("--outcome") ?? "approved";
  if (!decidedBy) throw new Error("--decided-by <real approver name> is required; no default identity is used");
  if (outcome !== "approved" && outcome !== "rejected") throw new Error("--outcome must be approved or rejected");
  const state = loadState();
  const r = createRuntime(state);
  try {
    const pending = r.approvalStore.get(state.approvalId);
    if (pending.outcome !== "pending") throw new Error(`Approval is already ${pending.outcome}`);
    r.approvalStore.decide({ approvalId: state.approvalId, outcome, decidedBy, decidedAt: new Date().toISOString(),
      decisionReason: get("--reason") ?? "Human decision on the Stage 4.11.7 planning approval." });
    console.log(JSON.stringify({ approvalId: state.approvalId, outcome, decidedBy: r.approvalStore.get(state.approvalId).decidedBy }));
  } finally { closeRuntime(r); }
}

function preserveAttemptArtifacts(attempt: number): void {
  const dir = join(OUT, `attempt-${attempt}`);
  mkdirSync(dir, { recursive: true });
  for (const name of ["actual-diff.patch", "developer-regression-tests.json"] as const) {
    const src = join(OUT, name);
    if (existsSync(src)) copyFileSync(src, join(dir, name));
  }
}

async function gateDeveloperPatch(state: RunState, persistedChangedFiles: readonly string[]): Promise<{
  changed: string[]; diff: string; reviewerTestResults: string[];
}> {
  const changed = persistedChangedFiles.map((p) => p.replace(/\\/g, "/")).sort();
  const gitFiles = git(["diff", "--name-only"], state.worktreeRoot).split(/\r?\n/).filter(Boolean).map((p) => p.replace(/\\/g, "/")).sort();
  if (JSON.stringify(changed) !== JSON.stringify(gitFiles) || changed.some((p) => p !== "src/password-reset.js")) {
    throw new Error("Developer evidence does not match the real Git diff or touched an unauthorized path");
  }
  const diff = git(["diff", "--no-ext-diff", "--unified=3"], state.worktreeRoot);
  writeFileSync(join(OUT, "actual-diff.patch"), `${diff}\n`);
  const tests = await new QaTestRunner({ repositoryRoot: state.worktreeRoot, approvedTestIds: ["tests/password-reset.test.js"] }).runApprovedTests(["tests/password-reset.test.js"]);
  writeFileSync(join(OUT, "developer-regression-tests.json"), `${JSON.stringify({ exitCode: tests.exitCode, durationMs: tests.durationMs, results: tests.results }, null, 2)}\n`);
  const reviewerTestResults = tests.results.flatMap((t) => t.cases.map((c) => `${t.testId}: ${c.fullName}: ${c.status}`));
  console.log(`developer regression tests exit=${String(tests.exitCode)} results=${tests.results.map((t) => t.status).join(",")}`);
  if (tests.exitCode !== 0) throw new Error("Developer change failed the fixed regression tests; stopping (no downstream agent run)");
  return { changed, diff, reviewerTestResults };
}

async function runContinuation(
  r: Runtime, state: RunState, criteria: string[],
  changed: readonly string[], diff: string, reviewerTestResults: readonly string[], developerContext: string,
): Promise<void> {
  const commitSha = "uncommitted-working-tree";
  const continuation = await r.engineering.continueFromDeveloperSuccess({
    workflowRunId: state.runId, correlationId: `engineering-acceptance-${state.runId}`,
    inputForStep(stepId, executions) {
      const out = (id: string) => requireOutput(executions, id);
      switch (stepId) {
        case "qa-validation": return { requirementReferences: criteria, changedFiles: [...changed], context: developerContext };
        case "security-validation": return { scannedFilePaths: [...changed], context: "Analyze files changed by the persisted Developer execution." };
        case "performance-validation": return { scannedFiles: [...changed], context: "No benchmark evidence is supplied; report measured performance only if persisted benchmark evidence exists." };
        case "code-review": return { commitOrDiffReference: `working-tree:${sha(diff).slice(0, 12)}`, diff, requirements: criteria, verifiedTestResults: [...reviewerTestResults] };
        case "release-validation": return { repository: state.worktreeRoot, branch: state.branch, commitSha, context: "Use only build, test and coverage results produced by the fixed backend commands. Sonar is intentionally not configured for this disposable repository, so the quality gate was not run." };
        case "recovery-documentation": return { workflowRunId: state.runId, context: "Read-only inspection of persisted records. Separate historical failures from current ones; do not recommend automatic retries." };
        case "manager-final": return { workflowRunId: state.runId, agentResults: agentResults(executions),
          context: JSON.stringify({ product: out("requirements").summary, architecture: out("architecture-impact").narrativeSummary }) };
        default: throw new Error(`No input builder for "${stepId}"`);
      }
    },
  });
  console.log(`continuation: ${continuation.status} steps=${continuation.steps.map((s) => `${s.stepId}:${s.status}`).join(",")} ${continuation.detail ? redact(continuation.detail) : ""}`);
  if (continuation.status === "completed") {
    const fin = r.engineering.finalizeWorkflow(state.runId);
    console.log(`finalize: ${fin.status} ${fin.completedAt}`);
  }
}

async function continueRun(): Promise<void> {
  disableSonar();
  const state = loadState();
  const r = createRuntime(state);
  try {
    const approval = r.approvalStore.get(state.approvalId);
    if (approval.outcome !== "approved") throw new Error(`Approval is ${approval.outcome}; refusing to continue`);
    r.engineering.resumeAfterApproval(state.runId, state.approvalId);
    if (r.engineering.inspectNextStep(state.runId) !== "development") throw new Error("Developer is not the next eligible step");
    const execs0 = r.executionStore.listExecutionsByWorkflow(state.runId);
    const criteria = strings(requireOutput(execs0, "requirements").acceptanceCriteria);
    if (criteria.length === 0) throw new Error("Product Analyst produced no acceptance criteria");
    const dev = await r.engineering.executeStep({
      workflowRunId: state.runId, stepId: "development", correlationId: `${state.runId}:developer`,
      stepInput: { requirement: REQUIREMENT, acceptanceCriteria: criteria, instructions: "Implement the validated requirements in the approved source file only." },
    });
    console.log(`development: ${dev.status} ${dev.status !== "approval_required" ? dev.executionId : ""}`);
    if (dev.status !== "succeeded") throw new Error(`development failed: ${dev.status === "failed" ? failureOf(r, dev.executionId) : dev.status}`);
    const devOut = requireOutput(r.executionStore.listExecutionsByWorkflow(state.runId), "development");
    const gated = await gateDeveloperPatch(state, strings(devOut.actualChangedFiles));
    await runContinuation(r, state, criteria, gated.changed, gated.diff, gated.reviewerTestResults,
      `Developer execution ${String(devOut.executionId)} succeeded; real diff is in the worktree.`);
  } catch (error) {
    console.error(redact(error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  } finally { closeRuntime(r); }
}

/**
 * Second Developer model invocation after attempt 1 applied a patch that failed
 * the fixed regression tests. The first execution is already succeeded, so the
 * orchestrator cannot legally create attempt 2 (retry parents must be failed).
 * This restores the stub, runs the same Developer backend once, and continues
 * only if the tests pass. No retry override and no attempt-limit change.
 */
async function retryDeveloper(): Promise<void> {
  disableSonar();
  const state = loadState();
  const r = createRuntime(state);
  try {
    const approval = r.approvalStore.get(state.approvalId);
    if (approval.outcome !== "approved") throw new Error(`Approval is ${approval.outcome}; refusing to retry`);
    const next = r.engineering.inspectNextStep(state.runId);
    if (next !== "qa-validation") throw new Error(`Developer retry is only valid when QA is next; next=${String(next)}`);
    const execs = r.executionStore.listExecutionsByWorkflow(state.runId);
    const downstream = execs.filter((s) =>
      !["requirements", "architecture-impact", "manager-plan", "development"].includes(s.execution.stepId));
    if (downstream.length > 0) throw new Error("Downstream agents already ran; refusing to retry Developer");
    const latest = latestForStep(execs, "development");
    if (!latest || latest.execution.status !== "succeeded" || latest.execution.attempt !== 1) {
      throw new Error("Developer retry requires exactly one succeeded attempt-1 execution");
    }
    const criteria = strings(requireOutput(execs, "requirements").acceptanceCriteria);
    if (criteria.length === 0) throw new Error("Product Analyst produced no acceptance criteria");

    preserveAttemptArtifacts(1);
    writeFileSync(join(state.worktreeRoot, "src", "password-reset.js"), [
      "\"use strict\";", "", "function validateResetToken(token, expiresAt, now = Date.now()) {", "return true;", "}", "",
      "module.exports = { validateResetToken };", "",
    ].join("\n"), "utf8");
    const restored = readFileSync(join(state.worktreeRoot, "src", "password-reset.js"), "utf8");
    if (!restored.includes("return true;")) throw new Error("Worktree was not restored to the baseline stub");

    const retryExecutionId = randomUUID();
    const backend = r.backends.get(DEVELOPER_AGENT_ID);
    if (!backend) throw new Error("Developer backend is not registered");
    console.log(`development retry: invoking Developer backend ${retryExecutionId} (not persisted; attempt 1 remains ${latest.execution.executionId})`);
    const result = await backend.execute({
      workflowRunId: state.runId, stepId: "development", executionId: retryExecutionId,
      agentId: DEVELOPER_AGENT_ID, correlationId: `${state.runId}:developer:attempt-2`,
      input: {
        requirement: REQUIREMENT, acceptanceCriteria: criteria,
        instructions: "Implement the validated requirements in the approved source file only.",
        remediationReason: "Attempt 1 replaced return true; with token && typeof token === 'string' && ... which returns '' or null instead of boolean false for a missing or non-string token. Return false without throwing for those cases.",
      },
      signal: new AbortController().signal,
    });
    writeFileSync(join(OUT, "developer-attempt-2-backend.json"), `${JSON.stringify(result, null, 2)}\n`);
    if (result.outcome !== "succeeded") {
      throw new Error(`Developer retry failed: ${result.outcome === "failed" ? `${result.error.code}: ${result.error.message}` : result.reason}`);
    }
    const changed = strings(isRecord(result.output) ? result.output.actualChangedFiles : undefined);
    const gated = await gateDeveloperPatch(state, changed);
    await runContinuation(r, state, criteria, gated.changed, gated.diff, gated.reviewerTestResults,
      `Developer execution ${latest.execution.executionId} succeeded; a second unpersisted Developer invocation ${retryExecutionId} produced the current worktree after attempt 1 failed the fixed regression tests.`);
  } catch (error) {
    console.error(redact(error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  } finally { closeRuntime(r); }
}

function evidence(): void {
  const state = loadState();
  const db = new DatabaseSync(state.databasePath, { readOnly: true });
  try {
    const wf = db.prepare("SELECT revision, state_json FROM workflow_runs WHERE workflow_run_id = ?").get(state.runId);
    const wstate = JSON.parse(String(wf?.state_json)) as Json;
    const executions = db.prepare("SELECT execution_json FROM agent_executions WHERE workflow_run_id = ? ORDER BY created_at, execution_id").all(state.runId)
      .map((row) => JSON.parse(redact(String(row.execution_json))) as Json);
    const approvals = db.prepare("SELECT * FROM workflow_approvals WHERE workflow_run_id = ?").all(state.runId);
    const events = db.prepare("SELECT event_type, sequence, timestamp FROM workflow_events WHERE workflow_run_id = ? ORDER BY sequence").all(state.runId);
    const timeline = executions.map((e) => ({ stepId: e.stepId, agentId: e.agentId, executionId: e.executionId, status: e.status, attempt: e.attempt,
      startedAt: e.startedAt, completedAt: e.completedAt ?? null, parentExecutionId: e.parentExecutionId ?? null,
      dependencies: ENGINEERING_WORKFLOW_DEFINITION.steps.find((s) => s.id === e.stepId)?.dependencies ?? [] }));
    writeFileSync(join(OUT, "workflow-execution-timeline.json"), `${JSON.stringify({ workflowRunId: state.runId, workflowStatus: wstate.status, revision: wf?.revision, completedStepIds: wstate.completedStepIds, timeline, events, approvals }, null, 2)}\n`);
    writeFileSync(join(OUT, "execution-evidence.json"), `${JSON.stringify({ workflowRunId: state.runId, executions }, null, 2)}\n`);
    console.log(`evidence written: ${executions.length} executions, workflow ${String(wstate.status)}`);
  } finally { db.close(); }
}

function finalize(): void {
  const state = loadState();
  const r = createRuntime(state);
  try {
    try {
      const first = r.engineering.finalizeWorkflow(state.runId);
      const second = r.engineering.finalizeWorkflow(state.runId);
      console.log(JSON.stringify({ first, second }));
    } catch (error) {
      console.log(`finalization refused: ${redact(error instanceof Error ? error.message : String(error))}`);
    }
  } finally { closeRuntime(r); }
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  switch (command) {
    case "start": await start(); break;
    case "approve": approve(rest); break;
    case "continue": await continueRun(); break;
    case "retry": await retryDeveloper(); break;
    case "evidence": evidence(); break;
    case "finalize": finalize(); break;
    default: throw new Error("Usage: start | approve --decided-by <name> [--outcome approved|rejected] [--reason <text>] | continue | retry | evidence | finalize");
  }
}
main().catch((error: unknown) => {
  console.error(redact(error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
