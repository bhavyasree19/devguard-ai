import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

/**
 * Controlled, allowlist-only execution of the project's own `vitest`
 * binary against specific test files — the only command this runner can
 * ever invoke. The model never supplies a shell command; it can only ask
 * for a testId (a real test file path), and that path is checked against
 * a caller-supplied allowlist BEFORE anything is spawned. Mirrors
 * sonar-scanner-service.ts's governed-subprocess discipline: fixed argv
 * array (never a shell string), explicit cwd, bounded timeout, bounded
 * captured output, cancellable via AbortSignal.
 */

/** Injectable subprocess boundary; defaults to Node's real child_process.spawn. Tests inject a fake. */
export type QaTestRunnerSpawnFn = (
  command: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly windowsHide: boolean },
) => ChildProcess;

const DEFAULT_TIMEOUT_MS = 2 * 60 * 1000;
const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

export type QaTestExecutionStatus = "passed" | "failed" | "skipped" | "not_run";

export interface QaTestCaseResult {
  readonly testId: string;
  readonly status: QaTestExecutionStatus;
  readonly fullName: string | null;
  readonly durationMs: number | null;
  readonly failureMessage: string | null;
}

export interface QaTestFileResult {
  readonly testId: string;
  readonly status: QaTestExecutionStatus;
  readonly note: string | null;
  readonly cases: readonly QaTestCaseResult[];
}

export interface QaTestRunResult {
  readonly requestedTestIds: readonly string[];
  readonly results: readonly QaTestFileResult[];
  readonly exitCode: number | null;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly durationMs: number;
  readonly sanitizedOutput: string;
}

interface VitestJsonAssertionResult {
  readonly fullName?: unknown;
  readonly title?: unknown;
  readonly status?: unknown;
  readonly duration?: unknown;
  readonly failureMessages?: unknown;
}
interface VitestJsonTestResult {
  readonly name?: unknown;
  readonly assertionResults?: unknown;
}
interface VitestJsonReport {
  readonly testResults?: unknown;
}

function resolveVitestBinPath(): string {
  const packageJsonPath = require.resolve("vitest/package.json");
  const packageJson = require("vitest/package.json") as { bin?: Record<string, string> };
  const binRelativePath = packageJson.bin?.vitest;
  if (!binRelativePath) {
    throw new Error("vitest's package.json does not declare a \"vitest\" bin entry");
  }
  return join(dirname(packageJsonPath), binRelativePath);
}

export class QaTestRunner {
  private readonly repositoryRoot: string;
  private readonly approvedTestIds: ReadonlySet<string>;
  private readonly spawnFn: QaTestRunnerSpawnFn;
  private readonly nodeExecutable: string;
  private readonly timeoutMs: number;
  private readonly maxOutputBytes: number;

  constructor(options: {
    readonly repositoryRoot: string;
    /** The ONLY test file paths this runner will ever actually execute — never taken from model output. */
    readonly approvedTestIds: readonly string[];
    readonly spawnFn?: QaTestRunnerSpawnFn;
    readonly nodeExecutable?: string;
    readonly timeoutMs?: number;
    readonly maxOutputBytes?: number;
  }) {
    this.repositoryRoot = options.repositoryRoot;
    this.approvedTestIds = new Set(options.approvedTestIds);
    this.spawnFn = options.spawnFn ?? ((command, args, spawnOptions) => nodeSpawn(command, args as string[], spawnOptions));
    this.nodeExecutable = options.nodeExecutable ?? process.execPath;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  }

  /**
   * Runs every requested testId that is present in the approved allowlist
   * as one real `vitest run` invocation; every requested testId NOT in
   * the allowlist is reported as "not_run" with an explanatory note and
   * is never passed to the subprocess at all.
   */
  async runApprovedTests(requestedTestIds: readonly string[], signal?: AbortSignal): Promise<QaTestRunResult> {
    const startedAt = new Date();
    const approved = requestedTestIds.filter((id) => this.approvedTestIds.has(id));
    const rejected = requestedTestIds.filter((id) => !this.approvedTestIds.has(id));

    if (approved.length === 0) {
      const completedAt = new Date();
      return {
        requestedTestIds,
        results: rejected.map((testId) => ({ testId, status: "not_run", note: "Not in the approved test command allowlist for this execution.", cases: [] })),
        exitCode: null,
        startedAt: startedAt.toISOString(),
        completedAt: completedAt.toISOString(),
        durationMs: completedAt.getTime() - startedAt.getTime(),
        sanitizedOutput: "",
      };
    }

    let tempDir: string | undefined;
    try {
      tempDir = await mkdtemp(join(tmpdir(), "devguard-qa-run-"));
      const outputFile = join(tempDir, "report.json");
      const binPath = resolveVitestBinPath();
      const args = ["run", ...approved, "--reporter=json", `--outputFile=${outputFile}`];

      const child = this.spawnFn(this.nodeExecutable, [binPath, ...args], { cwd: this.repositoryRoot, windowsHide: true });

      if (signal?.aborted) {
        child.kill("SIGTERM");
      }

      let output = "";
      const appendCapped = (chunk: Buffer | string): void => {
        if (output.length < this.maxOutputBytes) output += chunk.toString("utf8");
      };
      child.stdout?.on("data", appendCapped);
      child.stderr?.on("data", appendCapped);

      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
      }, this.timeoutMs);

      let externallyAborted = false;
      const onAbort = (): void => {
        externallyAborted = true;
        child.kill("SIGTERM");
      };
      signal?.addEventListener("abort", onAbort);
      if (signal?.aborted) onAbort();

      const settled = await new Promise<{ code: number | null; error?: Error }>((resolvePromise) => {
        child.once("error", (error) => resolvePromise({ code: null, error }));
        child.once("exit", (code) => resolvePromise({ code }));
      });
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);

      const completedAt = new Date();
      const durationMs = completedAt.getTime() - startedAt.getTime();
      const sanitizedOutput = output.length > this.maxOutputBytes ? output.slice(0, this.maxOutputBytes) : output;

      const notRunResults: QaTestFileResult[] = rejected.map((testId) => ({
        testId, status: "not_run", note: "Not in the approved test command allowlist for this execution.", cases: [],
      }));

      if (settled.error) {
        return {
          requestedTestIds, exitCode: null, startedAt: startedAt.toISOString(), completedAt: completedAt.toISOString(), durationMs, sanitizedOutput,
          results: [
            ...approved.map((testId) => ({ testId, status: "not_run" as const, note: `Spawn error: ${settled.error!.message}`, cases: [] })),
            ...notRunResults,
          ],
        };
      }
      if (timedOut || externallyAborted) {
        const note = timedOut ? `Timed out after ${this.timeoutMs}ms` : "Aborted via the supplied AbortSignal";
        return {
          requestedTestIds, exitCode: settled.code, startedAt: startedAt.toISOString(), completedAt: completedAt.toISOString(), durationMs, sanitizedOutput,
          results: [...approved.map((testId) => ({ testId, status: "not_run" as const, note, cases: [] })), ...notRunResults],
        };
      }

      let report: VitestJsonReport;
      try {
        report = JSON.parse(await readFile(outputFile, "utf8")) as VitestJsonReport;
      } catch (error) {
        const note = `Could not read/parse the vitest JSON report: ${error instanceof Error ? error.message : String(error)}`;
        return {
          requestedTestIds, exitCode: settled.code, startedAt: startedAt.toISOString(), completedAt: completedAt.toISOString(), durationMs, sanitizedOutput,
          results: [...approved.map((testId) => ({ testId, status: "not_run" as const, note, cases: [] })), ...notRunResults],
        };
      }

      const fileResults = this.mapReportToResults(approved, report);
      return {
        requestedTestIds,
        results: [...fileResults, ...notRunResults],
        exitCode: settled.code,
        startedAt: startedAt.toISOString(),
        completedAt: completedAt.toISOString(),
        durationMs,
        sanitizedOutput,
      };
    } finally {
      if (tempDir) {
        try { await rm(tempDir, { recursive: true, force: true }); } catch { /* best-effort cleanup only */ }
      }
    }
  }

  private mapReportToResults(approvedTestIds: readonly string[], report: VitestJsonReport): QaTestFileResult[] {
    const testResults = Array.isArray(report.testResults) ? (report.testResults as VitestJsonTestResult[]) : [];
    const byName = new Map<string, VitestJsonTestResult>();
    for (const result of testResults) {
      if (typeof result.name === "string") byName.set(this.normalizeReportedPath(result.name), result);
    }

    return approvedTestIds.map((testId) => {
      const normalized = this.normalizeReportedPath(testId);
      const fileResult = [...byName.entries()].find(([name]) => name.endsWith(normalized))?.[1];
      if (!fileResult) {
        return { testId, status: "not_run", note: "No report entry was produced for this test file.", cases: [] };
      }

      const assertions = Array.isArray(fileResult.assertionResults) ? (fileResult.assertionResults as VitestJsonAssertionResult[]) : [];
      const cases: QaTestCaseResult[] = assertions.map((assertion) => ({
        testId,
        status: this.toExecutionStatus(assertion.status),
        fullName: typeof assertion.fullName === "string" ? assertion.fullName : (typeof assertion.title === "string" ? assertion.title : null),
        durationMs: typeof assertion.duration === "number" ? assertion.duration : null,
        failureMessage: Array.isArray(assertion.failureMessages) && assertion.failureMessages.length > 0
          ? String(assertion.failureMessages[0]).slice(0, 2000)
          : null,
      }));

      const overallStatus: QaTestExecutionStatus = cases.some((c) => c.status === "failed")
        ? "failed"
        : cases.length > 0 && cases.every((c) => c.status === "skipped")
          ? "skipped"
          : "passed";

      return { testId, status: cases.length === 0 ? "not_run" : overallStatus, note: cases.length === 0 ? "File ran but produced no test cases." : null, cases };
    });
  }

  private toExecutionStatus(status: unknown): QaTestExecutionStatus {
    if (status === "passed") return "passed";
    if (status === "failed") return "failed";
    if (status === "skipped" || status === "pending" || status === "todo") return "skipped";
    return "not_run";
  }

  private normalizeReportedPath(path: string): string {
    return path.split("\\").join("/");
  }
}
