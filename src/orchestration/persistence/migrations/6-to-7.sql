CREATE TABLE simulation_runs (
  simulation_id TEXT PRIMARY KEY NOT NULL,
  task TEXT NOT NULL,
  requirements_json TEXT NOT NULL CHECK (json_valid(requirements_json)),
  base_commit TEXT NOT NULL,
  impacted_files_json TEXT NOT NULL CHECK (json_valid(impacted_files_json)),
  required_regression_tests_json TEXT NOT NULL CHECK (json_valid(required_regression_tests_json)),
  max_candidates INTEGER NOT NULL CHECK (max_candidates BETWEEN 1 AND 3),
  status TEXT NOT NULL,
  result_json TEXT NOT NULL CHECK (json_valid(result_json)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE simulation_candidates (
  candidate_id TEXT PRIMARY KEY NOT NULL,
  simulation_id TEXT NOT NULL
    REFERENCES simulation_runs(simulation_id) ON DELETE CASCADE,
  description TEXT NOT NULL,
  proposed_solution TEXT NOT NULL,
  base_commit TEXT NOT NULL,
  changed_files_json TEXT NOT NULL CHECK (json_valid(changed_files_json)),
  patch_reference TEXT NOT NULL,
  risk_assessment_json TEXT NOT NULL CHECK (json_valid(risk_assessment_json)),
  execution_status TEXT NOT NULL,
  rank INTEGER NOT NULL CHECK (rank >= 0),
  score_json TEXT NOT NULL CHECK (json_valid(score_json)),
  eligibility TEXT NOT NULL,
  selection_status TEXT NOT NULL,
  rejection_reasons_json TEXT NOT NULL CHECK (json_valid(rejection_reasons_json)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE candidate_validation_results (
  validation_id TEXT PRIMARY KEY NOT NULL,
  candidate_id TEXT NOT NULL
    REFERENCES simulation_candidates(candidate_id) ON DELETE CASCADE,
  check_type TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  completed_at TEXT NOT NULL,
  exit_code INTEGER,
  output_reference TEXT,
  evidence_hash TEXT,
  error_information_json TEXT CHECK (error_information_json IS NULL OR json_valid(error_information_json))
);

CREATE TABLE human_selection_approvals (
  approval_id TEXT PRIMARY KEY NOT NULL,
  simulation_id TEXT NOT NULL
    REFERENCES simulation_runs(simulation_id) ON DELETE CASCADE,
  candidate_id TEXT NOT NULL
    REFERENCES simulation_candidates(candidate_id) ON DELETE CASCADE,
  outcome TEXT NOT NULL CHECK (outcome IN ('pending', 'approved', 'rejected')),
  requested_at TEXT NOT NULL,
  decided_by TEXT,
  decision_reason TEXT,
  decided_at TEXT,
  UNIQUE (simulation_id, candidate_id)
);

CREATE TABLE debate_sessions (
  debate_id TEXT PRIMARY KEY NOT NULL,
  simulation_id TEXT NOT NULL
    REFERENCES simulation_runs(simulation_id) ON DELETE CASCADE,
  candidate_id TEXT NOT NULL
    REFERENCES simulation_candidates(candidate_id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  transcript_json TEXT NOT NULL CHECK (json_valid(transcript_json)),
  verdict_json TEXT NOT NULL CHECK (json_valid(verdict_json)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
