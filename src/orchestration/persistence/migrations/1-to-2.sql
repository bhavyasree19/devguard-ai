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
  FOREIGN KEY (workflow_run_id, parent_execution_id)
    REFERENCES agent_executions(workflow_run_id, execution_id)
);

CREATE INDEX agent_executions_by_workflow
  ON agent_executions(workflow_run_id, created_at, execution_id);

CREATE INDEX agent_executions_by_agent
  ON agent_executions(agent_id, created_at, execution_id);

CREATE INDEX agent_executions_recoverable
  ON agent_executions(status, updated_at, execution_id);
