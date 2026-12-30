"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { runGit } = require("../loop-git");
const { loadDevSession } = require("./dev-session-location");
const { checkDesignDirector } = require("./design-director-report");
const { readProjectInput } = require("./project-file");
const { withReleaseTransactionLock } = require("./release-transaction-lock");
const { acquireOwnedLock } = require("./owned-lock");
const { observeUnpublishedBranch } = require("./dev-design-publication");
const { assertDesignRecoveryTransaction } = require("./dev-recovery-transaction");
const { resetDownstreamCertification } = require("./dev-qa-recovery");
const { MAX_RECOVERY_ROUNDS } = require("./scoped-recovery");
const { appendTransition } = require("./workflow-runtime/records");
const { writeSession, RUNNER_VERSION, verifyRfcSidecarIdentity } = require("./dev-session-schema");

const PHASE = "design-critique";

function withDesignRecoveryLocks(transactionPath, fn) {
  return withReleaseTransactionLock(transactionPath, () => {
    // Reserve the coordinator's lease while observing and withdrawing gates.
    // Even a stale or malformed owner is ambiguous here: never reclaim it.
    const unlock = acquireOwnedLock(
      path.join(path.dirname(transactionPath), "native-push.owner.lock"),
      {
        attempts: 1,
        reclaimAbandoned: false,
        timeoutMessage: "native push invocation is still owned; Design recovery cannot proceed",
      }
    );
    try {
      return fn();
    } finally {
      unlock();
    }
  });
}

// The caller holds the Dev session lock. Keep the release transaction locked
// through the state change so publication cannot race the withdrawal.
function reopenDesign({ sessionPath, commit, reason }) {
  const { path: canonical, value: session } = loadDevSession(process.cwd(), { sessionPath });
  const root = fs.realpathSync(session.source.worktree);
  const discovered = loadDevSession(root, { slug: session.slug });
  if (fs.realpathSync(canonical) !== fs.realpathSync(discovered.path))
    throw new Error("design recovery requires the canonical Dev session");
  verifyRfcSidecarIdentity(
    session.task.rfc_sidecar,
    session.task.design_context,
    session.task.work_units,
    {
      previewSourceRoot: session.task.preview_source_root,
    }
  );
  const relative = `.pm/dev-sessions/${session.slug}/ship/release-transaction.json`;
  const transactionPath = path.join(root, relative);
  // Check the project-relative ancestors before the transaction lock creates
  // its directory. A missing transaction is normal before Ship.
  try {
    readProjectInput(root, relative, 8 * 1024 * 1024);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return withDesignRecoveryLocks(transactionPath, () => {
    let unpublished;
    if (fs.lstatSync(transactionPath, { throwIfNoEntry: false })) {
      const transaction = JSON.parse(readProjectInput(root, relative, 8 * 1024 * 1024).bytes);
      unpublished = assertDesignRecoveryTransaction(transaction, session, commit, (source) =>
        observeUnpublishedBranch(source, root)
      );
    }
    if (
      session.status !== "active" ||
      !["qa", "review", "ship"].includes(session.phase) ||
      session.blockers.some((b) => !b.resolved_at) ||
      !session.routing.required_phases.includes(PHASE) ||
      !session.authority.local_writes ||
      session.candidate.external_effect_started_at ||
      session.candidate.route !== "comprehensive" ||
      session.candidate.state !== "implementation"
    )
      throw new Error(
        "design recovery requires an active downstream phase before candidate delivery"
      );
    if (
      !reason?.trim() ||
      !/^[a-f0-9]{40}$/.test(commit) ||
      runGit(["branch", "--show-current"], root) !== session.source.branch ||
      runGit(["rev-parse", "HEAD"], root) !== commit
    )
      throw new Error("design recovery requires a reason and the exact session branch HEAD");
    const evidence = session.evidence[PHASE];
    const history = evidence?.recovery_history || [];
    const anchor = history.at(-1);
    if (
      !anchor ||
      anchor.outcome !== "passed" ||
      evidence.commit !== anchor.commit ||
      !anchor.report.path.startsWith(
        `.pm/dev-sessions/${session.slug}/design-critique/director/`
      ) ||
      history.length >= MAX_RECOVERY_ROUNDS ||
      anchor.commit === commit
    )
      throw new Error(
        "design recovery requires an earlier approved Director report and remaining review capacity"
      );
    runGit(["merge-base", "--is-ancestor", anchor.commit, commit], root);
    const checked = checkDesignDirector({
      root,
      reportPath: anchor.report.path,
      commit: anchor.commit,
      runId: session.run_id,
    });
    if (
      !checked.ok ||
      checked.outcome !== "passed" ||
      checked.run_id !== anchor.run_id ||
      checked.review !== anchor.round ||
      checked.report_sha256 !== anchor.report.sha256
    )
      throw new Error("prior Design Director approval no longer matches its retained anchor");
    const now = new Date().toISOString();
    const priorPhase = session.phase;
    session.evidence[PHASE] = {
      commit: null,
      records: [],
      recorded_at: now,
      recovery_history: history,
    };
    const qa = session.evidence.qa;
    if (qa) {
      session.evidence.qa = { commit: null, records: [], recorded_at: now };
      for (const key of ["qa_run_count", "qa_run_anchors"])
        if (Object.hasOwn(qa, key)) session.evidence.qa[key] = qa[key];
    }
    resetDownstreamCertification(session, now);
    session.phase = PHASE;
    session.phase_attempt =
      Math.max(
        anchor.attempt,
        ...session.attempts.filter((a) => a.phase === PHASE).map((a) => a.attempt)
      ) + 1;
    session.updated_at = now;
    appendTransition(session.history, {
      priorPhase,
      nextPhase: PHASE,
      reason: `Reopened Design Director review: ${reason}`,
      result: {
        commit,
        previous: anchor.report,
        reason,
        ...(unpublished ? { unpublished } : {}),
      },
      timestamp: now,
      runnerVersion: RUNNER_VERSION,
    });
    writeSession(canonical, session);
    return session;
  });
}
module.exports = { reopenDesign };
