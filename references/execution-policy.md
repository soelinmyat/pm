---
title: Execution model policy
created: 2026-09-06
updated: 2026-12-24
---

# Execution model policy

Use a saved policy when the user wants one model choice across PM workflows.
This selects models and effort only. It never grants permissions, external
effects, or approval, and it does not alter the interactive host model.

Without a saved policy, existing workhorse defaults remain unchanged. Inline
work always inherits the current agent. An explicit named profile wins over a
saved policy; persisted sessions retain their recorded profile on resume.

Create a JSON input file with this structure:

```json
{
  "schema_version": 1,
  "defaults": { "codex": { "model": "gpt-6-astra", "effort": "high" } },
  "workflows": {
    "review": { "codex": { "model": "gpt-6-astra", "effort": "xhigh" } }
  }
}
```

These are selectable settings, not a claim that a particular effort is optimal.
Supported workflows are `dev`, `groom`, `rfc`, and `review`; provider selections
are `codex` and `claude`. Models must match an exact registered profile or its explicit Astra family floor.
An unknown model, malformed policy, or unsupported effort fails before dispatch.

Save a project policy or a user policy explicitly:

```bash
node "$PM_PLUGIN_ROOT/scripts/pm-execution-policy.js" set --source-dir /path/to/project --input /path/to/policy.json
node "$PM_PLUGIN_ROOT/scripts/pm-execution-policy.js" set --user --input /path/to/policy.json
node "$PM_PLUGIN_ROOT/scripts/pm-execution-policy.js" show --source-dir /path/to/project
```

Project policy lives in `.pm/execution-policy.json`. User policy lives in
`$XDG_CONFIG_HOME/pm/execution-policy.json`, or `~/.config/pm/execution-policy.json`
when XDG is unset. Project selections override user selections per provider;
within each file a workflow-specific selection overrides its default.
`PM_EXECUTION_POLICY_FILE` selects one exact policy file instead of those two
locations. It is an explicit override: a missing file is an error.

Dev's existing explicit model/effort and environment overrides retain their
precedence. Astra identity requires an explicitly selected compatible named profile; a
conflicting model override cannot silently change an exact profile identity. The resolved
profile, model, and effort are recorded in existing sessions and review worker
allocations. New policy values apply to new sessions; resume does not silently
reselect a running task's model.

Direct worker dispatch resumes require a matching `runtime.json` for the
provider, worktree, and recorded session ID. A changed profile or missing receipt
blocks the resume and preserves the previous result instead of applying new
defaults to an existing worker.

To return new sessions to workhorse defaults, save an empty policy with
`"defaults": {}` and `"workflows": {}` at the relevant scope, or remove the
explicitly selected policy. An empty project policy still permits user defaults.

## Native Astra 6.3 formal review

Select `--profile codex-astra-63` when freezing a new Review target, or save
`{"schema_version":1,"defaults":{},"workflows":{"review":{"codex":{"model":"gpt-6.3-astra","effort":"medium"}}}}`.
This Review-only profile requires medium effort. Existing defaults and retained
rounds keep their identities. There is no automatic model upgrade or fallback.

Put the intended Codex executable first on PATH for the review process. Check
`codex --version`. The [app-server catalogue](https://learn.chatgpt.com/docs/app-server#list-models-modellist)
helps select a model. Only a matching completed turn supplies local execution
evidence. In a local probe the desktop-bundled CLI 0.177.3 completed a read-only
turn. Homebrew 0.154.0 echoed the requested settings at thread creation but
failed inference with `model_not_in_accessible_catalog`. Availability varies by
launcher and account. If the turn fails, select a supported launcher and repeat
the review with fresh results. Never relabel an Astra 6 turn as 6.3.

## Astra 6 and newer

Use `codex-astra-floor` across Dev, Groom, RFC and native Review. It explicitly
supports the OpenAI Codex Astra family at `gpt-6-astra` or newer, while retaining
an exact selected model and effort. For example:

```json
{
  "schema_version": 1,
  "defaults": {
    "codex": {
      "profile": "codex-astra-floor",
      "model": "gpt-6-astra",
      "effort": "high"
    }
  },
  "workflows": {}
}
```

Change `model` to the exact available canonical identity, such as
`gpt-6.2-astra`, `gpt-6.3-astra` or `gpt-7-astra`. These examples express the
supported family contract, not account availability or measured capability.
Major/minor components compare numerically (`6.10` is newer than `6.3`). Lower
versions, leading zeroes, extra suffixes, unrelated families and malformed names
cannot satisfy the floor. Efforts remain `low`, `medium`, `high`, `xhigh`, `max`
and `ultra`; the selected launcher must actually support the requested effort.

Explicit profile selection wins over policy. Dev environment overrides and
Dev/Groom/RFC `--model`/`--reasoning` flags can select a successor only under the
floor profile. Review target creation accepts `--profile codex-astra-floor
--model gpt-6-astra --effort high`; its native launcher verifies that exact
provider/model/effort and a completed turn. It never searches for or silently
falls back to another model. An unavailable pinned model blocks that review;
report the provider error and obtain an explicit new selection if needed.

Without the optional policy `profile`, exact registered matches take precedence;
otherwise a matching explicit floor may resolve the exact requested Astra
successor. Using `profile` makes the native Review contract unambiguous even for
Astra 6. `codex-astra`, `gpt-6-astra-high` and Review's `codex-astra-63` retain
their legacy exact identities and effort rules. Existing runtime history and
completed launcher receipts remain unchanged. New floor sessions bind each
phase result to their exact selected model, provider and effort; resuming a
session or review round preserves that selection despite policy changes.

Pre-floor generic-profile successor overrides remain readable as legacy
provenance. Resuming them does not relabel their profile; new results must match
their exact recorded provider/model/effort. This read compatibility does not
permit new generic-profile Astra selections or rewrite older attempt records.
