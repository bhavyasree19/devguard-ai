/**
 * Stage 4.11.6 controlled live reviewer validation.
 *
 * Creates a NEW disposable repository/worktree and a NEW isolated database and two-step workflow
 * (development -> code-review). Runs the real Developer backend and the real Code Review & Debate
 * backend (local Ollama / Qwen). It never touches the Stage 4.11.5 workflow, never retries, adds no
 * override, and stops at the first failure, preserving it.
 */
import "dotenv/config";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { AgentRegistry } from "../src/orchestration/agent-registry";
import { CODE_REVIEW_DEBATE_AGENT_ID, DEVELOPER_AGENT_ID, registerAllDevguardAgents } from "../src/orchestration/agent-definitions";
import { AgentExecutionAdapter } from "../src/orchestration/agent-execution-adapter";
import { CodeReviewOutputSchema } from "../src/orchestration/contracts/stage-4-10";
import { WorkflowDefinitionSchema, WorkflowStateSchema } from "../src/orchestration/contracts/workflow";
import { CodeReviewDebateBackend } from "../src/orchestration/execution/code-review-debate-backend";
import { StructuredEditCodingBackend } from "../src/orchestration/execution/structured-edit-coding-backend";
import { OrchestrationTransactionCoordinator } from "../src/orchestration/persistence/orchestration-transaction-coordinator";
import { SqliteExecutionStore } from "../src/orchestration/persistence/sqlite-execution-store";
import { SqliteWorkflowStore } from "../src/orchestration/persistence/sqlite-store";
import { WorkflowExecutionOrchestrator } from "../src/orchestration/workflow-execution-orchestrator";
import { QaTestRunner } from "../src/tools/test-runner/qa-test-runner";

const ROOT = resolve(__dirname, "..");
const OUT = join(ROOT, "artifacts", "stage-4.11.6");
const REQUIREMENT_CRITERIA = [
  "Return false without throwing for a missing, non-string, or blank token.",
  "Return true only when the token is valid and expiresAt is greater than now.",
  "When now is supplied, compare expiresAt against that supplied value; do not compare it against Date.now().",
];
const DeveloperEvidenceSchema = z.object({
  taskId: z.string().min(1), workflowRunId: z.string().min(1), executionId: z.string().min(1),
  provider: z.literal("ollama"), model: z.string().min(1), modelResponseValid: z.literal(true),
  proposedFiles: z.array(z.string().min(1)), actualChangedFiles: z.array(z.string().min(1)).min(1),
  patchApplied: z.literal(true), patchSizeBytes: z.number().int().positive(), durationMs: z.number().nonnegative(),
}).strict();

function git(args: readonly string[], cwd: string): string {
  return execFileSync("git", [...args], { cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"], timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }).trim();
}
const sha = (s: string | Buffer): string => createHash("sha256").update(s).digest("hex");

function baselineFiles(root: string): void {
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "tests"), { recursive: true });
  writeFileSync(join(root, ".gitignore"), "node_modules/\ncoverage/\n", "utf8");
  writeFileSync(join(root, "package.json"), `${JSON.stringify({
    name: "devguard-stage-4-11-6-disposable", version: "1.0.0", private: true,
    scripts: { build: "node --check src/password-reset.js", test: "vitest run" },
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
    "  it(\"rejects a non-string or blank token\", () => {", "    expect(validateResetToken(null, 20, 10)).toBe(false);", "    expect(validateResetToken(\"   \", 20, 10)).toBe(false);", "  });", "});", "",
  ].join("\n"), "utf8");
}

async function main(): Promise<void> {
  for (const k of ["SONAR_TOKEN", "SONAR_PROJECT_KEY", "SONAR_ORGANIZATION"]) delete process.env[k];
  mkdirSync(OUT, { recursive: true });
  const suffix = `${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${randomUUID().slice(0, 8)}`;
  const runId = `stage-4-11-6-live-review-${suffix}`;
  const databasePath = join(OUT, `live-review-${suffix}.sqlite`);
  const repositoryRoot = join(OUT, `repository-${suffix}`);
  const worktreeRoot = join(dirname(ROOT), `devguard-stage-4-11-6-worktree-${suffix}`);
  const branch = `devguard-stage-4-11-6-${suffix}`;
  if (existsSync(databasePath) || existsSync(repositoryRoot) || existsSync(worktreeRoot)) throw new Error("Refusing to reuse an existing path");

  mkdirSync(repositoryRoot);
  git(["init", "--initial-branch=stage-4-11-6-source"], repositoryRoot);
  git(["config", "core.autocrlf", "false"], repositoryRoot);
  git(["worktree", "add", "--orphan", "-b", branch, worktreeRoot], repositoryRoot);
  baselineFiles(repositoryRoot);
  baselineFiles(worktreeRoot);
  const paths = [".gitignore", "package.json", "src/password-reset.js", "tests/password-reset.test.js"];
  git(["add", "--", ...paths], repositoryRoot);
  git(["add", "--", ...paths], worktreeRoot);
  symlinkSync(join(ROOT, "node_modules"), join(worktreeRoot, "node_modules"), "junction");
  if (git(["branch", "--show-current"], worktreeRoot) !== branch) throw new Error("Unexpected disposable worktree branch");
  const baselineSha = sha(readFileSync(join(worktreeRoot, "src", "password-reset.js")));

  const definition = WorkflowDefinitionSchema.parse({
    id: "stage-4-11-6-live-review", name: "Stage 4.11.6 live review validation", version: "1.0.0",
    description: "Isolated development -> code-review workflow.",
    steps: [
      { id: "development", name: "Developer", agentId: DEVELOPER_AGENT_ID, dependencies: [] },
      { id: "code-review", name: "Code Review & Debate", agentId: CODE_REVIEW_DEBATE_AGENT_ID, dependencies: ["development"] },
    ],
  });
  const coordinator = new OrchestrationTransactionCoordinator(databasePath);
  const workflowStore = new SqliteWorkflowStore(databasePath);
  const executionStore = new SqliteExecutionStore(databasePath);
  const registry = new AgentRegistry();
  registerAllDevguardAgents(registry);
  const developer = new StructuredEditCodingBackend({
    workspaceRoot: worktreeRoot, repositoryRoot, approvedPaths: ["src/password-reset.js"],
    expectedBehavior: "Replace the exact existing text return true; (it occurs once and has no leading indentation) with validation that returns false without throwing for a missing, non-string or blank token or a non-finite expiry, and returns true only when the token is valid and expiresAt is greater than now. When now is passed as an argument, compare expiry to that argument only; do not compare expiry to Date.now(). The deterministic case validateResetToken('reset-token', 20, 10) must return true.",
    acceptanceCriteria: [...REQUIREMENT_CRITERIA, "The existing CommonJS export remains available."],
  });
  const reviewer = new CodeReviewDebateBackend({ repositoryRoot: worktreeRoot, diagnosticOutputDir: join(OUT, "diagnostics") });
  const adapter = new AgentExecutionAdapter(new WorkflowExecutionOrchestrator(registry, coordinator), developer);
  const startedAt = new Date().toISOString();
  coordinator.runInTransaction((c) => {
    c.workflow.createWorkflowRun({
      workflowRunId: runId, definition,
      state: WorkflowStateSchema.parse({
        workflowId: definition.id, workflowRunId: runId, status: "running", currentStepId: null, nextStepId: "development",
        completedStepIds: [], stepStates: definition.steps.map((s) => ({ stepId: s.id, status: "pending", attemptCount: 0 })),
        pendingApprovalId: null, startedAt, updatedAt: startedAt,
      }),
    });
  });
  const evidence: Record<string, unknown> = { stage: "4.11.6-live-review", workflowRunId: runId, databasePath, worktreeRoot, branch, baselineSourceSha256: baselineSha, startedAt, sonar: "NOT_RUN" };
  const finish = (code: number) => {
    for (const h of [workflowStore, executionStore, coordinator]) { try { h.close(); } catch { /* closed */ } }
    writeFileSync(join(OUT, "live-review-run.json"), `${JSON.stringify(evidence, null, 2)}\n`);
    process.exitCode = code;
  };
  try {
    const dev = await adapter.execute({
      workflowRunId: runId, stepId: "development", correlationId: `${runId}:developer`,
      input: { requirement: REQUIREMENT_CRITERIA.join(" "), acceptanceCriteria: REQUIREMENT_CRITERIA, instructions: "Implement the validated requirements in the approved source file only." },
    }, { backend: developer, outputSchema: DeveloperEvidenceSchema });
    evidence.developer = { executionId: dev.executionId, status: dev.status };
    console.log(`development: ${dev.status} ${dev.executionId}`);
    if (dev.status !== "succeeded") { evidence.stoppedBecause = "Developer did not succeed; reviewer not run"; return finish(1); }

    const changed = git(["diff", "--name-only"], worktreeRoot).split(/\r?\n/).filter(Boolean);
    if (changed.length !== 1 || changed[0] !== "src/password-reset.js") { evidence.stoppedBecause = `Unauthorized changed files: ${changed.join(",")}`; return finish(1); }
    const diff = git(["diff", "--no-ext-diff", "--unified=3"], worktreeRoot);
    const currentFile = readFileSync(join(worktreeRoot, "src", "password-reset.js"), "utf8");
    writeFileSync(join(OUT, "reviewer-input-diff.patch"), `${diff}\n`);
    writeFileSync(join(OUT, "reviewer-input-current-file.js"), currentFile);
    const tests = await new QaTestRunner({ repositoryRoot: worktreeRoot, approvedTestIds: ["tests/password-reset.test.js"] }).runApprovedTests(["tests/password-reset.test.js"]);
    const testResults = tests.results.flatMap((t) => t.cases.map((c) => `${t.testId}: ${c.fullName}: ${c.status}`));
    evidence.regressionTests = { exitCode: tests.exitCode, results: testResults };
    console.log(`regression tests exit=${String(tests.exitCode)} cases=${testResults.length}`);
    if (tests.exitCode !== 0) { evidence.stoppedBecause = "Developer change failed the regression tests; reviewer not run"; return finish(1); }

    const reviewInput = { commitOrDiffReference: `working-tree:${sha(diff).slice(0, 12)}`, diff, requirements: REQUIREMENT_CRITERIA, verifiedTestResults: testResults };
    evidence.reviewerInput = { ...reviewInput, diffSha256: sha(diff), currentFileSha256: sha(currentFile) };
    const review = await adapter.execute({
      workflowRunId: runId, stepId: "code-review", correlationId: `${runId}:code-review`, input: reviewInput,
    }, { backend: reviewer, outputSchema: CodeReviewOutputSchema });
    const stored = executionStore.getExecution(review.executionId).execution;
    evidence.codeReview = { executionId: review.executionId, status: review.status, persistedStatus: stored.status, output: stored.output ?? null, error: stored.error ?? null };
    console.log(`code-review: ${review.status} ${review.executionId}${stored.error ? ` ${stored.error.code}: ${stored.error.message}` : ""}`);
    return finish(review.status === "succeeded" ? 0 : 1);
  } catch (error) {
    evidence.error = error instanceof Error ? error.message : String(error);
    console.error(evidence.error);
    return finish(1);
  }
}

main().catch((error: unknown) => { console.error(error instanceof Error ? error.message : error); process.exit(1); });
