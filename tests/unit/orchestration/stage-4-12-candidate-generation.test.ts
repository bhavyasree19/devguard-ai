import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OrchestrationTransactionCoordinator } from "../../../src/orchestration/persistence/orchestration-transaction-coordinator";
import {
  LocalOllamaCandidateBackend,
  SimulationService,
  SimulationStore,
  SimulationWorktreeManager,
  type CandidateGenerationBackend,
  type CandidateGenerationResult,
  type CandidateGenerationRequest,
} from "../../../src/orchestration/stage-4-12";

describe("Stage 4.12 genuine candidate generation orchestration", () => {
  let directory: string;
  let coordinator: OrchestrationTransactionCoordinator;
  let store: SimulationStore;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "devguard-candidates-"));
    coordinator = new OrchestrationTransactionCoordinator(join(directory, "candidate.sqlite"));
    store = new SimulationStore(coordinator.rawDatabase());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    coordinator.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it("requests Ollama schema-constrained JSON and rejects fenced replies without repairing them", async () => {
    const requests: RequestInit[] = [];
    vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      requests.push(init ?? {});
      const payload = requests.length === 1
        ? { models: [{ name: "qwen2.5-coder:7b" }] }
        : { message: { content: "```json\n{}\n```" } };
      return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
    });

    const result = await new LocalOllamaCandidateBackend().generate({
      taskId: "simulation-test-candidate-1",
      task: "Modify README.md",
      requirements: [],
      impactedFiles: ["README.md"],
      baseCommit: "working-repository",
      candidateIndex: 0,
      approvedFileContext: [{ path: "README.md", content: "Existing readme.\n" }],
    });

    expect(result).toMatchObject({ ok: false, code: "MALFORMED_PROPOSAL" });
    const chatRequest = JSON.parse(String(requests[1]?.body)) as { format?: { type?: string }; model?: string };
    expect(chatRequest).toMatchObject({
      model: "qwen2.5-coder:7b",
      format: { type: "object" },
    });
    if (!result.ok) expect(result.rawResponseReference).toMatch(/^ollama-response:\/\/sha256\//);
  });

  it("rejects a JSON response that does not match the proposal schema", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", async (): Promise<Response> => {
      calls += 1;
      const payload = calls === 1
        ? { models: [{ name: "qwen2.5-coder:7b" }] }
        : { message: { content: JSON.stringify({ taskId: "simulation-test-candidate-1" }) } };
      return new Response(JSON.stringify(payload), { status: 200 });
    });
    const result = await new LocalOllamaCandidateBackend().generate({
      taskId: "simulation-test-candidate-1",
      task: "Modify README.md",
      requirements: [],
      impactedFiles: ["README.md"],
      baseCommit: "working-repository",
      candidateIndex: 0,
      approvedFileContext: [],
    });
    expect(result).toMatchObject({ ok: false, code: "MALFORMED_PROPOSAL" });
    if (!result.ok) expect(result.rawResponseReference).toMatch(/^ollama-response:\/\/sha256\//);
  });

  it("accepts a minimal schema-valid Ollama response with bounded request settings", async () => {
    const proposal = {
      taskId: "simulation-test-candidate-1",
      filesChanged: ["README.md"],
      diff: [
        "diff --git a/README.md b/README.md",
        "--- a/README.md",
        "+++ b/README.md",
        "@@ -1 +1,2 @@",
        "# DEVGUARD AI",
        "+Candidate changes require human approval.",
      ].join("\n"),
      explanation: "Documents the approval gate.",
      assumptions: [],
      risks: [],
    };
    const requests: RequestInit[] = [];
    vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      requests.push(init ?? {});
      const payload = requests.length === 1
        ? { models: [{ name: "qwen2.5-coder:7b" }] }
        : {
          model: "qwen2.5-coder:7b",
          message: { content: JSON.stringify(proposal) },
          done: true,
          load_duration: 1,
          prompt_eval_count: 100,
          eval_count: 50,
          eval_duration: 2,
        };
      return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
    });

    const result = await new LocalOllamaCandidateBackend("http://127.0.0.1:11434", "qwen2.5-coder:7b", {
      timeoutMs: 30_000,
      keepAlive: "10m",
      contextSize: 4_096,
      outputTokens: 256,
      maxContextCharsPerFile: 256,
    }).generate({
      taskId: "simulation-test-candidate-1",
      task: "In README.md, update the exact tagline line > **An autonomous engineering team that works while you sleep.** by appending Candidate patches require human approval before adoption.",
      requirements: [],
      impactedFiles: ["README.md"],
      baseCommit: "working-repository",
      candidateIndex: 0,
      approvedFileContext: [{
        path: "README.md",
        content: [
          "# DEVGUARD AI",
          "> **An autonomous engineering team that works while you sleep.**",
          ">",
          "Unrelated tail content that should not be sent to the model.",
        ].join("\n") + "\n",
      }],
    });

    expect(result).toMatchObject({
      ok: true,
      provider: "ollama",
      model: "qwen2.5-coder:7b",
      proposal: { taskId: "simulation-test-candidate-1", filesChanged: ["README.md"] },
    });
    const chatRequest = JSON.parse(String(requests[1]?.body)) as {
      keep_alive?: string;
      options?: { num_ctx?: number; num_predict?: number };
      messages?: { content?: string }[];
    };
    expect(chatRequest).toMatchObject({
      keep_alive: "10m",
      options: { num_ctx: 4_096, num_predict: 256 },
    });
    expect(chatRequest.messages?.[1]?.content).toContain("[context excerpt; omitted lines are unavailable]");
    expect(chatRequest.messages?.[1]?.content).toContain("FILE README.md (source line 2)");
    expect(chatRequest.messages?.[1]?.content).not.toContain("Unrelated tail content");
    expect(chatRequest.messages?.[1]?.content?.length).toBeLessThan(2_000);
    if (result.ok) {
      expect(result.rawResponseReference).toBe(
        `ollama-response://sha256/${createHash("sha256").update(result.rawResponse).digest("hex")}`,
      );
    }
  });

  it("returns MODEL_UNAVAILABLE when the configured model is not installed", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", async (): Promise<Response> => {
      calls += 1;
      return new Response(JSON.stringify({ models: [] }), { status: 200 });
    });
    const result = await new LocalOllamaCandidateBackend().generate({
      taskId: "simulation-test-candidate-1",
      task: "Modify README.md",
      requirements: [],
      impactedFiles: ["README.md"],
      baseCommit: "working-repository",
      candidateIndex: 0,
      approvedFileContext: [],
    });
    expect(result).toMatchObject({ ok: false, code: "MODEL_UNAVAILABLE" });
    expect(calls).toBe(1);
  });

  it("records the configured chat timeout instead of treating it as success", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ models: [{ name: "qwen2.5-coder:7b" }] }), { status: 200 });
      }
      return new Promise((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) {
          reject(signal.reason);
          return;
        }
        signal?.addEventListener("abort", () => reject(signal?.reason), { once: true });
      });
    });
    const result = await new LocalOllamaCandidateBackend("http://127.0.0.1:11434", "qwen2.5-coder:7b", {
      timeoutMs: 1_000,
    }).generate({
      taskId: "simulation-test-candidate-1",
      task: "Modify README.md",
      requirements: [],
      impactedFiles: ["README.md"],
      baseCommit: "working-repository",
      candidateIndex: 0,
      approvedFileContext: [],
    });
    expect(result).toMatchObject({ ok: false, code: "MODEL_ERROR" });
    if (!result.ok) expect(result.detail).toContain("timeout");
  });

  it("reports MODEL_UNAVAILABLE and generates no fabricated candidates", async () => {
    const unavailable: CandidateGenerationBackend = {
      generate: async (): Promise<CandidateGenerationResult> => ({
        ok: false,
        provider: "ollama",
        model: "qwen2.5-coder:7b",
        code: "MODEL_UNAVAILABLE",
        detail: "Local Ollama model is unavailable.",
        startedAt: "2025-01-01T00:00:00.000Z",
        completedAt: "2025-01-01T00:00:01.000Z",
      }),
    };
    const service = new SimulationService(
      store,
      new SimulationWorktreeManager(process.cwd()),
      unavailable,
    );
    const result = await service.create({
      task: "Implement a password reset",
      requirements: ["Preserve existing behavior"],
      baseCommit: "working-repository",
      impactedFiles: ["src/fixture.txt"],
      requiredRegressionTests: [],
      maxCandidates: 3,
      candidates: [],
    });

    expect(store.listCandidates(result.simulationId)).toHaveLength(0);
    expect(result.result).toMatchObject({
      candidateCount: 0,
    });
    expect(JSON.stringify(result.result)).toContain("MODEL_UNAVAILABLE");
  });

  it("rejects duplicate model proposals instead of persisting alternatives", async () => {
    let call = 0;
    const duplicate: CandidateGenerationBackend = {
      generate: async (request: CandidateGenerationRequest): Promise<CandidateGenerationResult> => {
        call += 1;
        return {
          ok: true,
          provider: "ollama",
          model: "qwen2.5-coder:7b",
          startedAt: "2025-01-01T00:00:00.000Z",
          completedAt: "2025-01-01T00:00:01.000Z",
          rawResponse: "fake model response",
          rawResponseReference: "ollama-response://sha256/test",
          proposal: {
            taskId: request.taskId,
            filesChanged: ["src/fixture.txt"],
            diff: "diff --git a/src/fixture.txt b/src/fixture.txt\n",
            explanation: `Duplicate proposal ${call}`,
            assumptions: [],
            risks: [],
          },
        };
      },
    };
    const service = new SimulationService(
      store,
      new SimulationWorktreeManager(process.cwd()),
      duplicate,
    );
    const result = await service.create({
      task: "Implement a duplicate-resistant fixture",
      requirements: [],
      baseCommit: "working-repository",
      impactedFiles: ["src/fixture.txt"],
      requiredRegressionTests: [],
      maxCandidates: 2,
      candidates: [],
    });

    expect(store.listCandidates(result.simulationId)).toHaveLength(0);
    expect(JSON.stringify(result.result)).toContain("DUPLICATE_PROPOSAL");
    expect(result.result).toMatchObject({
      generationAttempts: [
        { result: { ok: false, code: "UNAUTHORIZED_PROPOSAL", rawResponseReference: "ollama-response://sha256/test" } },
        { result: { ok: false, code: "DUPLICATE_PROPOSAL", rawResponse: "fake model response" } },
      ],
    });
  });

  it("rejects malformed and unauthorized model proposals", async () => {
    const malformed: CandidateGenerationBackend = {
      generate: async (): Promise<CandidateGenerationResult> => ({
        ok: false,
        provider: "ollama",
        model: "qwen2.5-coder:7b",
        code: "MALFORMED_PROPOSAL",
        detail: "Model returned invalid JSON.",
        startedAt: "2025-01-01T00:00:00.000Z",
        completedAt: "2025-01-01T00:00:01.000Z",
      }),
    };
    const service = new SimulationService(
      store,
      new SimulationWorktreeManager(process.cwd()),
      malformed,
    );
    const result = await service.create({
      task: "Reject malformed output",
      requirements: [],
      baseCommit: "working-repository",
      impactedFiles: ["src/fixture.txt"],
      requiredRegressionTests: [],
      maxCandidates: 1,
      candidates: [],
    });

    expect(store.listCandidates(result.simulationId)).toHaveLength(0);
    expect(JSON.stringify(result.result)).toContain("MALFORMED_PROPOSAL");
  });

  it("creates isolated candidates from one clean common baseline", async () => {
    const repository = mkdtempSync(join(tmpdir(), "devguard-candidate-repo-"));
    mkdirSync(join(repository, "src"), { recursive: true });
    writeFileSync(join(repository, "src", "fixture.txt"), "baseline\n", "utf8");
    execFileSync("git", ["init"], { cwd: repository });
    execFileSync("git", ["config", "user.email", "fixture@example.invalid"], { cwd: repository });
    execFileSync("git", ["config", "user.name", "Fixture"], { cwd: repository });
    execFileSync("git", ["add", "."], { cwd: repository });
    execFileSync("git", ["commit", "-m", "baseline"], { cwd: repository });
    const baseline = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repository, encoding: "utf8" }).trim();
    writeFileSync(join(repository, "src", "working-only.txt"), "preserve this uncommitted file\n", "utf8");

    const manager = new SimulationWorktreeManager(repository);
    const first = await manager.createCandidateWorktree("candidate-a", baseline);
    const second = await manager.createCandidateWorktree("candidate-b", baseline);
    try {
      const firstCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: first.directory, encoding: "utf8" }).trim();
      const secondCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: second.directory, encoding: "utf8" }).trim();
      expect(firstCommit).toBe(baseline);
      expect(secondCommit).toBe(baseline);
      expect(first.directory).not.toBe(second.directory);
      expect(existsSync(join(first.directory, "src", "working-only.txt"))).toBe(false);
      expect(existsSync(join(repository, "src", "working-only.txt"))).toBe(true);
      writeFileSync(join(first.directory, "src", "fixture.txt"), "candidate-a\n", "utf8");
      expect(execFileSync("git", ["status", "--porcelain"], { cwd: first.directory, encoding: "utf8" })).toContain("fixture.txt");
      expect(execFileSync("git", ["status", "--porcelain"], { cwd: second.directory, encoding: "utf8" })).toBe("");
    } finally {
      await first.cleanup();
      await second.cleanup();
    }
    rmSync(repository, { recursive: true, force: true });
  });

  it("runs a fake-backend proposal through patch application, validation evidence, and cleanup", async () => {
    const repository = join(directory, "validation-repository");
    mkdirSync(join(repository, "src"), { recursive: true });
    writeFileSync(join(repository, "src", "fixture.txt"), "baseline\n", "utf8");
    writeFileSync(join(repository, "package.json"), JSON.stringify({
      name: "candidate-fixture",
      version: "1.0.0",
      scripts: {
        build: "node -e \"process.exit(0)\"",
        test: "node -e \"process.exit(0)\" --",
      },
    }), "utf8");
    writeFileSync(join(repository, "package-lock.json"), JSON.stringify({
      name: "candidate-fixture",
      version: "1.0.0",
      lockfileVersion: 3,
      requires: true,
      packages: { "": { name: "candidate-fixture", version: "1.0.0" } },
    }), "utf8");
    execFileSync("git", ["init"], { cwd: repository });
    execFileSync("git", ["config", "user.email", "fixture@example.invalid"], { cwd: repository });
    execFileSync("git", ["config", "user.name", "Fixture"], { cwd: repository });
    execFileSync("git", ["add", "."], { cwd: repository });
    execFileSync("git", ["commit", "-m", "baseline"], { cwd: repository });

    const makeBackend = (oldLine: string): CandidateGenerationBackend => ({
      generate: async (request: CandidateGenerationRequest): Promise<CandidateGenerationResult> => ({
        ok: true,
        provider: "ollama",
        model: "qwen2.5-coder:7b",
        startedAt: "2025-01-01T00:00:00.000Z",
        completedAt: "2025-01-01T00:00:01.000Z",
        rawResponse: "fake backend; not live-model evidence",
        rawResponseReference: "ollama-response://sha256/fake",
        proposal: {
          taskId: request.taskId,
          filesChanged: ["src/fixture.txt"],
          diff: [
            "diff --git a/src/fixture.txt b/src/fixture.txt",
            "--- a/src/fixture.txt",
            "+++ b/src/fixture.txt",
            "@@ -1 +1 @@",
            `-${oldLine}`,
            "+candidate",
          ].join("\n"),
          explanation: "Replace the fixture line.",
          assumptions: [],
          risks: [],
        },
      }),
    });
    const manager = new SimulationWorktreeManager(repository);
    const run = async (backend: CandidateGenerationBackend) => new SimulationService(store, manager, backend).create({
      task: "Replace the fixture line",
      requirements: [],
      baseCommit: "working-repository",
      impactedFiles: ["src/fixture.txt"],
      requiredRegressionTests: [],
      maxCandidates: 1,
      candidates: [],
    });

    const acceptedRun = await run(makeBackend("baseline"));
    const acceptedCandidate = store.listCandidates(acceptedRun.simulationId)[0];
    expect(acceptedCandidate).toBeDefined();
    expect(acceptedCandidate?.validations).toEqual(expect.arrayContaining([
      expect.objectContaining({ checkType: "worktree-patch", status: "passed", exitCode: 0 }),
      expect.objectContaining({ checkType: "dependency-install", status: "passed", exitCode: 0 }),
      expect.objectContaining({ checkType: "typescript-build", status: "passed", exitCode: 0 }),
      expect.objectContaining({ checkType: "regression-tests", status: "passed", exitCode: 0 }),
      expect.objectContaining({ checkType: "security-analysis", status: "passed", exitCode: 0 }),
    ]));
    for (const validation of acceptedCandidate?.validations ?? []) {
      if (!validation.outputReference || !validation.evidenceHash) continue;
      const output = readFileSync(join(repository, validation.outputReference), "utf8");
      expect(validation.evidenceHash).toBe(
        `sha256:${createHash("sha256").update(output).digest("hex")}`,
      );
    }

    const rejectedRun = await run(makeBackend("not-the-baseline"));
    const rejectedCandidate = store.listCandidates(rejectedRun.simulationId)[0];
    expect(rejectedCandidate?.validations).toEqual(expect.arrayContaining([
      expect.objectContaining({ checkType: "worktree-patch", status: "failed", exitCode: 1 }),
    ]));
    const worktrees = execFileSync("git", ["worktree", "list", "--porcelain"], {
      cwd: repository,
      encoding: "utf8",
    }).trim().split(/\r?\n/).filter((line) => line.startsWith("worktree "));
    expect(worktrees).toHaveLength(1);
  });
});
