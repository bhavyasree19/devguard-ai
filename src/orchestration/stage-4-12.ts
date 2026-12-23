import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { DatabaseSync } from "node:sqlite";
import type { PatchProposal } from "./execution/patch-proposal";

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

export interface Stage412Store {
  readonly createSimulation: (input: CreateSimulationInput) => any;
  readonly getSimulation: (id: string) => any;
  readonly listCandidates: (simulationId: string) => readonly any[];
  readonly createDebate: (simulationId: string, candidateId: string) => any;
  readonly getDebate: (id: string) => any;
  readonly recordHumanApproval: (input: z.infer<typeof HumanApprovalSchema>) => any;
}

export class SimulationStore implements Stage412Store {
  constructor(private readonly database: DatabaseSync) {}

  updateSimulation(simulationId: string, status: string, result: unknown): void {
    const now = new Date().toISOString();
    this.database.prepare(`
      UPDATE simulation_runs SET status = ?, result_json = ?, updated_at = ? WHERE simulation_id = ?
    `).run(status, JSON.stringify(result), now, simulationId);
  }

  createSimulation(input: CreateSimulationInput): any {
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

  getSimulation(id: string): any {
    const row = this.database.prepare(`SELECT * FROM simulation_runs WHERE simulation_id = ?`).get(id) as any;
    if (!row) throw new Error(`Simulation "${id}" was not found`);
    return this.mapSimulation(row);
  }

  listCandidates(simulationId: string): readonly any[] {
    return (this.database.prepare(`SELECT * FROM simulation_candidates WHERE simulation_id = ? ORDER BY rank ASC, candidate_id ASC`).all(simulationId) as any[])
      .map((row) => this.mapCandidate(row));
  }

  createDebate(simulationId: string, candidateId: string): any {
    const id = `debate-${randomUUID()}`;
    const now = new Date().toISOString();
    this.database.prepare(`
      INSERT INTO debate_sessions (
        debate_id, simulation_id, candidate_id, status, transcript_json, verdict_json, created_at, updated_at
      ) VALUES (?, ?, ?, 'created', '[]', '{}', ?, ?)
    `).run(id, simulationId, candidateId, now, now);
    return this.getDebate(id);
  }

  getDebate(id: string): any {
    const row = this.database.prepare(`SELECT * FROM debate_sessions WHERE debate_id = ?`).get(id) as any;
    if (!row) throw new Error(`Debate "${id}" was not found`);
    return {
      ...row,
      transcript: JSON.parse(row.transcript_json),
      verdict: JSON.parse(row.verdict_json),
    };
  }

  recordHumanApproval(input: z.infer<typeof HumanApprovalSchema>): any {
    const candidate = this.database.prepare(`
      SELECT * FROM simulation_candidates WHERE candidate_id = ? AND selection_status = 'REQUIRES_HUMAN_APPROVAL'
    `).get(input.candidateId) as any;
    if (!candidate) throw new Error(`Candidate "${input.candidateId}" is not awaiting human approval`);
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

  saveCandidate(simulationId: string, candidate: any): void {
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

  saveValidation(candidateId: string, check: any): void {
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

  saveDebate(debateId: string, transcript: readonly any[], verdict: any): void {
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

  private mapSimulation(row: any): any {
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

  private mapCandidate(row: any): any {
    const validations = (this.database.prepare(`
      SELECT * FROM candidate_validation_results WHERE candidate_id = ? ORDER BY started_at ASC
    `).all(row.candidate_id) as any[]).map((check) => ({
      validationId: check.validation_id,
      checkType: check.check_type,
      status: check.status,
      startedAt: check.started_at,
      completedAt: check.completed_at,
      exitCode: check.exit_code,
      outputReference: check.output_reference,
      evidenceHash: check.evidence_hash,
      errorInformation: JSON.parse(check.error_information_json),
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

export class SimulationScoringService {
  score(candidate: { correctness?: number; securityFindings: readonly string[]; codeQuality?: number; coverage?: number; performance?: number; complexity?: number; mandatoryTestsPassed: boolean }): any {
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

export class Stage412DebateService {
  constructor(private readonly store: SimulationStore) {}

  start(simulationId: string, candidateId: string): any {
    const debate = this.store.createDebate(simulationId, candidateId);
    const candidate = this.store.listCandidates(simulationId).find((item) => item.candidateId === candidateId);
    if (!candidate) throw new Error(`Candidate "${candidateId}" was not found in simulation "${simulationId}"`);

    const proposal = {
      proposalId: `proposal-${randomUUID()}`,
      candidateId,
      rootCause: "Deterministic fixture: implementation root cause supplied by caller.",
      implementationSummary: candidate.description,
      expectedBehavior: "Candidate behavior is validated only by supplied fixture evidence.",
      changedFiles: candidate.changedFiles,
      testsAdded: [],
      knownRisks: candidate.riskAssessment,
      supportingEvidence: candidate.validations,
    };
    const challenge = {
      challengeId: `challenge-${randomUUID()}`,
      debateId: debate.debateId,
      severity: "medium",
      category: "fixture-evidence",
      affectedFile: candidate.changedFiles[0] ?? null,
      verifiedLineReference: null,
      evidenceReference: candidate.patchReference,
      explanation: "Fixture evidence is not a live model or independent security finding.",
      requestedAction: "Human review required; no production integration is authorized.",
      resolutionStatus: "unresolved",
    };
    const transcript = [
      { round: 1, role: "developer", message: proposal },
      { round: 2, role: "qa", message: challenge },
    ];
    const verdict = {
      debateId: debate.debateId,
      candidateId,
      finalStatus: "HUMAN_REVIEW_REQUIRED",
      resolvedChallenges: [],
      unresolvedChallenges: [challenge.challengeId],
      managerRecommendation: "HUMAN_REVIEW_REQUIRED",
      humanReviewRequired: true,
    };
    this.store.saveDebate(debate.debateId, transcript, verdict);
    return this.store.getDebate(debate.debateId);
  }
}
