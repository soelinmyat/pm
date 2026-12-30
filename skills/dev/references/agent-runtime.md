# Agent Runtime

The workflow contract is provider-neutral. Provider details live in `scripts/dev-runtime/` and `model-profiles.json`.

## Selection

- Use inline execution for one ordered unit when the current agent has the required tools and context.
- Use native subagents for bounded dependency-ready implementation units and required read-only review waves.
- Use the CLI adapter when isolation, an explicit model profile, structured streaming, or resumable worker state materially helps.
- Do not delegate merely to obtain a “fresh” context. Reuse a recorded worker session only for the same unit, ownership, and authority.

## Capability Flags

**Scoped exception — short-lived read-only review waves.** The `pm:review` target-planned logical-lens wave and groom's scope/team review waves use parallel dispatch by default when native subagents are available. Review adapts 1–6 physical reviewers without dropping applicable logical lenses. Keep delegation default-off for anything that mutates files or owns a lifecycle. Inline-sequential remains the fallback only when `spawn_agent` is genuinely unavailable or the user deliberately opts out.

### Codex inline execution

Implementation may run inline, but read-only review waves do NOT run inline by default; use parallel `spawn_agent` calls. Inline-sequential is the fallback only when `spawn_agent` is genuinely unavailable or the user has made a deliberate opt-out by explicitly setting `delegation: false`.

### Codex delegated execution

Read-only review waves default here regardless of the session's global `delegation` flag when it is unset. Dispatch the complete wave before waiting so reviewers run concurrently. Mutating units still require the DAG and authority checks described by the implementation step.

## Required capabilities

### OpenCode V2 interactive execution

Use `inline-current` for ordered interactive work. Native `subagent` calls may use the installed `pm:*` persona agents and inherit the host model; do not pass Claude-only aliases such as `sonnet`. Fresh Eyes must run in a genuinely separate child context. Retain all ownership, authority, evidence, and review-lens requirements. Installation and explicit capability limits are in `.opencode/INSTALL.md`. Do not dispatch headless OpenCode workers or unattended OpenCode Loop: the current CLI does not provide the schema-output contract required by the adapters below.

Before a CLI launch, call `probeCapabilities` and require:

- structured schema output;
- JSON/stream event output;
- safe permission controls;
- resume support when a resume ID is supplied.

Missing support blocks dispatch. Do not silently remove a flag or broaden permissions.

## Profiles

Defaults are data-driven:

| Profile | Provider | Model | Effort | Permission boundary |
|---|---|---|---|---|
| `codex-workhorse` | Codex | `gpt-5.6-sol` | `high` | `workspace-write`, approvals never |
| `codex-astra-floor` | Codex | explicit Astra 6+ model | `high` | `workspace-write`, approvals never |
| `codex-astra` | Codex | `gpt-6-astra` | `high` | `workspace-write`, approvals never |
| `claude-workhorse` | Claude | `claude-opus-4-8` | `xhigh` | `auto` |
| `claude-frontier` | Claude | `claude-fable-5` | `xhigh` | `auto` |

Environment overrides are supported by the adapter. Broad modes (`danger-full-access`, `bypassPermissions`) require `PM_DEV_ALLOW_BROAD_PERMISSIONS=1` and are never the default.

Astra is explicit opt-in: select the legacy exact `codex-astra` base profile or
`codex-astra-floor` for Astra 6 and numeric successors. A model environment
variable or `--model` override cannot turn an unrelated profile into Astra. The
floor permits an exact chosen successor, while legacy exact profiles keep their
model/provider identity. See `references/execution-policy.md` for configuration. Supported Astra effort overrides are `low`, `medium`, `high`, `xhigh`, `max`, and `ultra`. Persisted sessions and phase results revalidate this binding on every read and update.

Override precedence is provider-specific variable, then generic variable, then profile default:

| Setting | Generic | Codex | Claude |
|---|---|---|---|
| Model | `PM_DEV_MODEL` | `PM_DEV_CODEX_MODEL` | `PM_DEV_CLAUDE_MODEL` |
| Effort | `PM_DEV_EFFORT` | `PM_DEV_CODEX_REASONING_EFFORT` | `PM_DEV_CLAUDE_EFFORT` |
| Permission | — | `PM_DEV_CODEX_SANDBOX` | `PM_DEV_CLAUDE_PERMISSION_MODE` |

## Structured dispatch

Invoke `scripts/dev-runtime/dispatch.js` with runtime, worktree, prompt file, result file, log file, work-unit ID, and the unit's ownership array as `--owns-json`. The adapter:

- prepends root-owned authority constraints;
- writes runtime metadata atomically;
- records JSONL events and stderr separately;
- validates the final worker result, reported HEAD commit, changed-file count, and owned paths;
- persists the runtime session/thread ID for safe resumption;
- classifies missing CLI, malformed output, crash, and quota conditions without claiming success.

Codex dispatch generates a closed provider transport schema with one `result_json`
string. That string contains the complete canonical worker result; the final
result file remains the canonical object. The adapter retains both schema
artifacts, validates the decoded object against the captured canonical schema,
and then enforces work-unit, commit and ownership rules. Conditional constraints
and open evidence/runtime fields are preserved locally rather than removed to
fit the provider subset. Structured dispatch requires the existing locked npm
dependencies, including AJV; missing dependencies stop configuration before the
worker starts. See [OpenAI's supported schema contract](https://developers.openai.com/api/docs/guides/structured-outputs).

Provider schema rejection and HTTP 400 request errors are deterministic blocked
results, with raw errors and thread identity retained. Usage-limit classification
requires an actual provider error or explicit CLI error line; incidental quota or
rate-limit telemetry does not establish a usage limit. Do not retry a real usage
limit or change managed configuration, trust, hooks or permissions to evade it.

`scripts/dispatch-issue.sh` is the legacy-compatible shell entry point. New code should use the Node adapter directly.

## Authority

Workers may inspect, edit, test, and—when granted—commit inside their assigned worktree. The root alone integrates work, pushes, creates or updates PRs, merges, updates trackers, and records aggregate gates. Reject any worker result that claims `merged` or expands its assigned paths/actions.

Legacy generic-profile successor overrides remain readable with their original
provenance. New CLI selections require a compatible named profile, and new
results for a resumed legacy successor session must match its exact recorded
provider, model and effort. Historical records are never relabeled.

Artifact-only completion may report zero changed files at the exact HEAD observed by the dispatcher before launch. This excludes pre-existing HEAD changes from that worker's ownership calculation; it does not exempt dirty source, a stale result, or a new source commit. The original host-observed baseline is retained across matching resumes; a resume cannot erase earlier source changes. An explicit observer baseline remains authoritative. Old failed receipts without this host observation remain ineligible for this exception; a fresh dispatch can establish the baseline, but cannot retrospectively certify an old turn.
