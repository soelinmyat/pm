"use strict";
const { isDeepStrictEqual } = require("node:util");
const { transactionIssues } = require("./release-transaction-schema");

function reject() {
  throw new Error(
    "recovery requires an uncertified current release with no prior delivery effects"
  );
}
function emptyGeneration(generation) {
  return (
    !Object.keys(generation.effects).length &&
    !generation.pr_body_attestation &&
    !Object.values(generation.evidence).some(Boolean)
  );
}
function validateCurrent(tx, session, commit) {
  if (
    transactionIssues(tx).length ||
    tx.run_id !== session.run_id ||
    tx.slug !== session.slug ||
    tx.source.head_branch !== session.source.branch ||
    tx.source.base_branch !== session.source.default_branch ||
    tx.source.delivery_remote !== session.source.delivery_remote ||
    tx.release.prepared_commit !== commit ||
    tx.release.tag_created ||
    tx.pr_body_attestation ||
    Object.values(tx.evidence).some(Boolean)
  )
    reject();
}

// Product scope replacement remains unavailable after any delivery activity.
function assertUnpublishedTransaction(tx, session, commit) {
  validateCurrent(tx, session, commit);
  if (!emptyGeneration(tx) || !tx.history.every(emptyGeneration)) reject();
}

function unattemptedOrdinaryPush(tx) {
  const push = tx.effects.push;
  return (
    Object.keys(tx.effects).length === 1 &&
    push?.status === "planned" &&
    push.attempts.length === 0 &&
    push.verified_receipt === null &&
    isDeepStrictEqual(push.target, {
      remote: tx.source.delivery_remote,
      repository: tx.source.repository,
      branch: tx.source.head_branch,
      commit: tx.release.prepared_commit,
    })
  );
}

function confirmsAbsence(target, observation) {
  if (target.managed_native) {
    // The native coordinator records the exact ref and nests the observed tip.
    return isDeepStrictEqual(observation, {
      target,
      ref: "refs/heads/" + target.branch,
      receipt: { remote_tip: null },
    });
  }
  // Legacy observers recorded the successful exact-ref query instead of a
  // flag. Compare the entire record as data. Never run the archived command.
  if (!Object.hasOwn(observation ?? {}, "remote_ref_absent")) {
    return isDeepStrictEqual(observation, {
      target,
      remote_tip: null,
      command: `git ls-remote ${target.remote} refs/heads/${target.branch}`,
      exit_code: 0,
    });
  }
  return (
    observation?.remote_ref_absent === true &&
    observation.remote_tip === null &&
    isDeepStrictEqual(observation.target, target)
  );
}

function unpublishedGeneration(tx, generation) {
  const { effects, evidence, prepared_commit } = generation;
  // Revalidate archived effects and their idempotency keys against their own
  // generation. The outer transaction schema validates only the archive shape.
  const historical = {
    ...tx,
    generation: generation.generation,
    release: { ...tx.release, prepared_commit },
    effects,
    evidence,
    history: [],
  };
  if (
    transactionIssues(historical).length ||
    generation.pr_body_attestation ||
    evidence.candidate ||
    Object.values(evidence).some((record) => record && record.commit !== prepared_commit)
  )
    return false;

  // Integrating the base can supersede a QA binding before a push is planned.
  // This is history only; it never supplies current certification.
  if (!Object.keys(effects).length) {
    return Boolean(evidence.qa && !evidence.review && !evidence.verification);
  }
  if (Object.keys(effects).length !== 1 || !effects.push) return false;
  const push = effects.push;
  return (
    push.status === "planned" &&
    push.verified_receipt === null &&
    push.attempts.length > 0 &&
    push.attempts.every(
      (attempt) =>
        attempt.status === "not-observed" &&
        attempt.classification === "observation" &&
        attempt.receipt === null &&
        confirmsAbsence(push.target, attempt.observation)
    )
  );
}
function assertDesignRecoveryTransaction(tx, session, commit, observe) {
  validateCurrent(tx, session, commit);
  const planned = unattemptedOrdinaryPush(tx);
  if (!emptyGeneration(tx) && !planned) reject();
  if (tx.history.length !== tx.generation - 1) reject();
  const prior = tx.history.filter((entry) => !emptyGeneration(entry));
  if (!prior.length && !planned) return null;
  if (!prior.every((entry) => unpublishedGeneration(tx, entry))) reject();
  return observe(tx.source);
}
module.exports = { assertUnpublishedTransaction, assertDesignRecoveryTransaction };
