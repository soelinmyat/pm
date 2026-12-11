"use strict";

const { transactionIssues } = require("./release-transaction-schema");

// Earlier generations may already have published even after their active effects are cleared.
function assertUnpublishedTransaction(tx, session, commit) {
  if (
    transactionIssues(tx).length ||
    tx.run_id !== session.run_id ||
    tx.slug !== session.slug ||
    tx.source.head_branch !== session.source.branch ||
    tx.source.base_branch !== session.source.default_branch ||
    tx.source.delivery_remote !== session.source.delivery_remote ||
    tx.release.prepared_commit !== commit ||
    tx.release.tag_created ||
    [tx, ...tx.history].some(
      (generation) =>
        Object.keys(generation.effects).length ||
        generation.pr_body_attestation ||
        Object.values(generation.evidence).some(Boolean)
    )
  )
    throw new Error(
      "recovery requires an uncertified current release with no prior delivery effects"
    );
}

module.exports = { assertUnpublishedTransaction };
