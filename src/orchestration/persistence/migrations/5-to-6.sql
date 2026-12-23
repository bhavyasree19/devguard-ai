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
