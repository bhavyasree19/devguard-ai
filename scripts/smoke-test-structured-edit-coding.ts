/**
 * Manual live smoke test for Stage 4.6.7 (structured file edit protocol).
 *
 * NOT run by `npm test`/`npm run build` — requires a live local Ollama
 * server with qwen2.5-coder:7b pulled. Run manually:
 *
 *   npx tsx scripts/smoke-test-structured-edit-coding.ts
 *
 * Real flow: AgentExecutionAdapter -> StructuredEditCodingBackend -> Omega
 * -> local Ollama/Qwen -> StructuredEditProposal parsing/validation ->
 * DEVGUARD-constructed unified diff -> PatchValidator -> PatchExecutor ->
 * actual git diff verification. The model is asked only for an exact
 * oldText/newText replacement — it never writes diff syntax. Plants one
 * harmless, trivial bug (`return a - b;`) and asks Qwen to fix it. If the
 * model produces invalid output, this reports failure honestly — it never
 * repairs the model's output itself.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRegistry } from "../src/orchestration/agent-registry";
import { OrchestrationTransactionCoordinator } from "../src/orchestration/persistence/orchestration-transaction-coordinator";
import { SqliteWorkflowStore } from "../src/orchestration/persistence/sqlite-store";
import { WorkflowExecutionOrchestrator } from "../src/orchestration/workflow-execution-orchestrator";
import { AgentExecutionAdapter } from "../src/orchestration/agent-execution-adapter";
import { StructuredEditCodingBackend } from "../src/orchestration/execution/structured-edit-coding-backend";
import { WorkflowDefinitionSchema, WorkflowStateSchema } from "../src/orchestration/contracts/workflow";

const BUGGY_SOURCE = [
  "function add(a, b) {",
  "  return a - b; // BUG: should add, not subtract",
  "}",
  "",
  "module.exports = { add };",
  "",
].join("\n");

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

async function runOnce(label: string, root: string): Promise<{ succeeded: boolean; fixedCorrectly: boolean }> {
  console.log(`\n================ Attempt: ${label} ================`);

  const repoDir = join(root, `repo-${label}`);
  mkdirSync(join(repoDir, "src"), { recursive: true });
  writeFileSync(join(repoDir, "src", "math.js"), BUGGY_SOURCE, "utf8");
  git(["init", "-q", "-b", "main"], repoDir);
  git(["config", "user.email", "smoke@example.com"], repoDir);
  git(["config", "user.name", "Smoke"], repoDir);
  git(["add", "."], repoDir);
  git(["commit", "-q", "-m", "Initial (buggy) sample"], repoDir);

  const worktreeDir = join(root, `worktree-${label}`);
  git(["worktree", "add", "-b", `experiment/${label}`, worktreeDir, "main"], repoDir);

  console.log("Before: src/math.js =\n" + readFileSync(join(worktreeDir, "src", "math.js"), "utf8"));
  console.log("git status before:", git(["status", "--porcelain"], worktreeDir).trim() || "(clean)");

  const registry = new AgentRegistry();
  registry.register({
    id: "structured-edit-fixer", role: "Developer", version: "1.0.0", description: "Fixes bugs via exact text replacements.",
    inputSchemaId: "p.input", outputSchemaId: "p.output",
    executionPolicy: { timeoutMs: 180_000, maxAttempts: 1 }, enabled: true,
  });

  const definition = WorkflowDefinitionSchema.parse({
    id: "structured-edit-fix", name: "Structured edit fix", version: "1.0.0",
    steps: [{ id: "fix", name: "Fix", agentId: "structured-edit-fixer", dependencies: [] }],
  });
  const timestamp = new Date().toISOString();
  const databasePath = join(root, `workflow-${label}.db`);
  const seed = new SqliteWorkflowStore(databasePath);
  seed.createWorkflowRun({
    workflowRunId: `structured-edit-fix-${label}`,
    definition,
    state: WorkflowStateSchema.parse({
      workflowId: "structured-edit-fix", workflowRunId: `structured-edit-fix-${label}`, status: "running",
      currentStepId: null, nextStepId: "fix", completedStepIds: [],
      stepStates: [{ stepId: "fix", status: "pending", attemptCount: 0 }],
      pendingApprovalId: null, startedAt: timestamp, updatedAt: timestamp,
    }),
  });
  seed.close();

  const coordinator = new OrchestrationTransactionCoordinator(databasePath);
  try {
    const orchestrator = new WorkflowExecutionOrchestrator(registry, coordinator);
    const backend = new StructuredEditCodingBackend({
      workspaceRoot: worktreeDir,
      approvedPaths: ["src/math.js"],
      expectedBehavior: "add(a, b) should return the sum of a and b.",
      acceptanceCriteria: ["add(2, 3) must return 5, not -1."],
    });
    const adapter = new AgentExecutionAdapter(orchestrator, backend);

    // executionId becomes the StructuredEditProposal taskId the model must echo back.
    const result = await adapter.execute({
      workflowRunId: `structured-edit-fix-${label}`,
      stepId: "fix",
      correlationId: `corr-${label}`,
      input: "Fix the bug in src/math.js: add(a, b) currently subtracts b from a instead of adding them. " +
        'Give an exact text replacement: find "return a - b;" and replace it with "return a + b;".',
    });

    console.log("\nAdapter result status:", result.status);
    if (result.status === "succeeded") {
      console.log("Evidence:", JSON.stringify(result.execution.output, null, 2));
    } else if (result.status === "failed") {
      console.log("Error:", JSON.stringify(result.execution.error, null, 2));
    } else {
      console.log("Outcome detail:", JSON.stringify(result, null, 2));
    }

    console.log("\nActual git diff:");
    const diff = git(["diff"], worktreeDir);
    console.log(diff || "(empty)");
    console.log("git status after:", git(["status", "--porcelain"], worktreeDir).trim() || "(clean)");

    const afterContent = readFileSync(join(worktreeDir, "src", "math.js"), "utf8");
    console.log("\nAfter: src/math.js =\n" + afterContent);

    const fixedCorrectly = /return\s+a\s*\+\s*b/.test(afterContent) && !/return\s+a\s*-\s*b/.test(afterContent);
    console.log(`\nIntended fix actually present in the real file: ${fixedCorrectly}`);

    const mainLog = git(["log", "--oneline", "main"], repoDir).trim().split("\n");
    console.log(`main branch commit count (should be 1, unchanged): ${mainLog.length}`);

    return { succeeded: result.status === "succeeded", fixedCorrectly };
  } finally {
    coordinator.close();
  }
}

async function main(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "devguard-structured-edit-smoke-"));
  try {
    const first = await runOnce("A", root);

    if (first.succeeded) {
      console.log("\nFirst attempt succeeded — repeating once to check reproducibility.");
      const second = await runOnce("B", root);
      console.log("\n=== REPRODUCIBILITY ===");
      console.log(`Attempt A: succeeded=${first.succeeded}, correctly fixed=${first.fixedCorrectly}`);
      console.log(`Attempt B: succeeded=${second.succeeded}, correctly fixed=${second.fixedCorrectly}`);
    } else {
      console.log("\nFirst attempt did not succeed — reporting honestly, not repairing the model's output manually.");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error("\nSMOKE TEST SCRIPT FAILED:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
