# Stage 4.11.7 QA recovery authorization

## Purpose and safety boundary

This authorization format applies only to the stranded Stage 4.11.7 QA attempt. It cannot authorize Developer retries or another workflow, execution, agent, or step. Preparing, verifying, importing, inspecting, or consuming an authorization does not itself execute a recovery action. In particular, `authorize_qa_retry` records permission only; it does not call QA or create an execution.

The retained workflow database is opened read-only by the CLI. Verified signed decisions are persisted only to an explicitly selected, separate recovery database. The importer refuses the retained database and its SQLite sidecars as the recovery destination.

The signed payload is bound to:

- Workflow ID `devguard-engineering-workflow` and run ID `engineering-acceptance-4-11-7-20261223053558-857a54f0`.
- Workflow revision 12.
- QA execution `8c6d4675-4968-4af2-91ae-c1b6b9020758`, step `qa-validation`, agent `qa-test-intelligence`.
- Original execution status `running` and attempt 1.
- A SHA-256 digest of the workflow definition/state, QA execution record, and ordered lifecycle-event history observed in the retained SQLite database.
- The evidence assessment, selected decision, decision reason, exact action scope, expiry, nonce, and approver identity reference.

Before creating a request, the implementation rereads and validates the schema-v6 database, workflow, step history, execution row, and event tail. It fails closed if the workflow revision, status, execution, or event history no longer matches the known stranded state.

## Decisions and fixed scopes

The payload supports exactly:

| Decision | Signed scope | Additional evidence required |
|---|---|---|
| `preserve_and_investigate` | `investigation_only_no_workflow_mutation` | No recovery transition. Preserve the running record and investigate. |
| `mark_interrupted` | `qa_execution_only_record_confirmed_interruption_via_supported_transition` | Evidence references, backend outcome `interrupted`, backend stopped confirmed, and completion ruled out. It permits only a later supported orchestrator transition; it is not a generic status edit. |
| `authorize_qa_retry` | `qa_execution_only_permission_for_one_attempt_2_via_orchestration` | Evidence reference, written duplicate-execution risk assessment, and explicit signed acceptance of that risk. It grants no other retry permission. |

Unknown decisions, wildcard/global identifiers, arbitrary action scopes, mismatched workflow/execution/agent/step IDs, and altered source evidence are rejected. The decision reason and evidence fields are part of the signed canonical payload. Expired and future-issued decisions are rejected.

The current QA policy is `maxAttempts: 1`; the existing generic retry path does not authorize QA attempt 2. A signed `authorize_qa_retry` record in this stage is permission metadata only. A later stage would need to explicitly implement a guarded path that honors this decision without increasing limits or permitting unrelated retries.

## Signature, signer identity, and trust

The implementation reuses the existing Ed25519 SPKI fingerprint and trusted-approver registry machinery, with a separate required key scope: `devguard:qa-recovery-decisions`. The signature is verified over the exact canonical UTF-8 JSON bytes. Canonical serialization is checked before verification. Import and later authorization consumption re-check:

- Active, non-expired Ed25519 key status and the recovery-specific registry scope.
- Signature validity and fingerprint-to-public-key consistency.
- The signed `approverIdentityReference` against the `authorizedBy` reference on the registry record for that fingerprint.
- Exact target and source-evidence digest, expiry, and nonce.

The payload's `actionScope` limits the selected recovery decision; it is distinct from the signer's registry scope. Preparation and export do not accept a signer-scope override, and verification/import always require the registry key scope `devguard:qa-recovery-decisions`. The unsupported `devguard:qa-recovery-approvals` value is not accepted.

The identity-reference string in a request is not authentication. The verified signer is derived from the registry key fingerprint; the claimed identity reference must match that key's registered authority reference. The registry still relies on an out-of-band human process to establish the real-world identity and provisioning authority. Its metadata is not independent authentication.

**Current fail-closed prerequisite:** the production registry currently has an active retry-approval-scoped key, but no recovery-scoped key. Its fingerprint evidence reference describes a self-check rather than an independent check. That key is not eligible for this decision format. The production registry was not changed, no key was provisioned, and production verification cannot succeed until a project owner completes and records appropriate independent authorization and provisions a distinct recovery-scoped public key. Test keys are generated only inside isolated tests.

No private key is accepted by this CLI. Signing must be performed by an independently controlled external signing process. The signed envelope has this shape:

```json
{
  "canonicalPayload": "<exact UTF-8 canonical payload>",
  "keyFingerprint": "ed25519-sha256:<64 lowercase hex characters>",
  "signature": "<base64 Ed25519 signature>"
}
```

## Isolated persistence and replay protection

The recovery database has its own schema version and contains only recovery authorizations and append-only authorization audit events. It is not a migration or extension of the retained workflow database. The signed payload, signature, key fingerprint, signer reference, verification metadata, nonce, target evidence digest, and timestamps are persisted together.

SQLite `BEGIN IMMEDIATE` transactions cover signature verification, uniqueness checks, authorization insertion, and the initial audit event. Unique constraints reject a repeated authorization ID, signature, nonce, or a conflicting second decision for the same workflow/execution. A conditional update and second audit event permit an authorization to be consumed once; consumption rechecks the signature, registry status/scope, expiry, and current retained-evidence digest. Database triggers prevent rewriting or deleting signed authorization data and audit events.

Consumption only reserves/uses the authorization record. It does not update the workflow database or invoke an agent. The later action executor must revalidate the workflow revision immediately before an action; this isolated database cannot provide a cross-database atomic commit with the retained workflow.

## CLI

Run from the repository root with `npx tsx scripts/recovery-authorization.ts`. Preparing a request is explicit and writes the canonical unsigned payload exclusively (it refuses to overwrite an existing output file):

```text
npx tsx scripts/recovery-authorization.ts prepare --retained-database artifacts/stage-4.11.7/engineering-acceptance.sqlite --decision preserve_and_investigate --reason "<human-readable reason>" --approver-identity-reference "<registry authority reference>" --expires-at "<ISO-8601 timestamp>" --output artifacts/stage-4.11.7.3/recovery-request.json
npx tsx scripts/recovery-authorization.ts export --payload artifacts/stage-4.11.7.3/recovery-request.json
```

`mark_interrupted` and `authorize_qa_retry` require an evidence JSON file satisfying their decision-specific conditions. A human must review the exact canonical bytes and sign externally. Verify or import the signed decision explicitly:

```text
npx tsx scripts/recovery-authorization.ts verify --retained-database artifacts/stage-4.11.7/engineering-acceptance.sqlite --signed-decision <signed-decision.json>
npx tsx scripts/recovery-authorization.ts import --retained-database artifacts/stage-4.11.7/engineering-acceptance.sqlite --recovery-database artifacts/stage-4.11.7.3/recovery-authorizations.sqlite --signed-decision <signed-decision.json>
npx tsx scripts/recovery-authorization.ts inspect --recovery-database artifacts/stage-4.11.7.3/recovery-authorizations.sqlite --authorization-id <authorization-uuid>
```

`import` verifies and persists only; its output explicitly reports `recoveryActionExecuted: false`. Because no recovery-scoped production key is currently provisioned, a signed decision from the existing retry-scoped key will be rejected.

## Remaining risks and human action

- Registry ownership and real-world identity still depend on external authorization and independently reviewed key provisioning. Fingerprint/signature validation proves key possession, not the human's identity.
- The exact evidence digest prevents using a request after source records change, but a future executor must recheck the revision and digest at action time.
- A human who selects retry must explicitly accept the possibility that the backend or tests already ran. A future executor must separately enforce one-time consumption, the current retry limit policy, and the exact QA-only scope.
- No request or decision is created by default. The project owner must first review external QA/provider/test evidence, select one specific decision, provide any required evidence references, provision an eligible recovery-scope key out of band, and sign the canonical request. No action follows without separate implementation and explicit human authorization.
