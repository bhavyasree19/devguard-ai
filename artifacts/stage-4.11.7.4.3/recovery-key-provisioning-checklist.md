# Stage 4.11.7.4.3 — Recovery-Key Provisioning Checklist

## Status and stop conditions

**BLOCKED — AWAITING AUTHORIZED HUMAN PROVISIONING INPUTS**

This is a human-operated procedure for a future, explicitly authorized provisioning event. It was not executed in this stage. No production key or signed recovery decision was created, and no production registry was written.

Stop without provisioning if any item is missing, self-attested where independent evidence is required, inconsistent, expired, or not approved by the authorized owner. Do not work around a failed check by editing the registry.

## Supported scope and exact provisioning contract

Use only `devguard:qa-recovery-decisions`. The recovery verifier requires that exact registry scope. Do not use the unsupported `devguard:qa-recovery-approvals` value, the retry scope, a list of scopes, or an added scope field.

`TrustedApproverProvisioningInputSchema` in `src/orchestration/retry-approval-signatures.ts` is strict and requires:

| Schema field | Required input / validation |
|---|---|
| `publicKey` | Ed25519 SPKI public-key PEM. Private-key material is rejected. |
| `keyId` | Calculated fingerprint: `ed25519-sha256:` plus 64 lowercase SHA-256 hex characters. |
| `verifiedFingerprint` | Independently calculated fingerprint; must exactly equal `keyId` and the public key's calculated fingerprint. |
| `algorithm` | Exactly `Ed25519`; the CLI supplies this fixed value. |
| `authorizedBy` | Real canonical authority reference supplied by the owner; nonempty, no whitespace, at most 512 characters. |
| `provisioningAuthorizationReference` | Durable reference to genuine authorization for this key; nonempty, no whitespace, at most 512 characters. |
| `scope` | Exactly `devguard:qa-recovery-decisions`. |
| `provisionedAt` | Actual offset-aware ISO timestamp; must not be in the future or precede the registry audit tail. |
| `fingerprintVerificationMethod` | Exactly `sha256-spki-cross-check-over-independent-channel`. |
| `fingerprintVerificationReference` | Durable reference to the independent check evidence; nonempty, no whitespace, at most 512 characters. |
| `fingerprintVerifiedAt` | Actual offset-aware ISO timestamp; must not be in the future or later than `provisionedAt`. |
| `expiresAt` | Optional/nullable in the schema. Decide explicitly under project policy; if supplied, it must be a future timestamp after `validFrom`. The CLI defaults to no expiry if omitted. |

Do not fill these fields with examples, guessed identities, self-issued approval evidence, or placeholders. The references must point to evidence that actually exists. A value that passes schema validation is not proof of human authority or independent verification.

## 1. Obtain real human authorization

- [ ] Project owner has approved provisioning a **new, distinct** recovery-only Ed25519 key.
- [ ] A real, authorized approver is identified through the project's out-of-band authority process.
- [ ] Durable authorization and authority references are available.
- [ ] Key expiry policy is explicitly decided.
- [ ] Decision is recorded outside this repository; no identity or approval is inferred from this checklist.

If these inputs are unavailable, retain the blocked status and stop.

## 2. Generate a dedicated key pair securely

The following Windows PowerShell instructions use Node.js `node:crypto`, the same Ed25519/SPKI/PKCS8 formats consumed by DEVGUARD. They write keys only to a new directory under the operator's profile, outside the repository and artifact folders. The private key is never printed. Run only on the authorized operator's secured workstation after authorization, and only if the profile is on an organization-approved encrypted volume; otherwise use an approved encrypted key store and its supported generation procedure.

```powershell
$KeyDir = Join-Path $env:USERPROFILE 'devguard-qa-recovery-key-4.11.7'
if (Test-Path -LiteralPath $KeyDir) {
    throw 'Key directory already exists; stop and inspect it securely before proceeding.'
}
New-Item -ItemType Directory -Path $KeyDir -ErrorAction Stop | Out-Null
$CurrentUser = "$($env:USERDOMAIN)\$($env:USERNAME)"
icacls.exe $KeyDir /inheritance:r /grant:r "${CurrentUser}:(OI)(CI)F"
if ($LASTEXITCODE -ne 0) { throw 'Could not restrict the key directory ACL.' }

$env:DEVGUARD_KEY_DIR = $KeyDir
node -e "const fs=require('node:fs');const path=require('node:path');const {generateKeyPairSync}=require('node:crypto');const dir=process.env.DEVGUARD_KEY_DIR;const keys=generateKeyPairSync('ed25519',{privateKeyEncoding:{type:'pkcs8',format:'pem'},publicKeyEncoding:{type:'spki',format:'pem'}});fs.writeFileSync(path.join(dir,'recovery-private.pem'),keys.privateKey,{encoding:'utf8',flag:'wx',mode:0o600});fs.writeFileSync(path.join(dir,'recovery-public.pem'),keys.publicKey,{encoding:'utf8',flag:'wx'});"
if ($LASTEXITCODE -ne 0) { throw 'Key generation failed; stop and handle any partial output securely.' }
Remove-Item Env:DEVGUARD_KEY_DIR

$PrivateKeyPath = Join-Path $KeyDir 'recovery-private.pem'
$PublicKeyPath = Join-Path $KeyDir 'recovery-public.pem'
icacls.exe $PrivateKeyPath /inheritance:r /grant:r "${CurrentUser}:F"
if ($LASTEXITCODE -ne 0) { throw 'Could not restrict the private-key ACL.' }
icacls.exe $KeyDir
icacls.exe $PrivateKeyPath
```

Confirm the ACL output grants access only to the authorized operator (plus any explicitly approved enterprise security principals). If the output is broader or unclear, stop and have the workstation administrator correct the storage before using the key. Keep the private key in approved encrypted storage, never commit it, and never put it in a repository, artifact directory, SQLite database, command argument, log, or chat. Do not display or send its contents.

Share only the public key with the independent verifier through an approved channel. Do not reuse the existing retry key or export a private key from another store.

## 3. Calculate and independently verify the fingerprint

From the repository root, DEVGUARD's read-only candidate operation validates the public-key encoding and prints its calculated fingerprint:

```powershell
npm.cmd run retry-approval -- candidate --public-key-file "$PublicKeyPath"
```

The required convention is the lowercase SHA-256 digest of DER-encoded SubjectPublicKeyInfo, prefixed with `ed25519-sha256:`. Record the candidate output; it is not independent verification.

An independent verifier must obtain the **public** key independently and calculate the fingerprint using a separate trusted implementation/channel. For example, on a separate approved workstation with OpenSSL installed, convert the public key to DER and hash those bytes:

```powershell
$DerPath = Join-Path $env:TEMP ('recovery-spki-' + [guid]::NewGuid().ToString('N') + '.der')
try {
    openssl pkey -pubin -in $PublicKeyPath -outform DER -out $DerPath
    if ($LASTEXITCODE -ne 0) { throw 'Could not encode the supplied SPKI public key.' }
    openssl dgst -sha256 $DerPath
    if ($LASTEXITCODE -ne 0) { throw 'Could not calculate the independent SPKI fingerprint.' }
}
finally {
    if (Test-Path -LiteralPath $DerPath) {
        Remove-Item -LiteralPath $DerPath -ErrorAction Stop
    }
}
```

Prefix the resulting 64 lowercase hex characters with `ed25519-sha256:`. Compare the entire result with the candidate CLI fingerprint. If they differ, stop; do not provision. The DER file contains only public-key data. OpenSSL was not available in the environment used to prepare this checklist, so no independent fingerprint verification has been performed here.

The independent verifier must also confirm the approved signer identity/authority reference, the durable provisioning authorization reference, the exact recovery-only scope, and that the private key was never shared. Record the actual verification method, evidence reference, and timestamp. The verifier must be independent of key generation; do not self-certify.

## 4. Prepare actual provisioning metadata

Create a temporary, access-controlled JSON input outside the repository containing the exact schema fields above. Include the public-key PEM and real human references only. Do not include private-key material. The CLI flags map to the schema as follows:

| CLI flag | Schema field |
|---|---|
| `--public-key-file` | `publicKey` |
| `--key-id` | `keyId` |
| `--verified-fingerprint` | `verifiedFingerprint` |
| `--authorization-reference` | `provisioningAuthorizationReference` |
| `--authorized-by` | `authorizedBy` |
| `--provisioned-at` | `provisionedAt` |
| `--verification-reference` | `fingerprintVerificationReference` |
| `--verified-at` | `fingerprintVerifiedAt` |
| `--verification-method` | `fingerprintVerificationMethod` |
| `--scope` | `scope` |
| `--expires-at` | `expiresAt` (optional) |

`algorithm` is fixed to `Ed25519` by the CLI. Keep the actual input file outside the repository and do not commit it; it contains the public key and sensitive audit references.

## 5. Read-only preflight — do not provision

The preflight below uses the existing pure provisioning validator and registry reader. It checks the public-key file matches the input record; encoding, exact scope, timestamps, references, and fingerprint consistency; duplicate fingerprints; existing recovery entries; the current retry-key baseline; and registry stability. It does not call `provisionTrustedApproverKey` and does not write the registry.

First build the local API and set `$Repo`, `$KeyDir`, `$PublicKeyPath`, and `$InputPath` to the real paths supplied by the operator. Building writes compiled files under `dist`, not to the trust registry:

```powershell
$Repo = (Get-Location).Path
if (-not (Test-Path -LiteralPath (Join-Path $Repo 'package.json'))) {
    throw 'Run this preflight from the DEVGUARD AI repository root.'
}
if (-not (Test-Path -LiteralPath (Join-Path $Repo 'src\orchestration\retry-approval-signatures.ts'))) {
    throw 'The current directory is not the expected DEVGUARD AI repository.'
}
$KeyDir = Join-Path $env:USERPROFILE 'devguard-qa-recovery-key-4.11.7'
Set-Location $Repo
npm.cmd run build
if ($LASTEXITCODE -ne 0) { throw 'Build failed; stop before preflight.' }

$PublicKeyPath = Join-Path $KeyDir 'recovery-public.pem'
$InputPath = Join-Path $KeyDir 'recovery-provisioning-input.json'
$RegistryPath = Join-Path $Repo 'config\trusted-approvers.json'
$ExpectedRegistryHash = '60369924079E01D67CCD6307C67125B670D1C1D66C5DA87DC4E04A3BBDFA6077'
$RegistryHashBefore = (Get-FileHash -Algorithm SHA256 -LiteralPath $RegistryPath).Hash
if ($RegistryHashBefore -ne $ExpectedRegistryHash) {
    throw 'Trust registry differs from the Stage 4.11.7.4.2 baseline; stop for human review.'
}

node -e "const fs=require('node:fs');const api=require('./dist/orchestration/retry-approval-signatures.js');const input=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));const registry=api.readTrustedApproverRegistryDocument(process.argv[2]);if(input.publicKey.trim()!==fs.readFileSync(process.argv[3],'utf8').trim())throw new Error('Input public key differs from the selected public-key file');const key=api.validateTrustedApproverProvisioning(input);if(key.scope!==api.RECOVERY_DECISION_APPROVER_SCOPE)throw new Error('Provisioning scope is not the fixed recovery scope');if(registry.approvers.some(entry=>entry.keyId===key.keyId))throw new Error('Fingerprint is already present in the registry');if(registry.approvers.some(entry=>entry.scope===api.RECOVERY_DECISION_APPROVER_SCOPE))throw new Error('A recovery-scoped registry entry already exists; stop for review');if(registry.approvers.filter(entry=>entry.status==='active'&&entry.scope==='devguard:human-retry-approvals').length!==1)throw new Error('The expected active retry key state differs; stop for review');const tail=registry.auditEvents[registry.auditEvents.length-1];if(tail&&Date.parse(key.provisionedAt)<Date.parse(tail.occurredAt))throw new Error('Provisioning time precedes the registry audit tail');console.log(JSON.stringify({preflight:'passed',keyId:key.keyId,scope:key.scope,duplicate:false,registryVersion:registry.registryVersion}));" "$InputPath" "$RegistryPath" "$PublicKeyPath"
if ($LASTEXITCODE -ne 0) { throw 'Read-only preflight failed; do not provision.' }

$RegistryHashAfter = (Get-FileHash -Algorithm SHA256 -LiteralPath $RegistryPath).Hash
if ($RegistryHashAfter -ne $RegistryHashBefore) {
    throw 'Registry changed during preflight; stop and investigate.'
}
```

The expected hash is the trust-registry hash recorded by Stage 4.11.7.4.2. If the registry has legitimately changed since that stage, do not update this expected value yourself; stop and obtain a fresh owner/security review. The byte-for-byte baseline check also confirms that the existing retry-only key has not changed since that review. The validator rejects malformed or unsupported fields; the registry reader validates all current records and audit events; duplicate fingerprints are refused even if the existing key is revoked.

Preflight success is not authorization and does not prove that the human evidence is genuine. The authorized owner and independent verifier must review the real references and outputs before any later provisioning step.

## 6. Provisioning command — future authorized operation only

The following existing CLI command writes `config/trusted-approvers.json`. **Do not run it during this readiness stage.** It may be run only after human authorization, independent fingerprint verification, successful read-only preflight, and a final change approval. Populate variables from actual human-supplied evidence; never use example or invented values.

```powershell
$ProvisionArgs = @(
    'run', 'retry-approval', '--', 'provision',
    '--public-key-file', $PublicKeyPath,
    '--key-id', $Fingerprint,
    '--verified-fingerprint', $IndependentlyVerifiedFingerprint,
    '--authorization-reference', $ProvisioningAuthorizationReference,
    '--authorized-by', $AuthorizedByReference,
    '--provisioned-at', $ProvisionedAt,
    '--verification-reference', $IndependentVerificationReference,
    '--verified-at', $FingerprintVerifiedAt,
    '--verification-method', 'sha256-spki-cross-check-over-independent-channel',
    '--scope', 'devguard:qa-recovery-decisions'
)
if ($ExpiresAt) { $ProvisionArgs += @('--expires-at', $ExpiresAt) }
npm.cmd @ProvisionArgs
```

Before using this template, set every variable from actual human-approved inputs. Set `$ExpiresAt` only if a real expiry was explicitly approved; leaving it unset creates a key without an expiry. Provisioning uses the existing exclusive registry lock, re-reads current state under the lock, refuses duplicate fingerprints, appends the audit event, validates the result, and performs a write/fsync/rename update. If it reports a lock, conflict, or error, stop; do not hand-edit the registry or retry with altered evidence.

## 7. Revocation procedure

If the key is lost, exposed, or no longer authorized, an authorized owner must revoke it using a real revocation record and reason. Revocation applies immediately to subsequent verifications; it does not erase existing signatures or history and is terminal for that fingerprint.

```powershell
npm.cmd run retry-approval -- revoke `
    --key-id "$Fingerprint" `
    --authorization-reference "$RevocationAuthorizationReference" `
    --authorized-by "$AuthorizedByReference" `
    --revoked-at "$RevokedAt" `
    --reason "$SpecificRevocationReason"
```

Do not reprovision the same fingerprint. A replacement requires a newly generated key and the same independent authorization and fingerprint-verification process.

## 8. Final human checklist

- [ ] Genuine project-owner authorization and authorized approver identity are documented.
- [ ] Dedicated key was generated outside the repository/artifact directories and private-key ACLs were reviewed.
- [ ] Private key has not been shared, logged, committed, or entered into DEVGUARD.
- [ ] Public-key file is valid Ed25519 SPKI PEM and its DEVGUARD candidate fingerprint was recorded.
- [ ] Independent verifier used a separate trusted channel/implementation, compared the full fingerprint, confirmed scope and authorization, and recorded real evidence and time.
- [ ] Provisioning input contains only real values and passes the read-only preflight.
- [ ] Registry matches the pre-provision baseline and the retry-scoped key remains unchanged.
- [ ] A separate explicit human change approval exists before the provision command is run.
- [ ] Original workflow database, WAL/SHM, revision 12, and QA attempt 1 remain untouched.
- [ ] No production recovery decision has been created or signed as part of key provisioning.

Until every required item is satisfied by actual evidence, retain: **BLOCKED — AWAITING AUTHORIZED HUMAN PROVISIONING INPUTS**.

## Validation performed for this readiness package

- TypeScript build: passed.
- Focused provisioning and recovery authorization tests: 2 files passed; 30 tests passed.
- Full suite: 74 files passed; 934 passed, 3 skipped.
- Coverage suite: 74 files passed; 934 passed, 3 skipped; 88.14% statements, 78.99% branches, 93.93% functions, 89.81% lines.
- Targeted ESLint on the relevant authorization implementation, CLI, and test files: passed. No implementation or test source was changed in this stage.
- The PowerShell command blocks parsed successfully; both embedded Node.js snippets passed syntax checks. The read-only preflight itself was not run because no authorized public key or human provisioning metadata was supplied.
- The production trust registry hash and retained workflow database/WAL/SHM hashes match the Stage 4.11.7.4.2 baseline. The registry still has one active retry-scoped key and no recovery-scoped key.
- OpenSSL was unavailable in the preparation environment. No independent fingerprint verification or production key generation, provisioning, signing, or recovery action was performed. Test suites use only ephemeral generated keys and signed test data in isolated temporary fixtures. SonarQube was not run.
