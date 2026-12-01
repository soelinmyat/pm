---
name: Conflict Check
order: 2
description: Check if branch is behind default branch and resolve merge conflicts
---

## Check & Fix Conflicts

<!-- telemetry step: conflict-check -->

## Goal

Ensure the branch is up to date with `{DEFAULT_BRANCH}` and free of merge conflicts before review.

## How

Fetch the contracted default branch, measure divergence, and resolve any merge through the repository's documented verification path.

### Check if branch is behind {DEFAULT_BRANCH}

Run: `git fetch origin {DEFAULT_BRANCH} && git log HEAD..origin/{DEFAULT_BRANCH} --oneline`

**If no output:** Branch is up to date with {DEFAULT_BRANCH}. Continue to the next step.

**If there are commits behind:**

1. Merge {DEFAULT_BRANCH} into the branch:
   ```bash
   git merge origin/{DEFAULT_BRANCH}
   ```

2. **If merge succeeds cleanly:** Continue to the next step.

3. **If merge has conflicts:**
   - Run `git diff --name-only --diff-filter=U` to list conflicted files
   - **If a lockfile is conflicted** (`pnpm-lock.yaml`, `yarn.lock`, `Gemfile.lock`, `package-lock.json`): Accept either side, then regenerate with the project's install command (from AGENTS.md or convention detection). Do NOT manually resolve lockfile conflicts.
   - For each other conflicted file:
     - Read the file and understand both sides of the conflict
     - Resolve the conflict preserving the intent of both changes
     - Stage the resolved file: `git add [file]`
   - Commit the merge: `git commit -m "merge: resolve conflicts with {DEFAULT_BRANCH}"`
   - Run relevant verification commands for the resolved files (see AGENTS.md)
   - If tests fail after resolution, fix and amend the merge commit

Merging `{DEFAULT_BRANCH}` can keep existing Review and QA evidence usable, so do not rebase or squash the merge away. After a clean merge, `review-delta.js check` normally accepts the new HEAD with no reviewer. After a conflicted merge, `review-delta.js build` prepares one supplement over the conflict resolution alone; review and record it as usual. Both follow the eligibility rules in `skills/review/references/delta-supplement.md` § Merges from the delivery base (50 added lines, certified paths, two supplements, Git 2.38+); when Build or Check refuses the merge, run a full Review round. QA carries across the merge (`skills/dev/references/qa.md` § Merges from the delivery base); verification is rerun at the new HEAD.

Once the branch is current with `{DEFAULT_BRANCH}` — or conflicts are resolved, committed, and verified with tests — proceed to the review gate.

## Done-when

The feature branch is current enough for review, every conflict is resolved with intent preserved, the resolution is committed, and affected verification passes.

**Advance:** proceed to Step 3 (Review Gate).
