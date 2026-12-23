# Dev Session State

## Canonical v3 State

`session.json` is the lifecycle source of truth. Markdown files are compatibility inputs and optional human projections; they never advance a v3 session.

Provider-neutral record mechanics live in `scripts/lib/workflow-runtime/`; this Dev adapter owns phase routing, risk, gate-to-evidence mapping, commit reachability, delivery policy, and completion. Recertification is accepted only when its phase-local records preserve every evidence kind required by the routed final gates.

Create and update v3 sessions only through `${PM_PLUGIN_ROOT}/scripts/dev-session.js`:

```text
dev-session init --slug <slug> --source-dir <path> [--task <path-or-id>]
dev-session status --session <path> [--json]
dev-session next --session <path> [--json]
dev-session prompt --session <path> --output <path>
dev-session route --session <path> --facts <json-path> [--json]
dev-session record --session <path> --result <path>
dev-session rebind-rfc --session <path> --rfc-sidecar <json-path> --expected-sidecar-sha256 <sha256:hex> --reason <text>
dev-session rebind-scope --session <path> --expected-session-sha256 <sha256:hex> --expected-sidecar-sha256 <sha256:hex> --proposal <revised-proposal.json> --commit <HEAD>
dev-session require-qa --session <path> --expected-session-sha256 <sha256:hex> --commit <HEAD> --reason <text>
dev-session restart-qa --session <path> --commit <HEAD> --reason <text>
dev-session recertify --session <path> --phases <csv> --commit <sha> --evidence <json-path>
dev-session anchor-qa-history --session <path> --commit <sha> --evidence <json-path>
dev-session record-qa-nonpassing --session <path> --status <failed|blocked> --commit <sha> --evidence <json-path>
dev-session unblock --session <path> --reason <resolution>
dev-session authorize --session <path> --grant <csv> --reason <consent>
dev-session advance-decision --session <path> --expected-version <n> --reason <direction>
dev-session workspace --session <path> --worktree <path>
dev-session candidate --session <path> --state <state> --reason <text> [--external-effect-started-at <time>]
dev-session candidate-effect --session <path> --at <time>
dev-session validate --session <path>
dev-session migrate --legacy <path> [--output <path>]
dev-session project --session <path> [--output <path>]
```

The canonical path is:

```text
{source_dir}/.pm/dev-sessions/{slug}/session.json
```

Prompts, results, logs, and evidence for that run live beside `session.json`. The runner writes JSON artifacts by temporary-file-plus-rename and enforces file mode `0600`.

The machine-readable schema is [`dev-session.schema.json`](./dev-session.schema.json). Runtime validation is dependency-free and lives in `scripts/lib/dev-session-schema.js`.

### Transition ownership

The runner is the only lifecycle writer. `next` and `prompt` are read-only. `record` advances state only after the result envelope passes all checks:

- `run_id`, phase, and attempt exactly match the session.
- A passed phase supplies the evidence kinds and commit required by `next`.
- A supplied commit is reachable from the recorded branch and equals its current head. Older evidence is stale.
- A blocked result contains a stable blocker code and reason.
- The same failed phase receives at most three validated attempts before the session blocks.
- Completion requires every routed phase and final required gate to have current evidence.
- After later review/fix commits, `recertify` preserves the original evidence commit and writes paired `verified_commit` / `verified_at` fields for phases whose evidence was actually rechecked. When the verified commit matches HEAD, gates use those fresh verification records, including a refresh at the original commit; missing or failing replacement evidence cannot fall back to the original success. Completion accepts either the original or verified commit when it equals current HEAD. QA stores both `qa_run_count` and one immutable `{run, commit, verdict, report_sha256}` anchor per accepted run. A structurally valid failing or blocked post-QA candidate is recorded first with `record-qa-nonpassing`; that command advances the count and immutable ledger, but never the verification fields or gate state, so the next fixed candidate remains exactly one run ahead.

A policy-approved `gate --status skipped` for the active Design Critique or QA
phase advances that phase and appends a skip transition. It retains the skipped
row in `gates.json`; it does not create passing phase evidence or a QA run. The
writer validates the skip against current source before advancing. Repeating the
command after an interrupted write is safe; gates recorded for another phase do
not advance the active phase. Completion rechecks retained skips against the
current commit and skip policy. Source changes require fresh skip validation.

Every accepted result appends a history record with the prior phase, next phase, reason, SHA-256 result hash, timestamp, and runner version. Results never grant authority or modify routing.

When explicit user direction supersedes an unfinished review lineage, `advance-decision` performs a compare-and-swap on `routing.decision_version` and appends the reason and timestamp to `routing.decision_log`. This is the only supported way to open a new review lineage for the same Dev run; changing a review run ID alone never resets the three-round budget.

### Intake routing

Fresh sessions start with a conservative compatibility sequence:

```text
intake -> workspace -> readiness -> implementation -> design-critique -> qa -> review -> ship -> retro
```

During intake, `dev-session route` replaces that sequence with the executable decision from observed kind, size, risk, UI impact, and non-behavioral exceptions. A cold process recovers the current action solely by running `dev-session next --session ... --json`.

For a direct approved XS/S proposal route, `task.design_context` is the exact closed context from the canonical proposal execution contract. The runner derives it rather than trusting caller prose, carries it into any supplied work-unit contract, recomputes a single-file or complete multi-file prototype identity from the proposal repository, and rechecks both persisted copies on every `next`. Explicit visual UI impact promotes routing to Design Critique and QA; nonvisual contexts carry experience invariants and no fabricated visual constraints. Non-proposal routes use `null`; RFC work units retain their exact per-contract context.

### RFC amendment rebind

`task.rfc_sidecar` pins the sidecar hash at intake, and every `next` re-verifies it. An in-place sidecar edit therefore blocks the session with an identity drift. After intake, the only sanctioned change is adopting a reviewed in-scope RFC maintenance amendment with `rebind-rfc`:

- It is a compare-and-swap. The on-disk bound sidecar must hash to `--expected-sidecar-sha256`, and the path must be the bound path. Rebinding to the already-bound hash is an idempotent no-op.
- The approval beside the sidecar must be backed by its completed RFC run and committed audit, and its v2/v3 `amends` lineage must reach the bound hash. Every lineage archive must exist under this session's `source.repo_root`.
- Rebuilt work units keep the same ids, titles, `depends_on`, and approved AC/design contracts. Reviewed maintenance may correct the approach, verification commands or hooks; those affected completed units reopen for relevant verification, with their earlier result preserved in history. Ownership is append-only. Completed units may gain ownership too: their commits were verified against a subset of the amended owns, so the change only widens coverage and is recorded with `status: completed`. Running units may not end up sharing ownership.
- Each rebind appends one `task.rfc_contract_history` entry: `from_sidecar_sha256`, `to_sidecar_sha256`, `approval_run_id`, `approval_sha256`, `amends_run_id`, `reason`, `changed_units[{id, status, added_owns, changed_contract_fields?, invalidated_result?}]`, and `recorded_at`. Entries chain from the previous `to_sidecar_sha256`.
- It runs in workspace, readiness, or implementation while the session is active or blocked. During intake, rerun `route --rfc-sidecar` instead.

### Candidate lifecycle

The v3 `candidate` object is installed with the plugin; consumer repositories do not add integration code or configuration to activate it. Its ordered states are:

```text
implementation -> review-candidate -> reviewing -> review-converged
  -> certifying -> base-check -> merge-ready
```

Any active candidate state may move to `invalidated`; an invalidated candidate must return to `implementation` before retrying. Every transition records from/to state, reason, and timestamp. The object also holds the affected identity, review requirements, repository-capability identity, gate-plan identity, invalidation record, and `external_effect_started_at`.

`review-candidate` is a capability ceiling, not a grant of user authority. It permits feature-branch push and draft PR creation only. Certification, ready-for-review, auto-merge, and merge remain false. The existing top-level authority ledger must independently authorize any external action.

### Schema upgrade and rollback

Reading schema v2 upgrades it to v3 before use, validates the result, retains one adjacent `session.json.v2.snapshot.json` with mode `0600`, and atomically replaces `session.json`. Authority and evidence are preserved. Unknown later schema versions fail before a snapshot or write.

The one bounded snapshot may restore v2 only while `external_effect_started_at` is null. It is deleted after session completion, or after 30 days when a blocked or handed-off session is abandoned. A repeated read never creates an unbounded snapshot series.

### Result envelope

All execution modes return the same schema-version-1 envelope:

```json
{
  "schema_version": 1,
  "run_id": "dev_01J...",
  "phase": "implementation",
  "attempt": 1,
  "status": "passed",
  "summary": "Implemented deterministic transitions.",
  "commit": "abc123",
  "files_changed": ["scripts/dev-session.js"],
  "evidence": [
    {
      "kind": "test",
      "command": "node --test tests/dev-session-state.test.js",
      "exit_code": 0,
      "artifact": null
    }
  ],
  "blocker": null,
  "runtime": {
    "provider": "codex",
    "model": "gpt-5.6-sol",
    "reasoning": "high",
    "session_id": null
  }
}
```

Allowed statuses are `passed`, `failed`, `blocked`, and `noop`. Process exit code alone never proves phase success.

### CLI exit codes

| Code | Meaning |
|---:|---|
| 0 | Command succeeded |
| 2 | Invalid arguments or schema |
| 3 | Precondition or capability missing |
| 4 | Result invalid or evidence incomplete |
| 5 | Session blocked on a user or external decision |
| 6 | Retry budget exhausted |
| 7 | `close` or `sweep --remove` left resources in place; the report names each one |
| 8 | `merge-check --record` could not write its decision; nothing was granted. Treat it as blocked, never as `manual` or `merge` |

### Resource ledger

`session.json` may carry an optional top-level `resources` array. A session without it is valid and behaves as before. Each entry records one thing the run created outside committed source:

| Field | Meaning |
|---|---|
| `id` | `res_` plus 16 hex characters |
| `kind` | `directory`, `worktree`, `process`, `database`, `account` or `simulator` |
| `removal` | Fixed by kind: `remove-directory`, `git-worktree-remove`, `terminate-process` or `declared-teardown` |
| `path` | Directory and worktree: the resolved real path. A worktree also records `branch` |
| `pid`, `started_at`, `command` | Process: the PID and command line from `ps`, with its UTC start time. Entries from older versions contain local times and stay registered if cleanup cannot confirm the original reading. |
| `identifier`, `teardown` | Database, account, simulator: the identifier and the name of a declared teardown |
| `created_by`, `created_at`, `label` | Who registered it, when, and an optional note |
| `status`, `removed_at`, `last_close` | `registered`, `removed` or `gone`, and the last close outcome with bytes freed |

The ledger never stores a shell command. Register each resource when you create it:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/dev-session.js" resource-add --session <session.json> \
  --kind <kind> --created-by <phase-or-agent> \
  (--path <dir> | --pid <n> | --identifier <id> --teardown <name>) [--label <text>]
```

`dev-session scratch` registers its own directory. `dev-session resources` lists the ledger.

**Removal rules.** `dev-session close --session <session.json> [--dry-run]` removes every registered entry and reports bytes freed and what it kept. It runs on any status and follows `completion.json` to an archived run. It is safe to rerun.

- A directory is removed only when its real path lies inside the OS temporary directory or `/tmp`. It must not be a symlink, the filesystem root, home or a parent of home, the repository root or a parent of it, inside any worktree of the repository, a shared cache, the session evidence folder or `.pm`, or the directory the command runs from. These checks run at registration and again at removal. Symlinks inside the tree are unlinked, never followed.
- A worktree must be a linked worktree under `.worktrees/` or a temporary root. Close keeps it and reports why when it has uncommitted or untracked changes, commits not on any remote or other branch, a lock, or files under `.pm`. Removal uses `git worktree remove` without `--force`. No branch is ever deleted.
- A process receives SIGTERM, then SIGKILL after the grace period, only while its start time and command line still match. Otherwise it is marked `gone`. Process groups, pid 1, and the calling process and its parent are never signalled.
- Databases, accounts and simulators are removed only by a teardown the project declares in `.pm/config.json` or `pm.config.json`. Without one, close reports `no declared teardown` and leaves the entry:

  ```json
  { "dev": { "teardown": { "drop-test-db": { "kind": "database", "command": ["bin/drop-test-db", "{id}"], "timeout_ms": 120000 } } } }
  ```

  The declaration is read only from the repository's main worktree, never from the session's worktree or any other checkout, because a branch can commit a declaration or replace the script one names. The command runs without a shell from the main worktree. `{id}` becomes the identifier, which is also passed as `PM_RESOURCE_ID` with `PM_RESOURCE_KIND`. A teardown declared in the main worktree, including one in a tracked `pm.config.json`, is a repository-declared command: it runs with the same trust as the project's own test suite, per `${CLAUDE_PLUGIN_ROOT}/references/trust-model.md`.
- Close never removes anything that another active session depends on: its worktree, its session folder, or its registered resources, including a database, account or simulator with the same kind and identifier. A failure on one entry never stops the others.

**Orphan sweep.** `dev-session sweep (--session <path> | --source-dir <dir>) [--remove]` reads every Dev session in the repository's registered worktrees, active and archived. A session is finished when it is complete or parked by the Design Director. It is abandoned when it is active or blocked, holds no live lock and has been idle for 72 hours. Everything else counts as active, including handed-off sessions however long they have been idle (the headless loop worker still runs `merge-check` against them), sessions with any other status and unreadable sessions. The sweep reports registered resources of finished and abandoned sessions that still exist, lists active sessions' entries as skipped, and never touches the current session. It removes them only with `--remove`, under each session's lock and the close rules. A session file that Git tracks (one `git ls-files` per worktree, including a tracked symlink on its path) came from a branch, not a local run: discovery ignores it and the sweep lists it under `ignored`. When Git cannot tell, the session counts as unreadable, so active.

**Completion clean-up.** Before archiving, completion removes the generated folders that `dev-session storage` reports: `node_modules`, Xcode DerivedData outputs and PostgreSQL clusters. It keeps a folder that holds a path the session, result, `gates.json` or `runtime.json` references, and a cluster whose server is still running, and blocks on those as before. Removed folders are listed as `storage_cleanup` in the record output and as `cleaned_generated` in `completion.json`.

### Follow-up ledger

`session.json` may carry an optional top-level `follow_ups` object. A session without one is valid and behaves as before. It is written only after an observed merge of a Design Director run: the ship evidence holds a delivery receipt with `state: MERGED` and a merge commit, and no `design-director-parked` blocker exists.

`dev-session follow-ups --session <session.json> [--json]` reads every `design-critique/director/{run}/review-{N}/report.json` in the session folder. It lists each system note that was not fixed and each finding whose latest status is `filed`, as one item per issue: `key`, `class`, `dimension`, `scope`, `scope_basis`, `scope_check`, `location`, `observation`, `change`, `first_seen_round`, `report` (absolute path of the latest source) and `sources` (`report`, `run`, `review`, `finding_id`). It also returns `fileable`, `reason`, `merge_sha`, `reports`, `skipped` and state `counts`. With no director report it returns an empty list and writes nothing. Before a merge, items show state `held` and nothing is written. After a merge, new items are added to the ledger as `pending` and existing entries keep their state. It follows `completion.json` to an archived run.

| Field | Meaning |
|---|---|
| `schema_version`, `merge_sha` | `1`, and the merge commit that made the items fileable |
| `items[].key` | `fu_` plus 16 hex characters, from the normalized wanted change for a system note, and from class, dimension, location and wanted change otherwise |
| `class`, `dimension`, `scope`, `change` | From the finding. `scope` is `system` or `local` and may be corrected when recording |
| `source` | Latest report path relative to the session folder |
| `state` | `pending`, `filed`, `merged` or `declined` |
| `tracker`, `ref`, `action` | Filed items only: `linear` with an identifier such as `CLE-123`, or `backlog` with `backlog/{slug}.md`, and `created` or `occurrence-added` |
| `into`, `updated_at` | Merged items only: the key they were merged into. The time of the last change |

Record each outcome with `dev-session follow-up-record --session <session.json> --key <key> --state <state> [--tracker --ref --action] [--into <key>] [--scope system|local]`. It refuses before a merge. A filed item is final: recording the same filing again changes nothing, and any other change is refused, so a rerun never files twice.

## Standing merge authorization

`session.json` takes an optional `merge_authorization`, written by `route` from the approved proposal's approval audit: `schema_version: 1`, `proposal` (`path`, `proposal_id`, `slug`, `revision`, `content_sha256`, `decision_id`, equal to `task.proposal` on a direct route), `record` (the audit's `merge_authorization`: `status` `granted` or `declined`, `basis` `default`, `user-declined` or `project-merge-manual`, `groom_run_id`, `proposal_id`, `revision`, `content_sha256`, `approved_by`, `approved_at`, `record_sha256`), `revoked` (null or `{revoked_at, reason}`, plus `cleared_authority: ["merge"]` when the revocation withdrew a merge authority the standing authorization had granted) and `decisions` (at most 50 `{decided_at, commit, decision, reasons, evidence}`). Sessions without it are valid and never merge automatically.

- `dev-session merge-authorization --session <path> [--apply] [--json]` exits 0 when the authorization applies and 3 when it does not, with reason codes. The project setting is read from the PM directory that holds `backlog/proposals/`; when the proposal path names none, the setting is `manual` with a `reason`, and the result is `project-merge-manual`. `--apply` records `push_feature_branch,create_pr`.
- `dev-session merge-authorization-revoke --session <path> --reason <text>` records a revocation once. When every merge grant in `authority_log` came from the standing authorization, it also sets `authority.merge` to false and lists it in `revoked.cleared_authority`; a merge grant the user gave themselves is kept. `dev-gate-check --require-authority merge` fails for a standing-only grant once `revoked` is set, even if a `merge` decision was recorded before the revocation. The revocation also outlives the session: it is appended to `{pm_dir}/backlog/proposals/{slug}.merge-revocation.json`, beside the approval audit and written with mode `0600`, as `{schema_version: 1, kind: "standing-merge-authorization-revocations", revocations: [{proposal_id, revision, content_sha256, decision_id, record_sha256, revoked_at, reason, revoked_in_run}]}`. `route` starts a later session from the same approval with `revoked` set, and `merge-authorization` and `merge-check` treat a matching record as revoked. A record matches only the same `proposal_id`, `revision`, `content_sha256` and `decision_id`, so a new approved revision is not revoked by an old record. A record that cannot be read or is malformed revokes. The output names the record in `revocation_record`; exit 8 means the session is revoked but the record could not be written.
- Before Dev routing, use `dev-session merge-authorization-revoke --proposal <proposal.json> --reason <text>`. It records the revocation for the current approved revision using its Groom run ID. Exit 8 means the durable record could not be written.
- `dev-session merge-check --session <path> --commit <sha> [--gates <gates.json>] [--root <worktree>] [--record] [--json]` decides. Exit 0 `merge`, 1 `refuse`, 3 `manual` (no authorization applies), 2 bad input, 8 the decision could not be recorded (nothing granted; blocked, not manual). `--record` appends the decision and, only for `merge`, grants `merge` with a reason starting `standing-merge-authorization:`. `merge-check` reads the PR and CI state from GitHub itself with read-only `gh api` calls: `repos/{owner}/{repo}` (default branch), `repos/{owner}/{repo}/pulls/{n}` (state, draft, base, head, mergeable), `repos/{owner}/{repo}/branches/{base}` (branch protection's required status checks and their enforcement level), and `repos/{owner}/{repo}/commits/{head}/check-runs?per_page=100` and `.../status?per_page=100` (check runs and commit statuses at the head). The repository comes from `ship/delivery-contract.json` and must equal the `OWNER/REPO` of the session's `source.delivery_remote` push URL; otherwise it refuses with `delivery-remote-mismatch` (or `delivery-remote-unknown` when that remote has no single GitHub push URL) before reading GitHub. The PR number comes from the verified Create PR receipt in `ship/release-transaction.json`. Each `gh api` call is retried on a transient server error or timeout before it refuses. GitHub is read only when the authorization applies. Each decision records `evidence.observation_source`: `github`, or `file` when `--observation <pr-ci.json>` replaced the read for diagnosis. A decision from an observation file always refuses with `observation-not-from-github` and never grants merge. The merge effect still binds the head: Ship merges with `gh pr merge --squash --match-head-commit <checked commit>` and no `--admin` or `--auto`, so GitHub refuses a moved head and branch protection enforces the required checks. `merge-check` refuses unless the base branch's required checks are enforced for everyone, administrators included. A decision on an invalid `--commit` (short, uppercase or not a commit) is recorded with `commit: null`, the raw value cut to 200 characters in `evidence.requested_commit`, and its reasons. Trust: `merge-check` catches omission, stale or wrong state and mistakes; it does not defend against forged local state, and reads GitHub to catch stale state rather than forgery. Branch protection and `--match-head-commit` guard the merge itself. See `${CLAUDE_PLUGIN_ROOT}/references/trust-model.md`.

Refusal codes: `commit-invalid`, `authorization-invalid`, `authorization-proposal-mismatch`, `authorization-approval-mismatch`, `session-parked`, `mechanically-blocked`, `open-blocker`, `session-blocked`, `session-not-at-ship`, `gates-missing`, `gates-session-mismatch`, `gate-missing`, `gate-not-passed`, `gate-stale`, `gate-check-failed`, `design-director-not-approved`, `design-director-mechanical-failed`, `observation-missing`, `observation-stale`, `observation-not-from-github`, `observation-not-read` (GitHub was not read because no authorization applies; only alongside a manual code), `pr-unknown` (no repository or verified PR number), `delivery-remote-unknown`, `delivery-remote-mismatch`, `gh-unavailable`, `gh-unauthenticated`, `gh-rate-limited`, `github-read-failed`, `required-checks-not-enforced` (base branch unprotected, no required status checks, or enforcement off), `required-checks-admins-exempt`, `pr-not-open`, `pr-draft`, `pr-base-not-default`, `pr-not-mergeable` (GitHub's mergeable state is not `clean`, `has_hooks` or `unstable`), `pr-head-moved`, `pr-repository-mismatch` (including a PR from another branch or a fork), `delivery-contract-missing`, `release-transaction-missing`, `prepared-commit-mismatch`, `ci-not-green`. Manual codes: `no-approved-proposal`, `no-standing-authorization`, `authorization-declined`, `authorization-revoked`, `authorization-revocation-unreadable`, `project-merge-manual`, `ship-auto-merge-off` (`preferences.ship.auto_merge` is `false` in the PM config, or that config cannot be read).

## Legacy Markdown Compatibility

Legacy Markdown is read only for migration and for tools not yet moved to v3. `dev-session migrate` retains the source file and writes a new canonical `session.json`; it never deletes or overwrites the Markdown input.

## Location

State files live under `.pm/dev-sessions/`, namespaced by feature slug to allow concurrent sessions:

- **Active sessions:** `.pm/dev-sessions/{slug}/session.json` — where `{slug}` is derived from the branch name by the shared `deriveSessionSlug` function in `${CLAUDE_PLUGIN_ROOT}/scripts/lib/session-slug.js` and reused by the runner and gate checker.
- **Terminal audit:** completed and headless-handoff sessions move immutably to `.pm/dev-sessions/completed/{slug}/{run_id}/session.json`. Reusing a slug never overwrites an earlier run. The active slug directory retains a `completion.json` retry pointer until a new run starts.
- **Gate sidecar:** `.pm/dev-sessions/{slug}/gates.json` — machine-checkable quality gate state consumed by `${CLAUDE_PLUGIN_ROOT}/scripts/dev-gate-check.js`.
- **`.gitignore`:** `.pm/` covers all state files (no separate pattern needed).
- **Directory creation:** If `.pm/dev-sessions/` does not exist, create it (`mkdir -p .pm/dev-sessions`) before the first write.

Slug normalization:

1. Start from `git branch --show-current`.
2. Strip one leading branch-family prefix: `codex/`, `feat/`, `fix/`, `chore/`, or `release/`.
3. Replace any remaining `/` characters with `-`.

Examples: `feat/add-auth` -> `add-auth`; `codex/pm-dev-workflow-proposal` -> `pm-dev-workflow-proposal`; `release/v1.2.3` -> `v1.2.3`; `team/feature/foo` -> `team-feature-foo`. For XS tasks with no branch, use the topic slug from intake.

**Repo location:** Dev sessions always live in the source repo's `.pm/dev-sessions/` directory — even in separate-repo mode. This keeps dev state co-located with the code being modified. In same-repo mode, `source_dir` == cwd, so the path is `.pm/dev-sessions/{slug}/session.json` as before.

## Legacy Migration

On resume detection or any state file read, also check legacy paths (`.dev-state-{slug}.md`, `.dev-epic-state-{slug}.md` at repo root, and `epic-{slug}.md` in `.pm/dev-sessions/`). If found at legacy path but not at new path, read from legacy. New writes always go to `.pm/dev-sessions/{slug}/session.json`.

## Context Recovery

For a v3 session, run `dev-session next --session ... --json`; `session.json` is the source of truth, not conversation history. For a legacy session that has not been migrated, read the Markdown state file first.

After compaction or if context feels stale, read this file to recover full session state.

## Valid Phase Values

`intake`, `workspace`, `readiness`, `implementation`, `design-critique`, `qa`, `review`, `ship`, `retro`. Legacy `rfc-check`, `implement`, and `simplify` migrate to `readiness`, `implementation`, and `review`.

## Valid Task Status Values

These are the only valid values for the `Status` column in the `## Tasks` table:

| Value | Meaning |
|-------|---------|
| `pending` | Task has not started |
| `in-progress` | Agent has been dispatched and is working |
| `implementing` | Agent is in the implementation phase (multi-task lifecycle tracking) |
| `reviewing` | Agent is in the review phase |
| `shipping` | Agent is in the push/PR/merge phase |
| `done` | Task completed successfully (single-task) or merged (multi-task) |
| `failed` | Task failed after max retry attempts |
| `blocked` | Task blocked by an issue requiring user input |
| `skipped` | Task was already implemented or intentionally skipped |

Multi-task per-task agents should update the Tasks table status at each lifecycle transition (via the orchestrator's checkpoint). This enables accurate resume and retro.

## Gate Manifest Sidecar

Every dev session that can push, create a PR, or ship code must maintain `.pm/dev-sessions/{slug}/gates.json` for existing hooks and ship gates. In v3, `session.json` is the lifecycle source of truth and the sidecar is the executable quality-gate contract until those consumers move to v3 evidence. In legacy sessions, Markdown remains the human-readable projection.

Schema:

```json
{
  "schema_version": 1,
  "run_id": "dev_01J...",
  "size": "M",
  "kind": "proposal",
  "gates": [
    {
      "name": "tdd",
      "status": "passed",
      "commit": "abc123",
      "artifact": ".pm/dev-sessions/feature.tdd.json",
      "reason": "",
      "checked_at": "2026-04-04T04:20:00Z",
      "verified_commit": "def456",
      "verified_at": "2026-04-04T05:10:00Z"
    }
  ]
}
```

Gate names are `tdd`, `design-critique`, `qa`, `review`, and `verification` (`simplify` is a tolerated legacy name from pre-v1.9 sidecars — never required, never validated for freshness). Status values are `passed`, `skipped`, `failed`, and `blocked`. Top-level `size` and `kind` mirror the dev session routing context; they are required when a skip reason depends on that routing context.

Rules:

- Canonical v2 manifests include `run_id` equal to the sibling `session.json`. The gate checker rejects a missing or mismatched sibling even when commits happen to match. Only `.pm/dev-sessions/{slug}/gates.json` may authorize delivery; flat and `current.gates.json` manifests are inspection-only migration inputs and never authorize Dev completion, push, PR creation, or Ship. Gate-row artifact and manifest values remain project-relative even though the gate manifest is nested: for example, Review records `.pm/dev-sessions/{slug}/review/report.html` and `.pm/dev-sessions/{slug}/review/renders/manifest.json`, while Design Critique records `.pm/dev-sessions/{slug}/design-critique/report.html`. Inspection returns `ok: false`, `authoritative: false`, a separate `inspection_ok` diagnostic, and a nonzero CLI status. Enforcement requires every passed required `review` row to declare `evidence_kind: review-report-v1`, hash-bind the canonical Review render manifest with `render_manifest` and `render_manifest_sha256`, live beneath the same canonical session directory, match the Review target to the authoritative delivery base, bind the Dev run/slug/routing/acceptance context, record lenses exactly equal to the report's completed coverage, and pass canonical report plus retained-render validation.
- Write rows only with `node "$PM_PLUGIN_ROOT/scripts/dev-session.js" gate --session <absolute session.json> --name <gate> [--status failed|blocked|skipped --reason <text>]`, immediately after the runner records the gate's phase evidence. Never hand-edit the manifest. The command creates it when absent (run, size, and kind from `session.json`), upserts only the named row, derives a `passed` row from current phase evidence at HEAD, reruns the gate's checker, and writes atomically only when the candidate passes `dev-gate-check.js` for that gate.
- `commit` is the evidence commit where the gate ran or was explicitly skipped.
- `verified_commit` / `verified_at` are optional recertification fields written after later commits. They mean the original gate evidence was rechecked against that final tree. After `dev-session recertify`, rerun `dev-session gate` for the gate; it writes both fields together.
- Each new QA phase attempt records `qa_run.run` and `qa_run.report_sha256` from the accepted report. Recertification appends a run without adding a phase attempt. Earlier attempts with an immutable ledger must resolve to one ordered assignment, preserving the original first run. An ambiguous historical assignment fails validation.
- QA evidence records `qa_run_count` plus `qa_run_anchors`, an ordered immutable ledger containing each accepted run number, commit, verdict, and exact report-byte SHA-256. Ordinary checks bind the latest anchor to the current canonical report bytes; candidate checks bind prior anchors through each next run's retained `previous_report` snapshot. A post-QA report must equal the accepted count unless `qa-report-check.js --qa-candidate` is explicitly validating exactly one new run. Successful candidates advance both fields through `dev-session recertify`. Failing or blocked candidates must first pass `qa-report-check.js --qa-candidate --allow-nonpassing`, then advance both fields through `dev-session record-qa-nonpassing`; they never update `verified_commit`, `verified_at`, or `verification_records` and never grant the QA gate.
- The `review` row carries a `lenses` array recording only applicable lenses that actually ran: the baseline `bug`, `design`, `edge`, `reuse`, `quality`, and `efficiency` set (minus `design` when conditionally skipped), plus `security` exactly once when the bound Dev context records `security_review_required: true`. On M/L/XL manifests the checker requires the absorbed lenses `reuse`, `quality`, `efficiency` to be present — a pre-v1.9 3-lens review row does not pass.
- Final push/ship checks accept a row only when either `commit` or `verified_commit` equals `git rev-parse HEAD`; otherwise the row is stale.
- `passed` rows need an existing artifact path. State-file section anchors such as `.pm/dev-sessions/{slug}/session.json#review` are valid when the file exists. `skipped`, `failed`, and `blocked` rows need a concrete reason.
- `tdd`, `design-critique`, and `qa` may be skipped only when the workflow has an explicit valid skip reason. `review` and `verification` cannot satisfy push/ship checks as `skipped`; they must be `passed`.
- `design-critique` and `qa` skip reasons must describe no UI/user-visible impact (for example backend-only, docs-only, non-UI config-only, generated-only, pure refactor, or no visual impact). UI config, design-token/theme data, static HTML, and server-rendered templates are UI-impacting. Environment failures, auth failures, missing DBs, or servers that cannot start are `blocked`, not `skipped`.
- Before final verification, follow `skills/dev/steps/08-review.md`: rerun any gate whose relevant surface changed after its evidence commit, or provide fresh phase-keyed recertification evidence when the gate still applies to final HEAD.
- Before any PM-mediated push, PR creation, or ship handoff, run:
  ```bash
  PM_PLUGIN_ROOT="${PM_PLUGIN_ROOT:-${CLAUDE_PLUGIN_ROOT:?Set PM_PLUGIN_ROOT to the PM plugin root}}"
  node "$PM_PLUGIN_ROOT/scripts/dev-gate-check.js" \
    --manifest .pm/dev-sessions/{slug}/gates.json \
    --commit "$(git rev-parse HEAD)" \
    --branch "$(git branch --show-current)" \
    --review-evidence-mode enforce \
    --require-authority push_feature_branch,create_pr \
    --base origin/{DEFAULT_BRANCH}
  ```
- If the checker fails for a missing gate, run that gate. If it fails for a stale gate, use the final recertification rule above: rerun the gate when its relevant surface changed, or recertify with `dev-session recertify` and rerun `dev-session gate` only when the evidence still applies. Do not push around it.

## Template

```markdown
# Dev Session State

| Field | Value |
|-------|-------|
| Run ID | {PM_RUN_ID} |
| Stage | implement |
| Size | M |
| Task Count | 1 |
| Ticket | PROJ-456 |
| Repo root | /path/to/project |
| Active cwd | /path/to/project/.worktrees/feature-name |
| RFC | {pm_dir}/backlog/rfcs/feature-name.html |
| Branch | feat/feature-name |
| Worktree | .worktrees/feature-name |
| Started at | 2026-04-04T01:00:00Z |
| Stage started at | 2026-04-04T03:20:00Z |
| Completed at | null |

## Project Context
- Product: Example App — task management for teams
- Stack: Rails API + React frontend + React Native mobile
- Test command: pnpm test (inferred from package.json)
- Issue tracker: Linear (detected via MCP)
- Monorepo: yes (apps/api, apps/web-client, apps/mobile)
- CLAUDE.md: present
- AGENTS.md: present
- Strategy: present

## Decisions
- Platform: frontend (frontend + backend files modified)
- Spec review: passed (commit abc123)
- Plan review: passed (commit def456)
- Continuous execution: authorized
- Contract gate: passed (commit ghi789) — frontend detected, gate required
- Design critique: required (frontend files modified)
- E2E: yes (CRUD flow)

## Tasks (always present — sourced from RFC Issue sections)

| Issue # | Title | Size | Status | Branch | PR |
|---------|-------|------|--------|--------|----|
| 1 | First task | S | done | feat/first-task | #312 |
| 2 | Second task | M | in-progress | feat/second-task | — |

Tasks are populated during intake from the RFC's JSON sidecar `issues[]` when it is present and valid (`num`, `title`, `size`), falling back to the HTML `.issue-detail` cards for pre-sidecar RFCs (see `${CLAUDE_PLUGIN_ROOT}/skills/rfc/references/writing-rfcs.md` § JSON Sidecar Contract). Single-task sessions have one row. The RFC is the single source of truth for task decomposition — not Linear sub-issues or backlog `children:` fields. See "Valid Task Status Values" above for allowed Status values.

## Key Files
- backend/app/controllers/api/v1/features_controller.rb
- frontend/src/features/feature-name/FeatureList.tsx

## Design Critique
- Status: pending
- Size routing: S (lite, 1 round) | M/L/XL (full)
- Report: (not yet run)

## QA Evidence
- Canonical report: `.pm/dev-sessions/{slug}/qa/report.json`
- Keep verdict, findings, typed evidence receipts, and run history in that standalone JSON artifact. Retained structured command/browser results and optional PNG screenshots live under `.pm/dev-sessions/{slug}/qa/evidence/`. Do not append a parallel `## QA` verdict to `session.json` or its Markdown projection.
- Every QA verdict has one successful `qa-report-check.js` evidence record whose artifact is the exact absolute canonical report path; `fail` and `blocked` use `--allow-nonpassing`, which validates structure without granting a passing gate. Record each verdict through the runner before fixes so ordered `attempts` externally anchor QA-phase history. Successful QA completion records `evidence.qa.qa_run_count` and `qa_run_anchors`; later re-verification must run `qa-report-check.js --qa-candidate`, which admits exactly one run beyond that immutable ledger, before `dev-session recertify` advances both fields. Ordinary checks and delivery require exact equality and exact byte/identity matches for all accepted runs. The schema-v2 report binds each run/receipt/screenshot to its owning, repository-resolved commit and ancestor chain; binds exact session acceptance criteria and design critical states to passed latest-run assertion IDs; derives tier from task size; and requires a current browser receipt for `task.design_context.ui_impact` or positive UI risk. Each run's totals are recomputed from its receipts; re-verification retains and hash-binds the exact predecessor report, preserves original finding evidence, uses exact fixed/still-open/new partitions, and ties fixes to passed current-run assertions explicitly associated through `finding_ids`. `qa-report-check.js` rejects aliases, symlinks, paths outside the QA evidence directory, commit drift, missing/vacuous/manual results, hash or byte drift, unbound/tampered/cross-run screenshots, unknown report fields, inconsistent totals/counts/history, invalid score/verdict thresholds, and unresolved Critical/High findings. This is workflow-attested, non-cryptographic evidence, not signed proof against deliberate local fabrication.
- Legacy schema-v3 sessions remain readable, but a session with accepted QA history and no `qa_run_anchors` cannot recertify or authorize delivery until the runner anchors it. First run `qa-report-check.js --qa-history-anchor` against the canonical report at exact current HEAD. Put that successful command, exit code, and canonical report path in the single `qa` array of a phase-keyed evidence JSON file, then run `dev-session anchor-qa-history --session <path> --commit <HEAD-sha> --evidence <json-path>`. The command runs under the session lock, validates the full retained report/hash chain and QA-attempt identities, requires every stored QA gate commit (including a stale `verified_commit`) to identify a passing run in that audited chain, preserves an existing `qa_run_count` exactly when present, writes the complete immutable ledger, and is idempotent only when existing anchors already match. It never changes `commit`, `verified_commit`, `verified_at`, or `verification_records`, so anchoring does not grant or refresh a gate; run normal QA recertification afterward when the gate is stale. Old null, generic, or history-unbound QA evidence is not eligible; rerun QA with the canonical report instead.

### QA continuation and recovery

QA has a three-round diagnosis checkpoint, not the generic phase retry stop. Failed QA remains active and advances `phase_attempt` from retained run history. Resuming blocked QA uses the next recorded attempt/run rather than resetting to one; other phase retry policies are unchanged. Genuine blocked results remain blocked until their actual prerequisite or decision is resolved.

The existing report run may include `recovery`, described in `qa.md`. New candidates continuing unresolved QA beyond three recorded rounds require that grounded diagnosis and a changed recovery approach for unchanged failing source. Historical accepted reports without it remain compatible. Counter continuation does not grant passing gate evidence, change approval scope, erase failed anchors or bypass platform permissions.

## Review
- Review gate: pending

## Gate Manifest
- Sidecar: .pm/dev-sessions/{slug}/gates.json
- Checker: set `PM_PLUGIN_ROOT="${PM_PLUGIN_ROOT:-${CLAUDE_PLUGIN_ROOT:?Set PM_PLUGIN_ROOT to the PM plugin root}}"`, then run `node "$PM_PLUGIN_ROOT/scripts/dev-gate-check.js" --manifest .pm/dev-sessions/{slug}/gates.json --commit "$(git rev-parse HEAD)" --branch "$(git branch --show-current)" --review-evidence-mode enforce --require-authority push_feature_branch,create_pr`
- Required before push: tdd, design-critique, qa, review, verification (skipped gates require reasons)

## Merge-Watch
- Stage: pending
- PR: (not yet created)
- Gate 1 (CI): pending
- Gate 2 (Claude review): pending
- Gate 3 (Codex review): pending
- Gate 4 (Comments): pending
- Gate 5 (Conflicts): pending

## Merge Loop Retries

Persisted retry counters per gate + problem signature. Survives agent restarts so a recovered agent doesn't reset its retry budget.

| Gate | Signature | Attempts | Last action |
|------|-----------|----------|-------------|
| ci | lint:no-unused-vars in src/auth/session.ts | 2 | removed import, renamed var — still failing |
| ci | test:AuthSpec#login_rejects_expired_token | 1 | updated expiry clock handling |
| review-comment | thread:RT_kwDO...abc (modal-vs-drawer) | 1 | flagged as design-call — pending user |

Rules:
- Signature is `{gate}:{short-id}` — enough to identify the same problem across iterations. For CI, use `{check-type}:{failing-symbol-or-test}`. For review comments, use `thread:{thread-id}`. For conflicts, use `file:{path}`.
- Write one row per unique signature. Update Attempts in-place, don't append duplicates.
- Attempts >= 3 on the same signature triggers escalation (the HARD-RULE on repeat-failure escalation). The escalation reads this table to populate the `tried:` field of the structured Blocked line.
- Clear the table only when the PR reaches state `MERGED`.

## Per-Task Events (legacy display only)

Counts do not establish failures or causes. Current root-owned QA/Review/delivery reports and recorded attempts are authoritative; workers do not ship or certify aggregate gates. Retro follows actual evidence, not CI/review run counts.
- Task 1: reviews=0, CI runs=1, conflict commits=0, verdict=Merged
- Task 2: reviews=2, CI runs=3, conflict commits=1, verdict=Merged
- Task 3: verdict=Blocked (reason: missing API endpoint)

These rows document the obsolete per-task delivery shape only. Current workers return scoped implementation evidence; root integration, QA, Review and delivery produce the reports used by retro. Do not populate these rows as new canonical state.

## Linear Context (if sourced from Linear)
| Field | Value |
|-------|-------|
| Linear ID | {ID or null} |
| Linear readiness | dev-ready / needs-groom / null |
| Linear fetch | succeeded / failed / null |
| Linear gaps | [missing-ac, vague-scope, unclear-size] or [] |
| Linear labels | {labels or []} |

## Resume Instructions
- Stage: [current stage name]
- Next action: [single next action to take]
- Key context: [1-2 sentences a cold reader needs]
- Blockers: [any blocking issues, or "none"]
```

## Update Rules

- Write the full file (not append) at each stage transition
- Keep `Stage started at` current at every stage transition and set `Completed at` when the session finishes
- Include all decisions made so far — a cold reader should understand the full context
- After design critique, add the report path
- After every quality gate, record its row with `dev-session.js gate` (never by hand)
- Resume Instructions section must be populated at every stage transition. A cold reader should be able to continue the session from this section alone.
- After retro, retain canonical session state and evidence as the durable audit/resume record; never delete it

### Requiring first QA before delivery

First-QA recovery supports co-located sessions and registered linked worktrees
in the same Git repository. The canonical session, recovery archive, and QA
report stay in `source.repo_root`; the release transaction, gate manifest, Review,
and verification artifacts stay in `source.worktree`. Use the original canonical
session path and current feature HEAD. Do not copy, move, or edit canonical
evidence to fit. A different repository or branch is rejected without mutation.

`dev-session require-qa` adds actual QA to an existing comprehensive Ship session
whose intake omitted it. Use this recovery when delivery discovers the missing
QA requirement, including nonvisual mobile work rejected by the path-based skip
check. It is not a skip or a reroute of approved scope.

Read the canonical session, compute its exact byte SHA-256 (`sha256:<hex>`), and
pass that digest, current feature HEAD and a concrete reason. The command accepts
active Ship sessions or blocked Ship sessions whose only unresolved blockers are
`missing-qa`, `pm-unrouted-mobile-qa-contract` or `pm-missing-qa-recovery`. Completed implementation and
Review are required. It rejects any prior QA route/evidence/attempt, optimized
candidate, missing write authority, stale identity, unsafe path or delivery effect
in the current transaction generation. Resolve unrelated
product, permission or dependency blockers through their owning workflow first.

An already published PR can recover when the current generation has no effects
or QA binding. Historical effects must consist exclusively of verified
`push`, `create-pr` and optional `ready-pr` records, with verified dependencies,
consistent receipts, the same repository/remote/branches and one PR number across
all generations. Each published commit must be an ancestor of current HEAD.
Unresolved attempts, incomplete publication, optimized candidates, merge/tag/
tracker effects and merge attestations remain ineligible. A historical QA
binding is accepted only as legacy metadata pointing to this session's exact
`gates.json` path and that generation's commit; a canonical QA report binding
still blocks first-QA recovery. Neither kind supplies current QA certification.
The runner deeply validates retained generations without rewriting them.

Under both session and transaction locks, the runner exclusively writes
`recovery/require-qa/<original-session-digest>.json`, preserving the exact original
session, gate manifest and release transaction bytes. `routing.qa_recovery` binds
that immutable archive. It retains task, authority, run/decision IDs, attempts and
Review lineage, adds QA to the route and withdraws active downstream
certification. An interrupted archive publication resumes from the same bytes;
an identical immediate replay is idempotent. An advanced session or altered
archive cannot be reset by replay.

Run the QA step returned by `next`, publish the real canonical QA report and
record it normally. Then perform fresh Review and verification; Review attempts
continue above retained attempts. The recovered QA cannot be skipped, and release
`begin` rechecks current canonical gates and newly bound QA/Review/verification
before every new external action. Observe-first and already-verified decisions
cannot execute an action. Reconcile the existing PR through Ship's normal
observer after fresh certification; do not create a replacement PR. Delivery
retains the archived destination and rejects a different verified PR number.
Bind the archived PR number as `existing_pr_number` in the new Create PR target.
For this recovery, `begin create-pr` records an observation attempt and returns
`observe-first`; it never grants replacement creation. Reconcile only the exact
open PR, or block if it is closed, missing or mismatched. An absent observation
does not turn a retry into creation authority.
Recovery does not claim that a historically observed PR is still open: Ship must
freshly observe its current head/state/body and CI before further delivery.
After a verified merge, tag/tracker execution retains
all evidence checks and validates the exact prepared Review against its frozen
base, requiring frozen-base → verified-merge → live-default ancestry and the
same live destination. It does not require the merged feature to remain an
unmerged branch diff.
Recovery itself grants no passing gate or external authority. Preserve the old
Review artifacts; this operation cannot repair or reset a separate Review lineage.

### Recording a failure after Design reopens

After supported `reopen-design`, a genuine failed or blocked candidate may
finish while Design is reopened or QA resumes at a later HEAD. Check its exact
source commit with `qa-report-check.js --qa-candidate --allow-nonpassing`, then
use `dev-session record-qa-nonpassing` with that same commit and check record.
This history-only recovery requires retained immutable anchors, the recorded
Design withdrawal with QA certification still cleared, a source commit reachable
from the session branch, and unchanged acceptance/critical-state coverage.
It preserves report bytes, evidence timestamps, attempts and phase; it never
certifies the ancestor candidate or grants a gate. Continue with a fresh current
QA run only after the historical failure is anchored. Ordinary QA recording and
passing recertification still require current source evidence.

### Explicit new task decisions and retained Review history

`advance-decision` is for a genuine externally supplied change of direction, not
for resetting an unresolved reviewer dispute. A fresh full Review bound to the
new canonical decision can start a new run. The phase writer independently checks
the logged decision, current run/slug/version and the exact retained predecessor
report/target hashes before appending a `decision_boundary` record. The old
anchors and outcomes remain unchanged. A higher version in a report without the
canonical log, or a changed predecessor, cannot reset phase history.


### Replacing an approved product criterion

When a product decision changes shipped behavior during Design Critique, QA or Review, review and approve a higher revision of the same canonical Groom proposal, then complete the RFC against it. Preserve the original approved artifacts in Git and completed workflow archives. Keep the revised product file at the proposal path already bound to Dev and use the same canonical RFC path. A decision recorded with `advance-decision` alone cannot change acceptance criteria.

Run `rebind-scope` from the feature worktree with the SHA-256 of the current canonical session, the SHA-256 of the newly approved RFC sidecar, the revised proposal path and the exact clean branch HEAD. Both digest arguments include the `sha256:` prefix. This route requires the comprehensive workflow, full Review and all five gates. It supports the same task size and existing work-unit ownership and dependencies. Use fresh risk intake for wider changes. Publication or prior release effects prevent rebinding.

Rebinding preserves the prior session, gate manifest and delivery authorization in `recovery/approved-scope/`, advances the decision version, withdraws existing delivery grants and restarts RFC readiness. The revised units begin pending. Revalidate their implementation, run a fresh Director review and QA, and complete source Review and verification. Historical Director, QA and source Review anchors remain in the session. Ship must establish current delivery authority before publication.
