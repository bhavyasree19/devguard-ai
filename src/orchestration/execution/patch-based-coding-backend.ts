import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { agent, runAgent, type RunOutput } from "@future-agi/omega-sdk";
import {
  createOllamaChatProvider,
  OLLAMA_DEFAULT_BASE_URL,
  type OllamaChatProvider,
} from "@future-agi/omega-core";
import { ExecutionJsonValueSchema, type ExecutionJsonValue } from "./execution-contracts";
import type {
  AgentExecutionBackend,
  AgentExecutionBackendRequest,
  AgentExecutionBackendResult,
} from "./agent-execution-backend";
import { parsePatchProposal } from "./patch-proposal";
import { authorizePath } from "./path-authorization";
import {
  PatchExecutor,
  EXECUTOR_PROTECTED_PATHS,
  type PatchExecutionResult,
  type GitExecFn,
} from "./patch-executor";
import type { SafeCandidateWorktreeOptions } from "./worktree-safety";
import { assertLocalOllamaBaseUrl } from "./local-ollama";
export { NonLocalOllamaBaseUrlError } from "./local-ollama";

const MAX_CONTEXT_BYTES_PER_FILE = 20_000;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toTaskDescription(input: ExecutionJsonValue): string {
  return typeof input === "string" ? input : JSON.stringify(input);
}

/**
 * Mirrors patch-proposal.ts's PatchProposalSchema shape. Kept as a literal
 * JSON Schema (not derived from the Zod schema) so this file never needs to
 * trust an un-verified Zod-to-JSON-Schema conversion path — the same
 * verified mechanism (agent({ output }) + runAgent(), no tools) proven live
 * in the Stage 4.6.3 probe.
 */
const PATCH_PROPOSAL_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    taskId: { type: "string" },
    filesChanged: { type: "array", items: { type: "string" } },
    diff: { type: "string" },
    explanation: { type: "string" },
    assumptions: { type: "array", items: { type: "string" } },
    risks: { type: "array", items: { type: "string" } },
  },
  required: ["taskId", "filesChanged", "diff", "explanation", "assumptions", "risks"],
  additionalProperties: false,
};

function buildInstructions(agentId: string): string {
  return `You are the "${agentId}" agent in the DEVGUARD AI pipeline. You propose code changes ` +
    "as a single structured JSON object — you have no tools, no shell, and no filesystem access of " +
    "your own. Respond with ONLY that JSON object: no prose, no markdown fences, nothing outside it. " +
    "The \"diff\" field must be a unified diff using \"--- a/<path>\" and \"+++ b/<path>\" headers " +
    "(or \"/dev/null\" for creation/deletion), correct \"@@ -start,count +start,count @@\" hunk " +
    "headers, and valid context (' '), addition ('+') and deletion ('-') lines.";
}

function buildTaskPrompt(
  taskId: string,
  taskDescription: string,
  approvedPaths: readonly string[],
  context: readonly { path: string; content: string | null }[],
  expectedBehavior?: string,
  acceptanceCriteria?: readonly string[],
): string {
  const lines: string[] = [
    `Task ID: ${taskId}`,
    `Task description: ${taskDescription}`,
    "",
    "Approved files (you may only propose changes to these; nothing else will be accepted):",
    ...approvedPaths.map((path) => `- ${path}`),
    "",
    "Current content of approved files:",
  ];
  for (const file of context) {
    lines.push(`### ${file.path}`);
    lines.push(file.content === null ? "(does not exist yet — this would be a new file)" : "```");
    if (file.content !== null) {
      lines.push(file.content);
      lines.push("```");
    }
  }
  if (expectedBehavior) {
    lines.push("", `Expected behavior: ${expectedBehavior}`);
  }
  if (acceptanceCriteria && acceptanceCriteria.length > 0) {
    lines.push("", "Acceptance criteria:", ...acceptanceCriteria.map((c) => `- ${c}`));
  }
  lines.push(
    "",
    `Respond with ONLY a JSON object: {"taskId": "${taskId}", "filesChanged": [...], "diff": "...", ` +
    '"explanation": "...", "assumptions": [...], "risks": [...]}. No text outside the JSON object.',
  );
  return lines.join("\n");
}

export interface PatchBasedCodingBackendOptions extends SafeCandidateWorktreeOptions {
  readonly workspaceRoot: string;
  /** Required, independently supplied — never derived from the model's own output. */
  readonly approvedPaths: readonly string[];
  readonly model?: string;
  readonly baseUrl?: string;
  readonly protectedPaths?: readonly string[];
  readonly maxPatchBytes?: number;
  readonly maxFilesChanged?: number;
  readonly gitTimeoutMs?: number;
  readonly expectedBehavior?: string;
  readonly acceptanceCriteria?: readonly string[];
  readonly gitExecFn?: GitExecFn;
}

interface PatchExecutionEvidence {
  readonly taskId: string;
  readonly workflowRunId: string;
  readonly executionId: string;
  readonly provider: string;
  readonly model: string;
  readonly modelResponseValid: boolean;
  readonly proposedFiles: readonly string[];
  readonly actualChangedFiles: readonly string[];
  readonly patchApplied: boolean;
  readonly patchSizeBytes: number;
  readonly durationMs: number;
}

/**
 * End-to-end structured-patch coding backend: DEVGUARD AI, not the model,
 * performs every validation, application, and evidence-collection step.
 *
 * Pipeline: gather approved-path context (read-only) -> prompt Qwen via
 * Omega's `runAgent` with `tools: []` and a structured `output` contract
 * (Stage 4.6.3) -> parse/validate the reply as a PatchProposal (Stage
 * 4.6.4, unmodified) -> apply via PatchExecutor (Stage 4.6.5, unmodified)
 * -> report only what PatchExecutor's own independent git re-inspection
 * confirms. The model's `explanation` text is never treated as evidence of
 * anything; evidence always comes from `PatchExecutionResult`.
 */
export class PatchBasedCodingBackend implements AgentExecutionBackend {
  private readonly workspaceRoot: string;
  private readonly approvedPaths: readonly string[];
  private readonly provider: OllamaChatProvider;
  private readonly modelSpec: string;
  private readonly protectedPaths: readonly string[];
  private readonly expectedBehavior: string | undefined;
  private readonly acceptanceCriteria: readonly string[] | undefined;
  private readonly executor: PatchExecutor;

  constructor(options: PatchBasedCodingBackendOptions) {
    if (!options.approvedPaths || options.approvedPaths.length === 0) {
      throw new Error("PatchBasedCodingBackend requires a non-empty, explicitly supplied approvedPaths list");
    }
    this.workspaceRoot = options.workspaceRoot;
    this.approvedPaths = options.approvedPaths;
    this.protectedPaths = options.protectedPaths ?? EXECUTOR_PROTECTED_PATHS;
    this.expectedBehavior = options.expectedBehavior;
    this.acceptanceCriteria = options.acceptanceCriteria;

    const model = options.model ?? "qwen2.5-coder:7b";
    const baseUrl = options.baseUrl ?? OLLAMA_DEFAULT_BASE_URL;
    assertLocalOllamaBaseUrl(baseUrl);
    this.modelSpec = `ollama:${model}`;
    this.provider = createOllamaChatProvider({ model, baseUrl, id: this.modelSpec });

    // Constructing this performs assertSafeCandidateWorktree() internally
    // (Stage 4.6.5, unmodified) — construction fails fast for a non-worktree,
    // main/master, or the devguard-ai repository itself.
    this.executor = new PatchExecutor({
      workspaceRoot: options.workspaceRoot,
      disallowedBranches: options.disallowedBranches,
      repositoryRoot: options.repositoryRoot,
      protectedPaths: this.protectedPaths,
      maxPatchBytes: options.maxPatchBytes,
      maxFilesChanged: options.maxFilesChanged,
      timeoutMs: options.gitTimeoutMs,
      gitExecFn: options.gitExecFn,
    });
  }

  async execute(request: AgentExecutionBackendRequest): Promise<AgentExecutionBackendResult> {
    const startedAt = Date.now();
    const taskId = request.executionId;

    const omegaAgent = agent({
      id: request.agentId,
      name: request.agentId,
      instructions: buildInstructions(request.agentId),
      model: this.modelSpec,
      tools: [], // explicit: never omitted, never any custom tool registered
      output: PATCH_PROPOSAL_OUTPUT_SCHEMA,
      sandbox: { mode: "none" },
    });

    const prompt = buildTaskPrompt(
      taskId,
      toTaskDescription(request.input),
      this.approvedPaths,
      this.gatherApprovedPathContext(),
      this.expectedBehavior,
      this.acceptanceCriteria,
    );

    let output: RunOutput;
    try {
      output = await runAgent(omegaAgent, prompt, {
        providers: [this.provider],
        providerFromModel: () => this.provider,
        run: {
          sessionId: request.correlationId,
          metadata: { workflowRunId: request.workflowRunId, stepId: request.stepId, executionId: request.executionId },
          signal: request.signal,
        },
      });
    } catch (error) {
      if (request.signal.aborted) {
        return {
          outcome: "aborted",
          confirmed: false,
          reason: `Model generation aborted before completion: ${errorMessage(error)}`,
        };
      }
      return { outcome: "failed", error: { code: "OMEGA_PROVIDER_ERROR", message: errorMessage(error) } };
    }

    if (typeof output?.content !== "string") {
      return {
        outcome: "failed",
        error: { code: "MALFORMED_OMEGA_OUTPUT", message: "Omega RunOutput.content was missing or not a string" },
      };
    }

    const parsed = parsePatchProposal(output.content);
    if (!parsed.ok) {
      return {
        outcome: "failed",
        error: {
          code: parsed.reason === "malformed_json" ? "MALFORMED_PATCH_JSON" : "INVALID_PATCH_SCHEMA",
          message: `Model did not return a valid PatchProposal (taskId "${taskId}"): ${parsed.detail}`,
        },
      };
    }

    if (parsed.proposal.taskId !== taskId) {
      return {
        outcome: "failed",
        error: {
          code: "TASK_ID_MISMATCH",
          message: `Model's proposal taskId "${parsed.proposal.taskId}" does not match the requested task "${taskId}"`,
        },
      };
    }

    const executionResult = await this.executor.applyPatch({
      proposal: parsed.proposal,
      approvedPaths: this.approvedPaths, // independently supplied — never parsed.proposal.filesChanged
      signal: request.signal,
    });

    return this.toBackendResult(
      request,
      taskId,
      executionResult,
      Date.now() - startedAt,
      parsed.proposal.filesChanged,
      Buffer.byteLength(parsed.proposal.diff, "utf8"),
    );
  }

  /** Read-only: current content of approved paths that already exist, bounded in size, never logged raw. */
  private gatherApprovedPathContext(): readonly { path: string; content: string | null }[] {
    return this.approvedPaths.map((path) => {
      const authorized = authorizePath(path, {
        workspaceRoot: this.workspaceRoot,
        mustExist: false,
        protectedPaths: this.protectedPaths,
        approvedPaths: this.approvedPaths,
      });
      if (!authorized.ok) return { path, content: null };

      const fullPath = join(this.workspaceRoot, path);
      if (!existsSync(fullPath)) return { path, content: null };
      try {
        const raw = readFileSync(fullPath, "utf8");
        return { path, content: raw.length > MAX_CONTEXT_BYTES_PER_FILE ? raw.slice(0, MAX_CONTEXT_BYTES_PER_FILE) : raw };
      } catch {
        return { path, content: null };
      }
    });
  }

  private toBackendResult(
    request: AgentExecutionBackendRequest,
    taskId: string,
    executionResult: PatchExecutionResult,
    durationMs: number,
    proposedFiles: readonly string[],
    patchSizeBytes: number,
  ): AgentExecutionBackendResult {
    if (executionResult.ok) {
      const evidence: PatchExecutionEvidence = {
        taskId,
        workflowRunId: request.workflowRunId,
        executionId: request.executionId,
        provider: "ollama",
        model: this.modelSpec,
        modelResponseValid: true,
        proposedFiles,
        actualChangedFiles: executionResult.changedFiles,
        patchApplied: true,
        patchSizeBytes,
        durationMs,
      };
      const parsed = ExecutionJsonValueSchema.safeParse(evidence);
      if (!parsed.success) {
        return {
          outcome: "failed",
          error: { code: "MALFORMED_EVIDENCE", message: "Internal: evidence object failed JSON validation" },
        };
      }
      return { outcome: "succeeded", output: parsed.data };
    }

    if (executionResult.reason === "aborted" || executionResult.reason === "timeout") {
      return {
        outcome: "aborted",
        // Never confirmed: PatchExecutor itself cannot prove whether a
        // partial `git apply` write occurred before the abort/timeout —
        // see Stage 4.6.5's own documented limitation.
        confirmed: false,
        reason: `${executionResult.reason}: ${executionResult.detail}`,
      };
    }

    return {
      outcome: "failed",
      error: {
        code: executionResult.reason.toUpperCase(),
        message: `Patch execution failed for task "${taskId}": ${executionResult.detail}`,
      },
    };
  }
}
