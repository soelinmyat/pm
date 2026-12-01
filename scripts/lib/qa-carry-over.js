"use strict";

// QA exercises the branch's behaviour at one commit. Merging the delivery base
// afterwards brings in code that already passed its own delivery, plus any
// conflict resolution, which Review certifies on its own and the test suite
// runs over at HEAD. So a QA pass carries across commits that are all merges
// from the base. Any other commit between the QA commit and HEAD is new branch
// work and needs a new QA run.

const { baseCommitCandidates, baseMergeParents, firstParentPath } = require("./review-freshness");

const SHA_RE = /^[0-9a-f]{40,64}$/;

function sessionBaseRef(session) {
  const branch = session?.source?.default_branch;
  if (typeof branch !== "string" || branch.length === 0) return null;
  return `${session.source.delivery_remote || "origin"}/${branch}`;
}

// The commit a QA report was produced at, or null when it cannot be read.
// Goes through the canonical bounded reader, so an oversized or special file
// is refused here exactly as the full report check would refuse it.
function qaReportCommit(reportPath) {
  try {
    const { readCanonicalQaReport } = require("./qa-report-schema");
    const commit = JSON.parse(readCanonicalQaReport(reportPath).toString("utf8"))?.commit;
    return typeof commit === "string" && SHA_RE.test(commit) ? commit : null;
  } catch {
    return null;
  }
}

// { ok, merges, reason }: ok when every first-parent commit after `fromCommit`
// up to `toCommit` is a merge whose second parent is on the delivery base.
function qaCarriesOver({ session, fromCommit, toCommit, authoritativeBaseCommit = null }) {
  if (fromCommit === toCommit) return { ok: true, merges: 0, reason: "same commit" };
  const root = session?.source?.worktree;
  if (typeof root !== "string" || root.length === 0)
    return { ok: false, merges: 0, reason: "session has no worktree to read history from" };
  try {
    const bases = baseCommitCandidates(root, {
      authoritativeBaseCommit,
      baseRef: sessionBaseRef(session),
    });
    if (bases.length === 0)
      return { ok: false, merges: 0, reason: "the delivery base is not known in this clone" };
    const between = firstParentPath(root, fromCommit, toCommit);
    if (!between || between.length === 0)
      return {
        ok: false,
        merges: 0,
        reason: `${toCommit.slice(0, 12)} does not follow QA commit ${fromCommit.slice(0, 12)} along first parents`,
      };
    const other = between.find((commit) => !baseMergeParents(root, commit, bases));
    if (other)
      return {
        ok: false,
        merges: 0,
        reason: `${other.slice(0, 12)} is not a merge from the delivery base`,
      };
    return {
      ok: true,
      merges: between.length,
      reason: `${between.length} merge(s) from the base`,
    };
  } catch (error) {
    return { ok: false, merges: 0, reason: error.message };
  }
}

module.exports = { qaCarriesOver, qaReportCommit, sessionBaseRef };
