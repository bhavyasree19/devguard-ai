# Stage 4.14.2 — Build and Regression Stabilization

## Outcome

The TypeScript build and full regression suite now pass. The compiled SQLite compatibility test passes against schema version 7, and the Stage 4.14.1 fixture lifecycle still stops and resumes without replaying completed work. No live model or six-hour run was started.

## Initial working-tree state and preservation

Before changes, `git status --short --untracked-files=all` showed 11 modified tracked files and pre-existing untracked Stage 4.11/4.12 evidence, reports, and Stage 4.14.1 profile files. The existing diffs and untracked paths were inspected and preserved. No reset, clean, stash, commit, or push was performed. No retained Stage 4.11.7 database, WAL, or SHM was opened or modified.

## TypeScript root causes and fixes

`src/orchestration/stage-4-12.ts` contained strict-mode errors:

- Node's SQLite `all()` returns generic `Record<string, SQLOutputValue>` rows, not the application row interfaces. Replaced direct casts with explicit field decoders that validate text, nullable text, safe integers, eligibility, and selection-status values.
- Ranking attempted to sort a readonly candidate array; it now sorts a copied array.
- Nullable validation JSON was passed directly to `JSON.parse`; `null` is now handled explicitly.
- A file-read catch block referenced an unbound `error`; it now binds and reports the caught error.
- Candidate construction supplied an unsupported `simulationId` property even though `saveCandidate` receives that ID separately.
- The selection result union has no `SIMULATION_FAILED` member; removed the impossible comparison and retained the existing completed-selection status while generation errors remain persisted in the simulation result.
- Debate transcript inference produced an incompatible union when the manager verdict was appended; the transcript now has an explicit entry type.

No compiler errors were suppressed, and no broad `any` casts were added.

## SQLite compiled-schema root cause and fix

- The source schema and store use schema version 7 and migration `6-to-7.sql`. The compiled-schema test still asserted version 6.
- The `tsc && copy-sqlite-schema.js` build stopped at TypeScript errors, leaving compiled JavaScript/schema output mismatched. The compiled store then rejected the newer Stage 4.12 application tables as unexpected.
- The schema-copy script copied migrations only through `5-to-6.sql`, so an isolated compiled deployment would also lack the v6-to-v7 migration.

Updated the test to expect version 7, assert that the compiled v6-to-v7 migration is present, and exercise a v6 database through the isolated compiled store. Updated the copy script to include `6-to-7.sql`. After a successful build, the source and compiled schema are aligned. Historical migration files were not changed.

## Stage 4.14.1 fixture lifecycle regression

The fixture CLI was exercised with run ID `stage-4-14-1-20261223110303281-67ecc0f4`:

- `start`: started explicitly in `fixture` mode with the default six-hour duration; all 11 workflow steps completed.
- `stop`: exited gracefully before the configured duration elapsed.
- `resume`: reused the same run and database and reported `executionsThisSession: 0`.
- `status`: reported all 11 steps complete, 11 total executions, checkpoint version 13 at revision 24, 32 events, SQLite integrity `ok`, and zero foreign-key violations. The duration was not satisfied.

This is fixture-mode recovery evidence only; it is not live AI execution or proof of six elapsed hours. The profile tests also cover checkpoint/resume without replay and event hash-chain tampering. Existing recovery tests cover blocking ambiguous in-flight executions.

## Verification

| Check | Result |
|---|---:|
| Focused Stage 4.12 candidate and API tests | 13 passed |
| SQLite migration and compiled-schema tests | 52 passed |
| Six-hour profile tests | 3 passed |
| Full Vitest suite | 77 files passed; 956 passed, 0 failed, 3 skipped |
| TypeScript build (`npm.cmd run build`) | Passed |
| Targeted ESLint on repaired modules and tests | Passed |
| `git diff --check` | Passed |

Compared with the baseline of 955 passed, 1 failed, 3 skipped, the formerly failing compiled SQLite compatibility test now passes.

## Files changed for this stabilization

- `src/orchestration/stage-4-12.ts`
- `src/orchestration/persistence/sqlite-store.ts`
- `scripts/copy-sqlite-schema.js`
- `tests/integration/orchestration/sqlite-store.test.ts`
- `artifacts/stage-4.14/stage-4.14.2-build-and-regression-stabilization-report.md`

Other pre-existing tracked and untracked changes remain untouched.

## Remaining limitations

- The six-hour profile was tested only with its explicitly selected fixture backend and was stopped early.
- No live Ollama/Qwen run or candidate generation was performed.
- Coverage and performance measurements were not part of this stabilization task.
