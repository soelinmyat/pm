# Managed native Rails verification

Default: keep the ordinary comprehensive path. This optional path is for an explicitly enrolled CleanLog repository and trusted local machine. Its purpose is to run the same mandatory Rails job **once**, during the real Git pre-push hook. It does not reuse any earlier test run, clear a gate, change CI or authorize a different target.

## Protected enrollment (separate repository change)

- The protected default branch must contain the narrowly validated `managed_native_push` policy read by `scripts/lib/managed-native-contract.js`. Bind the existing full local API command, not a less complete equivalent. If ordinary verification requires the coverage-collating `apps/api/bin/check`, it is not the same command and this path is not eligible. Declare every applicable supplemental executable in the protected contract; all run fresh on the prepared commit. Additional mandatory gates remain mandatory.
- The protected normal Lefthook 2.2.2 configuration keeps every job, filter, priority and fail-fast rule and delegates the existing Rails job to one protected `bin/pm-managed-rails-test` helper. The unmanaged path runs the exact existing recipe. For a nonempty managed invocation the helper invokes the fixed owner-installed PM driver with `--rails` and reports its actual status. It must never execute a path from an environment variable, silently skip, or fall back to success when the bridge is invalid. The installed PM driver accepts authenticated live invocation responses only. A missing or skipped Rails job fails the managed push. Do not change global hook settings.
- The machine owner installs the reviewed PM version and a dedicated 32-byte key at `~/.pm-managed-native/bridge.key` (file 0600, real enclosing directory 0700, outside the checkout). The repository helper's PM path is an owner-controlled installed path, not candidate source. Use a clean, trusted worktree and the existing disposable local test database; external or ambiguous database environment is unsupported. This is not a sandbox for untrusted PR code.

## Run

After final source Review passes on the prepared head and preceding routed gates and the canonical QA evidence are recorded, retain the normal Review phase-result envelope with its checked source Review record, actual reviewer runtime and no test receipts. Keep the session in Review for the first attempt. With the canonical authority, delivery contract and prepared transaction already established, run:

```sh
node "$PM_PLUGIN_ROOT/scripts/managed-verified-push.js" \
  ".pm/dev-sessions/{slug}/session.json" "{checked-review-phase-result.json}"
```

The PM command journals authorized intent before Git starts. Git invokes a private one-command driver that calls the real installed pre-push hook with the original argv and stdin. The authenticated Rails bridge asks that exact PM process to execute the fixed locked Rails recipe; it never reports its own exit code as evidence. The driver cannot return success until original Lefthook, fresh supplemental verification, the ordinary Dev Review result, full current gate checker and current attempt bindings all pass. Recheck exact HEAD, branch, base, remote URL, prior target tip, and authority at the end, immediately before allowing the update.

The command then observes the actual remote tip and uses the standard transaction reconciliation. An ambiguous transport exit remains observe-first, never an automatic retry. A dropped, failed, or non-applicable managed attempt is not grounds to push directly. Restore the ordinary full workflow, with every gate and test, if the route is unavailable before release; repair or reconcile any attempt already started. CI and merge protection continue to check the exact head and integration base.
