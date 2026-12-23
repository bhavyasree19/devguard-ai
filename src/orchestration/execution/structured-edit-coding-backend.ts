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
import { parseStructuredEditProposal } from "./structured-edit-proposal";
import { validateStructuredEditProposal } from "./structured-edit-validator";
import { buildCombinedUnifiedDiff } from "./structured-edit-diff-builder";
import { PatchProposalSchema, type PatchProposal } from "./patch-proposal";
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

/** Mirrors structured-edit-proposal.ts's StructuredEditProposalSchema shape, kept in sync manually (same pattern as patch-based-coding-backend.ts). */
const STRUCTURED_EDIT_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    taskId: { type: "string" },
    edits: {
      type: "array",
      items: {
        type: "object",
        properties: {
          path: { type: "string" },
          operation: { type: "string", enum: ["replace"] },
          oldText: { type: "string" },
          newText: { type: "string" },
        },
        required: ["path", "operation", "oldText", "newText"],
        additionalProperties: false,
      },
    },
    explanation: { type: "string" },
  },
  required: ["taskId", "edits", "explanation"],
  additionalProperties: false,
};

function buildInstructions(agentId: string): string {
  return `You are the "${agentId}" agent in the DEVGUARD AI pipeline. You propose code changes as ` +
    "exact text replacements — you never write diff/patch syntax, you have no tools, no shell, and no " +
    "filesystem access of your own. For each change, give the exact existing text to find (oldText) and " +
    "the exact text to replace it with (newText). oldText must match the current file content exactly, " +
    "character for character, including whitespace and indentation, and must occur exactly once in the " +
    "file. Respond with ONLY a JSON object: no prose, no markdown fences, nothing outside it.";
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
    lines.push(file.content === null ? "(could not be read)" : "```");
    if (file.content !== null) {
      lines.push(file.content);
      lines.push("```");
    }
  }
  if (expectedBehavior) lines.push("", `Expected behavior: ${expectedBehavior}`);
  if (acceptanceCriteria && acceptanceCriteria.length > 0) {
    lines.push("", "Acceptance criteria:", ...acceptanceCriteria.map((c) => `- ${c}`));
  }
  lines.push(
    "",
    `Respond with ONLY a JSON object: {"taskId": "${taskId}", "edits": [{"path": "...", ` +
    '"operation": "replace", "oldText": "...", "newText": "..."}], "explanation": "..."}. ' +
    "No text outside the JSON object. Do not write a unified diff or any diff syntax.",
  );
  return lines.join("\n");
}

export interface StructuredEditCodingBackendOptions extends SafeCandidateWorktreeOptions {
  readonly workspaceRoot: string;
  readonly approvedPaths: readonly string[];
  readonly model?: string;
  readonly baseUrl?: string;
  readonly protectedPaths?: readonly string[];
  readonly maxEdits?: number;
  readonly maxTextBytes?: number;
  readonly gitTimeoutMs?: number;
  readonly expectedBehavior?: string;
  readonly acceptanceCriteria?: readonly string[];
  readonly gitExecFn?: GitExecFn;
}

interface StructuredEditEvidence {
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
 * Structured-edit alternative to PatchBasedCodingBackend (Stage 4.6.6,
 * unmodified): the model returns exact oldText/newText replacements, never
 * diff syntax. DEVGUARD itself constructs the unified diff
 * (structured-edit-diff-builder.ts) from the model's edit and the file's
 * real current content, then runs that DEVGUARD-authored diff through the
 * same, unmodified PatchExecutor (Stage 4.6.5) used by the diff-based
 * backend — never a separate application path.
 */
export class StructuredEditCodingBackend implements AgentExecutionBackend {
  private readonly workspaceRoot: string;
  private readonly approvedPaths: readonly string[];
  private readonly provider: OllamaChatProvider;
  private readonly modelSpec: string;
  private readonly protectedPaths: readonly string[];
  private readonly maxEdits: number | undefined;
  private readonly maxTextBytes: number | undefined;
  private readonly expectedBehavior: string | undefined;
  private readonly acceptanceCriteria: readonly string[] | undefined;
  private readonly executor: PatchExecutor;

  constructor(options: StructuredEditCodingBackendOptions) {
    if (!options.approvedPaths || options.approvedPaths.length === 0) {
      throw new Error("StructuredEditCodingBackend requires a non-empty, explicitly supplied approvedPaths list");
    }
    this.workspaceRoot = options.workspaceRoot;
    this.approvedPaths = options.approvedPaths;
    this.protectedPaths = options.protectedPaths ?? EXECUTOR_PROTECTED_PATHS;
    this.maxEdits = options.maxEdits;
    this.maxTextBytes = options.maxTextBytes;
    this.expectedBehavior = options.expectedBehavior;
    this.acceptanceCriteria = options.acceptanceCriteria;

    const model = options.model ?? "qwen2.5-coder:7b";
    const baseUrl = options.baseUrl ?? OLLAMA_DEFAULT_BASE_URL;
    assertLocalOllamaBaseUrl(baseUrl);
    this.modelSpec = `ollama:${model}`;
    this.provider = createOllamaChatProvider({ model, baseUrl, id: this.modelSpec });

    this.executor = new PatchExecutor({
      workspaceRoot: options.workspaceRoot,
      disallowedBranches: options.disallowedBranches,
      repositoryRoot: options.repositoryRoot,
      protectedPaths: this.protectedPaths,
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
      tools: [],
      output: STRUCTURED_EDIT_OUTPUT_SCHEMA,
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
        return { outcome: "aborted", confirmed: false, reason: `Model generation aborted before completion: ${errorMessage(error)}` };
      }
      return { outcome: "failed", error: { code: "OMEGA_PROVIDER_ERROR", message: errorMessage(error) } };
    }

    if (typeof output?.content !== "string") {
      return {
        outcome: "failed",
        error: { code: "MALFORMED_OMEGA_OUTPUT", message: "Omega RunOutput.content was missing or not a string" },
      };
    }

    const parsed = parseStructuredEditProposal(output.content);
    if (!parsed.ok) {
      return {
        outcome: "failed",
        error: {
          code: parsed.reason === "malformed_json" ? "MALFORMED_EDIT_JSON" : "INVALID_EDIT_SCHEMA",
          message: `Model did not return a valid StructuredEditProposal (taskId "${taskId}"): ${parsed.detail}`,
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

    const validation = validateStructuredEditProposal(parsed.proposal, {
      workspaceRoot: this.workspaceRoot,
      taskId,
      approvedPaths: this.approvedPaths,
      protectedPaths: this.protectedPaths,
      maxEdits: this.maxEdits,
      maxTextBytes: this.maxTextBytes,
    });
    if (!validation.ok) {
      return {
        outcome: "failed",
        error: { code: validation.reason.toUpperCase(), message: `Edit validation failed for task "${taskId}": ${validation.detail}` },
      };
    }

    // DEVGUARD constructs the diff itself; the model never produced any diff syntax.
    const diff = buildCombinedUnifiedDiff(validation.files);
    const constructedProposal: PatchProposal = {
      taskId,
      filesChanged: validation.files.map((file) => file.path),
      diff,
      explanation: parsed.proposal.explanation,
      assumptions: [],
      risks: [],
    };
    const schemaCheck = PatchProposalSchema.safeParse(constructedProposal);
    if (!schemaCheck.success) {
      return {
        outcome: "failed",
        error: { code: "INTERNAL_DIFF_CONSTRUCTION_ERROR", message: "DEVGUARD-constructed PatchProposal failed its own schema check" },
      };
    }

    const executionResult = await this.executor.applyPatch({
      proposal: schemaCheck.data,
      approvedPaths: this.approvedPaths,
      signal: request.signal,
    });

    return this.toBackendResult(
      request,
      taskId,
      executionResult,
      Date.now() - startedAt,
      validation.files.map((file) => file.path),
      Buffer.byteLength(diff, "utf8"),
    );
  }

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
      const evidence: StructuredEditEvidence = {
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
        return { outcome: "failed", error: { code: "MALFORMED_EVIDENCE", message: "Internal: evidence object failed JSON validation" } };
      }
      return { outcome: "succeeded", output: parsed.data };
    }

    if (executionResult.reason === "aborted" || executionResult.reason === "timeout") {
      return {
        outcome: "aborted",
        confirmed: false,
        reason: `${executionResult.reason}: ${executionResult.detail}`,
      };
    }

    return {
      outcome: "failed",
      error: { code: executionResult.reason.toUpperCase(), message: `Patch execution failed for task "${taskId}": ${executionResult.detail}` },
    };
  }
}
