import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDevguardServer } from "../../../src/api/devguard-server";

describe("DEVGUARD demo API", () => {
  let directory: string;
  let running: Awaited<ReturnType<typeof startDevguardServer>> | undefined;
  let baseUrl: string;

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "devguard-api-"));
    running = await startDevguardServer({
      port: 0,
      host: "127.0.0.1",
      databasePath: join(directory, "demo.sqlite"),
      candidateBackend: {
        generate: async () => ({
          ok: false,
          code: "MODEL_UNAVAILABLE",
          detail: "Deterministic API test backend: local model unavailable.",
        }),
      },
    });
    const address = running.server.address();
    if (!address || typeof address === "string") throw new Error("Server did not bind a TCP address");
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    await running?.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it("serves health, ten agents, and a persisted deterministic eleven-step workflow", async () => {
    const health = await fetch(`${baseUrl}/api/health`).then((response) => response.json());
    expect(health).toMatchObject({ status: "ok", mode: "deterministic-demo" });

    const agents = await fetch(`${baseUrl}/api/agents`).then((response) => response.json());
    expect(agents.count).toBe(10);
    expect(agents.agents).toHaveLength(10);

    const createdResponse = await fetch(`${baseUrl}/api/workflows`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ task: "Verify API restart and workflow persistence" }),
    });
    expect(createdResponse.status).toBe(201);
    const created = await createdResponse.json();

    const continuedResponse = await fetch(`${baseUrl}/api/workflows/${created.workflowRunId}/continue`, {
      method: "POST",
    });
    expect(continuedResponse.status).toBe(200);
    const continued = await continuedResponse.json();
    expect(continued.workflow.state.status).toBe("completed");
    expect(continued.workflow.state.completedStepIds).toHaveLength(11);
    expect(continued.workflow.executions).toHaveLength(11);

    const workflowResponse = await fetch(`${baseUrl}/api/workflows/${created.workflowRunId}`);
    expect(workflowResponse.status).toBe(200);
    const workflow = await workflowResponse.json();
    expect(workflow.events.length).toBeGreaterThan(0);
  });

  it("creates, ranks, debates and persists a deterministic simulation without auto-approval", async () => {
    const proposal = {
      taskId: "stage-4-12-fixture",
      filesChanged: ["README.md"],
      diff: "diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-# DEVGUARD AI\n+# DEVGUARD AI Fixture Candidate\n",
      explanation: "Deterministic fixture candidate",
      assumptions: [],
      risks: ["fixture-only"],
    };
    const createdResponse = await fetch(`${baseUrl}/api/simulations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        task: "Verify Stage 4.12 deterministic candidate orchestration",
        requirements: ["Preserve existing behavior"],
        baseCommit: "working-repository",
        impactedFiles: ["README.md"],
        requiredRegressionTests: ["fixture.test"],
        maxCandidates: 1,
        candidates: [{
          candidateId: "fixture-candidate-a",
          description: "Fixture candidate A",
          proposal,
          securityFindings: ["none"],
          correctness: 90,
          codeQuality: 85,
          coverage: 80,
          performance: 70,
          complexity: 90,
        }],
      }),
    });
    expect(createdResponse.status).toBe(201);
    const simulation = await createdResponse.json();

    const candidateResponse = await fetch(`${baseUrl}/api/simulations/${simulation.simulationId}/candidates`);
    expect(candidateResponse.status).toBe(200);
    const candidateData = await candidateResponse.json();
    expect(candidateData.candidates).toHaveLength(1);

    const rankingResponse = await fetch(`${baseUrl}/api/simulations/${simulation.simulationId}/rankings`);
    expect(rankingResponse.status).toBe(200);
    const rankings = await rankingResponse.json();
    expect(rankings.rankings[0].selectionStatus).toBe("REQUIRES_HUMAN_APPROVAL");

    const debateResponse = await fetch(`${baseUrl}/api/debates`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        simulationId: simulation.simulationId,
        candidateId: "fixture-candidate-a",
      }),
    });
    expect(debateResponse.status).toBe(201);
    const debate = await debateResponse.json();
    expect(debate.verdict.humanReviewRequired).toBe(true);
    expect(debate.transcript).toHaveLength(5);

    const approvalResponse = await fetch(`${baseUrl}/api/selections/approve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        approvedBy: "qa-lead",
        candidateId: "fixture-candidate-a",
        reason: "Approved in the deterministic fixture test",
      }),
    });
    expect(approvalResponse.status).toBe(200);
    expect((await approvalResponse.json()).status).toBe("SELECTED");
  });

  it("reports model unavailable honestly when no candidates are supplied", async () => {
    const response = await fetch(`${baseUrl}/api/simulations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        task: "Check unavailable model behavior",
        requirements: [],
        baseCommit: "working-repository",
        impactedFiles: [],
        requiredRegressionTests: [],
        maxCandidates: 3,
        candidates: [],
      }),
    });
    expect(response.status).toBe(201);
    const simulation = await response.json();
    expect(JSON.stringify(simulation.result)).toContain("MODEL_UNAVAILABLE");
  });
});
