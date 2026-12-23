import "dotenv/config";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AgentRegistry } from "../src/orchestration/agent-registry";
import { DEVELOPER_AGENT_ID, registerAllDevguardAgents } from "../src/orchestration/agent-definitions";
import { ENGINEERING_WORKFLOW_DEFINITION } from "../src/orchestration/engineering-workflow";
import { EngineeringWorkflowCoordinator } from "../src/orchestration/engineering-coordinator";
import { OrchestrationTransactionCoordinator } from "../src/orchestration/persistence/orchestration-transaction-coordinator";
import { SqliteApprovalStore } from "../src/orchestration/persistence/sqlite-approval-store";
import { SqliteExecutionStore } from "../src/orchestration/persistence/sqlite-execution-store";
import { WorkflowExecutionOrchestrator } from "../src/orchestration/workflow-execution-orchestrator";
import { AgentExecutionAdapter } from "../src/orchestration/agent-execution-adapter";
import { FakeAgentExecutionBackend } from "../src/orchestration/execution/fake-agent-execution-backend";
import { ProductAnalystBackend } from "../src/orchestration/execution/product-analyst-backend";
import { ArchitectureAnalystBackend } from "../src/orchestration/execution/architecture-analyst-backend";
import { StructuredEditCodingBackend } from "../src/orchestration/execution/structured-edit-coding-backend";
import { WorkflowStateSchema } from "../src/orchestration/contracts/workflow";

function git(args: readonly string[], cwd: string): string {
  return execFileSync("git", [...args], { cwd, encoding: "utf8", windowsHide: true });
}

async function main(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "devguard-engineering-coordinator-smoke-"));
  const repositoryRoot = join(root, "repository");
  const worktreeRoot = join(root, "developer-worktree");
  const databasePath = join(root, "workflow.db");
  mkdirSync(repositoryRoot, { recursive: true });
  git(["init", "-q", "-b", "trunk"], repositoryRoot);
  git(["config", "core.autocrlf", "false"], repositoryRoot);
  git(["config", "user.email", "smoke@example.com"], repositoryRoot);
  git(["config", "user.name", "DEVGUARD Smoke"], repositoryRoot);
  writeFileSync(join(repositoryRoot, "app.txt"), "before\nbaseline\nafter\n", "utf8");
  git(["add", "app.txt"], repositoryRoot);
  git(["commit", "-q", "-m", "baseline"], repositoryRoot);
  git(["worktree", "add", "-b", "developer-smoke", worktreeRoot, "trunk"], repositoryRoot);
  mkdirSync(join(repositoryRoot, "src"), { recursive: true });
  writeFileSync(join(repositoryRoot, "src", "password-reset.ts"), "export const passwordReset = true;\n", "utf8");
  git(["add", "src/password-reset.ts"], repositoryRoot);
  git(["commit", "-q", "-m", "add password reset module"], repositoryRoot);

  let coordinator: OrchestrationTransactionCoordinator | undefined;
  try {
    const registry = new AgentRegistry();
    registerAllDevguardAgents(registry);
    coordinator = new OrchestrationTransactionCoordinator(databasePath);
    const orchestrator = new WorkflowExecutionOrchestrator(registry, coordinator);
    const product = new AgentExecutionAdapter(orchestrator, new ProductAnalystBackend());
    const architecture = new AgentExecutionAdapter(orchestrator, new ArchitectureAnalystBackend({ repositoryRoot }));
    const planning = new AgentExecutionAdapter(orchestrator, new FakeAgentExecutionBackend(() => ({
      outcome: "succeeded",
      output: { plan: "persisted", risks: [] },
    })));

    const approvals = new SqliteApprovalStore(coordinator.rawDatabase());
    const engineering = new EngineeringWorkflowCoordinator({
      orchestrator,
      adapter: product,
      coordinator,
      backends: new Map(),
      approvalStore: approvals,
      approvalRequiredStepId: "manager-plan",
      approvalFactory: (workflowRunId, stepId) => `${workflowRunId}-${stepId}-approval`,
      clock: () => new Date().toISOString(),
    });
    engineering.createWorkflow({
      workflowRunId: "engineering-coordinator-smoke",
      definition: ENGINEERING_WORKFLOW_DEFINITION,
      state: WorkflowStateSchema.parse({
        workflowId: ENGINEERING_WORKFLOW_DEFINITION.id,
        workflowRunId: "engineering-coordinator-smoke",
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
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    });

    const requirement =
      "Users should be able to request a password reset. " +
      "The reset token should expire after one hour. " +
      "The user should be able to use the reset token to set a new password.";
    const productResult = await product.execute({
      workflowRunId: "engineering-coordinator-smoke",
      stepId: "requirements",
      correlationId: "coordinator-product",
      input: requirement,
    });
    if (productResult.status !== "succeeded") throw new Error(`Product Analyst did not succeed: ${JSON.stringify(productResult.status === "failed" ? productResult.execution.error : productResult)}`);

    const architectureResult = await architecture.execute({
      workflowRunId: "engineering-coordinator-smoke",
      stepId: "architecture-impact",
      correlationId: "coordinator-architecture",
      input: requirement,
    });
    if (architectureResult.status !== "succeeded") {
      throw new Error(`Architecture Analyst did not succeed: ${architectureResult.status} ${
        architectureResult.status === "failed" ? JSON.stringify(architectureResult.execution.error) : ""
      }`);
    }

    const planningResult = await planning.execute({
      workflowRunId: "engineering-coordinator-smoke",
      stepId: "manager-plan",
      correlationId: "coordinator-manager-plan",
      input: { approvedPlanRequired: true },
    });
    if (planningResult.status !== "succeeded") throw new Error(`Planning did not succeed: ${planningResult.status}`);

    const approvalId = engineering.requestPlanningApproval(
      "engineering-coordinator-smoke",
      "manager-plan",
      { expiresAt: "2099-01-01T00:00:00Z" },
    );
    if (engineering.reconstruct("engineering-coordinator-smoke").status !== "awaiting_approval") {
      throw new Error("Workflow did not enter awaiting_approval");
    }

    coordinator.close();
    coordinator = undefined;

    coordinator = new OrchestrationTransactionCoordinator(databasePath);
    const pendingApprovals = new SqliteApprovalStore(coordinator.rawDatabase());
    const pending = pendingApprovals.get(approvalId);
    if (pending.outcome !== "pending") throw new Error(`Approval is not pending after reopen: ${pending.outcome}`);

    const developerBackend = new StructuredEditCodingBackend({
      workspaceRoot: worktreeRoot,
      repositoryRoot,
      approvedPaths: ["app.txt"],
      expectedBehavior: "Replace baseline with developer-smoke.",
      acceptanceCriteria: ["app.txt contains developer-smoke"],
    });
    const pendingRegistry = new AgentRegistry();
    registerAllDevguardAgents(pendingRegistry);
    const pendingOrchestrator = new WorkflowExecutionOrchestrator(pendingRegistry, coordinator);
    const pendingEngineering = new EngineeringWorkflowCoordinator({
      orchestrator: pendingOrchestrator,
      adapter: new AgentExecutionAdapter(pendingOrchestrator, developerBackend),
      coordinator,
      backends: new Map([[DEVELOPER_AGENT_ID, developerBackend]]),
      approvalStore: pendingApprovals,
      approvalRequiredStepId: "manager-plan",
    });
    if (pendingEngineering.reconstruct("engineering-coordinator-smoke").status !== "awaiting_approval") {
      throw new Error("Reconstructed workflow did not preserve its pending approval state");
    }
    let prematureDeveloperBlocked = false;
    try {
      await pendingEngineering.executeStep({
        workflowRunId: "engineering-coordinator-smoke",
        stepId: "development",
        correlationId: "coordinator-developer-before-approval",
        stepInput: "Replace baseline.",
      });
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("awaiting approval")) throw error;
      prematureDeveloperBlocked = true;
    }
    if (!prematureDeveloperBlocked) throw new Error("Developer execution was not blocked while approval was pending");
    coordinator.close();
    coordinator = undefined;

    coordinator = new OrchestrationTransactionCoordinator(databasePath);
    const decisionApprovals = new SqliteApprovalStore(coordinator.rawDatabase());
    decisionApprovals.decide({
      approvalId,
      outcome: "approved",
      decidedBy: "smoke-human",
      decidedAt: new Date().toISOString(),
    });
    coordinator.close();
    coordinator = undefined;

    coordinator = new OrchestrationTransactionCoordinator(databasePath);
    const resumedApprovals = new SqliteApprovalStore(coordinator.rawDatabase());
    if (resumedApprovals.get(approvalId).outcome !== "approved") {
      throw new Error("Approved decision was not persisted across SQLite reopen");
    }
    const resumedRegistry = new AgentRegistry();
    registerAllDevguardAgents(resumedRegistry);
    const resumedOrchestrator = new WorkflowExecutionOrchestrator(resumedRegistry, coordinator);
    const reopenedEngineering = new EngineeringWorkflowCoordinator({
      orchestrator: resumedOrchestrator,
      adapter: new AgentExecutionAdapter(resumedOrchestrator, developerBackend),
      coordinator,
      backends: new Map([[DEVELOPER_AGENT_ID, developerBackend]]),
      approvalStore: resumedApprovals,
      approvalRequiredStepId: "manager-plan",
    });
    if (reopenedEngineering.reconstruct("engineering-coordinator-smoke").status !== "awaiting_approval") {
      throw new Error("Reconstructed workflow did not preserve its approval-blocked state");
    }
    reopenedEngineering.resumeAfterApproval("engineering-coordinator-smoke", approvalId);
    const nextStep = reopenedEngineering.inspectNextStep("engineering-coordinator-smoke");
    if (nextStep !== "development") throw new Error(`Expected Developer to be next, found "${nextStep}"`);
    const developer = await reopenedEngineering.executeStep({
      workflowRunId: "engineering-coordinator-smoke",
      stepId: "development",
      correlationId: "coordinator-developer",
      stepInput: "Replace the exact oldText \"baseline\" in app.txt with \"developer-smoke\".",
    });
    if (developer.status !== "succeeded") {
      throw new Error(`Developer coordinator step did not succeed: ${developer.status}`);
    }
    const developerDiff = git(["diff", "--", "app.txt"], worktreeRoot);
    if (!developerDiff.includes("-baseline") || !developerDiff.includes("+developer-smoke")) {
      throw new Error(`Expected Developer change was not present in the real Git diff:\n${developerDiff}`);
    }
    if (readFileSync(join(worktreeRoot, "app.txt"), "utf8").replace(/\r\n/g, "\n") !== "before\ndeveloper-smoke\nafter\n") {
      throw new Error("Developer did not produce the expected app.txt content");
    }

    const approvalOutcome = resumedApprovals.get(approvalId).outcome;
    coordinator.close();
    coordinator = undefined;

    const verifyCoordinator = new OrchestrationTransactionCoordinator(databasePath);
    const workflow = verifyCoordinator.runInTransaction((context) =>
      context.workflow.getWorkflowState("engineering-coordinator-smoke"));
    const executionStore = new SqliteExecutionStore(databasePath);
    const developerExecution = executionStore.getExecution(developer.executionId);
    executionStore.close();
    verifyCoordinator.close();

    console.log(JSON.stringify({
      product: productResult.status,
      productExecutionId: productResult.executionId,
      architecture: architectureResult.status,
      architectureExecutionId: architectureResult.executionId,
      approvalId,
      approvalOutcome,
      developer: developer.status,
      developerExecutionId: developer.executionId,
      developerAttempt: developerExecution.execution.attempt,
      developerParentExecutionId: developerExecution.execution.parentExecutionId ?? null,
      developerStatusPersisted: developerExecution.execution.status,
      developerDiff,
      developerChange: readFileSync(join(worktreeRoot, "app.txt"), "utf8"),
      workflowStatus: workflow.state.status,
      workflowNextStepId: workflow.state.nextStepId,
      completedStepIds: workflow.state.completedStepIds,
    }, null, 2));
  } finally {
    try { coordinator?.close(); } catch { /* preserve primary smoke error */ }
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
