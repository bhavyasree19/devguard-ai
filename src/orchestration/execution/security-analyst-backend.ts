import { resolve } from "node:path";
import { agent, createOmega } from "@future-agi/omega-sdk";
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
import { readScannedFiles, scanTextForSecurityCandidates, type SecurityCandidateFinding } from "../../tools/security-scan/static-analyzer";
import { redactSecretPatterns } from "../../tools/security-scan/secret-patterns";
import {
  SecurityAnalysisSchema,
  SecurityAnalystInputSchema,
  parseSecurityModelContribution,
  type SecurityAnalysis,
  type SecurityFinding,
  type SecurityFindingContribution,
  type SecurityAnalystInput,
} from "../contracts/security-analyst";
import { assertLocalOllamaBaseUrl } from "./local-ollama";
export { NonLocalOllamaBaseUrlError } from "./local-ollama";

/**
 * Omega-backed Security & Red-Team backend. Static analysis (real file
 * reads + deterministic regex detectors in static-analyzer.ts) finds
 * every "confirmed" finding with zero model involvement and zero code
 * execution. The local Ollama/Qwen model is then given those real
 * findings plus the (secret-redacted) scanned file content and asked
 * only to narrate (explanation/impact/remediation) and optionally
 * propose additional "suspected" findings. Every finding's affectedFile
 * and evidenceSnippet is cross-checked against the real scanned content
 * before this backend ever reports success; `confirmationStatus` is
 * always computed by this backend, never trusted from the model.
 */

const MAX_CONTEXT_FILES = 10;
const MAX_CONTEXT_BYTES_PER_FILE = 8_000;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseInput(input: ExecutionJsonValue): SecurityAnalystInput | null {
  const result = SecurityAnalystInputSchema.safeParse(input);
  return result.success ? result.data : null;
}

interface DependencyEvidenceResult {
  readonly available: boolean;
  readonly detail: string;
  readonly findings: SecurityFinding[];
}

/** Parses a caller-supplied `npm audit --json`-shaped report. Never calls any network/audit tool itself. */
function parseDependencyAuditEvidence(rawJson: string | undefined): DependencyEvidenceResult {
  if (!rawJson) {
    return { available: false, detail: "No dependency audit evidence was supplied with this request.", findings: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (error) {
    return { available: false, detail: `Supplied dependencyAuditJson was not valid JSON: ${errorMessage(error)}`, findings: [] };
  }
  const vulnerabilities = (parsed as { vulnerabilities?: Record<string, unknown> })?.vulnerabilities;
  if (!vulnerabilities || typeof vulnerabilities !== "object") {
    return { available: false, detail: "Supplied dependencyAuditJson did not contain a recognizable \"vulnerabilities\" object.", findings: [] };
  }

  const severityMap: Record<string, SecurityFinding["severity"]> = {
    critical: "Critical", high: "High", moderate: "Medium", medium: "Medium", low: "Low", info: "Informational",
  };
  const findings: SecurityFinding[] = [];
  for (const [packageName, entry] of Object.entries(vulnerabilities)) {
    const record = entry as { severity?: unknown; via?: unknown } | undefined;
    const rawSeverity = typeof record?.severity === "string" ? record.severity.toLowerCase() : "medium";
    const severity = severityMap[rawSeverity] ?? "Medium";
    findings.push({
      findingId: `dependency-${packageName}`,
      severity,
      category: "Dependencies",
      affectedFile: "package.json",
      evidenceSnippet: `Dependency audit reports a ${rawSeverity} advisory for package "${packageName}".`,
      lineNumber: null,
      explanation: `The supplied dependency audit evidence reports a known vulnerability affecting "${packageName}".`,
      attackPreconditions: ["The vulnerable version of this dependency is actually installed and reachable at runtime."],
      potentialImpact: "Impact depends on the specific advisory; treat as the severity reported by the audit tool.",
      remediation: `Upgrade "${packageName}" to a patched version per the audit tool's recommendation.`,
      confirmationStatus: "confirmed",
      confidence: 0.9,
    });
  }
  return { available: true, detail: `Parsed ${findings.length} advisory entr${findings.length === 1 ? "y" : "ies"} from supplied dependency audit evidence.`, findings };
}

/** Mirrors SecurityModelContributionSchema's shape, kept in sync manually. */
const SECURITY_CONTRIBUTION_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    analysisId: { type: "string" },
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: {
          findingId: { type: "string" },
          severity: { type: "string", enum: ["Critical", "High", "Medium", "Low", "Informational"] },
          category: {
            type: "string",
            enum: ["Authentication", "Authorization", "Injection", "Secrets", "InputValidation", "DataExposure", "Configuration", "Dependencies", "Other"],
          },
          affectedFile: { type: "string" },
          evidenceSnippet: { type: "string" },
          lineNumber: { type: ["number", "null"] },
          explanation: { type: "string" },
          attackPreconditions: { type: "array", items: { type: "string" } },
          potentialImpact: { type: "string" },
          remediation: { type: "string" },
          confidence: { type: "number" },
        },
        required: [
          "findingId", "severity", "category", "affectedFile", "evidenceSnippet", "lineNumber",
          "explanation", "attackPreconditions", "potentialImpact", "remediation", "confidence",
        ],
        additionalProperties: false,
      },
    },
    evidenceReferences: { type: "array", items: { type: "string" } },
    confidence: { type: "number" },
  },
  required: ["analysisId", "findings", "evidenceReferences", "confidence"],
  additionalProperties: false,
};

function buildInstructions(agentId: string): string {
  return `You are the "${agentId}" agent in the DEVGUARD AI pipeline, a Security & Red-Team analyst. ` +
    "You have no tools, no filesystem access, no shell, and you NEVER execute any code. You are given REAL, " +
    "already-detected candidate findings (each with a real file, line number and verbatim snippet) and the " +
    "real (secret-redacted) content of the scanned files. For each candidate, produce a full finding with " +
    "explanation, attackPreconditions, potentialImpact and remediation. You may ALSO propose additional " +
    "findings you independently notice in the given file content (e.g. authentication/authorization/input-" +
    "validation issues). Every finding's \"affectedFile\" MUST be copied exactly from the scanned files list. " +
    "Every \"evidenceSnippet\" MUST be an exact, verbatim substring of the real file content you were given — " +
    "never paraphrased, never invented. Never include an actual secret value anywhere in your response, even " +
    "if you think you can infer one — redact it as \"***REDACTED***\" like the examples you were given. " +
    "Return exactly one valid JSON object and no surrounding text. Do not use Markdown code fences. " +
    "Do not prepend or append prose; the entire response must be JSON.";
}

function buildTaskPrompt(
  analysisId: string,
  context: string | undefined,
  candidates: readonly SecurityCandidateFinding[],
  scannedFiles: readonly { path: string; content: string }[],
): string {
  const lines: string[] = [`Analysis ID: ${analysisId}`];
  if (context) lines.push("", "Additional context:", context);

  lines.push("", `Real candidate findings already detected (${candidates.length} total):`);
  for (const candidate of candidates) {
    lines.push(`- [${candidate.category}] ${candidate.affectedFile}:${candidate.lineNumber} — "${candidate.evidenceSnippet}"`);
  }

  lines.push("", "Real (secret-redacted) scanned file content:");
  for (const file of scannedFiles.slice(0, MAX_CONTEXT_FILES)) {
    lines.push(`### ${file.path}`, "```", file.content.slice(0, MAX_CONTEXT_BYTES_PER_FILE), "```");
  }

  lines.push(
    "",
    `Respond with ONLY a JSON object: {"analysisId": "${analysisId}", "findings": [{"findingId": "...", ` +
    '"severity": "Critical|High|Medium|Low|Informational", "category": "Authentication|Authorization|Injection|' +
    'Secrets|InputValidation|DataExposure|Configuration|Dependencies|Other", "affectedFile": "<copied from the ' +
    'scanned files list>", "evidenceSnippet": "<exact verbatim substring of the real file content>", ' +
    '"lineNumber": <number or null>, "explanation": "...", "attackPreconditions": ["..."], "potentialImpact": ' +
    '"...", "remediation": "...", "confidence": 0.0-1.0}], "evidenceReferences": ["exact quotes from the ' +
    'context/file content above"], "confidence": 0.0-1.0}. No text outside the JSON object.',
  );
  return lines.join("\n");
}

export interface SecurityAnalystBackendOptions {
  readonly repositoryRoot: string;
  readonly model?: string;
  readonly baseUrl?: string;
}

export class SecurityAnalystBackend implements AgentExecutionBackend {
  private readonly repositoryRoot: string;
  private readonly provider: OllamaChatProvider;
  private readonly modelSpec: string;

  constructor(options: SecurityAnalystBackendOptions) {
    this.repositoryRoot = resolve(options.repositoryRoot);
    const model = options.model ?? "qwen2.5-coder:7b";
    const baseUrl = options.baseUrl ?? OLLAMA_DEFAULT_BASE_URL;
    assertLocalOllamaBaseUrl(baseUrl);
    this.modelSpec = `ollama:${model}`;
    this.provider = createOllamaChatProvider({ model, baseUrl, id: this.modelSpec });
  }

  async execute(request: AgentExecutionBackendRequest): Promise<AgentExecutionBackendResult> {
    const analysisId = request.executionId;
    const input = parseInput(request.input);
    if (!input) {
      return { outcome: "failed", error: { code: "INVALID_INPUT", message: "Input must be an object with a scannedFilePaths string array" } };
    }

    let readResult;
    try {
      readResult = readScannedFiles(this.repositoryRoot, input.scannedFilePaths);
    } catch (error) {
      return { outcome: "failed", error: { code: "REPOSITORY_SCAN_FAILED", message: errorMessage(error) } };
    }
    if (readResult.skipped.length > 0) {
      return {
        outcome: "failed",
        error: {
          code: "REPOSITORY_SCAN_FAILED",
          message: `One or more scanned files could not be read safely: ${readResult.skipped.map((entry) => `${entry.path}:${entry.reason}`).join(", ")}`,
        },
      };
    }

    const redactedFiles = readResult.files.map((file) => ({ path: file.path, content: redactSecretPatterns(file.content) }));
    const candidates = redactedFiles.flatMap((file) => scanTextForSecurityCandidates(file.path, file.content));
    const dependencyEvidence = parseDependencyAuditEvidence(input.dependencyAuditJson);

    if (request.signal.aborted) {
      return { outcome: "aborted", confirmed: true, reason: "Aborted before the model was invoked; no model call was ever made" };
    }

    const omegaAgent = agent({
      id: request.agentId,
      name: request.agentId,
      instructions: buildInstructions(request.agentId),
      model: this.modelSpec,
      tools: [],
      output: SECURITY_CONTRIBUTION_OUTPUT_SCHEMA,
      sandbox: { mode: "none" },
    });

    const prompt = buildTaskPrompt(analysisId, input.context, candidates, redactedFiles);

    try {
      const omegaApp = createOmega({ providers: [this.provider], agents: [omegaAgent] });
      const structured = await omegaApp.runJson(prompt, {
        output: SECURITY_CONTRIBUTION_OUTPUT_SCHEMA,
        maxRepairs: 1,
        sessionId: request.correlationId,
        metadata: { workflowRunId: request.workflowRunId, stepId: request.stepId, executionId: request.executionId },
        signal: request.signal,
      });
      const parsed = parseSecurityModelContribution(JSON.stringify(structured.json));
      if (!parsed.ok) {
        return {
          outcome: "failed",
          error: {
            code: parsed.reason === "malformed_json" ? "MALFORMED_ANALYSIS_JSON" : "INVALID_ANALYSIS_SCHEMA",
            message: `Model did not return a valid contribution (analysisId "${analysisId}"): ${parsed.detail}`,
          },
        };
      }
      const contribution = parsed.contribution;

      if (contribution.analysisId !== analysisId) {
        return {
          outcome: "failed",
          error: { code: "ANALYSIS_ID_MISMATCH", message: `Model's contribution analysisId "${contribution.analysisId}" does not match the requested "${analysisId}"` },
        };
      }

      const scannedFileSet = new Set(redactedFiles.map((f) => f.path));
      const contentByFile = new Map(redactedFiles.map((f) => [f.path, f.content]));

      const hallucinatedFiles = contribution.findings.map((f) => f.affectedFile).filter((path) => !scannedFileSet.has(path));
      if (hallucinatedFiles.length > 0) {
        return {
          outcome: "failed",
          error: { code: "HALLUCINATED_FILE_REFERENCE", message: `Model referenced ${hallucinatedFiles.length} file(s) not in the scanned set: ${JSON.stringify([...new Set(hallucinatedFiles)])}` },
        };
      }

      const ungroundedFindings = contribution.findings.filter((f) => !(contentByFile.get(f.affectedFile) ?? "").includes(f.evidenceSnippet));
      if (ungroundedFindings.length > 0) {
        return {
          outcome: "failed",
          error: {
            code: "UNGROUNDED_EVIDENCE",
            message: `${ungroundedFindings.length} finding(s) have an evidenceSnippet not found verbatim in the real scanned file content: ` +
              JSON.stringify(ungroundedFindings.map((f) => f.findingId)),
          },
        };
      }

      const scannedFileText = [...contentByFile.values()].join("\n");
      const ungroundedEvidenceRefs = contribution.evidenceReferences.filter(
        (ref) => !scannedFileText.includes(ref) && !(input.context ?? "").includes(ref),
      );
      if (ungroundedEvidenceRefs.length > 0) {
        return {
          outcome: "failed",
          error: { code: "UNGROUNDED_EVIDENCE", message: `${ungroundedEvidenceRefs.length} evidenceReferences entries do not appear verbatim in the scanned content or context: ${JSON.stringify(ungroundedEvidenceRefs)}` },
        };
      }

      const candidateKey = (file: string, line: number | null): string => `${file}\u0000${line ?? "null"}`;
      const candidateKeys = new Set(candidates.map((c) => candidateKey(c.affectedFile, c.lineNumber)));

      const narratedKeys = new Set<string>();
      const findings: SecurityFinding[] = contribution.findings.map((f: SecurityFindingContribution) => {
        const key = candidateKey(f.affectedFile, f.lineNumber);
        const isConfirmed = candidateKeys.has(key);
        if (isConfirmed) narratedKeys.add(key);
        return { ...f, evidenceSnippet: redactSecretPatterns(f.evidenceSnippet), confirmationStatus: isConfirmed ? "confirmed" : "suspected" };
      });

      for (const candidate of candidates) {
        const key = candidateKey(candidate.affectedFile, candidate.lineNumber);
        if (narratedKeys.has(key)) continue;
        findings.push({
          findingId: `static-${candidate.patternId}-${candidate.affectedFile}-${candidate.lineNumber}`,
          severity: candidate.category === "Secrets" ? "Critical" : "Medium",
          category: candidate.category,
          affectedFile: candidate.affectedFile,
          evidenceSnippet: candidate.evidenceSnippet,
          lineNumber: candidate.lineNumber,
          explanation: candidate.explanation,
          attackPreconditions: [],
          potentialImpact: "Not independently assessed by the model; review manually.",
          remediation: "Review and remediate the identified pattern.",
          confirmationStatus: "confirmed",
          confidence: 0.5,
        });
      }
      findings.push(...dependencyEvidence.findings);

      const analysis: SecurityAnalysis = {
        analysisId,
        scannedFiles: readResult.files.map((f) => f.path),
        findings,
        dependencyEvidenceAvailable: dependencyEvidence.available,
        dependencyEvidenceDetail: dependencyEvidence.detail,
        confidence: contribution.confidence,
        evidenceReferences: contribution.evidenceReferences,
      };

      const schemaCheck = SecurityAnalysisSchema.safeParse(analysis);
      if (!schemaCheck.success) {
        return { outcome: "failed", error: { code: "INTERNAL_ANALYSIS_CONSTRUCTION_ERROR", message: "DEVGUARD-constructed analysis failed its own schema check" } };
      }

      const validatedOutput = ExecutionJsonValueSchema.safeParse(schemaCheck.data);
      if (!validatedOutput.success) {
        return { outcome: "failed", error: { code: "MALFORMED_ANALYSIS_OUTPUT", message: "Internal: validated analysis failed JSON-value validation" } };
      }

      return { outcome: "succeeded", output: validatedOutput.data };
    } catch (error) {
      if (request.signal.aborted) {
        return { outcome: "aborted", confirmed: false, reason: `Model generation aborted before completion: ${errorMessage(error)}` };
      }
      return { outcome: "failed", error: { code: "OMEGA_PROVIDER_ERROR", message: errorMessage(error) } };
    }
  }
}
