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
