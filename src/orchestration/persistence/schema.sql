CREATE TABLE schema_metadata (
  singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
  schema_version INTEGER NOT NULL CHECK (schema_version > 0)
);

CREATE TABLE workflow_runs (
  workflow_run_id TEXT PRIMARY KEY NOT NULL,
  workflow_id TEXT NOT NULL,
  definition_json TEXT NOT NULL,
  state_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (
    status IN ('pending', 'running', 'awaiting_approval',
               'completed', 'failed', 'cancelled')
  ),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX workflow_runs_recoverable
  ON workflow_runs(status, updated_at);

CREATE TABLE workflow_events (
  workflow_run_id TEXT NOT NULL
    REFERENCES workflow_runs(workflow_run_id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  event_json TEXT NOT NULL,
  PRIMARY KEY (workflow_run_id, sequence),
  UNIQUE (workflow_run_id, event_id)
);

CREATE INDEX workflow_events_by_timestamp
  ON workflow_events(workflow_run_id, timestamp);

CREATE TABLE workflow_checkpoints (
  workflow_run_id TEXT NOT NULL
    REFERENCES workflow_runs(workflow_run_id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version > 0),
  checkpoint_id TEXT NOT NULL,
  state_revision INTEGER NOT NULL CHECK (state_revision > 0),
  created_at TEXT NOT NULL,
  checkpoint_json TEXT NOT NULL,
  PRIMARY KEY (workflow_run_id, version),
  UNIQUE (workflow_run_id, checkpoint_id)
);

CREATE INDEX workflow_checkpoints_latest
  ON workflow_checkpoints(workflow_run_id, version DESC);

CREATE TABLE agent_executions (
  execution_id TEXT PRIMARY KEY NOT NULL,
  workflow_run_id TEXT NOT NULL
    REFERENCES workflow_runs(workflow_run_id) ON DELETE CASCADE,
  step_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  parent_execution_id TEXT,
  correlation_id TEXT NOT NULL,
  attempt INTEGER NOT NULL CHECK (attempt > 0),
  is_retry INTEGER NOT NULL CHECK (is_retry IN (0, 1)),
  status TEXT NOT NULL CHECK (
    status IN ('pending', 'running', 'succeeded', 'failed', 'cancelled')
  ),
  started_at TEXT,
  completed_at TEXT,
  execution_json TEXT NOT NULL CHECK (json_valid(execution_json)),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (workflow_run_id, execution_id),
  UNIQUE (workflow_run_id, step_id, attempt),
  CHECK (parent_execution_id IS NULL OR parent_execution_id <> execution_id),
  CHECK (
    (is_retry = 0 AND attempt = 1) OR
    (is_retry = 1 AND attempt > 1)
  ),
  CHECK (is_retry = 0 OR parent_execution_id IS NOT NULL),
  FOREIGN KEY (workflow_run_id, parent_execution_id)
    REFERENCES agent_executions(workflow_run_id, execution_id)
);

CREATE INDEX agent_executions_by_workflow
  ON agent_executions(workflow_run_id, created_at, execution_id);

CREATE INDEX agent_executions_by_agent
  ON agent_executions(agent_id, created_at, execution_id);

CREATE INDEX agent_executions_recoverable
  ON agent_executions(status, updated_at, execution_id);

CREATE TABLE workflow_approvals (
  approval_id TEXT PRIMARY KEY NOT NULL,
  workflow_run_id TEXT NOT NULL
    REFERENCES workflow_runs(workflow_run_id) ON DELETE CASCADE,
  step_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  requested_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (
    outcome IN ('pending', 'approved', 'rejected', 'cancelled', 'expired')
  ),
  decided_by TEXT,
  decided_at TEXT,
  decision_reason TEXT,
  CHECK (
    (outcome = 'pending' AND decided_by IS NULL AND decided_at IS NULL)
    OR
    (outcome <> 'pending' AND decided_by IS NOT NULL AND decided_at IS NOT NULL)
  )
);

CREATE INDEX workflow_approvals_by_workflow
  ON workflow_approvals(workflow_run_id, requested_at, approval_id);

CREATE INDEX workflow_approvals_pending
  ON workflow_approvals(outcome, expires_at, approval_id);

CREATE TABLE retry_override_details (
  override_id TEXT PRIMARY KEY NOT NULL
    REFERENCES workflow_approvals(approval_id) ON DELETE CASCADE,
  workflow_run_id TEXT NOT NULL,
  failed_execution_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  agent_name TEXT NOT NULL,
  original_max_attempts INTEGER NOT NULL CHECK (original_max_attempts > 0),
  authorized_additional_attempts INTEGER NOT NULL
    CHECK (authorized_additional_attempts = 1),
  original_failure_code TEXT NOT NULL,
  original_failure_message TEXT NOT NULL,
  remediation_reason TEXT NOT NULL,
  consumed INTEGER NOT NULL DEFAULT 0 CHECK (consumed IN (0, 1)),
  consumed_at TEXT,
  UNIQUE (workflow_run_id, failed_execution_id),
  CHECK (
    (consumed = 0 AND consumed_at IS NULL)
    OR
    (consumed = 1 AND consumed_at IS NOT NULL)
  ),
  FOREIGN KEY (workflow_run_id, failed_execution_id)
    REFERENCES agent_executions(workflow_run_id, execution_id)
);

CREATE INDEX retry_override_details_by_execution
  ON retry_override_details(workflow_run_id, failed_execution_id);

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
  simulation_id TEXT NOT NULL REFERENCES simulation_runs(simulation_id) ON DELETE CASCADE,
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
  candidate_id TEXT NOT NULL REFERENCES simulation_candidates(candidate_id) ON DELETE CASCADE,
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
  simulation_id TEXT NOT NULL REFERENCES simulation_runs(simulation_id) ON DELETE CASCADE,
  candidate_id TEXT NOT NULL REFERENCES simulation_candidates(candidate_id) ON DELETE CASCADE,
  outcome TEXT NOT NULL CHECK (outcome IN ('pending', 'approved', 'rejected')),
  requested_at TEXT NOT NULL,
  decided_by TEXT,
  decision_reason TEXT,
  decided_at TEXT,
  UNIQUE (simulation_id, candidate_id)
);

CREATE TABLE debate_sessions (
  debate_id TEXT PRIMARY KEY NOT NULL,
  simulation_id TEXT NOT NULL REFERENCES simulation_runs(simulation_id) ON DELETE CASCADE,
  candidate_id TEXT NOT NULL REFERENCES simulation_candidates(candidate_id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  transcript_json TEXT NOT NULL CHECK (json_valid(transcript_json)),
  verdict_json TEXT NOT NULL CHECK (json_valid(verdict_json)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE retry_override_approval_audit (
  approval_id TEXT PRIMARY KEY NOT NULL
    REFERENCES workflow_approvals(approval_id) ON DELETE CASCADE,
  retry_override_id TEXT NOT NULL UNIQUE
    REFERENCES retry_override_details(override_id) ON DELETE CASCADE,
  payload_version INTEGER NOT NULL CHECK (payload_version = 1),
  canonical_payload TEXT NOT NULL CHECK (json_valid(canonical_payload)),
  signature TEXT NOT NULL UNIQUE,
  key_fingerprint TEXT NOT NULL,
  nonce TEXT NOT NULL UNIQUE,
  verified_at TEXT NOT NULL,
  audit_metadata TEXT NOT NULL CHECK (json_valid(audit_metadata))
);

CREATE INDEX retry_override_approval_audit_by_actor
  ON retry_override_approval_audit(key_fingerprint, verified_at);
