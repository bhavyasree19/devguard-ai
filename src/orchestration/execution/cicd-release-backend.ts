import { createOllamaChatProvider, OLLAMA_DEFAULT_BASE_URL } from "@future-agi/omega-core";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import "dotenv/config";
import { loadSonarConfig } from "../../config/sonar-config";
import { runSonarAnalysis } from "../../tools/sonar/sonar-analysis-runner";
import { redactSecretPatterns } from "../../tools/security-scan/secret-patterns";
import { redactSecrets } from "../../tools/sonar/secret-redaction";
import { ExecutionJsonValueSchema } from "./execution-contracts";
import type { AgentExecutionBackend, AgentExecutionBackendRequest, AgentExecutionBackendResult } from "./agent-execution-backend";
import { CicdReleaseInputSchema, CicdReleaseOutputSchema } from "../contracts/stage-4-10";
import { assertLocalOllamaBaseUrl } from "./local-ollama";
import { runStage410Structured } from "./stage-4-10-omega";

const OUTPUT_TAIL_CHARS = 3_000;

export interface CicdCommandEvidence {
  readonly name: "build" | "test" | "coverage";
  readonly command: string;
  readonly status: "passed" | "failed";
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly outputTail: string;
}

export interface CicdTestCounts {
  readonly passed: number | null;
  readonly failed: number | null;
  readonly skipped: number | null;
}

/** Reads the counts from a vitest "Tests  N failed | N passed | N skipped (N)" summary line; null when not reported. */
export function parseVitestTestCounts(output: string): CicdTestCounts {
  const line = output.split(/\r?\n/).find((candidate) => /^\s*Tests\s+\d+/.test(candidate));
  const read = (label: string): number | null => {
    const match = line ? new RegExp(`(\\d+)\\s+${label}`).exec(line) : null;
    return match?.[1] === undefined ? (line ? 0 : null) : Number(match[1]);
  };
  return { passed: read("passed"), failed: read("failed"), skipped: read("skipped") };
}

function redactOutput(value: string): string {
  const secretValues = Object.entries(process.env)
    .filter(([name, entry]) => entry && /TOKEN|SECRET|PASSWORD|API[_-]?KEY|PRIVATE[_-]?KEY/i.test(name))
    .map(([, entry]) => entry)
    .filter((entry): entry is string => Boolean(entry));
  return redactSecretPatterns(redactSecrets(value, secretValues))
    .replace(/(Bearer\s+)[^\s,;]+/gi, "$1[REDACTED]");
}

function asText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Uint8Array) return Buffer.from(value).toString("utf8");
  return "";
}

export interface CicdReleaseBackendOptions {
  readonly repositoryRoot?: string;
  readonly model?: string;
  readonly baseUrl?: string;
  /**
   * Name of an npm script that produces coverage (for example "test:coverage"). Opt-in: when omitted, no coverage
   * is collected and the evidence says so. The script is run through the same fixed npm boundary.
   */
  readonly coverageScript?: string;
}

export class CicdReleaseBackend implements AgentExecutionBackend {
  private readonly provider;
  private readonly repositoryRoot: string;
  private readonly coverageScript?: string;
  constructor(options: CicdReleaseBackendOptions) {
    this.repositoryRoot = resolve(options.repositoryRoot ?? process.cwd());
    this.coverageScript = options.coverageScript;
    const baseUrl = options.baseUrl ?? OLLAMA_DEFAULT_BASE_URL;
    assertLocalOllamaBaseUrl(baseUrl);
    const model = options.model ?? "qwen2.5-coder:7b";
    this.provider = createOllamaChatProvider({ model, baseUrl, id: `ollama:${model}` });
  }

  private readCoverage(): Record<string, unknown> {
    const summaryPath = join(this.repositoryRoot, "coverage", "coverage-summary.json");
    const lcovPath = join(this.repositoryRoot, "coverage", "lcov.info");
    const lcovReportExists = existsSync(lcovPath);
    if (!existsSync(summaryPath)) {
      return { status: "failed", reason: "coverage summary was not produced", lcovReportExists };
    }
    try {
      const total = (JSON.parse(readFileSync(summaryPath, "utf8")) as { total?: Record<string, { pct?: number }> }).total ?? {};
      return {
        status: "collected",
        scope: "overall coverage of the files the coverage run measured; this is NOT changed-code coverage",
        overall: {
          statementsPct: total.statements?.pct ?? null,
          branchesPct: total.branches?.pct ?? null,
          functionsPct: total.functions?.pct ?? null,
          linesPct: total.lines?.pct ?? null,
        },
        lcovReportExists,
        lcovPath: "coverage/lcov.info",
      };
    } catch {
      return { status: "failed", reason: "coverage summary was unreadable", lcovReportExists };
    }
  }

  async execute(request: AgentExecutionBackendRequest): Promise<AgentExecutionBackendResult> {
    const input = CicdReleaseInputSchema.safeParse(request.input);
    if (!input.success) return { outcome: "failed", error: { code: "INVALID_INPUT", message: "Invalid CI/CD release input" } };
    const npmExecutable = process.platform === "win32"
      ? (["C:\\Program Files\\nodejs\\npm.cmd", join(process.env.ProgramFiles ?? "C:\\Program Files", "nodejs", "npm.cmd")].find((p) => existsSync(p)) ?? "npm.cmd")
      : "/usr/bin/npm";
    const commands: CicdCommandEvidence[] = [];
    // Fixed allowlist: only these npm invocations can ever run.
    const runCommand = (name: CicdCommandEvidence["name"], args: readonly string[]): { status: "passed" | "failed"; output: string } => {
      const startedAt = Date.now();
      let output: string;
      let exitCode: number | null = 0;
      let status: "passed" | "failed" = "passed";
      try {
        output = asText(execFileSync(npmExecutable, [...args], {
          cwd: this.repositoryRoot, encoding: "utf8", windowsHide: true, timeout: 300_000, maxBuffer: 8 * 1024 * 1024,
        }));
      } catch (error) {
        status = "failed";
        const failure = error as { status?: number | null; stdout?: unknown; stderr?: unknown };
        exitCode = typeof failure.status === "number" ? failure.status : null;
        output = `${asText(failure.stdout)}\n${asText(failure.stderr)}`;
      }
      commands.push({
        name, command: `npm ${args.join(" ")}`, status, exitCode, durationMs: Date.now() - startedAt,
        outputTail: redactOutput(output).slice(-OUTPUT_TAIL_CHARS),
      });
      return { status, output };
    };
    const buildRun = runCommand("build", ["run", "build"]);
    const testRun = runCommand("test", ["test"]);
    const buildResult = buildRun.status;
    const testResult = testRun.status;
    let coverageEvidence: Record<string, unknown> = { status: "not_run", reason: "no coverage script is configured for this release assessment" };
    if (this.coverageScript !== undefined) {
      const coverageRun = runCommand("coverage", ["run", this.coverageScript]);
      coverageEvidence = coverageRun.status === "passed"
        ? this.readCoverage()
        : { status: "failed", reason: `npm run ${this.coverageScript} exited non-zero`, lcovReportExists: existsSync(join(this.repositoryRoot, "coverage", "lcov.info")) };
    }
    const testCounts = parseVitestTestCounts(testRun.output);
    const sonarLoaded = loadSonarConfig();
    let sonarAnalysisId: string | null = null;
    let qualityGateStatus: "OK" | "ERROR" | "NONE" = "NONE";
    if (sonarLoaded.ok) {
      try {
        const sonar = await runSonarAnalysis({
          workingDirectory: this.repositoryRoot,
          config: sonarLoaded.config,
        });
        sonarAnalysisId = sonar.analysisId;
        qualityGateStatus = sonar.qualityGateStatus === "OK" ? "OK"
          : sonar.qualityGateStatus === "ERROR" ? "ERROR"
          : "NONE";
      } catch {
        qualityGateStatus = "ERROR";
      }
    }
    const measured = {
      commands,
      testCounts,
      coverage: coverageEvidence,
      sonar: sonarAnalysisId === null && qualityGateStatus === "NONE" ? "NOT_RUN" : qualityGateStatus,
    };
    const prompt = `Release assessment: ${request.executionId}\nRepository: ${input.data.repository}\nBranch: ${input.data.branch}\nCommit: ${input.data.commitSha}\nActual buildResult=${buildResult}\nActual testResult=${testResult}\nActual test counts=${JSON.stringify(testCounts)}\nActual coverage=${JSON.stringify(coverageEvidence)}\nSonar analysis: ${sonarAnalysisId ?? "(none)"}\nQuality gate: ${qualityGateStatus}\n${input.data.context ?? ""}\nScanner success does not imply quality-gate success. A passing build or test run alone is not release readiness.`;
    try {
      const result = await runStage410Structured(this.provider, request,
        "You are a CI/CD and release-readiness analyst. Use only supplied evidence. Never fabricate build, test, coverage or Sonar results.",
        prompt, CicdReleaseOutputSchema);
      const parsed = CicdReleaseOutputSchema.safeParse({
        ...(result.json as object),
        buildResult,
        testResult,
        coverageEvidence: measured,
        sonarAnalysisId,
        qualityGateStatus,
        repository: input.data.repository,
        branch: input.data.branch,
        commitSha: input.data.commitSha,
      });
      if (!parsed.success) throw new Error("Invalid model output");
      const output = { ...parsed.data };
      // Deterministic guard: a build and test pass never makes a release READY without an OK quality gate.
      if (buildResult === "failed" || testResult === "failed") {
        output.readinessVerdict = "BLOCKED";
      } else if (qualityGateStatus !== "OK" && output.readinessVerdict === "READY") {
        output.readinessVerdict = "NEEDS_HUMAN_APPROVAL";
      }
      const blockers = new Set(output.releaseBlockers);
      if (buildResult === "failed") blockers.add("Build command failed.");
      if (testResult === "failed") blockers.add("Test command failed.");
      if (qualityGateStatus === "NONE") blockers.add("SonarQube quality gate was not run, so release quality is unverified.");
      if (qualityGateStatus === "ERROR") blockers.add("SonarQube quality gate reported ERROR.");
      output.releaseBlockers = [...blockers];
      output.evidenceReferences = [
        ...output.evidenceReferences,
        ...commands.map((command) => `cicd:${command.name}:${command.status}:exit=${String(command.exitCode)}`),
      ];
      return { outcome: "succeeded", output: ExecutionJsonValueSchema.parse(output) };
    } catch (error) {
      if (request.signal.aborted) return { outcome: "aborted", confirmed: false, reason: error instanceof Error ? error.message : "Aborted" };
      return { outcome: "failed", error: { code: "OMEGA_PROVIDER_ERROR", message: error instanceof Error ? error.message : "Model execution failed" } };
    }
  }
}
