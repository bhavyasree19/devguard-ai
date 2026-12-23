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
