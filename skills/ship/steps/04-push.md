---
name: Push
order: 4
description: Push branch to remote, handle pre-push hook failures with diagnosis and fix
---

## Push

<!-- telemetry step: push -->

## Goal

Push the branch to the remote, diagnosing and fixing any hook failures along the way.

## How

Read and follow `${CLAUDE_PLUGIN_ROOT}/skills/ship/references/review-candidate-contract.md`, `${CLAUDE_PLUGIN_ROOT}/skills/ship/references/release-transaction.md`, and `${CLAUDE_PLUGIN_ROOT}/skills/ship/references/delivery-contract.md`.

### Draft-only candidate push

When canonical candidate state is `review-candidate`, this step publishes a review candidate, not a merge candidate. Revalidate the current head, protected candidate-publication permission, exact adapter coverage, delivery remote/ref inputs, current local diff Review, and passed targeted repository-native checks immediately before the push. Require both the candidate's draft-only authority ceiling and canonical user `push_feature_branch` authority. Record `candidate-effect` before calling Git.

Before the candidate push, build its canonical Push target from the prepared transaction and use `release-transaction.js` plan for effect `push`, then `release-transaction.js` begin for effect `push` with the canonical session and actor. Honor `denied`, `observe-first`, `already-verified`, and `execute` exactly as in the comprehensive effect protocol; candidate authority narrows what may execute but never bypasses the journal.

Invoke only the repository-declared exact candidate-push mechanism. A generic hook escape hatch, `--no-verify`, prose permission, stale plan, or candidate-authored policy is forbidden. Observe the remote ref after the attempt and require it to equal the planned head. Save the exact observation and receipt, then use `release-transaction.js` reconcile for effect `push`; only `matched` produces the verified Push receipt required downstream. A timeout stays ambiguous until observation resolves it; never replay blindly.

This boundary cannot certify, mark ready for review, arm auto-merge, or merge. On success advance to Step 05 to create or reconcile a draft PR. On a hook failure or head mutation, transition back to `reviewing`, rerun targeted checks and affected local review on the new head, and re-establish candidate permission before another attempt.

After the draft-only candidate push is independently observed at the exact remote head, do not execute the comprehensive push sections below; advance directly to Step 05. When the candidate route was not selected, follow the comprehensive path below unchanged. Before every comprehensive push attempt, reload and validate the release transaction and delivery contract.

Build the exact Push target from the transaction's repository, delivery remote, head branch, and prepared commit. Plan `push`, then call `begin` with the canonical session and `--actor root`.

- `denied`: stop without calling Git and report the missing `push_feature_branch` grant as an authority boundary, never an environment failure.
- `observe-first`: inspect the remote branch tip before any retry.
- `already-verified`: re-observe the saved exact remote tip and do not push again.
- `execute`: continue only when both canonical and snapshotted `push_feature_branch: true` remain current.

After the command, observe with the contracted remote rather than trusting exit text. Reconcile a matching remote tip as `matched`, a provably absent ref as `absent`, and any other tip as `conflict`. A timeout or connection loss stays `attempting` until observation resolves it.

### Pre-push hook preparation

Read AGENTS.md for any pre-push hook setup commands the project requires. Common patterns:
- API spec generation (e.g., OpenAPI/Swagger spec must be up to date)
- E2E environment (simulator/emulator must be running for mobile E2E hooks)
- Build artifacts (shared packages must be built in monorepos)

Run any documented setup commands before pushing.

### Optional managed native verification

For the protected enrolled Rails mode only, use the managed command documented in `skills/ship/references/managed-native-verification.md`, not a manual Git push. It journals the authorized attempt, then writes and checks all ordinary gates inside the native hook before Git can update the branch. Manage physical publication and ambiguous attempts through that command. Do not use this mode for the draft candidate route. The ordinary path below is unchanged.

### Dev gate checker

Before running `git push`, ensure canonical `.pm/dev-sessions/{slug}/gates.json` has a current `verification` row. If it is missing or stale, run the full project test suite fresh using the command from AGENTS.md or the dev session's `## Project Context`, read the output, and run a passing check for the frozen Review report with the exact `review-delta.js check --root "$PWD" --review-dir ".pm/dev-sessions/{slug}/review" --base ...` command from `03-review.md`, including its fetched live authoritative base. Verification evidence lives in the review phase, so write both records to a phase-keyed evidence file and run `dev-session recertify --phases review` with it: the fresh suite as a `test` record and the check as a `review` record. Then run `node "$PM_PLUGIN_ROOT/scripts/dev-session.js" gate --session <absolute session.json>` with `--name review`, then `--name verification`. If the check fails, rerun `pm:review` instead. Never hand-edit `gates.json`.

Read `{DELIVERY_REMOTE}` from canonical `session.json` at `source.delivery_remote`. Stop if it is absent, if the named remote no longer exists, or if its sole configured push URL, normalized GitHub owner/repo, head, base, or SHA-256 differs from the delivery contract frozen by Review. Never fall back to `origin`.

Then run the shared PM gate checker against current HEAD:

```bash
PM_PLUGIN_ROOT="${PM_PLUGIN_ROOT:-${CLAUDE_PLUGIN_ROOT:?Set PM_PLUGIN_ROOT to the PM plugin root}}"
node "$PM_PLUGIN_ROOT/scripts/dev-gate-check.js" \
  --manifest .pm/dev-sessions/{slug}/gates.json \
  --commit "$(git rev-parse HEAD)" \
  --branch "$(git branch --show-current)" \
  --review-evidence-mode enforce \
  --require-authority push_feature_branch \
  --remote "{DELIVERY_REMOTE}" \
  --base "{DELIVERY_REMOTE}/{DEFAULT_BRANCH}"
```

If the manifest is missing or any required gate is missing, stop and run the missing gate first. If any required gate row is stale, run the final recertification pass from `skills/dev/steps/08-review.md`: rerun gates whose relevant surface changed, or, only when the existing evidence still applies to current HEAD, recertify it with `dev-session recertify` and rerun `dev-session gate` for that gate. Never hand-edit `gates.json`. Do not treat green CI, a PR label, or remembered test output as a substitute for a current sidecar row.

### Attempt push

Run `git push` with `timeout: 600000` (pre-push hooks can take 5-10 min). Push explicitly to the reviewed destination; if no upstream tracking branch exists, use `git push -u -- "$DELIVERY_REMOTE" HEAD`.

### Handle result

**If push succeeds:** Continue to the next step.

**If push fails due to hooks:**

Parse the hook error output generically — do NOT rely on hardcoded hook names. Diagnose from the error message.

**First: check if failures are pre-existing on {DEFAULT_BRANCH}.**

```bash
# Use a temporary worktree to check {DEFAULT_BRANCH} without stashing (avoids blind stash recovery)
git worktree add /tmp/check-default-$$ {DEFAULT_BRANCH} --quiet
cd /tmp/check-default-$$
# Run the same command that failed in the hook (test suite, lint, etc.)
# If it ALSO fails on {DEFAULT_BRANCH}: these are pre-existing failures, not caused by this branch
cd -
git worktree remove /tmp/check-default-$$ --force 2>/dev/null || true
```

**If failures are pre-existing (also fail on {DEFAULT_BRANCH}):**
1. Confirm the comparison used the authoritative default-branch commit, same
   dependency/tool versions, and the exact failing command. Save the branch and
   default-branch outputs as separate evidence.
2. If the failure is unrelated to the delivery diff, do not call the branch or
   gate successful, bypass the hook, or silently expand scope to repair it.
   Preserve the blocker and ask for explicit direction to open a separate
   remediation unit or stop this delivery.
3. If the failure is setup drift rather than source behavior, run only the
   repository-documented setup/generation command, then repeat the exact
   comparison. A source fix still needs separate scope and full recertification.

**If failures are new (pass on {DEFAULT_BRANCH}, fail on branch):**
- Fix the issue (missing build artifact, failing test, lint error)
- Re-commit if needed: `git commit --amend` or new fix commit

**For branch-caused failures or explicitly authorized remediation:** retry push
after recertification, with a maximum of 3 attempts. A pre-existing unrelated
failure remains blocked; it does not consume retries through repeated identical
runs.

Every hook fix, generated-file update, amend, or new commit triggers the complete post-mutation recertification protocol: run `release-transaction.js advance` to archive the prior generation, rerun current Review and changed routed gates, bind fresh evidence, regenerate effect targets, validate the delivery contract, and pass `dev-gate-check` on current HEAD before the next push attempt. Do not retry directly after committing a fix.

After 3 failed push attempts: stop, report the error details with actionable diagnosis, ask user for guidance.

NEVER use `--no-verify` to bypass hook failures. All failures must be fixed.

**If push fails for other reasons** (auth, network, etc.): Report the error and stop.

## Done-when

On the optimized route, the draft-only candidate push is independently observed at the exact contracted remote head, the transaction's Push effect is `verified`, and no local mutation exists after the targeted Review/gate evidence and permission proof. On the comprehensive route, the Push effect is independently observed as `verified`, the branch has an upstream on the exact contracted `{DELIVERY_REMOTE}`, and no local commit exists after the prepared Review/gate evidence accepted by `dev-gate-check`.

**Advance:** proceed to Step 05 (Create or Detect PR).
