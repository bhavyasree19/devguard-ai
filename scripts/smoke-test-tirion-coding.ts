/**
 * Manual live smoke test for Stage 4.5 (Tirion coding backend integration).
 *
 * NOT run by `npm test` or `npm run build` — it requires a live local
 * Ollama server with qwen2.5-coder:7b pulled, and a real `tirion`/`git`
 * executable on PATH. Run it explicitly:
 *
 *   npm.cmd run smoke:tirion
 *
 * No pre-existing "ShopSphere" project exists in this environment (checked
 * before writing this script). A minimal, disposable sample repository
 * named "shopsphere" is created from scratch, entirely under a temp
 * directory, specifically so this experiment never touches devguard-ai's
 * own source or any real project.
 *
 * Demonstrates: DEVGUARD (WorkflowExecutionOrchestrator) -> AgentExecutionAdapter
 * -> TirionCodingBackend -> Tirion CLI -> local Ollama, with the result
 * persisted through SQLite, in two phases:
 *   1. Analysis-only (allowFileEdits: false) — must not touch any file.
 *   2. One controlled fix (allowFileEdits: true) — the actual diff is
 *      printed and checked; nothing here trusts the agent's self-report.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRegistry } from "../src/orchestration/agent-registry";
import { OrchestrationTransactionCoordinator } from "../src/orchestration/persistence/orchestration-transaction-coordinator";
import { SqliteWorkflowStore } from "../src/orchestration/persistence/sqlite-store";
import { SqliteExecutionStore } from "../src/orchestration/persistence/sqlite-execution-store";
import { WorkflowExecutionOrchestrator } from "../src/orchestration/workflow-execution-orchestrator";
import { AgentExecutionAdapter } from "../src/orchestration/agent-execution-adapter";
import { TirionCodingBackend } from "../src/orchestration/execution/tirion-coding-backend";
import { WorkflowDefinitionSchema, WorkflowStateSchema } from "../src/orchestration/contracts/workflow";

const PROMPT = "Inspect the ShopSphere project and identify one small, clearly reproducible " +
  "code-quality issue. Explain the root cause and propose a minimal fix.";
const FIX_PROMPT = `${PROMPT} Then apply exactly that minimal fix to the one file involved. ` +
  "Do not touch any other file. Do not run git commit, git push, or any other git history command.";

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function setUpShopSphereRepo(root: string): string {
  const repoDir = join(root, "shopsphere");
  mkdirSync(join(repoDir, "src"), { recursive: true });
  // The one deliberately-planted, clearly reproducible issue: an unused
  // constant. Verified by construction, not guessed at: grep confirms it
  // below before the experiment runs.
  writeFileSync(
    join(repoDir, "src", "pricing.js"),
    [
      "const UNUSED_DISCOUNT_LABEL = \"SUMMER_SALE\";",
      "",
      "function applyTax(price, taxRate) {",
      "  return price + price * taxRate;",
      "}",
      "",
      "module.exports = { applyTax };",
      "",
    ].join("\n"),
    "utf8",
  );
  git(["init", "-q", "-b", "main"], repoDir);
  git(["config", "user.email", "smoke-test@example.com"], repoDir);
  git(["config", "user.name", "Smoke Test"], repoDir);
  git(["add", "."], repoDir);
  git(["commit", "-q", "-m", "Initial ShopSphere sample"], repoDir);
  return repoDir;
}

async function runPhase(
  label: string,
  repoDir: string,
  branch: string,
  worktreeDir: string,
  databasePath: string,
  prompt: string,
  allowFileEdits: boolean,
): Promise<{ status: string; output: unknown }> {
  console.log(`\n=== Phase: ${label} (allowFileEdits=${allowFileEdits}) ===`);
  git(["worktree", "add", "-b", branch, worktreeDir, "main"], repoDir);

  const registry = new AgentRegistry();
  registry.register({
    id: "shopsphere-developer", role: "Developer", version: "1.0.0", description: "Inspects ShopSphere.",
    inputSchemaId: "d.input", outputSchemaId: "d.output",
    executionPolicy: { timeoutMs: 300_000, maxAttempts: 1 }, enabled: true,
  });

  const definition = WorkflowDefinitionSchema.parse({
    id: "shopsphere-review", name: "ShopSphere review", version: "1.0.0",
    steps: [{ id: "review", name: "Review", agentId: "shopsphere-developer", dependencies: [] }],
  });
  const timestamp = new Date().toISOString();
  const seed = new SqliteWorkflowStore(databasePath);
  seed.createWorkflowRun({
    workflowRunId: `shopsphere-${label}`,
    definition,
    state: WorkflowStateSchema.parse({
      workflowId: "shopsphere-review", workflowRunId: `shopsphere-${label}`, status: "running",
      currentStepId: null, nextStepId: "review", completedStepIds: [],
      stepStates: [{ stepId: "review", status: "pending", attemptCount: 0 }],
      pendingApprovalId: null, startedAt: timestamp, updatedAt: timestamp,
    }),
  });
  seed.close();

  const coordinator = new OrchestrationTransactionCoordinator(databasePath);
  try {
    const orchestrator = new WorkflowExecutionOrchestrator(registry, coordinator);
    const backend = new TirionCodingBackend({
      workingDirectory: worktreeDir,
      allowFileEdits,
      timeoutSeconds: 540,
    });
    const adapter = new AgentExecutionAdapter(orchestrator, backend);

    const result = await adapter.execute({
      workflowRunId: `shopsphere-${label}`,
      stepId: "review",
      correlationId: `corr-${label}`,
      input: prompt,
    });

    console.log(`  Adapter result status: ${result.status}`);
    if (result.status === "succeeded" || result.status === "failed") {
      console.log("  Execution output/error:", JSON.stringify(
        result.status === "succeeded" ? result.execution.output : result.execution.error,
        null,
        2,
      ));
    }
    return { status: result.status, output: result.status === "succeeded" ? result.execution.output : null };
  } finally {
    coordinator.close();
  }
}

async function main(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "devguard-tirion-smoke-"));
  try {
    const repoDir = setUpShopSphereRepo(root);
    const plantedIssue = execFileSync(
      "grep", ["-c", "UNUSED_DISCOUNT_LABEL", join(repoDir, "src", "pricing.js")],
      { encoding: "utf8" },
    ).trim();
    console.log(`Planted issue confirmed present (${plantedIssue} occurrence) before any agent run.`);

    console.log("Step 1/4: analysis-only phase (must not modify any file)");
    const analysisWorktree = join(root, "analysis-worktree");
    const analysisDb = join(root, "analysis", "workflow.db");
    const analysis = await runPhase(
      "analysis", repoDir, "experiment/analysis", analysisWorktree, analysisDb, PROMPT, false,
    );
    const statusAfterAnalysis = git(["status", "--porcelain"], analysisWorktree).trim();
    if (statusAfterAnalysis.length > 0) {
      throw new Error(
        `Analysis-only phase modified the working tree, which must never happen:\n${statusAfterAnalysis}`,
      );
    }
    console.log("  OK - analysis-only phase left the working tree clean (git status --porcelain is empty).");

    console.log("\nStep 2/4: controlled single-file fix phase");
    const fixWorktree = join(root, "fix-worktree");
    const fixDb = join(root, "fix", "workflow.db");
    const fix = await runPhase("fix", repoDir, "experiment/fix", fixWorktree, fixDb, FIX_PROMPT, true);

    console.log("\nStep 3/4: inspecting the ACTUAL diff (never trusting the agent's self-report)");
    const diffStat = git(["diff", "--stat"], fixWorktree).trim();
    const diffFull = git(["diff"], fixWorktree).trim();
    console.log("  git diff --stat:\n", diffStat || "(empty - no changes)");
    if (diffFull) {
      console.log("  git diff:\n", diffFull);
    }

    const changedFiles = git(["diff", "--name-only"], fixWorktree).trim().split("\n").filter(Boolean);
    if (changedFiles.length === 0) {
      console.log("  RESULT: the agent did not modify any file. Fix phase output was:", JSON.stringify(fix.output));
    } else if (changedFiles.length === 1 && changedFiles[0] === "src/pricing.js") {
      console.log("  RESULT: exactly one file changed (src/pricing.js), as scoped. Diff shown above is the ground truth.");
    } else {
      throw new Error(`Unexpected file(s) changed: ${changedFiles.join(", ")} (scope was src/pricing.js only)`);
    }

    console.log("\nStep 4/4: confirming no commit, push, or main-branch mutation occurred");
    const fixBranchLog = git(["log", "--oneline", "experiment/fix"], repoDir).trim().split("\n");
    const mainLog = git(["log", "--oneline", "main"], repoDir).trim().split("\n");
    console.log(`  experiment/fix has ${fixBranchLog.length} commit(s) (should be 1, the initial commit - no auto-commit).`);
    console.log(`  main has ${mainLog.length} commit(s) (should be 1, unchanged).`);
    if (fixBranchLog.length !== 1 || mainLog.length !== 1) {
      throw new Error("A commit was created automatically; this must never happen.");
    }
    console.log("  OK - no commits were created on either branch; the only change is the uncommitted working-tree diff shown above.");

    console.log("\nStep (persistence) - confirming DEVGUARD persisted both execution results via SQLite");
    for (const [label, dbPath] of [["analysis", analysisDb], ["fix", fixDb]] as const) {
      const executionStore = new SqliteExecutionStore(dbPath);
      const executions = executionStore.listExecutionsByWorkflow(`shopsphere-${label}`);
      executionStore.close();
      console.log(`  ${label}: ${executions.length} persisted execution record(s), status=${executions[0]?.execution.status}`);
    }

    console.log("\nSMOKE TEST PASSED (analysis-only made no changes; the fix phase's actual diff is shown above as ground truth)");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error("\nSMOKE TEST FAILED:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
