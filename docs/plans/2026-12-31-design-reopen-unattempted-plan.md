---
title: "Design recovery with an unattempted ordinary push plan"
created: 2026-12-31
updated: 2026-12-31
---

# Design recovery with an unattempted ordinary push plan

Design reopening previously required an empty current effect set. Planning an ordinary push before fresh Design review therefore blocked that review even when the plan had never executed and had no certification.

## Bounded recovery

Permit the existing `reopen-design` operation to retain exactly one ordinary push whose status is `planned`, attempts are empty and receipt is null. Its entire target must equal the transaction remote, repository, branch and prepared commit. Existing canonical session/run/branch/HEAD checks, comprehensive candidate eligibility, uncertified-current-generation checks and archived absence validation remain mandatory. The current plan triggers a fresh exact push-URL branch query and all-state PR query even without prior generations.

Hold the existing session and transaction locks and reserve the native push owner's lease through observation and session write. Any existing owner, including stale, malformed or symbolic-link ownership, blocks recovery without reclamation. An interruption while owning that lease remains fail-closed and requires the owning recovery workflow; this change does not add owner cleanup.

The release transaction is never written. All plans, idempotency keys and historical attempts remain unchanged. Design/QA/Review certification is withdrawn using the existing reset; a fresh Director run and downstream gates remain required. Scope replacement, managed current plans, attempted current pushes and optimized delivery receive no new permission.

## Why retain the plan

An explicit cancel/unplan would require a new journal lifecycle and replay contract. It is unnecessary: a plan supplies no execution authority or certification, and the existing Ship delivery checks require current gates before publication. Preserving the plan and journal is smaller and keeps the original intent visible without fabricating an absent attempt.

## Verification

Synthetic regression reproduces the original empty-effect rejection before the fix. Coverage includes generation 3 with six independently recorded absent managed attempts, a current ordinary plan with zero attempts, generation 1 without history, identity and certification conflicts, attempted/verified/managed plans, authoritative remote-present or unavailable observations, owner and session/transaction contention, unchanged journal bytes, withdrawal of gates and rejection of the old Director approval. Existing scope-replacement and publication recovery regressions remain applicable. No consumer transaction or installed plugin cache is changed.

Release preparation also requires explicit 1.16.31 entries in the existing ordinary, sparse and file-label producer compatibility registries. Capture collection and evidence bytes are unchanged. Retain the released 1.16.30 lineage and reject the unregistered 1.16.32 producer; regression tests bind both cases without rewriting existing evidence.
