/**
 * Manual live smoke test for Stage 4.6.2 (Omega read_file tool proof).
 *
 * NOT run by `npm test`/`npm run build` — requires a live local Ollama
 * server with qwen2.5-coder:7b pulled. Run manually:
 *
 *   npx tsx scripts/smoke-test-omega-readonly-coding.ts
 *
 * Plants a harmless known value in a disposable sample repo's file, asks
 * the agent to read it and report the exact value, and records every piece
 * of evidence required by Stage 4.6.2 Step 6 — never trusting final_text
 * alone as proof a tool was actually called.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OmegaReadOnlyCodingBackend } from "../src/orchestration/execution/omega-readonly-coding-backend";
import { AgentExecutionAdapter } from "../src/orchestration/agent-execution-adapter";
import { AgentRegistry } from "../src/orchestration/agent-registry";
import { OrchestrationTransactionCoordinator } from "../src/orchestration/persistence/orchestration-transaction-coordinator";
import { SqliteWorkflowStore } from "../src/orchestration/persistence/sqlite-store";
import { SqliteExecutionStore } from "../src/orchestration/persistence/sqlite-execution-store";
import { WorkflowExecutionOrchestrator } from "../src/orchestration/workflow-execution-orchestrator";
import { WorkflowDefinitionSchema, WorkflowStateSchema } from "../src/orchestration/contracts/workflow";

const PLANTED_VALUE = "DEVGUARD_PROOF_7f3a21";

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

async function main(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "devguard-omega-readonly-smoke-"));
  let coordinator: OrchestrationTransactionCoordinator | undefined;
  try {
    const repoDir = join(root, "sample-repo");
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(repoDir, "secret-note.txt"), `The code is: ${PLANTED_VALUE}\n`, "utf8");
    git(["init", "-q", "-b", "main"], repoDir);
    git(["config", "user.email", "smoke@example.com"], repoDir);
    git(["config", "user.name", "Smoke"], repoDir);
    git(["add", "."], repoDir);
    git(["commit", "-q", "-m", "Initial sample"], repoDir);

    const worktreeDir = join(root, "worktree");
    git(["worktree", "add", "-b", "experiment/readonly", worktreeDir, "main"], repoDir);

    console.log("Git status BEFORE the run:", git(["status", "--porcelain"], worktreeDir).trim() || "(clean)");

    const registry = new AgentRegistry();
    registry.register({
      id: "readonly-investigator", role: "Developer", version: "1.0.0", description: "Reads files only.",
      inputSchemaId: "r.input", outputSchemaId: "r.output",
      executionPolicy: { timeoutMs: 120_000, maxAttempts: 1 }, enabled: true,
    });

    const definition = WorkflowDefinitionSchema.parse({
      id: "readonly-proof", name: "Read-only proof", version: "1.0.0",
      steps: [{ id: "read", name: "Read", agentId: "readonly-investigator", dependencies: [] }],
    });
    const timestamp = new Date().toISOString();
    const databasePath = join(root, "workflow.db");
    const seed = new SqliteWorkflowStore(databasePath);
    seed.createWorkflowRun({
      workflowRunId: "readonly-run-1",
      definition,
      state: WorkflowStateSchema.parse({
        workflowId: "readonly-proof", workflowRunId: "readonly-run-1", status: "running",
        currentStepId: null, nextStepId: "read", completedStepIds: [],
        stepStates: [{ stepId: "read", status: "pending", attemptCount: 0 }],
        pendingApprovalId: null, startedAt: timestamp, updatedAt: timestamp,
      }),
    });
    seed.close();

    coordinator = new OrchestrationTransactionCoordinator(databasePath);
    const orchestrator = new WorkflowExecutionOrchestrator(registry, coordinator);
    const backend = new OmegaReadOnlyCodingBackend({ workspaceRoot: worktreeDir });
    const adapter = new AgentExecutionAdapter(orchestrator, backend);

    console.log("\nRunning: ask the agent to read secret-note.txt and report the exact code.");
    const result = await adapter.execute({
      workflowRunId: "readonly-run-1",
      stepId: "read",
      correlationId: "smoke-corr-1",
      input: "Read the file secret-note.txt using the read_file tool and report the exact code it contains.",
    });

    console.log("\nAdapter result status:", result.status);
    console.log("Provider/model: ollama / qwen2.5-coder:7b (OmegaReadOnlyCodingBackend's only allowed route)");

    if (result.status !== "succeeded") {
      console.log("Execution error:", JSON.stringify(result.status === "failed" ? result.execution.error : result, null, 2));
      throw new Error(`Expected a succeeded execution, got "${result.status}"`);
    }

    const output = result.execution.output as {
      content: string; toolCallCount: number; readFileCallCount: number; readFileSuccessCount: number;
    };
    console.log("\nEvidence recorded by the backend (not the model's self-report):");
    console.log("  toolCallCount:", output.toolCallCount);
    console.log("  readFileCallCount:", output.readFileCallCount);
    console.log("  readFileSuccessCount:", output.readFileSuccessCount);
    console.log("  final_text (model's own answer):", JSON.stringify(output.content));

    console.log("\nActual filesystem state after the run:");
    const fileStillPresent = readFileSync(join(worktreeDir, "secret-note.txt"), "utf8");
    console.log("  secret-note.txt content unchanged:", fileStillPresent.includes(PLANTED_VALUE));
    console.log("Git status AFTER the run:", git(["status", "--porcelain"], worktreeDir).trim() || "(clean, no mutation occurred)");

    console.log("\n=== VERDICT ===");
    if (output.readFileCallCount < 1 || output.readFileSuccessCount < 1) {
      console.log("FAILURE: the model never made a real, successful read_file tool call (readFileCallCount/readFileSuccessCount < 1).");
      console.log("Per Stage 4.6.2 Step 4, final_text is NOT accepted as proof on its own.");
      process.exitCode = 1;
      return;
    }
    const grounded = output.content.includes(PLANTED_VALUE);
    console.log(`Real read_file tool call confirmed (ok=true). Final answer grounded in the planted value: ${grounded}`);
    if (!grounded) {
      console.log("FAILURE: a tool call happened, but the final answer does not contain the planted value.");
      process.exitCode = 1;
      return;
    }
    console.log("SUCCESS: Qwen2.5-Coder 7B invoked the real read_file tool and reported a grounded finding.");
  } finally {
    coordinator?.close();
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error("\nSMOKE TEST FAILED:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
