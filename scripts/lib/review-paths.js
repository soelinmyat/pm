"use strict";

const { MAX_RECOVERY_ROUNDS } = require("./scoped-recovery");

const TARGET_RE =
  /^(\.pm\/dev-sessions\/[^/]+\/review)\/runs\/([a-z0-9]+(?:-[a-z0-9]+)*)\/round-([1-9][0-9]*)\/target\.json$/;

function reviewPathContext(targetPath, round, runId) {
  const match = String(targetPath || "").match(TARGET_RE);
  if (!match || Number(match[3]) !== round || round > MAX_RECOVERY_ROUNDS)
    throw new Error(
      `target path must equal .pm/dev-sessions/{slug}/review/runs/{run-id}/round-${round}/target.json`
    );
  if (runId && match[2] !== runId)
    throw new Error(`target run directory must equal run_id ${runId}`);
  return {
    canonicalRoot: match[1],
    evidenceRoot: `${match[1]}/runs/${match[2]}`,
    runId: match[2],
  };
}

function reviewRootFromTargetPath(targetPath, round) {
  return reviewPathContext(targetPath, round).evidenceRoot;
}

function expectedReviewPath(reviewRoot, round, kind, options = {}) {
  const roundRoot = `${reviewRoot}/round-${round}`;
  if (kind === "target") return `${roundRoot}/target.json`;
  if (kind === "result") {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(options.workerId || ""))
      throw new Error("result path requires a kebab-case worker ID");
    return `${roundRoot}/results/${options.workerId}.json`;
  }
  if (kind === "decisions") return `${roundRoot}/decisions.json`;
  if (kind === "adjudication") return `${roundRoot}/adjudication.json`;
  if (kind === "adjudication-prompt") return `${roundRoot}/adjudication/prompt.txt`;
  if (kind === "adjudication-output") return `${roundRoot}/adjudication/output.txt`;
  if (options.stage === "draft") {
    if (kind === "report") return `${roundRoot}/draft-report.json`;
    if (kind === "human") return `${roundRoot}/draft-report.html`;
  }
  const canonical = options.outcome === "passed";
  const canonicalRoot = options.canonicalRoot || reviewRoot;
  if (kind === "report") return `${canonical ? canonicalRoot : roundRoot}/report.json`;
  if (kind === "human") return `${canonical ? canonicalRoot : roundRoot}/report.html`;
  throw new Error(`unknown Review evidence kind ${kind}`);
}

function expectedPriorReportPath(reviewRoot, round) {
  if (!Number.isInteger(round) || round < 2 || round > MAX_RECOVERY_ROUNDS)
    throw new Error(`prior report path requires review round 2 through ${MAX_RECOVERY_ROUNDS}`);
  return `${reviewRoot}/round-${round - 1}/report.json`;
}

function requireReviewPath(actual, expected, label = "Review evidence") {
  if (actual !== expected) throw new Error(`${label} path must equal ${expected}`);
  return actual;
}

module.exports = {
  expectedPriorReportPath,
  expectedReviewPath,
  requireReviewPath,
  reviewPathContext,
  reviewRootFromTargetPath,
};
