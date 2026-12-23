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
});
