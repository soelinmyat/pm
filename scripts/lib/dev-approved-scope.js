"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const { findGitRoot, runGit } = require("../loop-git");
const { readProjectInput, writeProjectFileAtomic } = require("./project-file");
const { assertValidSession: assertValidGroomSession } = require("./groom-session-schema");
const { readApprovedProposal } = require("./proposal-schema");
const { verifyRfcApproval } = require("./rfc-approval-audit");
const { verifyProposalIdentity } = require("./rfc-session-schema");
const { rfcIssuesToDevWorkUnits } = require("./rfc-work-units");
const { assertUnpublishedTransaction } = require("./dev-recovery-transaction");
const {
  buildSessionLedger,
  readMergeRevocations,
  applyRevocationRecord,
} = require("./merge-authorization");
const { withReleaseTransactionLock } = require("./release-transaction-lock");
const { loadDevSession } = require("./dev-session-location");
const { appendTransition } = require("./workflow-runtime/records");
const {
  advanceDecisionVersion,
  validateSession,
  verifyRfcReadinessProvenance,
  verifyRfcSidecarIdentity,
  writeSession,
  RUNNER_VERSION,
} = require("./dev-session-schema");

function sha(bytes) {
  return "sha256:" + crypto.createHash("sha256").update(bytes).digest("hex");
}

function assertScopeRevision(session, prior, identity) {
  if (
    !prior ||
    prior.slug !== session.slug ||
    identity.slug !== prior.slug ||
    prior.proposal_id !== identity.proposal_id ||
    !Number.isInteger(prior.revision) ||
    !Number.isInteger(identity.revision) ||
    identity.revision <= prior.revision ||
    identity.content_sha256 === prior.content_sha256 ||
    identity.decision_id === prior.decision_id
  )
    throw new Error(
      "scope replacement requires a newly approved higher revision of the same bound product proposal"
    );
}

function approvedScope(session, options) {
  const prior = session.task.proposal || session.merge_authorization?.proposal;
  if (!prior || !session.task.rfc_sidecar || session.task.native)
    throw new Error("scope replacement needs an existing local product decision and RFC binding");
  const bound = session.task.rfc_sidecar;
  const sidecarPath = fs.realpathSync(bound.path);
  const verified = verifyRfcApproval({
    sidecarPath,
    slug: session.slug,
    archiveRepoRoot: session.source.repo_root,
  });
  if (
    bound.sha256 === verified.sidecar_sha256 ||
    verified.sidecar_sha256 !== options.expectedSidecarSha256
  )
    throw new Error("supply the exact new approved RFC sidecar digest");
  const context = verified.archived.context;
  const identity = context.proposal_identity;
  if (!identity?.trusted_approval || !identity.decision_id || !identity.decision_sha256)
    throw new Error("the completed revised RFC must bind an explicit product decision");
  assertScopeRevision(session, prior, identity);
  verifyProposalIdentity(verified.archived);
  const proposalPath = fs.realpathSync(context.proposal_path);
  if (
    fs.realpathSync(options.proposal) !== proposalPath ||
    fs.realpathSync(prior.path) !== proposalPath
  )
    throw new Error("revised RFC must use the same canonical product proposal path");
  const previewSourceRoot = context.preview_source_root || undefined;
  const { contract, approval, kind } = readApprovedProposal(proposalPath, {
    projectRoot: findGitRoot(path.dirname(proposalPath)),
    previewSourceRoot,
    expectedDecision: { id: identity.decision_id, sha256: identity.decision_sha256 },
    requireCurrentPrototypeIdentity: true,
    requireExperienceClassification: true,
  });
  const match = /^groom-approval:(groom_[A-Za-z0-9_-]+)$/.exec(approval.decision_id);
  if (!match) throw new Error("revised scope requires a current Groom approval");
  const archivePath = `.pm/groom-sessions/completed/${session.slug}/${match[1]}/session.json`;
  const groom = JSON.parse(
    readProjectInput(session.source.repo_root, archivePath, 4 * 1024 * 1024).bytes
  );
  assertValidGroomSession(groom);
  if (
    fs.realpathSync(groom.source.repo_root) !== fs.realpathSync(session.source.repo_root) ||
    groom.proposal?.content_hash !== contract.content_sha256 ||
    groom.proposal?.revision !== contract.revision ||
    groom.slug !== session.slug ||
    groom.run_id !== match[1] ||
    groom.status !== "complete" ||
    groom.approval?.status !== "approved" ||
    groom.approval.approved_by !== approval.approved_by ||
    groom.approval.proposal_hash !== contract.content_sha256 ||
    groom.approval.proposal_revision !== contract.revision ||
    groom.approval.decision_sha256 !== approval.decision_sha256 ||
    groom.approval.decision_id !== approval.decision_id
  )
    throw new Error(
      "revised product approval must match its completed human-approved Groom session"
    );
  const bytes = fs.readFileSync(sidecarPath);
  if (sha(bytes) !== verified.sidecar_sha256)
    throw new Error("revised RFC changed during validation");
  const sidecar = JSON.parse(bytes);
  if (
    contract.size !== session.task.size ||
    !isDeepStrictEqual(sidecar.design_context, contract.design_context)
  )
    throw new Error("new scope needs matching approved design and the same routed task size");
  const units = rfcIssuesToDevWorkUnits(sidecar, {
    repoRoot: verified.artifact_repo_root,
    previewSourceRoot,
  });
  assertScopeEnvelope(session, units);
  return {
    prior,
    contract,
    units,
    mergeRecord: approval.merge_authorization,
    previewSourceRoot,
    approvalRun: verified.approval.run_id,
    identity: {
      path: proposalPath,
      kind,
      trusted_approval: true,
      proposal_id: contract.proposal_id,
      slug: contract.slug,
      revision: contract.revision,
      lifecycle: contract.lifecycle,
      content_sha256: contract.content_sha256,
      approved_proposal_sha256: approval.proposal_sha256,
      decision_id: approval.decision_id,
      decision_sha256: approval.decision_sha256,
    },
    sidecar: { ...bound, sha256: verified.sidecar_sha256, schema_version: sidecar.schema_version },
  };
}

function revisedSession(session, pkg, binding, now) {
  const next = advanceDecisionVersion(
    session,
    session.routing.decision_version,
    `Replaced ${pkg.prior.decision_id} with ${pkg.identity.decision_id} (${pkg.identity.content_sha256}); approved RFC ${pkg.approvalRun}. Prior session snapshot ${binding}.`,
    { now }
  );
  next.task.proposal = pkg.identity;
  next.task.reference = pkg.sidecar.path;
  next.task.rfc_sidecar = pkg.sidecar;
  delete next.task.rfc_contract_history; // Previous completed RFC lineage is retained in the bound snapshot.
  next.task.work_units = pkg.units;
  next.task.design_context = pkg.contract.design_context;
  if (pkg.previewSourceRoot) next.task.preview_source_root = pkg.previewSourceRoot;
  else delete next.task.preview_source_root;
  next.task.acceptance_criteria = pkg.contract.acceptance_criteria.map(
    (c) => `${c.id}: Given ${c.given}, when ${c.when}, then ${c.then}`
  );
  // A standing grant belongs to one product decision. Re-establish delivery authority against the replacement.
  delete next.merge_authorization;
  if (pkg.mergeRecord)
    next.merge_authorization = applyRevocationRecord(
      buildSessionLedger(pkg.mergeRecord, pkg.identity),
      readMergeRevocations(pkg.identity.path)
    );
  for (const action of ["push_feature_branch", "create_pr", "merge", "tracker_updates"])
    next.authority[action] = false;
  for (const phase of [
    "readiness",
    "implementation",
    "design-critique",
    "qa",
    "review",
    "ship",
    "retro",
  ]) {
    const prev = next.evidence[phase];
    if (!prev) continue;
    next.evidence[phase] = { commit: null, records: [], recorded_at: now };
    for (const field of ["recovery_history", "qa_run_count", "qa_run_anchors"]) {
      if (Object.hasOwn(prev, field)) next.evidence[phase][field] = prev[field];
    }
  }
  next.phase = "readiness";
  next.phase_attempt =
    Math.max(0, ...next.attempts.filter((a) => a.phase === next.phase).map((a) => a.attempt)) + 1;
  appendTransition(next.history, {
    priorPhase: session.phase,
    nextPhase: next.phase,
    reason: `Revalidate approved scope revision ${pkg.identity.revision}; prior session ${binding}`,
    result: { previous: binding, decision: pkg.identity.decision_sha256, rfc: pkg.sidecar.sha256 },
    timestamp: now,
    runnerVersion: RUNNER_VERSION,
  });
  return next;
}

function retireScopeDocuments(src, wt, dir, binding, runId) {
  const files = [];
  for (const root of new Set([src, wt])) {
    for (const name of ["ship/delivery-contract.json", "gates.json"]) {
      const relative = dir + "/" + name;
      if (!fs.lstatSync(path.join(root, relative), { throwIfNoEntry: false })) continue;
      const document = readProjectInput(root, relative, 1024 * 1024).bytes;
      if (JSON.parse(document).run_id !== runId)
        throw new Error("prior delivery evidence belongs to another run");
      const copy = `${dir}/recovery/approved-scope/${binding.slice(7)}-${path.basename(name, ".json")}-${sha(document).slice(7)}.json`;
      files.push({ root, relative, copy, document });
    }
  }
  for (const file of files)
    writeProjectFileAtomic(src, file.copy, file.document, {
      replace: false,
      acceptIdentical: true,
      fileMode: 0o600,
      directoryMode: 0o700,
    });
  for (const file of files) fs.unlinkSync(path.join(file.root, file.relative));
}

// Material revisions can narrow the implementation inside the reviewed ownership and
// dependency envelope. Adding new units or surfaces requires fresh intake and risk routing.
function assertScopeEnvelope(session, units) {
  const byId = new Map(session.task.work_units.map((unit) => [unit.id, unit]));
  for (const unit of units) {
    const prior = byId.get(unit.id);
    if (
      !prior ||
      !unit.owns.every((owned) => prior.owns.includes(owned)) ||
      !unit.depends_on.every((id) => prior.depends_on.includes(id))
    )
      throw new Error("wider work-unit ownership or dependencies require fresh risk routing");
  }
}

function rebindScope(options) {
  const located = loadDevSession(process.cwd(), { sessionPath: options.sessionPath });
  const session = located.value;
  const src = fs.realpathSync(session.source.repo_root);
  const wt = fs.realpathSync(session.source.worktree);
  const dir = `.pm/dev-sessions/${session.slug}`;
  if (
    fs.realpathSync(located.path) !== fs.realpathSync(path.join(src, dir, "session.json")) ||
    fs.realpathSync(loadDevSession(wt, { slug: session.slug }).path) !==
      fs.realpathSync(located.path)
  )
    throw new Error("scope replacement requires the canonical Dev session");
  if (
    !session.authority.local_writes ||
    session.blockers.some((b) => !b.resolved_at) ||
    session.status !== "active" ||
    !["design-critique", "qa", "review"].includes(session.phase) ||
    session.candidate.route !== "comprehensive" ||
    session.candidate.state !== "implementation" ||
    session.candidate.external_effect_started_at ||
    session.routing.review_mode !== "full" ||
    !["tdd", "design-critique", "qa", "review", "verification"].every((gate) =>
      session.routing.required_gates.includes(gate)
    ) ||
    !["readiness", "implementation", "design-critique", "qa", "review"].every((k) =>
      session.routing.required_phases.includes(k)
    )
  )
    throw new Error("scope replacement requires an active unpublished full-review workflow");
  const tx = path.join(wt, dir, "ship", "release-transaction.json");
  try {
    readProjectInput(wt, dir + "/ship/release-transaction.json", 8 * 1024 * 1024);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return withReleaseTransactionLock(tx, () => {
    const relTx = dir + "/ship/release-transaction.json";
    if (src !== wt && fs.lstatSync(path.join(src, relTx), { throwIfNoEntry: false }))
      throw new Error("a second release transaction requires reconciliation");
    if (fs.lstatSync(tx, { throwIfNoEntry: false }))
      assertUnpublishedTransaction(
        JSON.parse(readProjectInput(wt, relTx, 8 * 1024 * 1024).bytes),
        session,
        options.commit
      );
    const bytes = readProjectInput(src, dir + "/session.json", 4 * 1024 * 1024).bytes;
    const binding = sha(bytes);
    if (binding !== options.expectedSessionSha256)
      throw new Error("Dev session changed; inspect the latest binding");
    if (
      runGit(["rev-parse", "HEAD"], wt) !== options.commit ||
      runGit(["branch", "--show-current"], wt) !== session.source.branch ||
      runGit(["status", "--porcelain"], wt)
    )
      throw new Error(
        "scope replacement requires the clean current feature branch and exact commit"
      );
    const pkg = approvedScope(session, options);
    const next = revisedSession(session, pkg, binding, new Date().toISOString());
    const errors = validateSession(next);
    if (errors.length) throw new Error("invalid revised scope session: " + errors[0].message);
    verifyRfcSidecarIdentity(
      next.task.rfc_sidecar,
      next.task.design_context,
      next.task.work_units,
      { previewSourceRoot: next.task.preview_source_root }
    );
    verifyRfcReadinessProvenance(next);
    const snapshot = `${dir}/recovery/approved-scope/${binding.slice(7)}.json`;
    writeProjectFileAtomic(src, snapshot, bytes, {
      replace: false,
      acceptIdentical: true,
      fileMode: 0o600,
      directoryMode: 0o700,
    });
    retireScopeDocuments(src, wt, dir, binding, session.run_id);
    writeSession(located.path, next);
    return {
      phase: next.phase,
      decision_version: next.routing.decision_version,
      proposal: pkg.identity,
      snapshot,
    };
  });
}

module.exports = {
  rebindScope,
  assertScopeRevision,
  revisedSession,
  assertPreparedTransaction: assertUnpublishedTransaction,
  assertScopeEnvelope,
  retireScopeDocuments,
};
