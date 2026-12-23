import type {
  AgentExecutionBackend,
  AgentExecutionBackendRequest,
  AgentExecutionBackendResult,
} from "./agent-execution-backend";

export interface FakeAgentExecutionBackendOptions {
  /** Milliseconds before `produce` is consulted; 0 resolves on the next tick. */
  readonly delayMs?: number;
  /**
   * What the backend reports when its signal aborts before `delayMs`
   * elapses. Defaults to `true` (a well-behaved backend that stopped).
   * Set `false` to simulate a backend that cannot confirm it stopped.
   */
  readonly confirmedOnAbort?: boolean;
}

/**
 * Deterministic, in-memory AgentExecutionBackend for tests. Makes no
 * network, model, or subprocess calls. `produce` decides the eventual
 * outcome (or throws, to simulate an unexpected backend error); abort
 * handling and delay are built in so tests do not hand-roll timer/signal
 * plumbing themselves.
 */
export class FakeAgentExecutionBackend implements AgentExecutionBackend {
  readonly calls: AgentExecutionBackendRequest[] = [];
  private readonly delayMs: number;
  private readonly confirmedOnAbort: boolean;

  constructor(
    private readonly produce: (request: AgentExecutionBackendRequest) => AgentExecutionBackendResult,
    options: FakeAgentExecutionBackendOptions = {},
  ) {
    this.delayMs = options.delayMs ?? 0;
    this.confirmedOnAbort = options.confirmedOnAbort ?? true;
  }

  execute(request: AgentExecutionBackendRequest): Promise<AgentExecutionBackendResult> {
    this.calls.push(request);

    return new Promise<AgentExecutionBackendResult>((resolve, reject) => {
      let settled = false;

      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const reasonValue: unknown = request.signal.reason;
        const reason = reasonValue instanceof Error
          ? reasonValue.message
          : String(reasonValue ?? "aborted");
        resolve({ outcome: "aborted", confirmed: this.confirmedOnAbort, reason });
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        request.signal.removeEventListener("abort", onAbort);
        try {
          resolve(this.produce(request));
        } catch (error) {
          reject(error);
        }
      }, this.delayMs);

      if (request.signal.aborted) {
        onAbort();
        return;
      }
      request.signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}
