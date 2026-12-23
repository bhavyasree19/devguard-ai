import { createOllamaChatProvider, OLLAMA_DEFAULT_BASE_URL } from "@future-agi/omega-core";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ExecutionJsonValueSchema } from "./execution-contracts";
import type { AgentExecutionBackend, AgentExecutionBackendRequest, AgentExecutionBackendResult } from "./agent-execution-backend";
import { CodeReviewInputSchema, CodeReviewOutputSchema } from "../contracts/stage-4-10";
import { assertLocalOllamaBaseUrl } from "./local-ollama";
import { runStage410Structured } from "./stage-4-10-omega";
import {
  buildGroundingSources,
  describeValidDiffRanges,
  findStaleDiffLines,
  validateCodeReviewGrounding,
} from "./code-review-grounding";
import { redactSecretPatterns } from "../../tools/security-scan/secret-patterns";
import { redactSecrets } from "../../tools/sonar/secret-redaction";

const MAX_DIAGNOSTIC_RAW_BYTES = 50_000;
const MAX_ERROR_MESSAGE_LENGTH = 1_500;
/** A changed file larger than this is rejected, never silently truncated: the reviewer must see whole current files. */
const MAX_REVIEW_FILE_CHARS = 24_000;

function redactDiagnosticText(value: string): string {
  const secretValues = Object.entries(process.env)
    .filter(([name, entry]) => entry && /TOKEN|SECRET|PASSWORD|API[_-]?KEY|PRIVATE[_-]?KEY/i.test(name))
    .map(([, entry]) => entry)
    .filter((entry): entry is string => Boolean(entry));
  return redactSecretPatterns(redactSecrets(value, secretValues))
    .replace(/(Bearer\s+)[^\s,;]+/gi, "$1[REDACTED]")
    .replace(/((?:token|secret|password|api[_-]?key)\s*[=:]\s*)[^\s,;]+/gi, "$1[REDACTED]");
}

function truncateText(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength - 3)}...`;
}

export interface CodeReviewDebateBackendOptions {
  readonly repositoryRoot: string;
  readonly model?: string;
  readonly baseUrl?: string;
  /** Optional directory where redacted raw model output is persisted on failures for safe diagnosis. */
  readonly diagnosticOutputDir?: string;
}

export class CodeReviewDebateBackend implements AgentExecutionBackend {
  private readonly provider;
  private readonly repositoryRoot: string;
  private readonly diagnosticOutputDir?: string;

  constructor(options: CodeReviewDebateBackendOptions) {
    this.repositoryRoot = options.repositoryRoot;
    this.diagnosticOutputDir = options.diagnosticOutputDir ? resolve(options.diagnosticOutputDir) : undefined;
    const baseUrl = options.baseUrl ?? OLLAMA_DEFAULT_BASE_URL;
    assertLocalOllamaBaseUrl(baseUrl);
    const model = options.model ?? "qwen2.5-coder:7b";
    this.provider = createOllamaChatProvider({ model, baseUrl, id: `ollama:${model}` });
  }

  private persistDiagnostic(
    request: AgentExecutionBackendRequest,
    failureCode: string,
    failureMessage: string,
    rejectedReferences: readonly string[],
    rawModelOutput: unknown,
  ): void {
    if (!this.diagnosticOutputDir) return;
    try {
      mkdirSync(this.diagnosticOutputDir, { recursive: true });
      const safeExecutionId = request.executionId.replace(/[^A-Za-z0-9_.-]/g, "_");
      const filePath = join(this.diagnosticOutputDir, `code-review-${safeExecutionId}.json`);
      const serializedRaw = typeof rawModelOutput === "string"
        ? rawModelOutput
        : JSON.stringify(rawModelOutput, null, 2) ?? String(rawModelOutput);
      const payload = {
        timestamp: new Date().toISOString(),
        workflowRunId: request.workflowRunId,
        stepId: request.stepId,
        executionId: request.executionId,
        failureCode,
        failureMessage: redactDiagnosticText(failureMessage),
        rejectedReferences: rejectedReferences.map((ref) => truncateText(redactDiagnosticText(ref), 500)),
        rawModelOutput: truncateText(redactDiagnosticText(serializedRaw), MAX_DIAGNOSTIC_RAW_BYTES),
      };
      writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    } catch {
      // Never mask the primary validation or execution failure if diagnostic persistence fails.
    }
  }

  async execute(request: AgentExecutionBackendRequest): Promise<AgentExecutionBackendResult> {
    const input = CodeReviewInputSchema.safeParse(request.input);
    if (!input.success) return { outcome: "failed", error: { code: "INVALID_INPUT", message: "Invalid code review input" } };
    let diff = input.data.diff;
    if (!diff) {
      try {
        diff = this.readDiff(this.repositoryRoot, ["diff", "--no-ext-diff", "--unified=3", "HEAD"]);
      } catch (error) {
        return { outcome: "failed", error: { code: "DIFF_READ_FAILED", message: error instanceof Error ? error.message : "Could not read Git diff" } };
      }
    }
    const requirements = input.data.requirements ?? [];
    const testResults = input.data.verifiedTestResults ?? [];
    const sources = buildGroundingSources({
      repositoryRoot: this.repositoryRoot,
      commitOrDiffReference: input.data.commitOrDiffReference,
      diff,
      requirements,
      testResults,
    });
    const contextFailure = this.inspectReviewContext(request, sources);
    if (contextFailure) return contextFailure;
    const validRanges = describeValidDiffRanges(sources);
    const currentFileSections = sources.changedFiles.map((file) => {
      const lines = sources.repositoryFiles.get(file) ?? [];
      const sha = createHash("sha256").update(lines.join("\n")).digest("hex");
      return [
        `=== SOURCE repository_file: ${file} (CURRENT contents after the change; ${lines.length} lines; sha256 ${sha}) ===`,
        "Each line is shown as <line number>| <text>. The \"<line number>| \" prefix is NOT part of the file: never include it in a snippet.",
        ...lines.map((line, index) => `${index + 1}| ${line}`),
        `=== END SOURCE repository_file: ${file} ===`,
      ].join("\n");
    });
    const prompt = [
      `Review ID: ${request.executionId}`,
      `Reference: ${input.data.commitOrDiffReference}`,
      "Source versions: the diff below is the change; the repository_file sources are the CURRENT files AFTER that change. Lines starting with \"-\" in the diff are OLD code that has been REMOVED and no longer exists in the current file. Lines starting with \"+\" or a space are current.",
      `=== SOURCE git_diff ===\n${diff}\n=== END SOURCE git_diff ===`,
      ...currentFileSections,
      `Changed files:\n${sources.changedFiles.join("\n")}`,
      `Valid new-side line ranges from diff:\n${validRanges || "(none)"}`,
      `=== SOURCE requirement ===\n${requirements.map((entry) => `- ${entry}`).join("\n") || "(none supplied)"}\n=== END SOURCE requirement ===`,
      `=== SOURCE test_result ===\n${testResults.map((entry) => `- ${entry}`).join("\n") || "(none supplied)"}\n=== END SOURCE test_result ===`,
      ...(input.data.context ? [`Context:\n${input.data.context}`] : []),
      "Grounding rules (strictly enforced):",
      "- Review the CURRENT code. Never describe code that appears only on a \"-\" diff line as if it still exists. To cite removed code, use evidenceSource git_diff with diffSide \"old\".",
      "- For git_diff evidence set diffSide to \"new\" (added or context lines, current code) or \"old\" (removed lines). Quote the snippet from that side only.",
      "- Quote evidence exactly, character for character, from within ONE source section only; never join text from different sources and never copy the \"<line number>| \" prefix or the diff +/- marker into a snippet.",
      "- Set reviewId to the exact Review ID above.",
      "- Every finding's affectedFile must be copied verbatim from Changed files.",
      "- Always set every finding's lineNumber to null. The verifier computes the verified line number from your exact snippet; do not guess line numbers and do not copy the \"<line number>| \" prefix.",
      "- Every finding's evidenceSource must be one of: git_diff, requirement, repository_file, test_result (use test_result only when Verified test results are supplied).",
      "- Every finding's evidenceSnippet must be an exact verbatim substring copied from that exact evidenceSource (no paraphrasing, no invented requirement IDs like REQ-1).",
      "- Set kind to \"verified_finding\" and confirmationStatus to \"confirmed\" ONLY for defects proven by verbatim evidence. Set kind to \"suggestion\" and confirmationStatus to \"suggestion\" for optional improvements or unverified concerns. Never mark a suggestion as confirmed.",
      "- Every evidenceReferences entry must be an exact verbatim quote from a diff line, a changed file:line inside the valid range, a verbatim requirement, the exact Reference value above, or (if supplied) a verbatim test result. Do not invent requirement IDs, file paths, or line numbers.",
      "- Never approve unsupported claims. If unresolved critical/high concerns exist, use NEEDS_HUMAN_REVIEW.",
    ].join("\n\n");
    let rawJson: unknown;
    try {
      const result = await runStage410Structured(this.provider, request,
        "You are an independent code reviewer and debate facilitator. Inspect only the supplied diff, requirements, and verified test results. Never invent developer responses, file paths, line numbers, or requirement IDs.",
        prompt, CodeReviewOutputSchema);
      rawJson = result.json;
      const parsed = CodeReviewOutputSchema.safeParse({
        ...(result.json as object),
        reviewId: request.executionId,
        commitOrDiffReference: input.data.commitOrDiffReference,
        changedFiles: sources.changedFiles,
      });
      if (!parsed.success) {
        const message = `Invalid model output: ${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`;
        this.persistDiagnostic(request, "INVALID_MODEL_OUTPUT", message, [], rawJson);
        return {
          outcome: "failed",
          error: {
            code: "INVALID_MODEL_OUTPUT",
            message: truncateText(redactDiagnosticText(message), MAX_ERROR_MESSAGE_LENGTH),
          },
        };
      }
      const grounding = validateCodeReviewGrounding(parsed.data, sources);
      if (!grounding.ok) {
        this.persistDiagnostic(request, grounding.code, grounding.message, grounding.rejectedReferences, rawJson);
        return {
          outcome: "failed",
          error: {
            code: grounding.code,
            message: truncateText(redactDiagnosticText(grounding.message), MAX_ERROR_MESSAGE_LENGTH),
          },
        };
      }
      return { outcome: "succeeded", output: ExecutionJsonValueSchema.parse(grounding.output) };
    } catch (error) {
      if (request.signal.aborted) return { outcome: "aborted", confirmed: false, reason: error instanceof Error ? error.message : "Aborted" };
      const message = error instanceof Error ? error.message : "Model execution failed";
      this.persistDiagnostic(request, "OMEGA_PROVIDER_ERROR", message, [], rawJson ?? null);
      return { outcome: "failed", error: { code: "OMEGA_PROVIDER_ERROR", message: truncateText(redactDiagnosticText(message), MAX_ERROR_MESSAGE_LENGTH) } };
    }
  }

  /** Fails closed when the reviewer would see stale, mixed-version or truncated context. */
  private inspectReviewContext(
    request: AgentExecutionBackendRequest,
    sources: ReturnType<typeof buildGroundingSources>,
  ): AgentExecutionBackendResult | null {
    const fail = (code: string, message: string, rejected: readonly string[]): AgentExecutionBackendResult => {
      this.persistDiagnostic(request, code, message, rejected, null);
      return { outcome: "failed", error: { code, message: truncateText(redactDiagnosticText(message), MAX_ERROR_MESSAGE_LENGTH) } };
    };
    const unreadable = sources.changedFiles.filter((file) => !sources.repositoryFiles.has(file));
    if (unreadable.length > 0) {
      return fail("REVIEW_CONTEXT_UNAVAILABLE", `Current contents of changed file(s) could not be read: ${JSON.stringify(unreadable)}`, unreadable);
    }
    const tooLarge = sources.changedFiles.filter((file) => (sources.repositoryFiles.get(file) ?? []).join("\n").length > MAX_REVIEW_FILE_CHARS);
    if (tooLarge.length > 0) {
      return fail("REVIEW_CONTEXT_TOO_LARGE", `Changed file(s) exceed the ${MAX_REVIEW_FILE_CHARS}-character review context limit and are not truncated: ${JSON.stringify(tooLarge)}`, tooLarge);
    }
    const stale = findStaleDiffLines(sources);
    if (stale.length > 0) {
      return fail("STALE_REVIEW_CONTEXT", `The supplied diff does not match the current repository files at: ${JSON.stringify(stale.slice(0, 20))}`, stale.slice(0, 20));
    }
    return null;
  }

  /** Fixed, read-only Git command boundary for callers that need to materialize an actual diff. */
  readDiff(repositoryRoot: string, args: readonly string[]): string {
    const candidates = process.platform === "win32"
      ? [
          join(process.env["ProgramFiles"] ?? "C:\\Program Files", "Git", "cmd", "git.exe"),
          join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Git", "cmd", "git.exe"),
        ]
      : ["/usr/bin/git", "/usr/local/bin/git"];
    const gitExecutable = candidates.find((candidate) => existsSync(candidate));
    if (!gitExecutable) throw new Error("Git executable not found in a fixed system directory");
    return execFileSync(gitExecutable, [...args], { cwd: repositoryRoot, encoding: "utf8", windowsHide: true });
  }
}
