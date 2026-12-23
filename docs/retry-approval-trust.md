# Cryptographic retry approval trust

DEVGUARD verifies retry-approval payloads with Ed25519 and accepts a signer only when its public key is present and active in `config/trusted-approvers.json`. The registry is explicitly provisioned; an uploaded key, valid signature, CLI argument, or identity string is not by itself trusted. The out-of-band project-owner process establishes the trust relationship. Cryptographic verification proves possession of the private key for the signed payload, not the signer's real-world identity.

## Trust and provisioning requirements

Before provisioning, an authorized project owner must independently confirm:

1. The person is authorized to approve DEVGUARD human retry overrides.
2. The public key belongs to that person and is an Ed25519 SubjectPublicKeyInfo PEM.
3. The displayed SPKI-SHA256 fingerprint matches a fingerprint independently calculated or checked through a separate trusted channel.
4. The authorization and fingerprint-check evidence have durable references suitable for audit.

The registry records owner-supplied references; it does not authenticate the owner, inspect external evidence, or prove that independent verification happened. Record references to real evidence only. Do not invent identities, authorities, authorization records, or evidence references.

The approver creates and retains the private key outside this repository and DEVGUARD. Never put private-key material in source files, `.env`, SQLite, CLI arguments, logs, or the registry. The CLI accepts public-key files for provisioning and never generates or automatically trusts a key.

## Independent fingerprint check

The canonical fingerprint is `ed25519-sha256:` followed by the lowercase hexadecimal SHA-256 digest of the DER-encoded SubjectPublicKeyInfo. First display the fingerprint from the candidate public key:

```text
npm run retry-approval -- candidate --public-key-file <public-key.pem>
```

Independently derive the digest using a second trusted implementation or process. For example, where OpenSSL is available:

```text
openssl pkey -pubin -in <public-key.pem> -outform DER | openssl dgst -sha256
```

Compare all 64 hexadecimal characters, then record the independent procedure and evidence reference. `sha256-spki-cross-check-over-independent-channel` is the supported method identifier; the reference must identify the actual check evidence.

## Registry contract

The strict registry document is version 2 and contains `approvers` plus ordered `auditEvents`. Each key record contains:

| Field | Meaning |
| --- | --- |
| `keyId` | Stable `ed25519-sha256:<hex>` fingerprint of the public SPKI |
| `publicKey` | Ed25519 public key PEM; private keys are rejected |
| `algorithm` | Exactly `Ed25519` |
| `status` | `active` or `revoked` |
| `provisioningAuthorizationReference` | Reference to the out-of-band authorization record |
| `authorizedBy` | Canonical reference for the owner/authority that authorized provisioning |
| `provisionedAt` | Provisioning timestamp |
| `fingerprintVerificationMethod` | Supported independent-check method identifier |
| `fingerprintVerificationReference` | Reference to the independent fingerprint evidence |
| `fingerprintVerifiedAt` | Time the fingerprint was checked |
| `scope` | Exactly one purpose-specific scope: `devguard:human-retry-approvals` or `devguard:qa-recovery-decisions` |
| `revokedAt`, `revocationReason` | Required for revoked keys; null for active keys |
| `validFrom`, `expiresAt` | Key validity interval |

Each key must have exactly one matching provision event and, if revoked, exactly one later matching revocation event. Duplicate key fingerprints, conflicting records, unknown event keys, malformed metadata, invalid timestamps, mismatched fingerprints, and inconsistent audit history fail closed. Registry updates use an exclusive sibling lock and write/fsync/rename a validated temporary file; an existing fingerprint is never overwritten or reprovisioned. This is structural audit consistency and atomic update protection, not a cryptographic append-only log: a person able to edit the registry can alter its contents and evidence references. Protect it with repository access controls, review, and backups.

## Candidate, provision, inspect, and revoke

Candidate validation only parses the public key and displays its calculated fingerprint. It does not change trust:

```text
npm run retry-approval -- candidate --public-key-file <public-key.pem>
```

After the out-of-band checks and authorization are complete, provision explicitly. Supply real metadata and the fingerprint obtained independently; both the calculated and independently verified fingerprints must match:

```text
npm run retry-approval -- provision --public-key-file <public-key.pem> --key-id ed25519-sha256:<calculated-fingerprint> --verified-fingerprint ed25519-sha256:<independently-checked-fingerprint> --authorization-reference <durable-authorization-record-reference> --authorized-by <canonical-project-owner-reference> --provisioned-at <ISO-8601-timestamp> --verification-reference <independent-check-evidence-reference> --verified-at <ISO-8601-timestamp> --verification-method sha256-spki-cross-check-over-independent-channel --scope <devguard:human-retry-approvals|devguard:qa-recovery-decisions> [--expires-at <ISO-8601-timestamp>]
```

Inspect a key and its provisioning/revocation history:

```text
npm run retry-approval -- inspect-key --key-id ed25519-sha256:<fingerprint>
```

Revoke an active key explicitly. Revocation applies immediately to subsequent approval verification and does not rewrite signed approvals or SQLite audit records already persisted:

```text
npm run retry-approval -- revoke --key-id ed25519-sha256:<fingerprint> --authorization-reference <revocation-record-reference> --authorized-by <canonical-project-owner-reference> --revoked-at <ISO-8601-timestamp> --reason <specific-revocation-reason>
```

Revocation is terminal for that fingerprint; the same key cannot be reprovisioned. If a replacement is needed, independently authorize and verify a different key. For a lost key, revoke it and provision a replacement only after the owner completes the same out-of-band checks. For a suspected compromise, revoke immediately, investigate existing signed approvals and execution history, and preserve the original audit evidence.

## Signed retry approval

Operations remain explicit and separate:

```text
npm run retry-approval -- prepare --output approval-payload.json
npm run retry-approval -- export --payload approval-payload.json
npm run retry-approval -- sign --payload approval-payload.json --private-key-file <private-key-path> --output signed-approval.json
npm run retry-approval -- verify --signed-approval signed-approval.json
npm run retry-approval -- import --database <schema-v6-database> --signed-approval signed-approval.json
```

The authorized approver must review the exact canonical payload before signing. It binds the approval request and override IDs to the retained Stage 4.11.4 workflow, failed Architecture execution, agent, original failure, configured maximum of one attempt, exactly one additional attempt, and the remediation reason. It also contains an issue time, expiry, decision, and unique nonce. Verification rejects non-canonical or modified payloads, invalid or unknown/revoked keys, future or expired approvals, and decisions other than explicit approval. The SQLite import validates the exact failed execution and persists the signed audit evidence transactionally; existing uniqueness constraints prevent duplicate request, nonce, signature, or override use.

The retained workflow database and the Stage 4.11.3.8 reference database are protected from imports by this CLI. No approval is automatic, and provisioning alone does not approve or consume a retry override.

The separate `devguard:qa-recovery-decisions` scope is reserved for the single-purpose Stage 4.11.7 QA recovery authorization described in [qa-recovery-authorization.md](./qa-recovery-authorization.md). A retry-scoped key is not eligible to authorize QA recovery, and a recovery-scoped key cannot authorize retry overrides. Provisioning one scope does not imply the other.

## Current state and limitations

The Stage 4.11.7.3 implementation review found an active key in the production registry with the `devguard:human-retry-approvals` scope, but no key with `devguard:qa-recovery-decisions`. The existing key is not eligible for QA recovery. Its recorded fingerprint evidence describes a self-check rather than an independent check, so it must not be treated as evidence of independent verification. Do not use it to authorize the stranded QA execution.

Before any real recovery decision can be imported, an authorized project owner must provision a recovery-scoped public key only after completing a genuine out-of-band identity, authorization, and independent fingerprint-verification process. No key is created or provisioned by the Stage 4.11.7.3 implementation. Self-reported registry metadata remains auditable evidence supplied by the owner; it does not independently authenticate that owner or prove an external verification process occurred.
