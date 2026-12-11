"use strict";

const path = require("node:path");
const { readProjectInput, writeProjectFileAtomic } = require("./project-file");
const {
  buildApproval,
  proposalApprovalSnapshotHash,
  proposalBytesHash,
  proposalContentHash,
} = require("./proposal-schema");
const {
  assertValidSession,
  verifySourceIdentity,
  verifySessionProposal,
  legacyApprovalDecision,
} = require("./groom-session-schema");

const MAX_BYTES = 2 * 1024 * 1024;

// Change the top-level JSON value token only. Existing formatting, escaped keys,
// string content, and any nested properties named lifecycle retain their bytes.
function approvedBytes(bytes, originalLifecycle) {
  const text = bytes.toString("utf8");
  const tokens = text.matchAll(/"(?:\\[\s\S]|[^"\\])*"|\[|\]|[{}:,]/g);
  let depth = 0;
  let previous = "";
  let range;
  for (const token of tokens) {
    const part = token[0];
    if (
      depth === 1 &&
      part === ":" &&
      previous.startsWith('"') &&
      JSON.parse(previous) === "lifecycle"
    ) {
      const value = tokens.next().value;
      if (range || !value || JSON.parse(value[0]) !== originalLifecycle)
        throw new Error("expected a single root lifecycle in the recorded reviewed proposal");
      range = [value.index, value.index + value[0].length];
    }
    if (part === "{" || part === "[") depth++;
    if (part === "}" || part === "]") depth--;
    previous = part;
  }
  if (!range || !Buffer.from(text).equals(bytes))
    throw new Error("invalid reviewed proposal encoding or lifecycle");
  return Buffer.from(text.slice(0, range[0]) + '"approved"' + text.slice(range[1]));
}

// The CLI holds the canonical Groom session lock. Its recorded decision authorizes
// this one lifecycle change; this operation never records an approval or writes grants.
function applyApprovedProposal(session, sessionPath) {
  assertValidSession(session);
  if (
    session.phase !== "handoff" ||
    session.status !== "approved" ||
    session.approval?.status !== "approved" ||
    !session.proposal ||
    !session.context.artifact_repo_root
  )
    throw new Error(
      "apply-approval requires a recorded human approval awaiting handoff in the owned Groom worktree"
    );
  verifySourceIdentity(session);
  const decision = session.approval,
    reviewed = session.proposal;
  const root = session.context.artifact_repo_root;
  const relative = path.relative(root, reviewed.json_path);
  if (
    !relative.endsWith(path.join("backlog", "proposals", session.slug + ".json")) ||
    path.basename(path.dirname(path.dirname(reviewed.json_path))) !== "backlog"
  )
    throw new Error("proposal must be the canonical backlog proposal for this session slug");
  const current = readProjectInput(root, relative, MAX_BYTES, { requireStablePath: true }).bytes;
  const isReviewed = proposalBytesHash(current) === reviewed.proposal_sha256;
  const retained = path.join(
    path.relative(session.source.repo_root, path.dirname(sessionPath)),
    "approval-input",
    reviewed.proposal_sha256.slice(7) + ".json"
  );
  const input = isReviewed
    ? current
    : readProjectInput(session.source.repo_root, retained, MAX_BYTES, { requireStablePath: true })
        .bytes;
  const proposal = JSON.parse(input);
  if (
    proposalBytesHash(input) !== reviewed.proposal_sha256 ||
    proposal.revision !== decision.proposal_revision ||
    proposal.revision !== reviewed.revision ||
    proposal.slug !== session.slug ||
    proposal.lifecycle !== reviewed.lifecycle ||
    reviewed.lifecycle !==
      (session.routing.required_phases.includes("review") ? "reviewed" : "draft") ||
    proposalContentHash(proposal) !== decision.proposal_hash ||
    reviewed.content_hash !== decision.proposal_hash ||
    proposalApprovalSnapshotHash(proposal) !== decision.proposal_snapshot_sha256
  )
    throw new Error(
      "reviewed bytes, revision, and proposal snapshot must match the recorded approval"
    );
  if (!proposal.review_contract) {
    const recorded = legacyApprovalDecision(
      session,
      decision.proposal_snapshot_sha256,
      decision.approved_by,
      decision.approved_at
    );
    if (decision.decision_id !== recorded.id || decision.decision_sha256 !== recorded.sha256)
      throw new Error("legacy proposal must match its recorded decision");
  }
  const output = approvedBytes(input, reviewed.lifecycle);
  if (!isReviewed && !output.equals(current))
    throw new Error("proposal bytes changed after approval");
  verifySessionProposal(
    session,
    {
      ...reviewed,
      proposal_sha256: proposalBytesHash(current),
      lifecycle: JSON.parse(current).lifecycle,
    },
    { requireCompleteReview: true }
  );
  // Validate the decision's identity and any already-bound grants against the intended
  // approved bytes before either the retained input or the proposal can be written.
  buildApproval(JSON.parse(output), output, {
    approvedBy: decision.approved_by,
    approvedAt: decision.approved_at,
    decisionId: decision.decision_id,
    decisionSha256: decision.decision_sha256,
    deliveryDelegation: decision.delivery_delegation || null,
    mergeAuthorization: decision.merge_authorization || null,
  });
  if (isReviewed) {
    writeProjectFileAtomic(session.source.repo_root, retained, input, {
      replace: false,
      acceptIdentical: true,
      fileMode: 0o600,
      directoryMode: 0o700,
      maxBytes: MAX_BYTES,
    });
    writeProjectFileAtomic(root, relative, output, {
      fileMode: 0o600,
      maxBytes: MAX_BYTES,
      finalAttestation: { path: relative, sha256: reviewed.proposal_sha256, maxBytes: MAX_BYTES },
    });
  }
  return {
    changed: isReviewed,
    proposal_path: reviewed.json_path,
    revision: reviewed.revision,
    content_sha256: decision.proposal_hash,
    proposal_sha256: proposalBytesHash(output),
  };
}

module.exports = { applyApprovedProposal };
