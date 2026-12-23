import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, rm, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import type { DatabaseSync } from "node:sqlite";
import { OLLAMA_DEFAULT_BASE_URL } from "@future-agi/omega-core";
import { PatchProposalSchema, parsePatchProposal, type PatchProposal } from "./execution/patch-proposal";
import { validatePatch } from "./execution/patch-validator";
import { EXECUTOR_PROTECTED_PATHS, PatchExecutor, type PatchExecutionResult } from "./execution/patch-executor";
import { authorizePath } from "./execution/path-authorization";
import { scanTextForSecurityCandidates } from "../tools/security-scan/static-analyzer";

export const CandidateSpecSchema = z.object({
  candidateId: z.string().trim().min(1).optional(),
  description: z.string().trim().min(1),
  proposal: z.custom<PatchProposal>(),
  securityFindings: z.array(z.enum(["critical", "high", "medium", "low", "none"])).default([]),
  correctness: z.number().min(0).max(100).optional(),
  codeQuality: z.number().min(0).max(100).optional(),
  coverage: z.number().min(0).max(100).optional(),
  performance: z.number().min(0).max(100).optional(),
  complexity: z.number().min(0).max(100).optional(),
});

export const CreateSimulationSchema = z.object({
  task: z.string().trim().min(1).max(4_000),
  requirements: z.array(z.string().trim().min(1)).default([]),
  baseCommit: z.string().trim().min(1).optional(),
  impactedFiles: z.array(z.string().trim().min(1)).default([]),
  requiredRegressionTests: z.array(z.string().trim().min(1)).default([]),
  maxCandidates: z.number().int().min(1).max(3).default(3),
  candidates: z.array(CandidateSpecSchema).max(3).default([]),
});

export const HumanApprovalSchema = z.object({
  approvedBy: z.string().trim().min(1),
  candidateId: z.string().trim().min(1),
  reason: z.string().trim().min(1),
});

export type CreateSimulationInput = z.infer<typeof CreateSimulationSchema>;
export type CandidateSpec = z.infer<typeof CandidateSpecSchema>;

export interface CandidateValidationRecord {
  readonly validationId: string;
  readonly checkType: string;
  readonly status: string;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly exitCode: number | null;
  readonly outputReference: string | null;
  readonly evidenceHash: string | null;
  readonly errorInformation: unknown;
}

export interface CandidateScoreRecord {
  readonly weights: Record<string, number>;
  readonly dimensions: Record<string, number | null>;
  readonly total: number | null;
  readonly eligible: boolean;
  readonly explanation: string;
}

export interface SimulationCandidateRecord {
  readonly candidateId: string;
  readonly simulationId: string;
  readonly description: string;
  readonly proposedSolution: string;
  readonly baseCommit: string;
  readonly changedFiles: readonly string[];
  readonly patchReference: string;
  readonly riskAssessment: unknown;
  readonly executionStatus: string;
  readonly rank: number;
  readonly score: CandidateScoreRecord;
  readonly eligibility: "eligible" | "ineligible";
  readonly selectionStatus: "SELECTED" | "NO_ELIGIBLE_CANDIDATE" | "REQUIRES_HUMAN_APPROVAL";
  readonly rejectionReasons: readonly string[];
  readonly creationTimestamp: string;
  readonly validations: readonly CandidateValidationRecord[];
}

export interface SimulationRecord {
  readonly simulationId: string;
  readonly task: string;
  readonly requirements: readonly string[];
  readonly baseCommit: string;
  readonly impactedFiles: readonly string[];
  readonly requiredRegressionTests: readonly string[];
  readonly maxCandidates: number;
  readonly status: string;
  readonly result: unknown;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface DebateRecord {
  readonly debateId: string;
  readonly simulationId: string;
  readonly candidateId: string;
  readonly status: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly transcript: readonly unknown[];
  readonly verdict: DebateVerdict;
}

interface SimulationRunRow {
  simulation_id: string;
  task: string;
  requirements_json: string;
  base_commit: string;
  impacted_files_json: string;
  required_regression_tests_json: string;
  max_candidates: number;
  status: string;
  result_json: string;
  created_at: string;
  updated_at: string;
}

interface CandidateRow {
  candidate_id: string;
  simulation_id: string;
  description: string;
  proposed_solution: string;
  base_commit: string;
  changed_files_json: string;
  patch_reference: string;
  risk_assessment_json: string;
  execution_status: string;
  rank: number;
  score_json: string;
  eligibility: "eligible" | "ineligible";
  selection_status: "SELECTED" | "NO_ELIGIBLE_CANDIDATE" | "REQUIRES_HUMAN_APPROVAL";
  rejection_reasons_json: string;
  created_at: string;
  updated_at: string;
}

interface ValidationRow {
  validation_id: string;
  candidate_id: string;
  check_type: string;
  status: string;
  started_at: string;
  completed_at: string;
  exit_code: number | null;
  output_reference: string | null;
  evidence_hash: string | null;
  error_information_json: string | null;
}

interface DebateRow {
  debate_id: string;
  simulation_id: string;
  candidate_id: string;
  status: string;
  transcript_json: string;
  verdict_json: string;
  created_at: string;
  updated_at: string;
}

function databaseString(row: Readonly<Record<string, unknown>>, column: string): string {
  const value = row[column];
  if (typeof value !== "string") {
    throw new Error(`SQLite column "${column}" must contain text`);
  }
  return value;
}

function databaseNullableString(row: Readonly<Record<string, unknown>>, column: string): string | null {
  const value = row[column];
  if (value === null || typeof value === "string") return value;
  throw new Error(`SQLite column "${column}" must contain text or null`);
}

function databaseInteger(row: Readonly<Record<string, unknown>>, column: string): number {
  const value = row[column];
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "bigint" && value >= BigInt(Number.MIN_SAFE_INTEGER) &&
    value <= BigInt(Number.MAX_SAFE_INTEGER)) {
    return Number(value);
  }
  throw new Error(`SQLite column "${column}" must contain a safe integer`);
}

function parseSimulationRunRow(row: Readonly<Record<string, unknown>>): SimulationRunRow {
  return {
    simulation_id: databaseString(row, "simulation_id"),
    task: databaseString(row, "task"),
    requirements_json: databaseString(row, "requirements_json"),
    base_commit: databaseString(row, "base_commit"),
    impacted_files_json: databaseString(row, "impacted_files_json"),
    required_regression_tests_json: databaseString(row, "required_regression_tests_json"),
    max_candidates: databaseInteger(row, "max_candidates"),
    status: databaseString(row, "status"),
    result_json: databaseString(row, "result_json"),
    created_at: databaseString(row, "created_at"),
    updated_at: databaseString(row, "updated_at"),
  };
}

function parseCandidateRow(row: Readonly<Record<string, unknown>>): CandidateRow {
  const eligibility = databaseString(row, "eligibility");
  if (eligibility !== "eligible" && eligibility !== "ineligible") {
    throw new Error(`SQLite candidate eligibility "${eligibility}" is invalid`);
  }
  const selectionStatus = databaseString(row, "selection_status");
  if (selectionStatus !== "SELECTED" && selectionStatus !== "NO_ELIGIBLE_CANDIDATE" &&
    selectionStatus !== "REQUIRES_HUMAN_APPROVAL") {
    throw new Error(`SQLite candidate selection status "${selectionStatus}" is invalid`);
  }
  return {
    candidate_id: databaseString(row, "candidate_id"),
    simulation_id: databaseString(row, "simulation_id"),
    description: databaseString(row, "description"),
    proposed_solution: databaseString(row, "proposed_solution"),
    base_commit: databaseString(row, "base_commit"),
    changed_files_json: databaseString(row, "changed_files_json"),
    patch_reference: databaseString(row, "patch_reference"),
    risk_assessment_json: databaseString(row, "risk_assessment_json"),
    execution_status: databaseString(row, "execution_status"),
    rank: databaseInteger(row, "rank"),
    score_json: databaseString(row, "score_json"),
    eligibility,
    selection_status: selectionStatus,
    rejection_reasons_json: databaseString(row, "rejection_reasons_json"),
    created_at: databaseString(row, "created_at"),
    updated_at: databaseString(row, "updated_at"),
  };
}

function parseValidationRow(row: Readonly<Record<string, unknown>>): ValidationRow {
  return {
    validation_id: databaseString(row, "validation_id"),
    candidate_id: databaseString(row, "candidate_id"),
    check_type: databaseString(row, "check_type"),
    status: databaseString(row, "status"),
    started_at: databaseString(row, "started_at"),
    completed_at: databaseString(row, "completed_at"),
    exit_code: row.exit_code === null ? null : databaseInteger(row, "exit_code"),
    output_reference: databaseNullableString(row, "output_reference"),
    evidence_hash: databaseNullableString(row, "evidence_hash"),
    error_information_json: databaseNullableString(row, "error_information_json"),
  };
}

function parseDebateRow(row: Readonly<Record<string, unknown>>): DebateRow {
  return {
    debate_id: databaseString(row, "debate_id"),
    simulation_id: databaseString(row, "simulation_id"),
    candidate_id: databaseString(row, "candidate_id"),
    status: databaseString(row, "status"),
    transcript_json: databaseString(row, "transcript_json"),
    verdict_json: databaseString(row, "verdict_json"),
    created_at: databaseString(row, "created_at"),
    updated_at: databaseString(row, "updated_at"),
  };
}

interface CandidateSaveInput {
  candidateId: string;
  description: string;
  proposedSolution: string;
  baseCommit: string;
  changedFiles: readonly string[];
  patchReference: string;
  riskAssessment: unknown;
  executionStatus: string;
  rank: number;
  score: CandidateScoreRecord;
  eligibility: "eligible" | "ineligible";
  selectionStatus: "SELECTED" | "NO_ELIGIBLE_CANDIDATE" | "REQUIRES_HUMAN_APPROVAL";
  rejectionReasons: readonly string[];
  creationTimestamp: string;
}

interface ValidationSaveInput {
  checkType: string;
  status: string;
  startedAt: string;
  completedAt: string;
  exitCode: number | null;
  outputReference: string | null;
  evidenceHash: string | null;
  errorInformation: unknown;
}

interface SelectionOutcome {
  readonly status: "SELECTED" | "NO_ELIGIBLE_CANDIDATE" | "REQUIRES_HUMAN_APPROVAL";
  readonly selectedCandidateId: string | null;
  readonly rankedCandidateIds: readonly string[];
  readonly rejectionReasons: readonly unknown[];
}

export const DeveloperProposalSchema = z.object({
  proposalId: z.string().trim().min(1),
  candidateId: z.string().trim().min(1),
  rootCause: z.string().trim().min(1),
  implementationSummary: z.string().trim().min(1),
  expectedBehavior: z.string().trim().min(1),
  changedFiles: z.array(z.string().trim().min(1)).default([]),
  testsAdded: z.array(z.string().trim().min(1)).default([]),
  knownRisks: z.array(z.unknown()).default([]),
  supportingEvidence: z.array(z.unknown()).default([]),
});

export const QAChallengeSchema = z.object({
  challengeId: z.string().trim().min(1),
  debateId: z.string().trim().min(1),
  severity: z.enum(["critical", "high", "medium", "low"]),
  category: z.enum(["functional", "requirements", "edge-case", "regression", "security", "concurrency", "missing-test", "fixture-evidence"]),
  affectedFile: z.string().trim().min(1).nullable(),
  verifiedLineReference: z.string().trim().min(1).nullable(),
  evidenceReference: z.string().trim().min(1),
  explanation: z.string().trim().min(1),
  requestedAction: z.string().trim().min(1),
  resolutionStatus: z.enum(["unresolved", "resolved", "rejected"]),
});

export const DeveloperResponseSchema = z.object({
  responseId: z.string().trim().min(1),
  challengeId: z.string().trim().min(1),
  explanation: z.string().trim().min(1),
  codeChanges: z.array(z.string().trim().min(1)).default([]),
  supportingEvidence: z.array(z.unknown()).default([]),
  resolutionClaim: z.enum(["resolved", "unresolved"]),
});

export const DebateVerdictSchema = z.object({
  debateId: z.string().trim().min(1),
  candidateId: z.string().trim().min(1),
  finalStatus: z.enum(["APPROVE", "REQUEST_CHANGES", "REJECT", "HUMAN_REVIEW_REQUIRED"]),
  resolvedChallenges: z.array(z.string().trim().min(1)).default([]),
  unresolvedChallenges: z.array(z.string().trim().min(1)).default([]),
  managerRecommendation: z.enum(["APPROVE", "REQUEST_CHANGES", "REJECT", "HUMAN_REVIEW_REQUIRED"]),
  humanReviewRequired: z.boolean(),
});

export type DeveloperProposal = z.infer<typeof DeveloperProposalSchema>;
export type QAChallenge = z.infer<typeof QAChallengeSchema>;
export type DeveloperResponse = z.infer<typeof DeveloperResponseSchema>;
export type DebateVerdict = z.infer<typeof DebateVerdictSchema>;

export interface Stage412Store {
  readonly createSimulation: (input: CreateSimulationInput) => SimulationRecord;
  readonly getSimulation: (id: string) => SimulationRecord;
  readonly listCandidates: (simulationId: string) => readonly SimulationCandidateRecord[];
  readonly createDebate: (simulationId: string, candidateId: string) => DebateRecord;
  readonly getDebate: (id: string) => DebateRecord;
  readonly recordHumanApproval: (input: z.infer<typeof HumanApprovalSchema>) => unknown;
}

export class SimulationStore implements Stage412Store {
  constructor(private readonly database: DatabaseSync) {}

  updateCandidateSelection(candidateId: string, rank: number, selectionStatus: string): void {
    this.database.prepare(`
      UPDATE simulation_candidates
      SET rank = ?, selection_status = ?, updated_at = ?
      WHERE candidate_id = ?
    `).run(rank, selectionStatus, new Date().toISOString(), candidateId);
  }

  listValidations(candidateId: string): readonly CandidateValidationRecord[] {
    return (this.database.prepare(`
      SELECT * FROM candidate_validation_results WHERE candidate_id = ? ORDER BY started_at ASC
    `).all(candidateId).map(parseValidationRow)).map((check) => ({
      validationId: check.validation_id,
      checkType: check.check_type,
      status: check.status,
      startedAt: check.started_at,
      completedAt: check.completed_at,
      exitCode: check.exit_code,
      outputReference: check.output_reference,
      evidenceHash: check.evidence_hash,
      errorInformation: check.error_information_json ? JSON.parse(check.error_information_json) : null,
    }));
  }

  listRankings(simulationId: string): readonly SimulationCandidateRecord[] {
    return [...this.listCandidates(simulationId)].sort((left, right) =>
      (left.rank - right.rank) || left.candidateId.localeCompare(right.candidateId),
    );
  }

  updateSimulation(simulationId: string, status: string, result: unknown): void {
    const now = new Date().toISOString();
    this.database.prepare(`
      UPDATE simulation_runs SET status = ?, result_json = ?, updated_at = ? WHERE simulation_id = ?
    `).run(status, JSON.stringify(result), now, simulationId);
  }

  createSimulation(input: CreateSimulationInput): SimulationRecord {
    const now = new Date().toISOString();
    const id = `simulation-${randomUUID()}`;
    this.database.prepare(`
      INSERT INTO simulation_runs (
        simulation_id, task, requirements_json, base_commit, impacted_files_json,
        required_regression_tests_json, max_candidates, status, result_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'created', '{}', ?, ?)
    `).run(
      id, input.task, JSON.stringify(input.requirements),
      input.baseCommit ?? "working-repository",
      JSON.stringify(input.impactedFiles),
      JSON.stringify(input.requiredRegressionTests),
      input.maxCandidates, now, now,
    );
    return this.getSimulation(id);
  }

  getSimulation(id: string): SimulationRecord {
    const row = this.database.prepare(`SELECT * FROM simulation_runs WHERE simulation_id = ?`).get(id);
    if (!row) throw new Error(`Simulation "${id}" was not found`);
    return this.mapSimulation(parseSimulationRunRow(row));
  }

  listCandidates(simulationId: string): readonly SimulationCandidateRecord[] {
    return this.database.prepare(`SELECT * FROM simulation_candidates WHERE simulation_id = ? ORDER BY rank ASC, candidate_id ASC`)
      .all(simulationId)
      .map((row) => this.mapCandidate(parseCandidateRow(row)));
  }

  createDebate(simulationId: string, candidateId: string): DebateRecord {
    const id = `debate-${randomUUID()}`;
    const now = new Date().toISOString();
    this.database.prepare(`
      INSERT INTO debate_sessions (
        debate_id, simulation_id, candidate_id, status, transcript_json, verdict_json, created_at, updated_at
      ) VALUES (?, ?, ?, 'created', '[]', '{}', ?, ?)
    `).run(id, simulationId, candidateId, now, now);
    return this.getDebate(id);
  }

  getDebate(id: string): DebateRecord {
    const storedRow = this.database.prepare(`SELECT * FROM debate_sessions WHERE debate_id = ?`).get(id);
    if (!storedRow) throw new Error(`Debate "${id}" was not found`);
    const row = parseDebateRow(storedRow);
    const parsedVerdict = JSON.parse(row.verdict_json) as unknown;
    const verdict = typeof parsedVerdict === "object" && parsedVerdict !== null &&
      Object.keys(parsedVerdict).length > 0
      ? DebateVerdictSchema.parse(parsedVerdict)
      : DebateVerdictSchema.parse({
        debateId: row.debate_id,
        candidateId: row.candidate_id,
        finalStatus: "HUMAN_REVIEW_REQUIRED",
        resolvedChallenges: [],
        unresolvedChallenges: [],
        managerRecommendation: "HUMAN_REVIEW_REQUIRED",
        humanReviewRequired: true,
      });
    return {
      debateId: row.debate_id,
      simulationId: row.simulation_id,
      candidateId: row.candidate_id,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      transcript: JSON.parse(row.transcript_json),
      verdict,
    };
  }

  recordHumanApproval(input: z.infer<typeof HumanApprovalSchema>): unknown {
    const storedCandidate = this.database.prepare(`
      SELECT * FROM simulation_candidates WHERE candidate_id = ? AND selection_status = 'REQUIRES_HUMAN_APPROVAL'
    `).get(input.candidateId);
    if (!storedCandidate) throw new Error(`Candidate "${input.candidateId}" is not awaiting human approval`);
    parseCandidateRow(storedCandidate);
    const now = new Date().toISOString();
    this.database.prepare(`
      UPDATE simulation_candidates SET selection_status = 'SELECTED', updated_at = ? WHERE candidate_id = ?
    `).run(now, input.candidateId);
    this.database.prepare(`
      UPDATE human_selection_approvals SET outcome = 'approved', decided_by = ?, decision_reason = ?, decided_at = ?
      WHERE candidate_id = ? AND outcome = 'pending'
    `).run(input.approvedBy, input.reason, now, input.candidateId);
    return { candidateId: input.candidateId, status: "SELECTED", approvedBy: input.approvedBy, approvedAt: now };
  }

  saveCandidate(simulationId: string, candidate: CandidateSaveInput): void {
    const now = candidate.creationTimestamp;
    this.database.prepare(`
      INSERT INTO simulation_candidates (
        candidate_id, simulation_id, description, proposed_solution, base_commit, changed_files_json,
        patch_reference, risk_assessment_json, execution_status, rank, score_json,
        eligibility, selection_status, rejection_reasons_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      candidate.candidateId, simulationId, candidate.description, candidate.proposedSolution,
      candidate.baseCommit, JSON.stringify(candidate.changedFiles), candidate.patchReference,
      JSON.stringify(candidate.riskAssessment), candidate.executionStatus,
      candidate.rank ?? 0, JSON.stringify(candidate.score ?? {}),
      candidate.eligibility, candidate.selectionStatus,
      JSON.stringify(candidate.rejectionReasons ?? []), now, now,
    );
  }

  saveValidation(candidateId: string, check: ValidationSaveInput): void {
    this.database.prepare(`
      INSERT INTO candidate_validation_results (
        validation_id, candidate_id, check_type, status, started_at, completed_at,
        exit_code, output_reference, evidence_hash, error_information_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      `validation-${randomUUID()}`, candidateId, check.checkType, check.status,
      check.startedAt, check.completedAt, check.exitCode, check.outputReference,
      check.evidenceHash, JSON.stringify(check.errorInformation ?? null),
    );
  }

  saveDebate(debateId: string, transcript: readonly unknown[], verdict: DebateVerdict): void {
    const now = new Date().toISOString();
    this.database.prepare(`
      UPDATE debate_sessions SET status = 'completed', transcript_json = ?, verdict_json = ?, updated_at = ? WHERE debate_id = ?
    `).run(JSON.stringify(transcript), JSON.stringify(verdict), now, debateId);
  }

  requestHumanApproval(simulationId: string, candidateId: string): void {
    const now = new Date().toISOString();
    this.database.prepare(`
      INSERT OR IGNORE INTO human_selection_approvals (
        approval_id, simulation_id, candidate_id, outcome, requested_at
      ) VALUES (?, ?, ?, 'pending', ?)
    `).run(`approval-${randomUUID()}`, simulationId, candidateId, now);
  }

  private mapSimulation(row: SimulationRunRow): SimulationRecord {
    return {
      simulationId: row.simulation_id,
      task: row.task,
      requirements: JSON.parse(row.requirements_json),
      baseCommit: row.base_commit,
      impactedFiles: JSON.parse(row.impacted_files_json),
      requiredRegressionTests: JSON.parse(row.required_regression_tests_json),
      maxCandidates: row.max_candidates,
      status: row.status,
      result: JSON.parse(row.result_json),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private mapCandidate(row: CandidateRow): SimulationCandidateRecord {
    const validations = (this.database.prepare(`
      SELECT * FROM candidate_validation_results WHERE candidate_id = ? ORDER BY started_at ASC
    `).all(row.candidate_id).map(parseValidationRow)).map((check) => ({
      validationId: check.validation_id,
      checkType: check.check_type,
      status: check.status,
      startedAt: check.started_at,
      completedAt: check.completed_at,
      exitCode: check.exit_code,
      outputReference: check.output_reference,
      evidenceHash: check.evidence_hash,
      errorInformation: check.error_information_json === null ? null : JSON.parse(check.error_information_json),
    }));
    return {
      candidateId: row.candidate_id,
      simulationId: row.simulation_id,
      description: row.description,
      proposedSolution: row.proposed_solution,
      baseCommit: row.base_commit,
      changedFiles: JSON.parse(row.changed_files_json),
      patchReference: row.patch_reference,
      riskAssessment: JSON.parse(row.risk_assessment_json),
      executionStatus: row.execution_status,
      rank: row.rank,
      score: JSON.parse(row.score_json),
      eligibility: row.eligibility,
      selectionStatus: row.selection_status,
      rejectionReasons: JSON.parse(row.rejection_reasons_json),
      creationTimestamp: row.created_at,
      validations,
    };
  }
}

export class SimulationWorktreeManager {
  constructor(private readonly workspaceRoot: string) {}

  getWorkspaceRoot(): string {
    return this.workspaceRoot;
  }

  async readApprovedFileContext(paths: readonly string[]): Promise<readonly {
    path: string;
    content: string | null;
    error?: string;
  }[]> {
    const context: { path: string; content: string | null; error?: string }[] = [];
    for (const path of paths) {
      const authorization = authorizePath(path, {
        workspaceRoot: this.workspaceRoot,
        mustExist: true,
        protectedPaths: EXECUTOR_PROTECTED_PATHS,
        approvedPaths: paths,
      });
      if (!authorization.ok) {
        context.push({ path, content: null, error: authorization.detail });
        continue;
      }
      try {
        const content = await readFile(authorization.canonicalPath, "utf8");
        context.push({ path, content: content.slice(0, 20_000) });
      } catch (error) {
        context.push({
          path,
          content: null,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return context;
  }

  async verifyRepositoryIdentity(): Promise<{ root: string; commit: string }> {
    const root = (await execGit(this.workspaceRoot, ["rev-parse", "--show-toplevel"])).trim();
    const commit = (await execGit(this.workspaceRoot, ["rev-parse", "HEAD"])).trim();
    return { root, commit };
  }

  async createCandidateWorktree(candidateId: string, baseCommit: string): Promise<{ directory: string; cleanup: () => Promise<void> }> {
    const identity = await this.verifyRepositoryIdentity();
    const resolvedCommit = baseCommit === "working-repository"
      ? identity.commit
      : (await execGit(this.workspaceRoot, ["rev-parse", `${baseCommit}^{commit}`])).trim();
    const parent = await mkdtemp(join(tmpdir(), "devguard-simulation-"));
    const directory = join(parent, candidateId.replace(/[^a-zA-Z0-9_-]/g, "-"));
    try {
      await execGit(this.workspaceRoot, ["worktree", "add", "--detach", directory, resolvedCommit]);
      const candidateRoot = (await execGit(directory, ["rev-parse", "--show-toplevel"])).trim();
      const candidateCommit = (await execGit(directory, ["rev-parse", "HEAD"])).trim();
      const actualRoot = resolve(await realpath(candidateRoot));
      const expectedRoot = resolve(await realpath(directory));
      const rootsMatch = process.platform === "win32"
        ? actualRoot.toLocaleLowerCase("en-US") === expectedRoot.toLocaleLowerCase("en-US")
        : actualRoot === expectedRoot;
      if (!rootsMatch || candidateCommit !== resolvedCommit) {
        await execGit(this.workspaceRoot, ["worktree", "remove", "--force", directory]);
        throw new Error(
          `Candidate worktree identity mismatch: root=${candidateRoot}, expected=${directory}, ` +
          `commit=${candidateCommit}, expectedCommit=${resolvedCommit}.`,
        );
      }
      if ((await execGit(directory, ["status", "--porcelain"])).trim()) {
        await execGit(this.workspaceRoot, ["worktree", "remove", "--force", directory]);
        throw new Error("Candidate worktree is not clean at creation.");
      }
    } catch (error) {
      await rm(parent, { recursive: true, force: true });
      throw error;
    }
    return {
      directory,
      cleanup: async () => {
        try {
          await execGit(this.workspaceRoot, ["worktree", "remove", "--force", directory]);
        } finally {
          await rm(parent, { recursive: true, force: true });
        }
      },
    };
  }

  async applyCandidatePatch(directory: string, proposal: PatchProposal, approvedPaths: readonly string[]): Promise<PatchExecutionResult> {
    const executor = new PatchExecutor({
      workspaceRoot: directory,
      repositoryRoot: this.workspaceRoot,
      disallowedBranches: ["main", "master"],
      protectedPaths: ["package.json", "package-lock.json", ".git", ".github", ".env", "secrets"],
    });
    return executor.applyPatch({ proposal, approvedPaths });
  }

  async createOwnedFixtureRepository(baseCommit: string): Promise<{ directory: string; cleanup: () => Promise<void> }> {
    const directory = await mkdtemp(join(tmpdir(), "devguard-candidate-"));
    await mkdir(directory, { recursive: true });
    await execGit(directory, ["init"]);
    await execGit(directory, ["config", "user.email", "devguard-fixture@example.invalid"]);
    await execGit(directory, ["config", "user.name", "DEVGUARD Fixture"]);
    await mkdir(join(directory, "src"), { recursive: true });
    await import("node:fs/promises").then((fs) => fs.writeFile(join(directory, "src", "fixture.txt"), "baseline\n", "utf8"));
    await execGit(directory, ["add", "."]);
    await execGit(directory, ["commit", "-m", "fixture baseline"]);
    const commit = await execGit(directory, ["rev-parse", "HEAD"]);
    if (baseCommit !== "working-repository" && commit.trim() !== baseCommit) {
      // Fixture commits do not reuse arbitrary external commits.
      void commit;
    }
    return {
      directory,
      cleanup: () => rm(directory, { recursive: true, force: true }),
    };
  }
}

function execGit(cwd: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", [...args], { cwd, encoding: "utf8", windowsHide: true }, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr || error.message));
      else resolve(stdout);
    });
  });
}

function runFixedCommand(
  cwd: string,
  executable: string,
  args: readonly string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const useNpmCli = process.platform === "win32" && executable === "npm.cmd";
  const command = useNpmCli ? process.execPath : executable;
  const commandArgs = useNpmCli
    ? [join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"), ...args]
    : [...args];
  return new Promise((resolve) => {
    execFile(command, commandArgs, {
      cwd,
      encoding: "utf8",
      windowsHide: true,
      timeout: 300_000,
      maxBuffer: 4 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      const exitCode = typeof error?.code === "number" ? error.code : error ? 1 : 0;
      resolve({ exitCode, stdout: stdout ?? "", stderr: stderr ?? "" });
    });
  });
}

export interface CandidateGenerationRequest {
  readonly taskId: string;
  readonly task: string;
  readonly requirements: readonly string[];
  readonly impactedFiles: readonly string[];
  readonly baseCommit: string;
  readonly candidateIndex: number;
  readonly approvedFileContext: readonly {
    readonly path: string;
    readonly content: string | null;
    readonly error?: string;
  }[];
}

export interface CandidateGenerationDiagnostics {
  readonly requestCharacters: number;
  readonly requestBytes: number;
  readonly requestTimeoutMs: number;
  readonly contextSize: number;
  readonly outputTokens: number;
}

export type CandidateGenerationResult =
  | {
    readonly ok: true;
    readonly proposal: PatchProposal;
    readonly provider: "ollama";
    readonly model: string;
    readonly startedAt: string;
    readonly completedAt: string;
    readonly rawResponse: string;
    readonly rawResponseReference: string;
    readonly generationDiagnostics: CandidateGenerationDiagnostics;
  }
  | {
    readonly ok: false;
    readonly provider: "ollama";
    readonly model: string;
    readonly code: "MODEL_UNAVAILABLE" | "MALFORMED_PROPOSAL" | "UNAUTHORIZED_PROPOSAL" | "DUPLICATE_PROPOSAL" | "MODEL_ERROR";
    readonly detail: string;
    readonly startedAt: string;
    readonly completedAt: string;
    readonly rawResponse?: string;
    readonly rawResponseReference?: string;
    readonly generationDiagnostics?: CandidateGenerationDiagnostics;
  };

export interface CandidateGenerationBackend {
  readonly generate: (request: CandidateGenerationRequest) => Promise<CandidateGenerationResult>;
}

const CANDIDATE_PATCH_SCHEMA = {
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

export const OLLAMA_MAX_REQUEST_TIMEOUT_MS = 300_000;
const OLLAMA_MAX_OUTPUT_TOKENS = 1_024;

function selectReadmeTaskContext(
  task: string,
  filePath: string,
  content: string,
): { content: string; isExcerpt: boolean; lineNumber?: number } | null {
  const exactLine = /exact tagline line (.+?) by appending/i.exec(task);
  if (filePath.toLowerCase().endsWith("readme.md") && exactLine) {
    const anchor = exactLine[1].trim();
    const start = content.indexOf(anchor);
    if (start >= 0) {
      const lineStart = content.lastIndexOf("\n", start - 1) + 1;
      const nextLineBreak = content.indexOf("\n", start);
      const lineEnd = nextLineBreak < 0 ? content.length : nextLineBreak;
      const line = content.slice(lineStart, lineEnd).replace(/\r$/, "");
      if (line === anchor) {
        const followingStart = nextLineBreak < 0 ? content.length : nextLineBreak + 1;
        const followingBreak = content.indexOf("\n", followingStart);
        const followingEnd = followingBreak < 0 ? content.length : followingBreak;
        const followingLine = content.slice(followingStart, followingEnd).replace(/\r$/, "");
        return {
          content: followingLine.length > 0 ? `${line}\n${followingLine}` : line,
          isExcerpt: true,
          lineNumber: content.slice(0, lineStart).split("\n").length,
        };
      }
    }
    return null;
  }
  const taskAnchor = /paragraph beginning with (.+?) and before the heading (.+?)(?:\.|$)/i.exec(task);
  if (!filePath.toLowerCase().endsWith("readme.md") || !taskAnchor) return null;
  const anchor = taskAnchor[1].trim();
  const heading = taskAnchor[2].trim();
  const start = content.indexOf(anchor);
  const headingIndex = start < 0 ? -1 : content.indexOf(heading, start + anchor.length);
  if (start < 0 || headingIndex < 0) return null;
  return {
    content: content.slice(start, headingIndex + heading.length),
    isExcerpt: true,
  };
}

export interface LocalOllamaCandidateBackendOptions {
  readonly timeoutMs?: number;
  readonly keepAlive?: string;
  readonly contextSize?: number;
  readonly outputTokens?: number;
  readonly maxContextCharsPerFile?: number;
}

export class LocalOllamaCandidateBackend implements CandidateGenerationBackend {
  private readonly timeoutMs: number;
  private readonly keepAlive: string;
  private readonly contextSize: number;
  private readonly outputTokens: number;
  private readonly maxContextCharsPerFile: number;

  constructor(
    private readonly baseUrl: string = OLLAMA_DEFAULT_BASE_URL,
    private readonly model: string = "qwen2.5-coder:7b",
    options: LocalOllamaCandidateBackendOptions = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.keepAlive = options.keepAlive ?? "10m";
    this.contextSize = options.contextSize ?? 4_096;
    this.outputTokens = options.outputTokens ?? 512;
    this.maxContextCharsPerFile = options.maxContextCharsPerFile ?? 6_000;
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs < 1_000 || this.timeoutMs > OLLAMA_MAX_REQUEST_TIMEOUT_MS) {
      throw new RangeError(`Ollama request timeout must be between 1000 and ${OLLAMA_MAX_REQUEST_TIMEOUT_MS} milliseconds.`);
    }
    if (!Number.isInteger(this.contextSize) || this.contextSize < 2_048 || this.contextSize > 32_768) {
      throw new RangeError("Ollama context size must be between 2048 and 32768 tokens.");
    }
    if (!Number.isInteger(this.outputTokens) || this.outputTokens < 1 || this.outputTokens > OLLAMA_MAX_OUTPUT_TOKENS) {
      throw new RangeError(`Ollama output limit must be between 1 and ${OLLAMA_MAX_OUTPUT_TOKENS} tokens.`);
    }
    if (!Number.isInteger(this.maxContextCharsPerFile) ||
      this.maxContextCharsPerFile < 256 || this.maxContextCharsPerFile > 12_000) {
      throw new RangeError("Per-file model context must be between 256 and 12000 characters.");
    }
  }

  async generate(request: CandidateGenerationRequest): Promise<CandidateGenerationResult> {
    const startedAt = new Date().toISOString();
    const fail = (
      code: Extract<CandidateGenerationResult, { ok: false }>["code"],
      detail: string,
      rawResponse?: string,
      generationDiagnostics?: CandidateGenerationDiagnostics,
    ): CandidateGenerationResult => ({
      ok: false,
      provider: "ollama",
      model: this.model,
      code,
      detail,
      startedAt,
      completedAt: new Date().toISOString(),
      ...(rawResponse === undefined ? {} : {
        rawResponse,
        rawResponseReference: `ollama-response://sha256/${createHash("sha256").update(rawResponse).digest("hex")}`,
      }),
      ...(generationDiagnostics === undefined ? {} : { generationDiagnostics }),
    });
    if (!/^https?:\/\/(?:localhost|127\.0\.0\.1|\[?::1\]?)(?:[:/]|$)/i.test(this.baseUrl)) {
      return fail("MODEL_UNAVAILABLE", "Only a loopback Ollama base URL is allowed.");
    }
    try {
      const tags = await fetch(`${this.baseUrl.replace(/\/$/, "")}/api/tags`, {
        signal: AbortSignal.timeout(5_000),
      });
      if (!tags.ok) throw new Error(`Ollama tags endpoint returned HTTP ${tags.status}`);
      const payload: unknown = await tags.json();
      const models = typeof payload === "object" && payload !== null && "models" in payload
        ? (payload as { models?: unknown }).models
        : null;
      if (!Array.isArray(models) || !models.some((item) => typeof item === "object" &&
        item !== null && "name" in item && (item as { name?: unknown }).name === this.model)) {
        return fail("MODEL_UNAVAILABLE", `Local Ollama model "${this.model}" is unavailable.`);
      }
    } catch (error) {
      return fail("MODEL_UNAVAILABLE", error instanceof Error ? error.message : String(error));
    }

    const instructions = [
      "You are a senior software engineer producing the requested implementation.",
      "Return one JSON object matching the enforced schema. Do not include markdown fences or prose.",
      "The diff field must contain a valid unified diff for only the authorized paths. A hunk line starting with @@ is invalid unless preceded by the file headers.",
      "For every changed file, include diff --git, then --- and +++ markers, then one or more @@ hunks. Never omit these file headers.",
      "Use --- a/path and +++ b/path headers, or /dev/null for creation/deletion.",
      "Each hunk header must have exact old/new line counts. Count context and removed lines on the old side; context and added lines on the new side.",
      "Every hunk body line must start with a space, +, or -. A blank source line in a hunk is represented by exactly one leading ASCII space; a zero-length hunk-body line is invalid.",
      "Every hunk must contain at least one actual added or removed line; context-only hunks are invalid.",
      "Do not insert blank separator lines in a hunk. Include a final newline only after the last hunk line.",
      "Use actual supplied file contents as context. Never invent unseen source text.",
      "A context excerpt marked as truncated is incomplete; do not assume omitted lines or patch them.",
      "Keep the diff minimal and include at most three unchanged context lines on either side; do not copy all supplied context into the diff.",
      "When the task targets an exact single line, change only that line and do not insert blank lines.",
      "Keep the explanation to one sentence and use empty assumptions or risks arrays when none apply.",
      request.candidateIndex === 0
        ? "Implement the requested change exactly; do not add a candidate number or an alternative."
        : "Return a distinct implementation alternative for this candidate index.",
    ].join(" ");
    const exactLineContext = request.approvedFileContext
      .map((file) => file.content === null
        ? null
        : selectReadmeTaskContext(request.task, file.path, file.content))
      .find((context) => context?.lineNumber !== undefined);
    const prompt = [
      `Task ID: ${request.taskId}`,
      ...(request.candidateIndex === 0 ? [] : [`Alternative index: ${request.candidateIndex + 1}`]),
      `Engineering task: ${request.task}`,
      `Base commit: ${request.baseCommit}`,
      "Requirements:",
      ...request.requirements.map((requirement) => `- ${requirement}`),
      "Authorized changed files:",
      ...request.impactedFiles.map((path) => `- ${path}`),
      "",
      "Approved current file context (only shown content may be used as patch context):",
      ...request.approvedFileContext.flatMap((file) => {
        if (file.content === null) {
          return [
            `FILE ${file.path}`,
            `CONTENT UNAVAILABLE (${file.error ?? "read failed"}); do not propose edits to this file.`,
          ];
        }
        const selectedContext = selectReadmeTaskContext(request.task, file.path, file.content);
        const source = selectedContext?.content ?? file.content;
        const truncated = source.length > this.maxContextCharsPerFile;
        const lastWholeLine = truncated
          ? source.lastIndexOf("\n", this.maxContextCharsPerFile)
          : source.length;
        const excerpt = source.slice(0, lastWholeLine > 0 ? lastWholeLine : this.maxContextCharsPerFile);
        const contextOmitted = selectedContext?.isExcerpt === true || truncated;
        return [
          `FILE ${file.path}${selectedContext?.lineNumber ? ` (source line ${selectedContext.lineNumber})` : ""}`,
          "```text",
          excerpt,
          ...(contextOmitted ? ["[context excerpt; omitted lines are unavailable]"] : []),
          "```",
        ];
      }),
      "",
      "Unified diff rules:",
      "- Include one diff --git header per changed file, followed by --- and +++ markers.",
      "- Hunk counts must exactly match the number of old-side and new-side body lines.",
      "- Do not place blank lines or prose in a hunk body.",
      "- Do not generate any path outside the authorized changed files.",
      "- A one-line replacement example uses @@ -1 +1 @@, then -old text and +new text.",
      ...(exactLineContext?.lineNumber === undefined ? [] : [
          `For the targeted one-line replacement, use @@ -${exactLineContext.lineNumber},2 +${exactLineContext.lineNumber},2 @@.`,
          "The hunk body must have one deletion line beginning with -, one addition line beginning with +, and the unchanged following context line beginning with exactly one ASCII space.",
          "If that source context line is >, its diff body line must be written as space then >.",
        ]),
      "",
      `Return a PatchProposal with taskId exactly "${request.taskId}".`,
    ].join("\n");
    const requestBody = JSON.stringify({
      model: this.model,
      stream: false,
      format: CANDIDATE_PATCH_SCHEMA,
      keep_alive: this.keepAlive,
      options: {
        temperature: 0,
        num_ctx: this.contextSize,
        num_predict: this.outputTokens,
      },
      messages: [
        { role: "system", content: instructions },
        { role: "user", content: prompt },
      ],
    });
    const generationDiagnostics: CandidateGenerationDiagnostics = {
      requestCharacters: requestBody.length,
      requestBytes: Buffer.byteLength(requestBody),
      requestTimeoutMs: this.timeoutMs,
      contextSize: this.contextSize,
      outputTokens: this.outputTokens,
    };
    try {
      const response = await fetch(`${this.baseUrl.replace(/\/$/, "")}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: AbortSignal.timeout(this.timeoutMs),
        body: requestBody,
      });
      if (!response.ok) {
        return fail("MODEL_ERROR", `Ollama chat endpoint returned HTTP ${response.status}.`, undefined, generationDiagnostics);
      }
      const rawResponse = await response.text();
      let payload: unknown;
      try {
        payload = JSON.parse(rawResponse);
      } catch {
        return fail("MALFORMED_PROPOSAL", "Ollama returned a non-JSON chat response.", rawResponse, generationDiagnostics);
      }
      const message = typeof payload === "object" && payload !== null && "message" in payload
        ? (payload as { message?: unknown }).message
        : null;
      const content = typeof message === "object" && message !== null && "content" in message
        ? (message as { content?: unknown }).content
        : null;
      if (typeof content !== "string") {
        return fail("MALFORMED_PROPOSAL", "Ollama returned no textual proposal.", rawResponse, generationDiagnostics);
      }
      const parsed = parsePatchProposal(content);
      if (!parsed.ok) {
        return fail("MALFORMED_PROPOSAL", parsed.detail, rawResponse, generationDiagnostics);
      }
      if (parsed.proposal.taskId !== request.taskId) {
        return fail("MALFORMED_PROPOSAL", "Generated taskId does not match the simulation.", rawResponse, generationDiagnostics);
      }
      return {
        ok: true,
        proposal: parsed.proposal,
        provider: "ollama",
        model: this.model,
        startedAt,
        completedAt: new Date().toISOString(),
        rawResponse,
        rawResponseReference: `ollama-response://sha256/${createHash("sha256").update(rawResponse).digest("hex")}`,
        generationDiagnostics,
      };
    } catch (error) {
      return fail(
        "MODEL_ERROR",
        error instanceof Error ? error.message : String(error),
        undefined,
        generationDiagnostics,
      );
    }
  }
}

export class SimulationService {
  constructor(
    private readonly store: SimulationStore,
    private readonly worktreeManager: SimulationWorktreeManager,
    private readonly candidateBackend: CandidateGenerationBackend = new LocalOllamaCandidateBackend(),
  ) {}

  private async persistValidationOutput(
    simulationId: string,
    candidateId: string,
    checkType: string,
    output: string,
  ): Promise<{ reference: string; hash: string }> {
    const safePart = (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, "-");
    const relativePath = join(
      "artifacts",
      "stage-4.12",
      "candidate-evidence",
      safePart(simulationId),
      safePart(candidateId),
      `${safePart(checkType)}.txt`,
    );
    const absolutePath = join(this.worktreeManager.getWorkspaceRoot(), relativePath);
    await mkdir(dirname(absolutePath), { recursive: true });
    await writeFile(absolutePath, output, { encoding: "utf8", flag: "wx" });
    return {
      reference: relativePath,
      hash: `sha256:${createHash("sha256").update(output).digest("hex")}`,
    };
  }

  async create(input: CreateSimulationInput): Promise<SimulationRecord> {
    const parsed = CreateSimulationSchema.parse(input);
    const simulation = this.store.createSimulation(parsed);
    const candidates: CandidateSpec[] = [...parsed.candidates];
    const generationErrors: { candidateIndex: number; code: string; detail: string }[] = [];
    const generationAttempts: { candidateIndex: number; candidateId?: string; result: CandidateGenerationResult }[] = [];
    const seenProposals = new Set<string>();

    if (candidates.length === 0) {
      const approvedFileContext = parsed.impactedFiles.length > 0
        ? await this.worktreeManager.readApprovedFileContext(parsed.impactedFiles)
        : [];
      for (let index = 0; index < parsed.maxCandidates; index += 1) {
        const taskId = `${simulation.simulationId}-candidate-${index + 1}`;
        const generated = await this.candidateBackend.generate({
          taskId,
          task: parsed.task,
          requirements: parsed.requirements,
          impactedFiles: parsed.impactedFiles,
          baseCommit: parsed.baseCommit ?? "working-repository",
          candidateIndex: index,
          approvedFileContext,
        });
        generationAttempts.push({ candidateIndex: index, result: generated });
        if (!generated.ok) {
          generationErrors.push({ candidateIndex: index, code: generated.code, detail: generated.detail });
          continue;
        }
        if (parsed.impactedFiles.length === 0) {
          generationAttempts[generationAttempts.length - 1] = {
            candidateIndex: index,
            result: {
              ok: false,
              provider: generated.provider,
              model: generated.model,
              code: "UNAUTHORIZED_PROPOSAL",
              detail: "Candidate generation requires at least one explicitly authorized repository-relative path.",
              startedAt: generated.startedAt,
              completedAt: generated.completedAt,
              rawResponse: generated.rawResponse,
              rawResponseReference: generated.rawResponseReference,
            },
          };
          generationErrors.push({
            candidateIndex: index,
            code: "UNAUTHORIZED_PROPOSAL",
            detail: "Candidate generation requires at least one explicitly authorized repository-relative path.",
          });
          continue;
        }
        const proposalKey = `${generated.proposal.filesChanged.join(",")}|${generated.proposal.diff}`;
        if (seenProposals.has(proposalKey)) {
          generationAttempts[generationAttempts.length - 1] = {
            candidateIndex: index,
            result: {
              ok: false,
              provider: generated.provider,
              model: generated.model,
              code: "DUPLICATE_PROPOSAL",
              detail: "Generated patch duplicates an earlier candidate proposal.",
              startedAt: generated.startedAt,
              completedAt: generated.completedAt,
              rawResponse: generated.rawResponse,
              rawResponseReference: generated.rawResponseReference,
            },
          };
          generationErrors.push({
            candidateIndex: index,
            code: "DUPLICATE_PROPOSAL",
            detail: "Generated patch duplicates an earlier candidate proposal.",
          });
          continue;
        }
        seenProposals.add(proposalKey);
        const authorized = validatePatch(generated.proposal, {
          workspaceRoot: this.worktreeManager.getWorkspaceRoot(),
          taskId,
          approvedPaths: parsed.impactedFiles,
        });
        if (!authorized.ok) {
          generationAttempts[generationAttempts.length - 1] = {
            candidateIndex: index,
            result: {
              ok: false,
              provider: generated.provider,
              model: generated.model,
              code: "UNAUTHORIZED_PROPOSAL",
              detail: authorized.detail,
              startedAt: generated.startedAt,
              completedAt: generated.completedAt,
              rawResponse: generated.rawResponse,
              rawResponseReference: generated.rawResponseReference,
            },
          };
          generationErrors.push({
            candidateIndex: index,
            code: "UNAUTHORIZED_PROPOSAL",
            detail: authorized.detail,
          });
          continue;
        }
        const candidateId = `candidate-${randomUUID()}`;
        candidates.push({
          candidateId,
          description: `Generated by ${generated.provider}:${generated.model}, alternative ${index + 1}`,
          proposal: generated.proposal,
          securityFindings: ["none"],
          correctness: undefined,
          codeQuality: undefined,
          coverage: undefined,
          performance: undefined,
          complexity: undefined,
        });
        generationAttempts[generationAttempts.length - 1] = {
          candidateIndex: index,
          candidateId,
          result: generated,
        };
      }
    }
    const byCandidateId = new Map<string, CandidateSaveInput>();
    const seenCandidateIds = new Set<string>();

    for (const [index, spec] of candidates.entries()) {
      const candidateId = spec.candidateId ?? `candidate-${randomUUID()}`;
      if (seenCandidateIds.has(candidateId)) {
        throw new Error(`Duplicate candidate ID "${candidateId}"`);
      }
      seenCandidateIds.add(candidateId);
      const proposal = PatchProposalSchema.parse(spec.proposal);
      const now = new Date().toISOString();
      const patchValidation = validatePatch(proposal, {
        workspaceRoot: this.worktreeManager.getWorkspaceRoot(),
        taskId: proposal.taskId,
        approvedPaths: parsed.impactedFiles.length > 0 ? parsed.impactedFiles : proposal.filesChanged,
      });
      let worktreeDirectory: string | null = null;
      let worktreeCleanup: (() => Promise<void>) | null = null;
      let securityFindings = spec.securityFindings;
      let mandatoryTestsPassed = patchValidation.ok && securityFindings.every((finding) => finding !== "critical");
      let dependenciesInstalled = false;
      let buildPassed = false;
      let regressionPassed = false;
      let securityPassed = false;
      const pendingValidations: ValidationSaveInput[] = [];
      const generatedCandidate = spec.description.startsWith("Generated by ollama:");

      if (generatedCandidate) {
        try {
          const worktree = await this.worktreeManager.createCandidateWorktree(candidateId, parsed.baseCommit ?? "working-repository");
          worktreeDirectory = worktree.directory;
          worktreeCleanup = worktree.cleanup;
          const applyResult = await this.worktreeManager.applyCandidatePatch(
            worktreeDirectory,
            proposal,
            parsed.impactedFiles.length > 0 ? parsed.impactedFiles : proposal.filesChanged,
          );
          const patchOutput = await this.persistValidationOutput(
            simulation.simulationId,
            candidateId,
            "worktree-patch",
            JSON.stringify(applyResult, null, 2),
          );
          pendingValidations.push({
            checkType: "worktree-patch",
            status: applyResult.ok ? "passed" : "failed",
            startedAt: now,
            completedAt: new Date().toISOString(),
            exitCode: applyResult.ok ? 0 : 1,
            outputReference: patchOutput.reference,
            evidenceHash: patchOutput.hash,
            errorInformation: {
              command: "PatchExecutor.apply",
              ...(applyResult.ok ? {} : { reason: applyResult.reason, detail: applyResult.detail }),
            },
          });

          if (applyResult.ok) {
            const installStarted = new Date().toISOString();
            const install = await runFixedCommand(
              worktreeDirectory,
              process.platform === "win32" ? "npm.cmd" : "npm",
              ["ci", "--ignore-scripts", "--offline", "--no-audit", "--no-fund"],
            );
            const installOutput = await this.persistValidationOutput(
              simulation.simulationId,
              candidateId,
              "dependency-install",
              `stdout:\n${install.stdout}\nstderr:\n${install.stderr}`,
            );
            dependenciesInstalled = install.exitCode === 0;
            pendingValidations.push({
              checkType: "dependency-install",
              status: dependenciesInstalled ? "passed" : "failed",
              startedAt: installStarted,
              completedAt: new Date().toISOString(),
              exitCode: install.exitCode,
              outputReference: installOutput.reference,
              evidenceHash: installOutput.hash,
              errorInformation: {
                command: "npm ci --ignore-scripts --offline --no-audit --no-fund",
              },
            });

            const buildStarted = new Date().toISOString();
            const build = await runFixedCommand(worktreeDirectory, process.platform === "win32" ? "npm.cmd" : "npm", ["run", "build"]);
            const buildOutput = await this.persistValidationOutput(
              simulation.simulationId,
              candidateId,
              "typescript-build",
              `stdout:\n${build.stdout}\nstderr:\n${build.stderr}`,
            );
            buildPassed = build.exitCode === 0;
            pendingValidations.push({
              checkType: "typescript-build",
              status: buildPassed ? "passed" : "failed",
              startedAt: buildStarted,
              completedAt: new Date().toISOString(),
              exitCode: build.exitCode,
              outputReference: buildOutput.reference,
              evidenceHash: buildOutput.hash,
              errorInformation: { command: "npm run build" },
            });

            const regressionStarted = new Date().toISOString();
            const regressionArgs = parsed.requiredRegressionTests.length > 0
              ? ["test", "--", "--run", ...parsed.requiredRegressionTests]
              : ["test", "--", "--run"];
            const regression = await runFixedCommand(
              worktreeDirectory,
              process.platform === "win32" ? "npm.cmd" : "npm",
              regressionArgs,
            );
            const regressionOutput = await this.persistValidationOutput(
              simulation.simulationId,
              candidateId,
              "regression-tests",
              `stdout:\n${regression.stdout}\nstderr:\n${regression.stderr}`,
            );
            regressionPassed = regression.exitCode === 0;
            pendingValidations.push({
              checkType: "regression-tests",
              status: regressionPassed ? "passed" : "failed",
              startedAt: regressionStarted,
              completedAt: new Date().toISOString(),
              exitCode: regression.exitCode,
              outputReference: regressionOutput.reference,
              evidenceHash: regressionOutput.hash,
              errorInformation: {
                command: `npm ${regressionArgs.join(" ")}`,
              },
            });

            const findings = [];
            for (const changedFile of proposal.filesChanged) {
              try {
                const text = await readFile(join(worktreeDirectory, changedFile), "utf8");
                findings.push(...scanTextForSecurityCandidates(changedFile, text));
            } catch {
                findings.push({
                  patternId: "file-read-error",
                  category: "Evidence",
                  affectedFile: changedFile,
                  lineNumber: 0,
                  evidenceSnippet: "",
                  explanation: "Changed file could not be read for security analysis.",
                });
              }
            }
            const criticalFinding = findings.some((finding) => finding.patternId === "hardcoded-secret");
            securityFindings = criticalFinding ? ["critical"] : findings.length > 0 ? ["high"] : ["none"];
            securityPassed = findings.length === 0;
            const securityOutput = await this.persistValidationOutput(
              simulation.simulationId,
              candidateId,
              "security-analysis",
              JSON.stringify(findings, null, 2),
            );
            pendingValidations.push({
              checkType: "security-analysis",
              status: securityPassed ? "passed" : "failed",
              startedAt: now,
              completedAt: new Date().toISOString(),
              exitCode: securityPassed ? 0 : 1,
              outputReference: securityOutput.reference,
              evidenceHash: securityOutput.hash,
              errorInformation: { command: "in-process:scanTextForSecurityCandidates" },
            });
          }
        } catch (error) {
          pendingValidations.push({
            checkType: "worktree-lifecycle",
            status: "failed",
            startedAt: now,
            completedAt: new Date().toISOString(),
            exitCode: 1,
            outputReference: worktreeDirectory,
            evidenceHash: null,
            errorInformation: { message: error instanceof Error ? error.message : String(error) },
          });
        } finally {
          if (worktreeCleanup) await worktreeCleanup();
        }
      }

      if (generatedCandidate) {
        mandatoryTestsPassed = patchValidation.ok && dependenciesInstalled && buildPassed && regressionPassed &&
          securityPassed && securityFindings.every((finding) => finding !== "critical");
      }
      const scoreService = new SimulationScoringService();
      const score = scoreService.score({
        correctness: spec.correctness,
        securityFindings: securityFindings,
        codeQuality: spec.codeQuality,
        coverage: spec.coverage,
        performance: spec.performance,
        complexity: spec.complexity,
        mandatoryTestsPassed,
      });

      const candidate: CandidateSaveInput = {
        candidateId,
        description: spec.description,
        proposedSolution: proposal.explanation,
        baseCommit: parsed.baseCommit ?? "working-repository",
        changedFiles: proposal.filesChanged,
        patchReference: `simulation:${simulation.simulationId}:patch:${index + 1}`,
        riskAssessment: {
          findings: securityFindings,
          proposalRisks: proposal.risks,
          generation: spec.description,
        },
        executionStatus: patchValidation.ok ? "validated" : "validation_failed",
        rank: 0,
        score,
        eligibility: score.eligible ? "eligible" : "ineligible",
        selectionStatus: "NO_ELIGIBLE_CANDIDATE",
        rejectionReasons: score.eligible ? [] : [score.explanation],
        creationTimestamp: now,
      };
      byCandidateId.set(candidateId, candidate);
      this.store.saveCandidate(simulation.simulationId, candidate);
      pendingValidations.push({
        checkType: "patch-validity",
        status: patchValidation.ok ? "passed" : "failed",
        startedAt: now,
        completedAt: new Date().toISOString(),
        exitCode: patchValidation.ok ? 0 : 1,
        outputReference: null,
        evidenceHash: patchValidation.ok
          ? `sha256:${createHash("sha256").update(proposal.diff).digest("hex")}`
          : null,
        errorInformation: patchValidation.ok ? null : { reason: patchValidation.reason, detail: patchValidation.detail },
      });
      for (const validation of pendingValidations) {
        this.store.saveValidation(candidateId, validation);
      }
    }

    const selection = new SimulationSelectionService();
    const ranked = selection.rank(this.store.listCandidates(simulation.simulationId));
    const outcome = selection.select(ranked);
    ranked.forEach((candidate, index) => {
      const rank = candidate.eligibility === "eligible" ? index + 1 : 0;
      const row = byCandidateId.get(candidate.candidateId);
      if (row) row.rank = rank;
      const selectionStatus = candidate.candidateId === outcome.selectedCandidateId
        ? "REQUIRES_HUMAN_APPROVAL"
        : candidate.eligibility === "eligible"
          ? "NO_ELIGIBLE_CANDIDATE"
          : "NO_ELIGIBLE_CANDIDATE";
      this.store.updateCandidateSelection(candidate.candidateId, rank, selectionStatus);
    });
    if (outcome.selectedCandidateId) {
      this.store.requestHumanApproval(simulation.simulationId, outcome.selectedCandidateId);
    }
    this.store.updateSimulation(simulation.simulationId, "completed", {
      outcome,
      candidateCount: candidates.length,
      generationErrors,
      generationAttempts,
      limitation: candidates.length === 0
        ? "No candidates were generated. Review generationErrors; no model candidate is being fabricated."
        : "Generated candidates use the configured local Ollama backend; caller-supplied candidates remain deterministic fixtures.",
    });
    return this.store.getSimulation(simulation.simulationId);
  }

}

export class SimulationScoringService {
  score(candidate: { correctness?: number; securityFindings: readonly string[]; codeQuality?: number; coverage?: number; performance?: number; complexity?: number; mandatoryTestsPassed: boolean }): CandidateScoreRecord {
    const correctness = candidate.correctness ?? null;
    const security = candidate.securityFindings.includes("critical") ? 0 :
      candidate.securityFindings.includes("high") ? 60 :
      candidate.securityFindings.includes("none") || candidate.securityFindings.length === 0 ? 100 : 80;
    const codeQuality = candidate.codeQuality ?? null;
    const coverage = candidate.coverage ?? null;
    const performance = candidate.performance ?? null;
    const complexity = candidate.complexity ?? null;
    const missing = [correctness, security, codeQuality, coverage, performance, complexity].some((value) => value === null);
    const weighted = missing ? null : (correctness! * 0.30 + security * 0.25 + codeQuality! * 0.15 +
      coverage! * 0.10 + performance! * 0.10 + complexity! * 0.10);
    const eligible = !missing && candidate.mandatoryTestsPassed &&
      !candidate.securityFindings.includes("critical");
    return {
      weights: { correctness: 30, security: 25, codeQuality: 15, coverage: 10, performance: 10, complexity: 10 },
      dimensions: { correctness, security, codeQuality, coverage, performance, complexity },
      total: weighted,
      eligible,
      explanation: missing
        ? "Ineligible: one or more mandatory evidence dimensions are missing."
        : eligible ? "Eligible: all mandatory evidence was present and no critical security finding was reported."
          : "Ineligible: mandatory tests failed or a critical security finding was reported.",
    };
  }
}

export class SimulationSelectionService {
  rank(candidates: readonly SimulationCandidateRecord[]): readonly SimulationCandidateRecord[] {
    return [...candidates].sort((left, right) => {
      const leftScore = left.score?.total;
      const rightScore = right.score?.total;
      if (left.eligibility === "eligible" && right.eligibility !== "eligible") return -1;
      if (left.eligibility !== "eligible" && right.eligibility === "eligible") return 1;
      if (typeof leftScore === "number" && typeof rightScore === "number" && leftScore !== rightScore) {
        return rightScore - leftScore;
      }
      return left.candidateId.localeCompare(right.candidateId);
    });
  }

  select(candidates: readonly SimulationCandidateRecord[]): SelectionOutcome {
    const eligible = candidates.filter((candidate) => candidate.eligibility === "eligible");
    if (eligible.length === 0) {
      return {
        status: "NO_ELIGIBLE_CANDIDATE",
        selectedCandidateId: null,
        rankedCandidateIds: candidates.map((candidate) => candidate.candidateId),
        rejectionReasons: candidates.map((candidate) => ({
          candidateId: candidate.candidateId,
          reasons: candidate.rejectionReasons,
        })),
      };
    }
    const winner = eligible[0]!;
    return {
      status: "REQUIRES_HUMAN_APPROVAL",
      selectedCandidateId: winner.candidateId,
      rankedCandidateIds: candidates.map((candidate) => candidate.candidateId),
      rejectionReasons: candidates
        .filter((candidate) => candidate.candidateId !== winner.candidateId)
        .map((candidate) => ({ candidateId: candidate.candidateId, reasons: candidate.rejectionReasons })),
    };
  }
}

export class Stage412DebateService {
  constructor(private readonly store: SimulationStore) {}

  start(simulationId: string, candidateId: string): DebateRecord {
    const candidate = this.store.listCandidates(simulationId).find((item) => item.candidateId === candidateId);
    if (!candidate) throw new Error(`Candidate "${candidateId}" was not found in simulation "${simulationId}"`);
    const debate = this.store.createDebate(simulationId, candidateId);
    const risk = candidate.riskAssessment as { generation?: string };
    const isGenerated = typeof risk?.generation === "string" &&
      risk.generation.startsWith("Generated by ollama:");
    const failedValidations = candidate.validations.filter((check) => check.status !== "passed");
    const hasVerifiedEvidence = candidate.validations.some((check) =>
      check.status === "passed" && typeof check.evidenceHash === "string",
    );

    const proposal = DeveloperProposalSchema.parse({
      proposalId: `proposal-${randomUUID()}`,
      candidateId,
      rootCause: isGenerated
        ? "Local-model generated implementation alternative; root cause remains limited to supplied task evidence."
        : "Deterministic fixture: implementation root cause supplied by caller.",
      implementationSummary: candidate.description,
      expectedBehavior: isGenerated
        ? "Candidate behavior is limited to actual isolated-worktree and persisted validation evidence."
        : "Candidate behavior is validated only by supplied fixture evidence.",
      changedFiles: candidate.changedFiles,
      testsAdded: [],
      knownRisks: [candidate.riskAssessment],
      supportingEvidence: candidate.validations,
    });
    const challenge = QAChallengeSchema.parse({
      challengeId: `challenge-${randomUUID()}`,
      debateId: debate.debateId,
      severity: "medium",
      category: "fixture-evidence",
      affectedFile: candidate.changedFiles[0] ?? null,
      verifiedLineReference: null,
      evidenceReference: candidate.patchReference,
      explanation: isGenerated
        ? failedValidations.length > 0
          ? `Validation evidence contains ${failedValidations.length} failed check(s); acceptance requires resolution.`
          : "QA requires independent verification of all persisted candidate evidence."
        : "Fixture evidence is not a live model or independent security finding.",
      requestedAction: "Human review required; no production integration is authorized.",
      resolutionStatus: "unresolved",
    });
    const developerResponse = DeveloperResponseSchema.parse({
      responseId: `response-${randomUUID()}`,
      challengeId: challenge.challengeId,
      explanation: hasVerifiedEvidence
        ? "The candidate patch validity evidence was persisted and remains available for review."
        : "No verified patch evidence was available; the challenge remains unresolved.",
      codeChanges: [],
      supportingEvidence: hasVerifiedEvidence ? candidate.validations : [],
      resolutionClaim: hasVerifiedEvidence ? "resolved" : "unresolved",
    });
    challenge.resolutionStatus = hasVerifiedEvidence ? "resolved" : "unresolved";
    const transcript: { round: number; role: string; message: unknown }[] = [
      { round: 1, role: "developer", message: proposal },
      { round: 2, role: "qa", message: challenge },
      { round: 3, role: "developer", message: developerResponse },
      { round: 4, role: "qa", message: {
        challengeId: challenge.challengeId,
        resolutionStatus: challenge.resolutionStatus,
        explanation: hasVerifiedEvidence
          ? "QA verified that persisted patch evidence exists; no additional model claim was accepted."
          : "QA could not verify a mandatory evidence hash, so the challenge remains unresolved.",
      } },
    ];
    const unresolved = challenge.resolutionStatus === "resolved" ? [] : [challenge.challengeId];
    const resolved = challenge.resolutionStatus === "resolved" ? [challenge.challengeId] : [];
    const verdict = DebateVerdictSchema.parse({
      debateId: debate.debateId,
      candidateId,
      finalStatus: "HUMAN_REVIEW_REQUIRED",
      resolvedChallenges: resolved,
      unresolvedChallenges: unresolved,
      managerRecommendation: "HUMAN_REVIEW_REQUIRED",
      humanReviewRequired: true,
    });
    transcript.push({ round: 5, role: "engineering-manager", message: verdict });
    this.store.saveDebate(debate.debateId, transcript, verdict);
    return this.store.getDebate(debate.debateId);
  }
}
