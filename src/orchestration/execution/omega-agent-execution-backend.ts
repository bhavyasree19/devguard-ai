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
import { assertLocalOllamaBaseUrl } from "./local-ollama";
export { NonLocalOllamaBaseUrlError } from "./local-ollama";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Omega's `runAgent` accepts a string, content parts, or a full RunInput; a plain string is the verified, simplest form. */
function toOmegaInput(input: ExecutionJsonValue): string {
  return typeof input === "string" ? input : JSON.stringify(input);
}

/** Drops anything that cannot round-trip through JSON (functions, symbols, cycles) rather than asserting unverified field shapes. */
function toJsonSafe(value: unknown): ExecutionJsonValue | null {
  if (value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value)) as ExecutionJsonValue;
  } catch {
    return null;
  }
}

function defaultInstructionsForAgent(agentId: string): string {
  return `You are the "${agentId}" agent in the DEVGUARD AI pipeline. ` +
    "Carry out the task described in the user's message and respond with the result only.";
}

export interface OmegaAgentExecutionBackendOptions {
  /** Ollama model tag, e.g. "qwen2.5-coder:7b". Always routed through the local Ollama provider — never a vendor prefix. */
  readonly model?: string;
  /** Must resolve to a loopback hostname; checked at construction. */
  readonly baseUrl?: string;
  readonly instructionsForAgent?: (agentId: string) => string;
}

/**
 * Real AgentExecutionBackend backed by Future AGI Omega's verified
 * `runAgent()`/`agent()` SDK surface, pinned to a local Ollama model.
 *
 * Local-only enforcement (Stage 4.4 Step 3): exactly one ModelProvider is
 * ever constructed, by this class, at construction time, from a
 * constructor-supplied model tag and a base URL that must be a loopback
 * hostname (checked once, eagerly — never deferred to a per-call check that
 * could be bypassed). That single provider is passed both as `providers`
 * and as `providerFromModel` on every `runAgent` call, so there is no
 * second provider for Omega to ever fall back to — paid vendors
 * (Anthropic, OpenAI, Google, GitHub Copilot, ...) are never registered,
 * never read from the environment (no API key/token is ever set), and
 * cannot be silently selected. `AgentExecutionBackendRequest` carries no
 * model field at all, so a caller has no channel to request a different
 * provider through this contract.
 *
 * Owns no workflow state, no execution records, no persistence — it only
 * ever returns a typed AgentExecutionBackendResult for
 * AgentExecutionAdapter to act on.
 */
export class OmegaAgentExecutionBackend implements AgentExecutionBackend {
  private readonly provider: OllamaChatProvider;
  private readonly modelSpec: string;
  private readonly instructionsForAgent: (agentId: string) => string;

  constructor(options: OmegaAgentExecutionBackendOptions = {}) {
    const model = options.model ?? "qwen2.5-coder:7b";
    const baseUrl = options.baseUrl ?? OLLAMA_DEFAULT_BASE_URL;
    assertLocalOllamaBaseUrl(baseUrl);

    this.modelSpec = `ollama:${model}`;
    // No apiKey/token is ever set: a local server needs none, and omitting
    // both is what keeps OllamaChatProvider's own `billing` reporting
    // "free" rather than "paid".
    this.provider = createOllamaChatProvider({ model, baseUrl, id: this.modelSpec });
    this.instructionsForAgent = options.instructionsForAgent ?? defaultInstructionsForAgent;
  }

  async execute(request: AgentExecutionBackendRequest): Promise<AgentExecutionBackendResult> {
    const omegaAgent = agent({
      id: request.agentId,
      name: request.agentId,
      instructions: this.instructionsForAgent(request.agentId),
      model: this.modelSpec,
    });

    let output: RunOutput;
    try {
      output = await runAgent(omegaAgent, toOmegaInput(request.input), {
        providers: [this.provider],
        // Defense in depth: even if runAgent ever consulted this instead of
        // `providers`, it still only ever returns the one local provider.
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
        // Omega's documented behavior is that `runAgent` throws when
        // `run.signal` aborts. That only proves the in-process await
        // rejected — it does not prove Ollama's server stopped generating:
        // nothing in the verified OllamaChatProvider/runAgent API reports
        // server-side cancellation confirmation. So termination is never
        // claimed as confirmed here; the adapter must leave this execution
        // for RecoveryReconciler rather than record a false outcome.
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
    // RunOutput.content is documented as the run's final answer; a
    // non-string here means Omega returned something this backend does not
    // understand, never a silent success.
    if (typeof output?.content !== "string") {
      return {
        outcome: "failed",
        error: {
          code: "MALFORMED_OMEGA_OUTPUT",
          message: "Omega RunOutput.content was missing or not a string",
        },
      };
    }

    const candidate = {
      content: output.content,
      traceId: toJsonSafe(output.traceId) ?? null,
      usage: toJsonSafe(output.usage),
      toolResultCount: Array.isArray(output.toolResults) ? output.toolResults.length : 0,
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
