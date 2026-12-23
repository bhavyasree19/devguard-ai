import { resolve } from "node:path";
import { createOllamaChatProvider, OLLAMA_DEFAULT_BASE_URL } from "@future-agi/omega-core";
import { ExecutionJsonValueSchema } from "./execution-contracts";
import type { AgentExecutionBackend, AgentExecutionBackendRequest, AgentExecutionBackendResult } from "./agent-execution-backend";
import { readScannedFiles } from "../../tools/security-scan/static-analyzer";
import { PerformanceResilienceInputSchema, PerformanceResilienceOutputSchema } from "../contracts/stage-4-10";
import { assertLocalOllamaBaseUrl } from "./local-ollama";
import { runStage410Structured } from "./stage-4-10-omega";

export class PerformanceResilienceBackend implements AgentExecutionBackend {
  private readonly repositoryRoot: string;
  private readonly provider;
  constructor(options: { repositoryRoot: string; model?: string; baseUrl?: string }) {
    this.repositoryRoot = resolve(options.repositoryRoot);
    const baseUrl = options.baseUrl ?? OLLAMA_DEFAULT_BASE_URL;
    assertLocalOllamaBaseUrl(baseUrl);
    const model = options.model ?? "qwen2.5-coder:7b";
    this.provider = createOllamaChatProvider({ model, baseUrl, id: `ollama:${model}` });
  }
  async execute(request: AgentExecutionBackendRequest): Promise<AgentExecutionBackendResult> {
    const input = PerformanceResilienceInputSchema.safeParse(request.input);
    if (!input.success) return { outcome: "failed", error: { code: "INVALID_INPUT", message: "Invalid performance/resilience input" } };
    const scanned = readScannedFiles(this.repositoryRoot, input.data.scannedFiles);
    if (scanned.skipped.length) return { outcome: "failed", error: { code: "REPOSITORY_SCAN_FAILED", message: "One or more files could not be read safely" } };
    const prompt = `Analysis ID: ${request.executionId}\nScanned files:\n${scanned.files.map((f) => `### ${f.path}\n${f.content}`).join("\n")}\n${input.data.context ?? ""}\nDistinguish measured=true findings from static suspicions measured=false. Never invent benchmark measurements. Return the complete requested JSON.`;
    try {
      const result = await runStage410Structured(this.provider, request,
        "You are the Performance & Resilience analyst. Use only supplied repository evidence and benchmark evidence. Return exactly one JSON object.",
        prompt, PerformanceResilienceOutputSchema);
      const parsed = PerformanceResilienceOutputSchema.safeParse({
        ...(result.json as object),
        benchmarkEvidence: input.data.benchmarkEvidence ?? null,
        scannedFiles: input.data.scannedFiles,
      });
      if (!parsed.success) throw new Error("Invalid model output");
      const knownFiles = new Set(input.data.scannedFiles);
      const hallucinated = [...parsed.data.performanceFindings, ...parsed.data.resilienceFindings]
        .some((finding) => !knownFiles.has(finding.affectedFile));
      if (hallucinated) {
        return { outcome: "failed", error: { code: "HALLUCINATED_FILE_REFERENCE", message: "A performance finding referenced a file outside the scanned set" } };
      }
      const output = parsed.data;
      const json = ExecutionJsonValueSchema.parse(output);
      return { outcome: "succeeded", output: json };
    } catch (error) {
      if (request.signal.aborted) return { outcome: "aborted", confirmed: false, reason: error instanceof Error ? error.message : "Aborted" };
      return { outcome: "failed", error: { code: "OMEGA_PROVIDER_ERROR", message: error instanceof Error ? error.message : "Model execution failed" } };
    }
  }
}
