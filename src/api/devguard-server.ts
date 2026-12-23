import { randomUUID } from "node:crypto";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { AgentRegistry } from "../orchestration/agent-registry";
import { registerAllDevguardAgents } from "../orchestration/agent-definitions";
import { EngineeringWorkflowCoordinator } from "../orchestration/engineering-coordinator";
import { ENGINEERING_WORKFLOW_DEFINITION } from "../orchestration/engineering-workflow";
import { AgentExecutionAdapter } from "../orchestration/agent-execution-adapter";
import { FakeAgentExecutionBackend } from "../orchestration/execution/fake-agent-execution-backend";
import { OrchestrationTransactionCoordinator } from "../orchestration/persistence/orchestration-transaction-coordinator";
import { SqliteExecutionStore } from "../orchestration/persistence/sqlite-execution-store";
import { SqliteWorkflowStore } from "../orchestration/persistence/sqlite-store";
import { WorkflowExecutionOrchestrator } from "../orchestration/workflow-execution-orchestrator";
import { RecoveryReconciler } from "../orchestration/recovery-reconciler";
import { WorkflowStateSchema } from "../orchestration/contracts/workflow";
import {
  CreateSimulationSchema,
  HumanApprovalSchema,
  SimulationStore,
  SimulationWorktreeManager,
  Stage412DebateService,
  SimulationService,
  type CandidateGenerationBackend,
} from "../orchestration/stage-4-12";

export interface DevguardServerOptions {
  readonly port?: number;
  readonly host?: string;
  readonly databasePath?: string;
  readonly candidateBackend?: CandidateGenerationBackend;
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(JSON.stringify(body, null, 2));
}

function sendError(response: ServerResponse, error: unknown): void {
  json(response, error instanceof NotFoundError ? 404 : 400, {
    error: error instanceof Error ? error.message : String(error),
  });
}

class NotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotFoundError";
  }
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  let text = "";
  request.setEncoding("utf8");
  for await (const chunk of request) text += chunk;
  if (text.length === 0) return {};
  text = text.replace(/^\uFEFF/, "").trim();
  if (text.startsWith('\\"')) text = text.replace(/\\"/g, '"');
  const parsed = JSON.parse(text);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

export async function startDevguardServer(options: DevguardServerOptions = {}): Promise<{
  readonly server: Server;
  readonly close: () => Promise<void>;
}> {
  const port = options.port ?? 4173;
  const host = options.host ?? "127.0.0.1";
  const databasePath = resolve(options.databasePath ?? join(process.cwd(), "runs", "devguard-demo.sqlite"));
  await mkdir(join(process.cwd(), "runs"), { recursive: true });
  await mkdir(join(process.cwd(), "artifacts", "final-submission"), { recursive: true });

  const registry = new AgentRegistry();
  registerAllDevguardAgents(registry);
  const transaction = new OrchestrationTransactionCoordinator(databasePath);
  const workflowStore = new SqliteWorkflowStore(transaction.rawDatabase());
  const executionStore = new SqliteExecutionStore(transaction.rawDatabase());
  let executionNumber = 0;
  const orchestrator = new WorkflowExecutionOrchestrator(
    registry,
    transaction,
    () => new Date().toISOString(),
    () => `demo-execution-${++executionNumber}`,
  );

  const backend = new FakeAgentExecutionBackend((request) => ({
    outcome: "succeeded",
    output: {
      stepId: request.stepId,
      task: String(request.input),
      evidence: "deterministic_demo_backend",
      findings: [],
      verdict: request.stepId === "code-review" ? "APPROVE" : "success",
    },
  }));
  const adapter = new AgentExecutionAdapter(orchestrator, backend);
  const backends = new Map(
    ENGINEERING_WORKFLOW_DEFINITION.steps.map((step) => [step.agentId, backend]),
  );
  const recovery = new RecoveryReconciler(transaction, workflowStore, executionStore);
  const engineering = new EngineeringWorkflowCoordinator({
    orchestrator,
    adapter,
    coordinator: transaction,
    backends,
    recoveryReconciler: recovery,
  });
  const simulationStore = new SimulationStore(transaction.rawDatabase());
  const simulationWorktrees = new SimulationWorktreeManager(process.cwd());
  const simulationService = new SimulationService(
    simulationStore,
    simulationWorktrees,
    options.candidateBackend,
  );
  const debateService = new Stage412DebateService(simulationStore);

  const listWorkflows = () => {
    const rows = transaction.rawDatabase().prepare(`
      SELECT workflow_run_id, status, created_at, updated_at, revision, state_json
      FROM workflow_runs ORDER BY created_at DESC
    `).all() as Array<Record<string, unknown>>;
    return rows.map((row) => {
      const state = JSON.parse(String(row.state_json));
      return {
        workflowRunId: row.workflow_run_id,
        status: row.status,
        revision: row.revision,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        completedStepIds: state.completedStepIds,
        nextStepId: state.nextStepId,
        task: state.task ?? null,
      };
    });
  };

  const workflowDetails = (workflowRunId: string) => {
    const record = workflowStore.getWorkflowState(workflowRunId);
    const executions = executionStore.listExecutionsByWorkflow(workflowRunId);
    const events = workflowStore.getLifecycleEvents(workflowRunId, 0);
    return {
      ...record,
      executions,
      events,
    };
  };

  const dashboardPath = resolve(join(process.cwd(), "frontend", "dashboard", "index.html"));

  const server = createServer((request, response) => {
    void (async () => {
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
    try {
      if (request.method === "GET" && url.pathname === "/") {
        const html = await readFile(dashboardPath, "utf8");
        response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        response.end(html);
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/health") {
        json(response, 200, {
          status: "ok",
          mode: "deterministic-demo",
          database: databasePath,
          timestamp: new Date().toISOString(),
        });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/agents") {
        json(response, 200, {
          count: registry.getAll().length,
          agents: registry.getAll().map((agent) => ({
            id: agent.id,
            role: agent.role,
            enabled: agent.enabled,
            capabilities: agent.capabilities,
          })),
        });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/workflows") {
        json(response, 200, { count: listWorkflows().length, workflows: listWorkflows() });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/workflows") {
        const body = await readJson(request);
        const task = typeof body.task === "string" ? body.task.trim() : "";
        if (!task) throw new Error("task is required");
        const workflowRunId = `devguard-demo-${randomUUID()}`;
        const timestamp = new Date().toISOString();
        engineering.createWorkflow({
          workflowRunId,
          definition: ENGINEERING_WORKFLOW_DEFINITION,
          state: WorkflowStateSchema.parse({
            workflowId: ENGINEERING_WORKFLOW_DEFINITION.id,
            workflowRunId,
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
            startedAt: timestamp,
            updatedAt: timestamp,
          }),
        });
        // Persist the task in a workflow event without changing workflow state.
        const record = workflowStore.getWorkflowState(workflowRunId);
        const events = workflowStore.getLifecycleEvents(workflowRunId, 0);
        const nextSequence = events.reduce((max, event) => Math.max(max, event.sequence), 0) + 1;
        workflowStore.appendLifecycleEvents({
          workflowRunId,
          expectedNextSequence: nextSequence,
          events: [{
            type: "workflow.started",
            eventId: `${workflowRunId}-task`,
            workflowId: ENGINEERING_WORKFLOW_DEFINITION.id,
            workflowRunId,
            sequence: nextSequence,
            timestamp,
            payload: { message: task },
          }],
        });
        void record;
        json(response, 201, { workflowRunId, task, status: "running", nextStepId: "requirements" });
        return;
      }

      if (request.method === "POST" && url.pathname === "/api/simulations") {
        const body = await readJson(request);
        const parsed = CreateSimulationSchema.parse(body);
        const simulation = await simulationService.create(parsed);
        json(response, 201, simulation);
        return;
      }

      const simulationMatch = url.pathname.match(/^\/api\/simulations\/([^/]+)$/);
      if (request.method === "GET" && simulationMatch) {
        const simulationId = decodeURIComponent(simulationMatch[1]);
        try {
          json(response, 200, simulationStore.getSimulation(simulationId));
        } catch (error) {
          throw new NotFoundError(error instanceof Error ? error.message : "Simulation not found");
        }
        return;
      }

      const simulationCandidatesMatch = url.pathname.match(/^\/api\/simulations\/([^/]+)\/candidates$/);
      if (request.method === "GET" && simulationCandidatesMatch) {
        const simulationId = decodeURIComponent(simulationCandidatesMatch[1]);
        json(response, 200, { candidates: simulationStore.listCandidates(simulationId) });
        return;
      }

      const candidateValidationsMatch = url.pathname.match(/^\/api\/simulations\/([^/]+)\/candidates\/([^/]+)\/validations$/);
      if (request.method === "GET" && candidateValidationsMatch) {
        const candidateId = decodeURIComponent(candidateValidationsMatch[2]);
        const candidate = simulationStore.listCandidates(decodeURIComponent(candidateValidationsMatch[1]))
          .find((item) => item.candidateId === candidateId);
        if (!candidate) throw new NotFoundError("Candidate not found");
        json(response, 200, { candidateId, validations: simulationStore.listValidations(candidateId) });
        return;
      }

      const candidateRankingsMatch = url.pathname.match(/^\/api\/simulations\/([^/]+)\/rankings$/);
      if (request.method === "GET" && candidateRankingsMatch) {
        const simulationId = decodeURIComponent(candidateRankingsMatch[1]);
        json(response, 200, { rankings: simulationStore.listRankings(simulationId) });
        return;
      }

      if (request.method === "POST" && url.pathname === "/api/debates") {
        const body = await readJson(request);
        const simulationId = typeof body.simulationId === "string" ? body.simulationId : "";
        const candidateId = typeof body.candidateId === "string" ? body.candidateId : "";
        if (!simulationId || !candidateId) throw new Error("simulationId and candidateId are required");
        json(response, 201, debateService.start(simulationId, candidateId));
        return;
      }

      const debateMatch = url.pathname.match(/^\/api\/debates\/([^/]+)$/);
      if (request.method === "GET" && debateMatch) {
        const debateId = decodeURIComponent(debateMatch[1]);
        try {
          json(response, 200, simulationStore.getDebate(debateId));
        } catch (error) {
          throw new NotFoundError(error instanceof Error ? error.message : "Debate not found");
        }
        return;
      }

      if (request.method === "POST" && url.pathname === "/api/selections/approve") {
        const body = await readJson(request);
        const parsed = HumanApprovalSchema.parse(body);
        json(response, 200, simulationStore.recordHumanApproval(parsed));
        return;
      }

      const workflowMatch = url.pathname.match(/^\/api\/workflows\/([^/]+)$/);
      if (request.method === "GET" && workflowMatch) {
        json(response, 200, workflowDetails(decodeURIComponent(workflowMatch[1])));
        return;
      }
      const continueMatch = url.pathname.match(/^\/api\/workflows\/([^/]+)\/continue$/);
      if (request.method === "POST" && continueMatch) {
        const workflowRunId = decodeURIComponent(continueMatch[1]);
        const record = workflowStore.getWorkflowState(workflowRunId);
        const completed = new Set(record.state.completedStepIds);
        const steps = ENGINEERING_WORKFLOW_DEFINITION.steps;

        for (const step of steps.slice(0, 4)) {
          if (completed.has(step.id)) continue;
          await engineering.executeStep({
            workflowRunId,
            stepId: step.id,
            correlationId: `${workflowRunId}-${step.id}`,
            stepInput: { task: String((await readWorkflowTask(workflowRunId, workflowStore)) ?? ""), stepId: step.id },
          });
          completed.add(step.id);
        }

        const result = await engineering.continueFromDeveloperSuccess({
          workflowRunId,
          correlationId: `${workflowRunId}-continuation`,
          inputForStep: (stepId) => ({ stepId }),
          maxSteps: Number(url.searchParams.get("maxSteps") ?? 11),
        });
        json(response, 200, { result, workflow: workflowDetails(workflowRunId) });
        return;
      }
      const evidenceMatch = url.pathname.match(/^\/api\/workflows\/([^/]+)\/evidence$/);
      if (request.method === "GET" && evidenceMatch) {
        const workflowRunId = decodeURIComponent(evidenceMatch[1]);
        const details = workflowDetails(workflowRunId);
        const packageDir = join(process.cwd(), "artifacts", "final-submission", "demo-evidence");
        await mkdir(packageDir, { recursive: true });
        const jsonPath = join(packageDir, `${workflowRunId}.json`);
        const markdownPath = join(packageDir, `${workflowRunId}.md`);
        await writeFile(jsonPath, JSON.stringify(details, null, 2), "utf8");
        const task = readWorkflowTaskFromEvents(details.events);
        const markdown = `# DEVGUARD Evidence Package\n\n` +
          `- Workflow: ${workflowRunId}\n- Status: ${details.state.status}\n- Task: ${task}\n- Mode: deterministic-demo\n\n` +
          `## Completed steps\n\n${details.state.completedStepIds.map((stepId: string) => `- ${stepId}`).join("\n") || "- None"}\n\n` +
          `## Persisted executions\n\n${details.executions.map((item: { execution: { stepId: string; status: string } }) => `- ${item.execution.stepId}: ${item.execution.status}`).join("\n") || "- None"}\n\n` +
          `## Limitations\n\n- Deterministic fake backend; no live model evidence.\n- Human approval and production deployment are not authorized.\n`;
        await writeFile(markdownPath, markdown, "utf8");
        json(response, 200, { workflow: details, artifacts: { json: jsonPath, markdown: markdownPath } });
        return;
      }

      json(response, 404, { error: "Not found" });
    } catch (error) {
      sendError(response, error);
    }
    })();
  });

  await new Promise<void>((resolveStarted, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolveStarted());
  });
  const address = server.address();
  console.log(`DEVGUARD AI demo: http://${host}:${typeof address === "object" && address ? address.port : port}`);
  console.log(`SQLite: ${databasePath}`);

  return {
    server,
    close: async () => {
      await new Promise<void>((resolveClose, reject) => {
        server.close((error) => error ? reject(error) : resolveClose());
      });
      transaction.close();
    },
  };
}

async function readWorkflowTask(workflowRunId: string, workflowStore: SqliteWorkflowStore): Promise<string | null> {
  const events = workflowStore.getLifecycleEvents(workflowRunId, 0);
  return readWorkflowTaskFromEvents(events);
}

function readWorkflowTaskFromEvents(events: readonly { payload?: unknown }[]): string | null {
  for (const event of events) {
    if (typeof event.payload === "object" && event.payload !== null &&
      "task" in event.payload && typeof (event.payload as Record<string, unknown>).task === "string") {
      return (event.payload as Record<string, unknown>).task as string;
    }
    if (typeof event.payload === "object" && event.payload !== null &&
      "message" in event.payload && typeof (event.payload as Record<string, unknown>).message === "string") {
      return (event.payload as Record<string, unknown>).message as string;
    }
  }
  return null;
}
