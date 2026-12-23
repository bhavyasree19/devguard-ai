# Stage 4.11.7.4.3 — Human Recovery Authorization Package

## Status

**BLOCKED — AWAITING AUTHORIZED HUMAN PROVISIONING INPUTS**

This package is for review by the project owner and a genuinely authorized recovery approver. It does not assert that either person has approved key provisioning. No identity, authorization reference, verification evidence, production key, or signed recovery decision is supplied here.

## Why a dedicated recovery authorization is needed

The retained workflow state records revision 12 and QA execution `8c6d4675-4968-4af2-91ae-c1b6b9020758`, attempt 1, as `running`. The backend outcome is unknown. A record that remains `running` does not prove that the backend is still active, that QA completed, or that QA failed.

Assuming completion could hide an unpersisted result. Assuming failure and retrying could duplicate backend or test activity. Marking the execution interrupted without evidence could falsify the execution history. A decision therefore requires review of genuine external QA/provider/process evidence, a decision-specific rationale, and an eligible signer.

The recovery verifier binds a decision to the known workflow, run, revision, QA execution, step, agent, source-evidence digest, expiry, and nonce. It rejects a decision if the observed retained evidence no longer matches. Preserve the original execution record and event history; do not edit the database, WAL, or SHM to make a decision fit.

## Why the existing retry key is ineligible

The existing active key is scoped to `devguard:human-retry-approvals`. The recovery verifier requires the distinct exact scope `devguard:qa-recovery-decisions`. Cross-purpose verification is rejected.

The existing registry's fingerprint evidence is a self-check, not independent verification. Do not reuse, broaden, relabel, or reprovision that key. The recovery key must be a newly generated, distinct Ed25519 key pair, with genuine human authorization and independent fingerprint verification recorded before provisioning.

## Permission requested

The proposed key's sole registry scope must be:

`devguard:qa-recovery-decisions`

Under the current verifier, signatures from this key will be trusted only for canonical recovery-decision payloads accepted for the specific stranded Stage 4.11.7 QA execution. The key must not receive `devguard:human-retry-approvals`.

The scope does **not** grant permission to:

- Approve Developer retry overrides.
- Authorize a different workflow, run, execution, agent, or step.
- Change workflow revision 12, edit execution history, or mutate the retained workflow database.
- Execute QA, call an agent, or invoke a downstream action.
- Bypass the decision-specific evidence, expiry, source-digest, one-time-use, or signature checks.

The trusted registry stores the public key only. Keep the private key under the approver's separate control; never send it to DEVGUARD or place it in this repository.

## Decisions that may later be signed

The recovery format accepts exactly these choices:

| Decision | Bound action | Required evidence / limit |
|---|---|---|
| `preserve_and_investigate` | Investigation only; no workflow mutation. | Preserve the running record while gathering evidence. |
| `mark_interrupted` | A later supported orchestrator transition for this QA execution only. | Evidence references, backend outcome `interrupted`, backend stop confirmed, and completion ruled out. It is not a generic status edit. |
| `authorize_qa_retry` | Permission metadata for one attempt-2 action through a future/guarded orchestration path. | External evidence reference, written duplicate-execution risk assessment, and explicit acceptance of that risk. It grants no other retry permission. |

The current QA policy is `maxAttempts: 1`; the generic retry path does not currently authorize QA attempt 2. Signing or importing `authorize_qa_retry` would not change that policy or itself create an execution. A later implementation would need a separate guarded path and explicit authorization.

## Authorization and identity inputs required from humans

Before provisioning, the project owner and authorized recovery approver must supply real, auditable values for the checklist. At minimum:

- The approver's verified authority/identity reference and the project owner's authorization reference.
- A durable reference to the approval that authorizes provisioning this distinct recovery-only key.
- The dedicated public key and its calculated fingerprint.
- Independent verification evidence reference, method, and timestamp from a person or trusted channel independent of key generation.
- Actual provisioning and verification timestamps, and an explicit key-expiry decision consistent with project policy.

The registry validates reference formats and records supplied metadata. It does not authenticate a person, establish authority, or prove that independent verification happened. Do not use self-attested, invented, or placeholder references as evidence. If any genuine input is unavailable, stop without provisioning.

## Independent fingerprint verification

The canonical fingerprint is `ed25519-sha256:` followed by the lowercase hexadecimal SHA-256 digest of the DER-encoded Ed25519 SubjectPublicKeyInfo (SPKI). The approver must provide the public key through an approved channel to an independent verifier. That verifier must independently derive the DER-SPKI SHA-256 fingerprint, compare all 64 hexadecimal digits, confirm the recovery-only scope and authorization reference, and record the actual method, evidence reference, and timestamp.

The independent verifier must not be the key-generation operator or rely solely on that operator's displayed result. Never send or display the private key. The checklist provides commands and recording requirements.

## Revocation and audit

An authorized owner can revoke an active key using the existing `retry-approval revoke` operation with a genuine revocation authorization reference, authority reference, timestamp, and reason. Revocation is terminal for that fingerprint: the same key cannot be provisioned again. Subsequent signature verification rejects it; old signed payloads and audit records are not erased. If replacement is required, revoke the compromised/lost key and independently authorize a different newly generated key.

The registry updater uses an exclusive sibling lock, validates the current document and audit history, refuses duplicate fingerprints, appends a provision event, writes and fsyncs a unique temporary file, then renames it into place. A failed or conflicting update must stop for review; do not hand-edit the registry or remove a lock file to force an update.

## Execution and preservation boundary

Key provisioning only adds a trusted public key. It does not approve or sign a recovery decision. A future approver must review the exact canonical bytes and sign externally. The recovery CLI does not accept a private key and importing a verified decision persists it only in a separate recovery database; it does not execute QA.

Keep the original workflow database and its WAL/SHM unchanged. No production recovery request or decision was created, signed, imported, consumed, or executed as part of this readiness stage. Automated tests use only ephemeral test keys and signed test data in isolated temporary fixtures.

## Operator material

Use the [recovery-key provisioning checklist](./recovery-key-provisioning-checklist.md) for key generation, exact schema fields, the read-only preflight, the provisioning command template, and stop conditions. The commands are instructions for an authorized human after receiving genuine inputs; they were not run in this stage.
