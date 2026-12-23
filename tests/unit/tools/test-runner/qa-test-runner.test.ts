import { describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QaTestRunner, type QaTestRunnerSpawnFn } from "../../../../src/tools/test-runner/qa-test-runner";

class FakeChildProcess extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  kill(): boolean {
    queueMicrotask(() => this.emit("exit", null));
    return true;
  }
}

interface FakeBehavior {
  readonly exitCode?: number | null;
  readonly spawnError?: Error;
  readonly hang?: boolean;
  /** Written to the --outputFile path before exiting, simulating a real vitest JSON report. */
  readonly reportJson?: string;
}

function makeFakeSpawn(behavior: FakeBehavior): { spawnFn: QaTestRunnerSpawnFn; calls: string[][] } {
  const calls: string[][] = [];
  const spawnFn: QaTestRunnerSpawnFn = (_command, args, _options) => {
    calls.push([...args]);
    const child = new FakeChildProcess();
    if (!behavior.hang) {
      queueMicrotask(() => {
        if (behavior.reportJson !== undefined) {
          const outputFileArg = args.find((a) => a.startsWith("--outputFile="));
          if (outputFileArg) writeFileSync(outputFileArg.slice("--outputFile=".length), behavior.reportJson, "utf8");
        }
        if (behavior.spawnError) {
          child.emit("error", behavior.spawnError);
          return;
        }
        child.emit("exit", behavior.exitCode ?? 0);
      });
    }
    return child as unknown as ChildProcess;
  };
  return { spawnFn, calls };
}

function passingReport(testPath: string): string {
  return JSON.stringify({
    testResults: [{
      name: testPath,
      assertionResults: [{ fullName: "sample passes", title: "passes", status: "passed", duration: 1.5, failureMessages: [] }],
    }],
  });
}

function failingReport(testPath: string): string {
  return JSON.stringify({
    testResults: [{
      name: testPath,
      assertionResults: [{ fullName: "sample fails", title: "fails", status: "failed", duration: 0.5, failureMessages: ["expected 1 to be 2"] }],
    }],
  });
}

function mixedReport(testPath: string): string {
  return JSON.stringify({
    testResults: [{
      name: testPath,
      assertionResults: [
        { fullName: "sample passes", title: "passes", status: "passed", duration: 1, failureMessages: [] },
        { fullName: "sample skipped", title: "skipped", status: "skipped", duration: 0, failureMessages: [] },
      ],
    }],
  });
}

describe("QaTestRunner", () => {
  function workingDirectory(): string {
    return mkdtempSync(join(tmpdir(), "devguard-qa-runner-test-"));
  }

  it("1. runs an approved test and reports a real passing result", async () => {
    const cwd = workingDirectory();
    try {
      const { spawnFn } = makeFakeSpawn({ exitCode: 0, reportJson: passingReport("tests/a.test.ts") });
      const runner = new QaTestRunner({ repositoryRoot: cwd, approvedTestIds: ["tests/a.test.ts"], spawnFn });

      const result = await runner.runApprovedTests(["tests/a.test.ts"]);

      expect(result.results).toHaveLength(1);
      expect(result.results[0].status).toBe("passed");
      expect(result.results[0].cases[0].fullName).toBe("sample passes");
      expect(result.exitCode).toBe(0);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("2. reports a real failing result with the failure message", async () => {
    const cwd = workingDirectory();
    try {
      const { spawnFn } = makeFakeSpawn({ exitCode: 1, reportJson: failingReport("tests/a.test.ts") });
      const runner = new QaTestRunner({ repositoryRoot: cwd, approvedTestIds: ["tests/a.test.ts"], spawnFn });

      const result = await runner.runApprovedTests(["tests/a.test.ts"]);

      expect(result.results[0].status).toBe("failed");
      expect(result.results[0].cases[0].failureMessage).toBe("expected 1 to be 2");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("3. distinguishes skipped cases and reports file status as passed when the rest pass", async () => {
    const cwd = workingDirectory();
    try {
      const { spawnFn } = makeFakeSpawn({ exitCode: 0, reportJson: mixedReport("tests/a.test.ts") });
      const runner = new QaTestRunner({ repositoryRoot: cwd, approvedTestIds: ["tests/a.test.ts"], spawnFn });

      const result = await runner.runApprovedTests(["tests/a.test.ts"]);

      expect(result.results[0].cases.map((c) => c.status)).toEqual(["passed", "skipped"]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("4. never spawns anything for a test not in the approved allowlist (command allowlist rejection)", async () => {
    const cwd = workingDirectory();
    try {
      const { spawnFn, calls } = makeFakeSpawn({ exitCode: 0, reportJson: passingReport("tests/a.test.ts") });
      const runner = new QaTestRunner({ repositoryRoot: cwd, approvedTestIds: ["tests/a.test.ts"], spawnFn });

      const result = await runner.runApprovedTests(["tests/unapproved.test.ts"]);

      expect(calls).toHaveLength(0);
      expect(result.results).toEqual([{ testId: "tests/unapproved.test.ts", status: "not_run", note: expect.stringContaining("allowlist"), cases: [] }]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("5. partitions a mixed request: approved tests run for real, unapproved ones are rejected without spawning", async () => {
    const cwd = workingDirectory();
    try {
      const { spawnFn, calls } = makeFakeSpawn({ exitCode: 0, reportJson: passingReport("tests/a.test.ts") });
      const runner = new QaTestRunner({ repositoryRoot: cwd, approvedTestIds: ["tests/a.test.ts"], spawnFn });

      const result = await runner.runApprovedTests(["tests/a.test.ts", "tests/not-approved.test.ts"]);

      expect(calls).toHaveLength(1);
      expect(calls[0]).not.toContain("tests/not-approved.test.ts");
      const byId = new Map(result.results.map((r) => [r.testId, r.status]));
      expect(byId.get("tests/a.test.ts")).toBe("passed");
      expect(byId.get("tests/not-approved.test.ts")).toBe("not_run");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("6. reports timeout and kills the process when the run exceeds the configured bound", async () => {
    const cwd = workingDirectory();
    try {
      const { spawnFn } = makeFakeSpawn({ hang: true });
      const runner = new QaTestRunner({ repositoryRoot: cwd, approvedTestIds: ["tests/a.test.ts"], spawnFn, timeoutMs: 20 });

      const result = await runner.runApprovedTests(["tests/a.test.ts"]);

      expect(result.results[0].status).toBe("not_run");
      expect(result.results[0].note).toMatch(/Timed out/);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("7. supports cancellation via AbortSignal before the hard timeout", async () => {
    const cwd = workingDirectory();
    try {
      const { spawnFn } = makeFakeSpawn({ hang: true });
      const runner = new QaTestRunner({ repositoryRoot: cwd, approvedTestIds: ["tests/a.test.ts"], spawnFn, timeoutMs: 60_000 });
      const controller = new AbortController();

      const runPromise = runner.runApprovedTests(["tests/a.test.ts"], controller.signal);
      controller.abort();
      const result = await runPromise;

      expect(result.results[0].status).toBe("not_run");
      expect(result.results[0].note).toMatch(/Aborted/);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("8. reports not_run with a spawn-error note when the child process fails to start", async () => {
    const cwd = workingDirectory();
    try {
      const { spawnFn } = makeFakeSpawn({ spawnError: new Error("ENOENT") });
      const runner = new QaTestRunner({ repositoryRoot: cwd, approvedTestIds: ["tests/a.test.ts"], spawnFn });

      const result = await runner.runApprovedTests(["tests/a.test.ts"]);

      expect(result.results[0].status).toBe("not_run");
      expect(result.results[0].note).toMatch(/Spawn error/);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("9. reports not_run when the JSON report file is missing/malformed, never fabricating a pass", async () => {
    const cwd = workingDirectory();
    try {
      const { spawnFn } = makeFakeSpawn({ exitCode: 0 }); // no reportJson written at all
      const runner = new QaTestRunner({ repositoryRoot: cwd, approvedTestIds: ["tests/a.test.ts"], spawnFn });

      const result = await runner.runApprovedTests(["tests/a.test.ts"]);

      expect(result.results[0].status).toBe("not_run");
      expect(result.results[0].note).toMatch(/report/i);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("10. never includes the approved test path as a literal shell string — argv is an array, never shell-interpolated", async () => {
    const cwd = workingDirectory();
    try {
      const { spawnFn, calls } = makeFakeSpawn({ exitCode: 0, reportJson: passingReport("tests/a; rm -rf /.test.ts") });
      const runner = new QaTestRunner({ repositoryRoot: cwd, approvedTestIds: ["tests/a; rm -rf /.test.ts"], spawnFn });

      await runner.runApprovedTests(["tests/a; rm -rf /.test.ts"]);

      // The path is passed as a single argv element, not concatenated into a shell string.
      expect(calls[0]).toContain("tests/a; rm -rf /.test.ts");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
