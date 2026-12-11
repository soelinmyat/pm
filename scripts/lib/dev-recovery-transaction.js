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
    !emptyGeneration(tx)
  )
    reject();
}

// Product scope replacement remains unavailable after any delivery activity.
function assertUnpublishedTransaction(tx, session, commit) {
  validateCurrent(tx, session, commit);
  if (!tx.history.every(emptyGeneration)) reject();
}

function absentPush(tx, generation) {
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
    Object.values(evidence).some((record) => record && record.commit !== prepared_commit) ||
    Object.keys(effects).length !== 1 ||
    !effects.push
  )
    return false;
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
        attempt.observation?.remote_ref_absent === true &&
        attempt.observation.remote_tip === null &&
        isDeepStrictEqual(attempt.observation.target, push.target)
    )
  );
}
function assertDesignRecoveryTransaction(tx, session, commit, observe) {
  validateCurrent(tx, session, commit);
  if (tx.history.length !== tx.generation - 1) reject();
  const prior = tx.history.filter((entry) => !emptyGeneration(entry));
  if (!prior.length) return null;
  if (!prior.every((entry) => absentPush(tx, entry))) reject();
  return observe(tx.source);
}
module.exports = { assertUnpublishedTransaction, assertDesignRecoveryTransaction };
