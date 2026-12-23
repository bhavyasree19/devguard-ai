import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import type { SonarConfig } from "../../config/sonar-config";
import { redactSecrets } from "./secret-redaction";

/**
 * Governed subprocess invocation of the installed `@sonar/scan` package's
 * CLI entrypoint (`bin/sonar-scanner.js`) — never its in-process `scan()`/
 * `customScanner()` API. Running it as a real child process gives DEVGUARD
 * an explicit working directory, a hard wall-clock bound, a hard captured-
 * output bound, and an independently observable exit code — none of which
 * an in-process async call provides as cleanly. The token is passed only
 * via the child's environment (SONAR_TOKEN), never as a CLI argument, so
 * it can never appear in a process listing.
 */

/** Injectable subprocess boundary; defaults to Node's real child_process.spawn. Tests inject a fake. */
export type SonarScannerSpawnFn = (
  command: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv; readonly windowsHide: boolean },
) => ChildProcess;

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const CE_TASK_ID_PATTERN = /\/api\/ce\/task\?id=([A-Za-z0-9_-]+)/;
const ANALYSIS_SUCCESSFUL_MARKER = "ANALYSIS SUCCESSFUL";

/** Known substrings emitted by the scanner/runtime for DNS/connectivity failures, distinct from an ordinary analysis failure. */
const NETWORK_FAILURE_MARKERS = [
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "getaddrinfo",
  "NetworkError",
  "net::ERR",
  "unable to get local issuer certificate",
];

export type SonarScannerOutcome = "succeeded" | "scanner_failure" | "timeout" | "network_failure" | "spawn_error";

export interface SonarScannerExecutionResult {
  readonly outcome: SonarScannerOutcome;
  readonly exitCode: number | null;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly durationMs: number;
  /** The SonarQube Compute Engine background-task id, parsed from the scanner's own report-submission log line, if found. */
  readonly ceTaskId: string | null;
  /** Captured stdout+stderr, bounded, and with the configured token (and any other supplied secrets) redacted. */
  readonly sanitizedOutput: string;
  readonly errorDetail: string | null;
}

export interface SonarScannerRunOptions {
  readonly workingDirectory: string;
  readonly config: SonarConfig;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  /** Extra non-secret `-D key=value` scanner properties; never a place for a token. */
  readonly extraProperties?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

export class SonarScannerNotInstalledError extends Error {
  constructor(detail: string) {
    super(`@sonar/scan's scanner CLI entrypoint could not be resolved: ${detail}`);
    this.name = "SonarScannerNotInstalledError";
  }
}

function resolveScannerBinPath(): string {
  try {
    return require.resolve("@sonar/scan/bin/sonar-scanner.js");
  } catch (error) {
    throw new SonarScannerNotInstalledError(error instanceof Error ? error.message : String(error));
  }
}

function classifyFailureOutput(output: string): "network_failure" | "scanner_failure" {
  return NETWORK_FAILURE_MARKERS.some((marker) => output.includes(marker)) ? "network_failure" : "scanner_failure";
}

export class SonarScannerService {
  private readonly spawnFn: SonarScannerSpawnFn;
  private readonly nodeExecutable: string;

  constructor(options: { readonly spawnFn?: SonarScannerSpawnFn; readonly nodeExecutable?: string } = {}) {
    this.spawnFn = options.spawnFn ?? ((command, args, spawnOptions) =>
      nodeSpawn(command, args as string[], spawnOptions));
    this.nodeExecutable = options.nodeExecutable ?? process.execPath;
  }

  async runScan(options: SonarScannerRunOptions): Promise<SonarScannerExecutionResult> {
    const startedAt = new Date();
    const startedAtIso = startedAt.toISOString();

    let binPath: string;
    try {
      binPath = resolveScannerBinPath();
    } catch (error) {
      const completedAt = new Date();
      return {
        outcome: "spawn_error",
        exitCode: null,
        startedAt: startedAtIso,
        completedAt: completedAt.toISOString(),
        durationMs: completedAt.getTime() - startedAt.getTime(),
        ceTaskId: null,
        sanitizedOutput: "",
        errorDetail: error instanceof Error ? error.message : String(error),
      };
    }

    const args = this.buildArgs(options);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      SONAR_TOKEN: options.config.token,
      SONAR_ORGANIZATION: options.config.organization,
    };

    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;

    const child = this.spawnFn(this.nodeExecutable, [binPath, ...args], {
      cwd: options.workingDirectory,
      env,
      windowsHide: true,
    });

    let output = "";
    const appendCapped = (chunk: Buffer | string): void => {
      if (output.length >= maxOutputBytes) return;
      output += chunk.toString("utf8");
    };
    child.stdout?.on("data", appendCapped);
    child.stderr?.on("data", appendCapped);

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, timeoutMs);

    let externallyAborted = false;
    const onAbort = (): void => {
      externallyAborted = true;
      child.kill("SIGTERM");
    };
    options.signal?.addEventListener("abort", onAbort);

    const settled = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>(
      (resolve) => {
        child.once("error", (error) => resolve({ code: null, signal: null, error }));
        child.once("exit", (code, signal) => resolve({ code, signal }));
      },
    );
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);

    const completedAt = new Date();
    const durationMs = completedAt.getTime() - startedAt.getTime();
    const sanitizedOutput = redactSecrets(output.length > maxOutputBytes ? output.slice(0, maxOutputBytes) : output, [
      options.config.token,
    ]);

    const base = {
      exitCode: settled.code,
      startedAt: startedAtIso,
      completedAt: completedAt.toISOString(),
      durationMs,
      sanitizedOutput,
    };

    if (settled.error) {
      return {
        ...base,
        outcome: "spawn_error",
        ceTaskId: null,
        errorDetail: settled.error.message,
      };
    }

    if (timedOut) {
      return {
        ...base,
        outcome: "timeout",
        ceTaskId: null,
        errorDetail: `Scanner did not complete within ${timeoutMs}ms and was terminated`,
      };
    }

    if (externallyAborted) {
      return {
        ...base,
        outcome: "timeout",
        ceTaskId: null,
        errorDetail: "Scanner was aborted via the supplied AbortSignal",
      };
    }

    const ceTaskId = CE_TASK_ID_PATTERN.exec(sanitizedOutput)?.[1] ?? null;

    if (settled.code === 0 && sanitizedOutput.includes(ANALYSIS_SUCCESSFUL_MARKER)) {
      return { ...base, outcome: "succeeded", ceTaskId, errorDetail: null };
    }

    // Never infer success from exit code 0 alone: the scanner has
    // succeeded without actually submitting a report in observed runs
    // (e.g. skipped due to a gate on an unsupported event); only the
    // explicit "ANALYSIS SUCCESSFUL" marker counts.
    const failureKind = classifyFailureOutput(sanitizedOutput);
    return {
      ...base,
      outcome: failureKind,
      ceTaskId,
      errorDetail: settled.code === 0
        ? 'Scanner exited 0 but its output did not contain the "ANALYSIS SUCCESSFUL" marker'
        : `Scanner exited with code ${settled.code ?? "null"} (signal ${settled.signal ?? "none"})`,
    };
  }

  private buildArgs(options: SonarScannerRunOptions): string[] {
    const args = [
      "-D", `sonar.projectKey=${options.config.projectKey}`,
      "-D", `sonar.organization=${options.config.organization}`,
      "-D", `sonar.projectBaseDir=${options.workingDirectory}`,
    ];
    for (const [key, value] of Object.entries(options.extraProperties ?? {})) {
      args.push("-D", `${key}=${value}`);
    }
    return args;
  }
}
