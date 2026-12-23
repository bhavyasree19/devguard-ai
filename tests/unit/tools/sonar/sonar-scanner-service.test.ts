import { describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SonarScannerService, type SonarScannerSpawnFn } from "../../../../src/tools/sonar/sonar-scanner-service";
import type { SonarConfig } from "../../../../src/config/sonar-config";

const CONFIG: SonarConfig = { token: "s3cr3t-token-value", projectKey: "my-project", organization: "my-org" };

class FakeChildProcess extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  killed = false;
  kill(): boolean {
    this.killed = true;
    queueMicrotask(() => this.emit("exit", null, "SIGTERM"));
    return true;
  }
}

interface FakeBehavior {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number | null;
  readonly spawnError?: Error;
  /** If true, the fake never exits on its own — only in response to .kill(). */
  readonly hang?: boolean;
}

function makeFakeSpawn(behavior: FakeBehavior): { spawnFn: SonarScannerSpawnFn; calls: { args: string[]; env: NodeJS.ProcessEnv; cwd: string }[] } {
  const calls: { args: string[]; env: NodeJS.ProcessEnv; cwd: string }[] = [];
  const spawnFn: SonarScannerSpawnFn = (_command, args, options) => {
    calls.push({ args: [...args], env: options.env, cwd: options.cwd });
    const child = new FakeChildProcess();
    if (!behavior.hang) {
      queueMicrotask(() => {
        if (behavior.stdout !== undefined) child.stdout.emit("data", Buffer.from(behavior.stdout));
        if (behavior.stderr !== undefined) child.stderr.emit("data", Buffer.from(behavior.stderr));
        if (behavior.spawnError) {
          child.emit("error", behavior.spawnError);
          return;
        }
        child.emit("exit", behavior.exitCode ?? 0, null);
      });
    }
    return child as unknown as ChildProcess;
  };
  return { spawnFn, calls };
}

function workingDirectory(): string {
  return mkdtempSync(join(tmpdir(), "devguard-sonar-scanner-test-"));
}

describe("SonarScannerService", () => {
  it("reports success and extracts the CE task id when the ANALYSIS SUCCESSFUL marker is present", async () => {
    const cwd = workingDirectory();
    try {
      const { spawnFn } = makeFakeSpawn({
        exitCode: 0,
        stdout: "[INFO] ANALYSIS SUCCESSFUL, you can find the results at: https://sonarcloud.io/dashboard?id=my-project\n" +
          "[INFO] More about the report processing at https://sonarcloud.io/api/ce/task?id=AaBbCc123\n",
      });
      const service = new SonarScannerService({ spawnFn });

      const result = await service.runScan({ workingDirectory: cwd, config: CONFIG });

      expect(result.outcome).toBe("succeeded");
      expect(result.exitCode).toBe(0);
      expect(result.ceTaskId).toBe("AaBbCc123");
      expect(result.errorDetail).toBeNull();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("never passes the token as a CLI argument, only via the child's environment", async () => {
    const cwd = workingDirectory();
    try {
      const { spawnFn, calls } = makeFakeSpawn({ exitCode: 0, stdout: "ANALYSIS SUCCESSFUL\n" });
      const service = new SonarScannerService({ spawnFn });

      await service.runScan({ workingDirectory: cwd, config: CONFIG });

      expect(calls).toHaveLength(1);
      expect(calls[0].args.join(" ")).not.toContain(CONFIG.token);
      expect(calls[0].env.SONAR_TOKEN).toBe(CONFIG.token);
      expect(calls[0].args).toContain(`sonar.projectKey=${CONFIG.projectKey}`);
      expect(calls[0].args).toContain(`sonar.organization=${CONFIG.organization}`);
      expect(calls[0].cwd).toBe(cwd);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("redacts the token from captured output even if it appears there", async () => {
    const cwd = workingDirectory();
    try {
      const { spawnFn } = makeFakeSpawn({
        exitCode: 0,
        stdout: `ANALYSIS SUCCESSFUL\nsome debug line with ${CONFIG.token} embedded\n`,
      });
      const service = new SonarScannerService({ spawnFn });

      const result = await service.runScan({ workingDirectory: cwd, config: CONFIG });

      expect(result.sanitizedOutput).not.toContain(CONFIG.token);
      expect(result.sanitizedOutput).toContain("***REDACTED***");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("reports scanner_failure for a non-zero exit code", async () => {
    const cwd = workingDirectory();
    try {
      const { spawnFn } = makeFakeSpawn({ exitCode: 1, stderr: "ERROR: something about the project configuration is wrong\n" });
      const service = new SonarScannerService({ spawnFn });

      const result = await service.runScan({ workingDirectory: cwd, config: CONFIG });

      expect(result.outcome).toBe("scanner_failure");
      expect(result.exitCode).toBe(1);
      expect(result.errorDetail).toContain("1");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("never reports success merely because exit code is 0 without the ANALYSIS SUCCESSFUL marker", async () => {
    const cwd = workingDirectory();
    try {
      const { spawnFn } = makeFakeSpawn({ exitCode: 0, stdout: "[INFO] Nothing much happened\n" });
      const service = new SonarScannerService({ spawnFn });

      const result = await service.runScan({ workingDirectory: cwd, config: CONFIG });

      expect(result.outcome).not.toBe("succeeded");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("classifies a DNS/network failure distinctly from an ordinary scanner failure", async () => {
    const cwd = workingDirectory();
    try {
      const { spawnFn } = makeFakeSpawn({ exitCode: 1, stderr: "Error: getaddrinfo ENOTFOUND sonarcloud.io\n" });
      const service = new SonarScannerService({ spawnFn });

      const result = await service.runScan({ workingDirectory: cwd, config: CONFIG });

      expect(result.outcome).toBe("network_failure");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("reports timeout and kills the process when the scanner runs past the configured bound", async () => {
    const cwd = workingDirectory();
    try {
      const { spawnFn } = makeFakeSpawn({ hang: true });
      const service = new SonarScannerService({ spawnFn });

      const result = await service.runScan({ workingDirectory: cwd, config: CONFIG, timeoutMs: 20 });

      expect(result.outcome).toBe("timeout");
      expect(result.errorDetail).toMatch(/did not complete/i);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("reports timeout when externally aborted via AbortSignal before the hard timeout", async () => {
    const cwd = workingDirectory();
    try {
      const { spawnFn } = makeFakeSpawn({ hang: true });
      const service = new SonarScannerService({ spawnFn });
      const controller = new AbortController();
      const runPromise = service.runScan({ workingDirectory: cwd, config: CONFIG, timeoutMs: 60_000, signal: controller.signal });
      controller.abort();

      const result = await runPromise;

      expect(result.outcome).toBe("timeout");
      expect(result.errorDetail).toMatch(/aborted/i);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("reports spawn_error when the child process itself fails to start", async () => {
    const cwd = workingDirectory();
    try {
      const { spawnFn } = makeFakeSpawn({ spawnError: new Error("ENOENT: node not found") });
      const service = new SonarScannerService({ spawnFn });

      const result = await service.runScan({ workingDirectory: cwd, config: CONFIG });

      expect(result.outcome).toBe("spawn_error");
      expect(result.errorDetail).toContain("ENOENT");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("bounds captured output to the configured maximum", async () => {
    const cwd = workingDirectory();
    try {
      const hugeOutput = "x".repeat(1000) + "ANALYSIS SUCCESSFUL";
      const { spawnFn } = makeFakeSpawn({ exitCode: 0, stdout: hugeOutput });
      const service = new SonarScannerService({ spawnFn });

      const result = await service.runScan({ workingDirectory: cwd, config: CONFIG, maxOutputBytes: 100 });

      expect(result.sanitizedOutput.length).toBeLessThanOrEqual(100);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("includes extra non-secret properties as -D flags", async () => {
    const cwd = workingDirectory();
    try {
      const { spawnFn, calls } = makeFakeSpawn({ exitCode: 0, stdout: "ANALYSIS SUCCESSFUL\n" });
      const service = new SonarScannerService({ spawnFn });

      await service.runScan({ workingDirectory: cwd, config: CONFIG, extraProperties: { "sonar.branch.name": "feature/x" } });

      expect(calls[0].args).toContain("sonar.branch.name=feature/x");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
