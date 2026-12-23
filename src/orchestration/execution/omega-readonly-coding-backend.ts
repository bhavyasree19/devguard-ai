import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { agent, runAgent, tool, type RunOutput } from "@future-agi/omega-sdk";
import {
  createOllamaChatProvider,
  OLLAMA_DEFAULT_BASE_URL,
  type JsonObject,
  type OllamaChatProvider,
} from "@future-agi/omega-core";
import { ExecutionJsonValueSchema, type ExecutionJsonValue } from "./execution-contracts";
import type {
  AgentExecutionBackend,
  AgentExecutionBackendRequest,
  AgentExecutionBackendResult,
} from "./agent-execution-backend";
import {
  assertSafeCandidateWorktree,
  tryRealpath,
  type SafeCandidateWorktreeOptions,
} from "./worktree-safety";
import { assertLocalOllamaBaseUrl } from "./local-ollama";
export { NonLocalOllamaBaseUrlError } from "./local-ollama";

const DEFAULT_MAX_FILE_BYTES = 262_144; // 256 KiB

/** Thrown inside the tool's execute(); Omega turns this into a failed ToolResult (`ok: false`), never a crashed run. */
export class ReadFileToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReadFileToolError";
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toOmegaInput(input: ExecutionJsonValue): string {
  return typeof input === "string" ? input : JSON.stringify(input);
}

function defaultInstructionsForAgent(agentId: string): string {
  return `You are the "${agentId}" agent in the DEVGUARD AI pipeline. ` +
    "You may use the read_file tool to inspect files in the authorized workspace. " +
    "You cannot write, delete, or run commands. Carry out the task described in the " +
    "user's message using read_file as needed, and respond with your finding.";
}

/**
 * Resolves `requestedPath` against `workspaceRoot`, rejecting anything that
 * is not a plain, contained, right-sized file — independent of whatever
 * Omega's own Sandbox does internally (defense in depth, not a replacement
 * for it; see Stage 4.6.1's report).
 *
 * Checks, in order: non-empty string; not absolute; no `..` traversal (via
 * path.relative, robust to mixed separators); file exists; real path
 * (after resolving any symlink) is still inside the real, symlink-free
 * workspace root; size within `maxFileBytes`.
 */
function resolveSafeFilePath(
  workspaceRoot: string,
  requestedPath: unknown,
  maxFileBytes: number,
): string {
  if (typeof requestedPath !== "string" || requestedPath.trim().length === 0) {
    throw new ReadFileToolError("path must be a non-empty string");
  }
  if (isAbsolute(requestedPath)) {
    throw new ReadFileToolError(`Absolute paths are not allowed: "${requestedPath}"`);
  }

  const normalizedRoot = resolve(workspaceRoot);
  const candidate = resolve(normalizedRoot, requestedPath);
  const relativeToRoot = relative(normalizedRoot, candidate);
  if (relativeToRoot.startsWith("..") || isAbsolute(relativeToRoot)) {
    throw new ReadFileToolError(`Path traversal outside the workspace is not allowed: "${requestedPath}"`);
  }

  if (!existsSync(candidate)) {
    throw new ReadFileToolError(`File not found: "${requestedPath}"`);
  }

  const realCandidate = tryRealpath(candidate);
  const realRoot = tryRealpath(normalizedRoot);
  if (!realCandidate || !realRoot) {
    throw new ReadFileToolError(`File not found: "${requestedPath}"`);
  }
  const relativeRealPath = relative(realRoot, realCandidate);
  if (relativeRealPath.startsWith("..") || isAbsolute(relativeRealPath) ||
    (realCandidate !== realRoot && !realCandidate.startsWith(realRoot + sep))) {
    throw new ReadFileToolError(`Path resolves outside the workspace via a symlink: "${requestedPath}"`);
  }

  const stats = statSync(candidate);
  if (!stats.isFile()) {
    throw new ReadFileToolError(`Not a regular file: "${requestedPath}"`);
  }
  if (stats.size > maxFileBytes) {
    throw new ReadFileToolError(
      `File is too large (${stats.size} bytes, limit ${maxFileBytes} bytes): "${requestedPath}"`,
    );
  }

  return candidate;
}

/**
 * Builds the sole tool this backend ever registers. Read-only, no write,
 * delete, shell, git, or network capability exists anywhere in this file.
 * Validates and resolves the path itself (see resolveSafeFilePath) before
 * ever touching the filesystem, then reads through Omega's own
 * run-scoped `context.sandbox` (per Stage 4.6.1), which is independently
 * rooted at the same workspace via the agent's `sandbox` policy.
 */
/** Exported for direct, deterministic testing of the tool's own execute() logic without running a model. */
export function createReadFileTool(workspaceRoot: string, maxFileBytes: number) {
  return tool({
    name: "read_file",
    description: "Read a UTF-8 text file inside the authorized workspace. " +
      "The path must be relative to the workspace root; absolute paths and \"..\" are refused.",
    inputSchema: { path: "string" },
    annotations: { readOnly: true, destructive: false, idempotent: true },
    async execute(input: JsonObject, context): Promise<JsonObject> {
      if (context.signal?.aborted) {
        throw new ReadFileToolError("Aborted before read_file executed");
      }

      const requestedPath = input.path;
      resolveSafeFilePath(workspaceRoot, requestedPath, maxFileBytes);
      const path = requestedPath as string;

      // The actual read goes through Omega's sandbox (rooted at
      // workspaceRoot via SandboxPolicy), not raw fs — resolveSafeFilePath
      // above is this tool's own independent containment/size check, run
      // first, never a substitute for it.
      const content = await context.sandbox.readFile(path);
      // Never log file contents: nothing here writes `content` to any log.
      return { path, bytes: Buffer.byteLength(content, "utf8"), content };
    },
  });
}

export interface OmegaReadOnlyCodingBackendOptions extends SafeCandidateWorktreeOptions {
  readonly workspaceRoot: string;
  readonly model?: string;
  readonly baseUrl?: string;
  readonly maxFileBytes?: number;
  readonly instructionsForAgent?: (agentId: string) => string;
}

/**
 * Read-only Omega coding backend: registers exactly one tool, `read_file`,
 * sandboxed to a single candidate worktree, pinned to the local Ollama
 * provider. No write_file, apply_patch, shell, git, or network tool exists
 * anywhere in this class — Stage 4.6.3+ scope, deliberately not built here.
 *
 * Security (see worktree-safety.ts and Stage 4.6.1's report):
 * - assertSafeCandidateWorktree() refuses construction unless
 *   `workspaceRoot` is an isolated git worktree, not on a disallowed
 *   branch, and not inside the DEVGUARD AI repository itself.
 * - `agent({ sandbox: { mode: "local", root: workspaceRoot, network: "none" } })`
 *   gives every tool call Omega's own root-confined, network-disabled
 *   sandbox (Stage 4.6.1, verified from omega-core/dist/types.d.ts).
 * - read_file independently re-validates every path (traversal, absolute,
 *   symlink-escape, size) before ever touching the filesystem — defense in
 *   depth, not a replacement for the sandbox's own confinement.
 * - Local-only model routing: identical allowlist/no-credential pattern as
 *   OmegaAgentExecutionBackend (that class itself is never modified here).
 *
 * Owns no workflow state, no execution records, no persistence.
 */
export class OmegaReadOnlyCodingBackend implements AgentExecutionBackend {
  private readonly workspaceRoot: string;
  private readonly provider: OllamaChatProvider;
  private readonly modelSpec: string;
  private readonly maxFileBytes: number;
  private readonly instructionsForAgent: (agentId: string) => string;

  constructor(options: OmegaReadOnlyCodingBackendOptions) {
    this.workspaceRoot = resolve(options.workspaceRoot);
    assertSafeCandidateWorktree(this.workspaceRoot, {
      disallowedBranches: options.disallowedBranches,
      repositoryRoot: options.repositoryRoot,
    });

    const model = options.model ?? "qwen2.5-coder:7b";
    const baseUrl = options.baseUrl ?? OLLAMA_DEFAULT_BASE_URL;
    assertLocalOllamaBaseUrl(baseUrl);
    this.modelSpec = `ollama:${model}`;
    this.provider = createOllamaChatProvider({ model, baseUrl, id: this.modelSpec });

    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    this.instructionsForAgent = options.instructionsForAgent ?? defaultInstructionsForAgent;
  }

  async execute(request: AgentExecutionBackendRequest): Promise<AgentExecutionBackendResult> {
    const readFileTool = createReadFileTool(this.workspaceRoot, this.maxFileBytes);

    const omegaAgent = agent({
      id: request.agentId,
      name: request.agentId,
      instructions: this.instructionsForAgent(request.agentId),
      model: this.modelSpec,
      tools: [readFileTool],
      sandbox: { mode: "local", root: this.workspaceRoot, network: "none" },
    });

    let output: RunOutput;
    try {
      output = await runAgent(omegaAgent, toOmegaInput(request.input), {
        providers: [this.provider],
        providerFromModel: () => this.provider,
        run: {
          sessionId: request.correlationId,
          metadata: {
            workflowRunId: request.workflowRunId,
            stepId: request.stepId,
            executionId: request.executionId,
          },
          signal: request.signal,
        },
      });
    } catch (error) {
      if (request.signal.aborted) {
        return {
          outcome: "aborted",
          confirmed: false,
          reason: "Execution aborted before completion; whether the local " +
            `Ollama server stopped generating after disconnect is not confirmed: ${errorMessage(error)}`,
        };
      }
      return {
        outcome: "failed",
        error: { code: "OMEGA_PROVIDER_ERROR", message: errorMessage(error) },
      };
    }

    return this.toBackendResult(output);
  }

  private toBackendResult(output: RunOutput): AgentExecutionBackendResult {
    if (typeof output?.content !== "string") {
      return {
        outcome: "failed",
        error: {
          code: "MALFORMED_OMEGA_OUTPUT",
          message: "Omega RunOutput.content was missing or not a string",
        },
      };
    }

    const toolResults = Array.isArray(output.toolResults) ? output.toolResults : [];
    const readFileResults = toolResults.filter((result) => result?.name === "read_file");

    const candidate = {
      content: output.content,
      toolCallCount: toolResults.length,
      readFileCallCount: readFileResults.length,
      readFileSuccessCount: readFileResults.filter((result) => result.ok === true).length,
    };

    const parsed = ExecutionJsonValueSchema.safeParse(candidate);
    if (!parsed.success) {
      return {
        outcome: "failed",
        error: {
          code: "MALFORMED_OMEGA_OUTPUT",
          message: `Omega RunOutput could not be converted into a valid execution output: ${parsed.error.issues
            .map((issue) => issue.message)
            .join("; ")}`,
        },
      };
    }

    return { outcome: "succeeded", output: parsed.data };
  }
}
