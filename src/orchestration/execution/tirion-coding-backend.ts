import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { ExecutionJsonValueSchema, type ExecutionJsonValue } from "./execution-contracts";
import type {
  AgentExecutionBackend,
  AgentExecutionBackendRequest,
  AgentExecutionBackendResult,
} from "./agent-execution-backend";
import {
  DEFAULT_DISALLOWED_BRANCHES,
  assertIsolatedWorktree,
  assertNotOnDisallowedBranch,
  DisallowedBranchError,
  NotAnIsolatedWorktreeError,
} from "./worktree-safety";

// Re-exported for backward compatibility: existing callers/tests import
// these two error classes from this module. Behavior is unchanged — they
// are now defined once in worktree-safety.ts and reused here.
export { DisallowedBranchError, NotAnIsolatedWorktreeError };

/** Injectable subprocess boundary; defaults to Node's real child_process.spawn. Tests inject a fake. */
export type TirionSpawnFn = (
  command: string,
  args: readonly string[],
  options: { cwd: string; signal: AbortSignal; windowsHide: boolean },
) => ChildProcess;

/**
 * Only "ollama" is accepted. This is an allowlist, not a denylist of known
 * paid providers: an allowlist cannot be bypassed by a new paid provider
 * `tirion providers list` adds later that this file never heard of.
 */
const ALLOWED_PROVIDER_PROFILES = new Set(["ollama"]);

/** Exact "Edit" permission-category tool names, verified via `tirion permissions tools`. */
const EDIT_TOOL_NAMES = [
  "apply_patch",
  "write_file",
  "notebook_edit",
  "plan_patch",
  "checkpoint_restore",
  "browser_save_download",
] as const;

export class NonLocalProviderProfileError extends Error {
  constructor(providerProfile: string) {
    super(
      `Refusing to configure TirionCodingBackend with provider profile "${providerProfile}"; ` +
      `only ${[...ALLOWED_PROVIDER_PROFILES].join(", ")} are permitted so no paid provider can ever be reached from here`,
    );
    this.name = "NonLocalProviderProfileError";
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toPrompt(input: ExecutionJsonValue): string {
  return typeof input === "string" ? input : JSON.stringify(input);
}

function truncate(value: string, maxLength: number): string {
  return value.length > maxLength ? `${value.slice(0, maxLength)}…` : value;
}

/** The subset of `--format result-json` actually read here, matching only fields observed on a live run. */
interface TirionResultJson {
  readonly outcome?: { readonly status?: string };
  readonly exit_code?: number;
  readonly final_text?: string;
  readonly error?: string;
  readonly incomplete?: { readonly reason?: string };
  readonly provider?: string;
  readonly approval_bypass?: boolean;
  readonly permissions?: { readonly denied?: number };
  readonly tools?: { readonly calls?: number };
}

export interface TirionCodingBackendOptions {
  /** Must be a linked git worktree (never the main checkout) — verified at construction, not per call. */
  readonly workingDirectory: string;
  /** Only "ollama" is accepted. */
  readonly providerProfile?: string;
  readonly model?: string;
  readonly tirionExecutable?: string;
  readonly disallowedBranches?: readonly string[];
  /**
   * Default false: every "Edit" category tool is denied via --deny-tool, so
   * Tirion can analyze and propose a fix but cannot touch any file. Set
   * true only for a deliberately-scoped, reviewed modification run.
   */
  readonly allowFileEdits?: boolean;
  /** Wall-clock budget Tirion itself enforces via --timeout, independent of the AbortSignal path. */
  readonly timeoutSeconds?: number;
  readonly spawnFn?: TirionSpawnFn;
}

/**
 * Real AgentExecutionBackend backed by the Tirion CLI, invoked as a
 * governed subprocess. Owns no workflow state, no execution records, no
 * persistence, no retries — it only ever returns a typed
 * AgentExecutionBackendResult for AgentExecutionAdapter to act on, exactly
 * like OmegaAgentExecutionBackend.
 *
 * Security boundaries (Stage 4.5 Step 3), each independently verified:
 * - Worktree isolation: assertIsolatedWorktree() refuses to run unless
 *   `workingDirectory` is a linked git worktree's `.git` FILE (not the main
 *   checkout's `.git` DIRECTORY) — a standard, stable git on-disk format,
 *   checked once at construction.
 * - Branch isolation: assertNotOnDisallowedBranch() refuses to run if that
 *   worktree's current branch is "main"/"master" (or a caller-supplied
 *   list), read directly from the worktree's own HEAD file.
 * - No network, no silent approval: every invocation passes
 *   `--access workspace --prompt-permission-mode fail-on-ask` and never
 *   `--allow-network` — verified live: `git push` and `git commit` are
 *   denied outright by a workspace-level `tirion-settings.toml` deny rule
 *   (`tirion permissions check` confirms the exact matched rule and
 *   decision), and network requests are refused by default without
 *   `--allow-network` regardless of permission mode.
 * - No paid-provider fallback: `providerProfile` is validated against an
 *   ALLOWLIST containing only "ollama" at construction, and the parsed
 *   result's own `provider` field is checked again at the end of every
 *   call — an unexpected provider name fails the call rather than being
 *   accepted.
 * - No unattended edits by default: `allowFileEdits: false` (the default)
 *   passes `--deny-tool` for every verified "Edit" category tool name, so
 *   a run can analyze and propose a fix but cannot write anything.
 *
 * No --output-schema: verified live that Tirion rejects it for Ollama
 * ("--output-schema is not supported for provider `ollama` ... it holds a
 * reply to a JSON schema only on a request that offers no tools, and every
 * turn offers tools"). So, like OmegaAgentExecutionBackend, this backend
 * treats the run's final answer as plain text (`final_text`), never a
 * schema-validated JSON document.
 */
export class TirionCodingBackend implements AgentExecutionBackend {
  private readonly workingDirectory: string;
  private readonly providerProfile: string;
  private readonly model: string;
  private readonly tirionExecutable: string;
  private readonly allowFileEdits: boolean;
  private readonly timeoutSeconds: number;
  private readonly spawnFn: TirionSpawnFn;

  constructor(options: TirionCodingBackendOptions) {
    this.workingDirectory = options.workingDirectory;
    assertIsolatedWorktree(this.workingDirectory);
    assertNotOnDisallowedBranch(
      this.workingDirectory,
      options.disallowedBranches ?? DEFAULT_DISALLOWED_BRANCHES,
    );

    this.providerProfile = options.providerProfile ?? "ollama";
    if (!ALLOWED_PROVIDER_PROFILES.has(this.providerProfile)) {
      throw new NonLocalProviderProfileError(this.providerProfile);
    }

    this.model = options.model ?? "qwen2.5-coder:7b";
    this.tirionExecutable = options.tirionExecutable ?? "tirion";
    this.allowFileEdits = options.allowFileEdits ?? false;
    this.timeoutSeconds = options.timeoutSeconds ?? 600;
    this.spawnFn = options.spawnFn ?? ((command, args, spawnOptions) =>
      nodeSpawn(command, args as string[], spawnOptions));
  }

  async execute(request: AgentExecutionBackendRequest): Promise<AgentExecutionBackendResult> {
    const args = this.buildArgs(request);
    const child = this.spawnFn(this.tirionExecutable, args, {
      cwd: this.workingDirectory,
      signal: request.signal,
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    const MAX_CAPTURE = 2 * 1024 * 1024;
    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (stdout.length < MAX_CAPTURE) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderr.length < MAX_CAPTURE) stderr += chunk.toString("utf8");
    });

    const settled = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
      error?: Error;
    }>((resolve) => {
      child.once("error", (error) => resolve({ code: null, signal: null, error }));
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });

    // The Tirion process is confirmed terminated either way (Node's 'error'
    // or 'exit' for a signal-aborted spawn both fire only after the OS
    // reports the child gone) — a stronger guarantee than an HTTP client
    // disconnect. What is NOT confirmed is whether Ollama's server-side
    // generation for an in-flight request stopped, or whether a detached
    // grandchild shell process Tirion's own sandbox started survives; see
    // the class-level doc comment.
    if (request.signal.aborted) {
      return {
        outcome: "aborted",
        confirmed: true,
        reason: `Tirion subprocess terminated following an abort/timeout request ` +
          `(exit code ${settled.code ?? "null"}, signal ${settled.signal ?? "none"})`,
      };
    }

    if (settled.error) {
      return {
        outcome: "failed",
        error: { code: "TIRION_SPAWN_ERROR", message: errorMessage(settled.error) },
      };
    }

    return this.toBackendResult(stdout, settled.code);
  }

  private buildArgs(request: AgentExecutionBackendRequest): string[] {
    const args = [
      "--prompt", toPrompt(request.input),
      "--build-provider-profile", this.providerProfile,
      "--build-base-model", this.model,
      "--access", "workspace",
      "--prompt-permission-mode", "fail-on-ask",
      "--format", "result-json",
      "--quiet",
      "--ephemeral",
      "--timeout", String(this.timeoutSeconds),
    ];

    if (!this.allowFileEdits) {
      for (const tool of EDIT_TOOL_NAMES) {
        args.push("--deny-tool", tool);
      }
    }

    return args;
  }

  private toBackendResult(stdout: string, exitCode: number | null): AgentExecutionBackendResult {
    let parsed: TirionResultJson;
    try {
      parsed = JSON.parse(stdout.trim()) as TirionResultJson;
    } catch (error) {
      return {
        outcome: "failed",
        error: {
          code: "MALFORMED_TIRION_OUTPUT",
          message: `Could not parse Tirion's --format result-json output as JSON: ${errorMessage(error)}`,
        },
      };
    }

    if (parsed.provider !== undefined && parsed.provider !== this.providerProfile) {
      return {
        outcome: "failed",
        error: {
          code: "UNEXPECTED_PROVIDER",
          message: `Tirion reported provider "${parsed.provider}", expected "${this.providerProfile}"`,
        },
      };
    }
    if (parsed.approval_bypass === true) {
      return {
        outcome: "failed",
        error: {
          code: "UNEXPECTED_APPROVAL_BYPASS",
          message: "Tirion reported approval_bypass=true, which must never happen under fail-on-ask",
        },
      };
    }

    if (parsed.outcome?.status === "completed" && exitCode === 0) {
      return this.toSucceededResult(parsed);
    }

    const deniedCount = parsed.permissions?.denied ?? 0;
    const code = deniedCount > 0 ? "PERMISSION_DENIED" : "TIRION_RUN_FAILED";
    const message = parsed.error ?? parsed.incomplete?.reason ??
      `Tirion exited with code ${exitCode ?? "null"}`;
    return { outcome: "failed", error: { code, message: truncate(message, 2000) } };
  }

  private toSucceededResult(parsed: TirionResultJson): AgentExecutionBackendResult {
    // final_text is plain text here (see the class doc comment on why
    // --output-schema is never used), exactly like
    // OmegaAgentExecutionBackend treats RunOutput.content: a non-string is
    // malformed output, never a silent success.
    if (typeof parsed.final_text !== "string" || parsed.final_text.length === 0) {
      return {
        outcome: "failed",
        error: {
          code: "MALFORMED_TIRION_OUTPUT",
          message: "Tirion reported a completed run but final_text was missing or empty",
        },
      };
    }

    const candidate = {
      content: parsed.final_text,
      toolCalls: parsed.tools?.calls ?? 0,
    };
    const validated = ExecutionJsonValueSchema.safeParse(candidate);
    if (!validated.success) {
      return {
        outcome: "failed",
        error: {
          code: "MALFORMED_TIRION_OUTPUT",
          message: "final_text was not a valid execution output value",
        },
      };
    }

    return { outcome: "succeeded", output: validated.data };
  }
}
