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
