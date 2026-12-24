"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const {
  attributeValue,
  inspectHtmlArtifact,
  readEndTagAt,
  readStartTagAt,
  startTags,
} = require("../artifact-check.js");
const { verifyArtifactWorktreeOwnership } = require("../artifact-worktree.js");
const { escapeHtml } = require("../review-report.js");
const { extractSidecarHash, validateRfcSidecar } = require("../rfc-sidecar-check.js");
const { loadPhaseStep } = require("../step-loader.js");
const { findGitRoot, gitRelativePath, readGitFile, runGit } = require("../loop-git.js");
const { assertOwnsOnlyAmendment, assertMaintenanceAmendment } = require("./rfc-amendment.js");
const { isRfc3339DateTime: isIsoDate } = require("./iso-time.js");
const { markdownTableValue } = require("./session-scan.js");
const {
  readApprovedProposal,
  assertDeliveryDelegation,
  DELIVERY_BOUNDARIES,
} = require("./proposal-schema.js");
const { validateDesignContext } = require("./dev-work-units.js");
const { grantActions } = require("./workflow-runtime/authority.js");
const {
  assertAstraProfileIntegrity,
  assertRuntimeMatchesAstraProfile,
} = require("./workflow-runtime/model-profile.js");
const {
  createTransition,
  hashResult,
  isObject: isRecordObject,
  stableStringify,
} = require("./workflow-runtime/records.js");
const {
  evidenceRecordIssues,
  runtimeRecordIssues,
} = require("./workflow-runtime/result-envelope.js");
const RFC_MODEL_PROFILES = require("../../skills/rfc/references/model-profiles.json");

const PHASES = ["intake", "generation", "review", "approval", "handoff"];
const STATUSES = new Set([
  "active",
  "awaiting_approval",
  "approved",
  "maintained",
  "delegated",
  "blocked",
  "complete",
]);
const RESULT_STATUSES = new Set(["passed", "failed", "blocked"]);
const REQUIRED_REVIEW_LENSES = ["architecture-risk", "test-strategy", "maintainability"];
const AUTHORITY_ACTIONS = [
  "linear_create",
  "loop_approval",
  "open_browser",
  "start_implementation",
];

function emptyContext() {
  return {
    configured: false,
    source_kind: null,
    proposal_path: null,
    proposal_identity: null,
    delivery_delegation: null,
    design_context: null,
    linear_id: null,
    size: null,
    acceptance_criteria: [],
    artifact_repo_root: null,
    artifact_ownership: null,
    preview_source_root: null,
  };
}

function createSession(options) {
  if (!options?.slug || !options?.sourceDir) {
    throw new Error("createSession requires slug and sourceDir");
  }
  const sourceDir = path.resolve(options.sourceDir);
  let repoRoot;
  try {
    repoRoot = fs.realpathSync(findGitRoot(sourceDir));
  } catch {
    throw new Error(`source directory is not a Git worktree: ${sourceDir}`);
  }
  const now = options.now || new Date().toISOString();
  const session = {
    schema_version: 2,
    run_id: options.runId || `rfc_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`,
    slug: normalizeSlug(options.slug),
    status: "active",
    phase: "intake",
    phase_attempt: 1,
    created_at: now,
    updated_at: now,
    source: {
      repo_root: repoRoot,
      worktree: repoRoot,
      branch: gitValue(repoRoot, ["branch", "--show-current"], "detached"),
      base_commit: gitValue(repoRoot, ["rev-parse", "HEAD"], "unknown"),
    },
    context: emptyContext(),
    artifact: null,
    review: {
      status: "not_started",
      artifact_hash: null,
      rounds: 0,
      verdicts: [],
      reviewed_at: null,
    },
    approval: {
      status: "pending",
      approved_by: null,
      approved_at: null,
      artifact_hash: null,
    },
    authority: Object.fromEntries(AUTHORITY_ACTIONS.map((action) => [action, false])),
    authority_log: [],
    execution: {
      profile: options.profile || "inherit",
      runtime: options.runtime || "inline",
      model: options.model || "inherit",
      reasoning: options.reasoning || "inherit",
      mode: options.mode || "inherit",
      runtime_session_id: null,
      headless: options.headless ?? process.env.PM_LOOP_WORKER === "1",
    },
    attempts: [],
    blockers: [],
    history: [],
    migration: null,
    amendment: null,
  };
  assertValidSession(session);
  return session;
}

// Starts a new RFC run that amends a completed, approved run. The prior archive
// is never touched: the new run re-enters review with the approved artifact and
// changes only the declared execution details; product intent remains approved.
function createAmendmentSession(archived, options) {
  assertValidSession(archived);
  if (
    archived.status !== "complete" ||
    !["approved", "maintained", "delegated"].includes(archived.approval.status) ||
    !isObject(archived.artifact)
  ) {
    throw new Error("only a completed, approved RFC run can be amended");
  }
  if (!nonEmpty(options?.reason)) throw new Error("RFC amendment requires a reason");
  const issueNums = options.issueNums;
  if (!Array.isArray(issueNums) || issueNums.length === 0) {
    throw new Error("RFC amendment requires at least one declared issue number");
  }
  const kind = options.kind || "owns-only";
  if (!["owns-only", "maintenance"].includes(kind)) throw new Error("unknown RFC amendment kind");
  const approval = readCommittedApprovalAudit(archived);
  const priorSidecar = readCommittedSidecar(archived.artifact);
  const knownNums = (priorSidecar.issues || []).map((item) => item?.num);
  for (const num of issueNums) {
    if (!knownNums.includes(num)) {
      throw new Error(`amended issue ${num} does not exist in the approved RFC`);
    }
  }
  const base = createSession({
    slug: archived.slug,
    sourceDir: options.sourceDir,
    runId: options.runId,
    now: options.now,
    profile: options.profile,
    runtime: options.runtime,
    model: options.model,
    reasoning: options.reasoning,
    mode: options.mode,
    headless: options.headless,
  });
  if (base.source.repo_root !== fs.realpathSync(archived.source.repo_root)) {
    throw new Error(
      `amendment must run in the repository that archived ${archived.run_id}: ${archived.source.repo_root}`
    );
  }
  const now = base.created_at;
  const prior = archived.artifact;
  const next = {
    ...base,
    phase: "review",
    context: structuredClone(archived.context),
    artifact: structuredClone(prior),
    amendment: {
      kind,
      of_run_id: archived.run_id,
      prior_artifact: {
        html_path: prior.html_path,
        json_path: prior.json_path,
        html_hash: prior.html_hash,
        sidecar_hash: prior.sidecar_hash,
        repo_root: prior.repo_root,
        commit: prior.commit,
      },
      prior_approval_sha256: approval.sha256,
      amended_issue_nums: [...issueNums].sort((left, right) => left - right),
      reason: options.reason,
      created_at: now,
    },
  };
  next.history = [
    createTransition({
      priorPhase: "handoff",
      nextPhase: "review",
      reason: `${kind} amendment of approved run ${archived.run_id}: ${options.reason}`,
      timestamp: now,
    }),
  ];
  assertValidSession(next);
  verifySourceIdentity(next);
  verifyProposalIdentity(next);
  return next;
}

function readCommittedHtml(artifact) {
  const repoRoot = fs.realpathSync(artifact.repo_root);
  let bytes;
  try {
    bytes = readGitFile(artifact.commit, gitRelativePath(repoRoot, artifact.html_path), repoRoot, {
      timeout: 10_000,
    });
  } catch (error) {
    throw new Error(`approved RFC HTML is not tracked at ${artifact.commit}: ${error.message}`);
  }
  if (sha256(bytes) !== artifact.html_hash) {
    throw new Error(`approved RFC HTML at ${artifact.commit} does not match its recorded hash`);
  }
  return bytes.toString("utf8");
}

function readCommittedSidecar(artifact) {
  const repoRoot = fs.realpathSync(artifact.repo_root);
  let bytes;
  try {
    bytes = readGitFile(artifact.commit, gitRelativePath(repoRoot, artifact.json_path), repoRoot, {
      timeout: 10_000,
    });
  } catch (error) {
    throw new Error(`approved RFC sidecar is not tracked at ${artifact.commit}: ${error.message}`);
  }
  if (sha256(bytes) !== artifact.sidecar_hash) {
    throw new Error(`approved RFC sidecar at ${artifact.commit} does not match its recorded hash`);
  }
  return JSON.parse(bytes.toString("utf8"));
}

// Reads the approval audit committed with a completed run and proves it is the
// exact audit that run produced. Returns the audit, its bytes and their hash.
function readCommittedApprovalAudit(archived) {
  const artifact = archived.artifact;
  const approvalPath = artifact.json_path.replace(/\.json$/i, ".approval.json");
  const repoRoot = fs.realpathSync(artifact.repo_root);
  let bytes;
  try {
    bytes = readGitFile(artifact.commit, gitRelativePath(repoRoot, approvalPath), repoRoot, {
      timeout: 10_000,
    });
  } catch (error) {
    throw new Error(`approval audit is not tracked at ${artifact.commit}: ${error.message}`);
  }
  let audit;
  try {
    audit = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    throw new Error(`approval audit at ${artifact.commit} is malformed: ${error.message}`);
  }
  if (stableStringify(audit) !== stableStringify(approvalAuditRecord(archived, artifact))) {
    throw new Error(
      `approval audit at ${artifact.commit} does not match completed RFC run ${archived.run_id}`
    );
  }
  return { path: approvalPath, audit, bytes, sha256: sha256(bytes) };
}

function assertAmendmentArtifact(session, artifact) {
  const amendment = session.amendment;
  if (!amendment) return null;
  const prior = amendment.prior_artifact;
  for (const field of ["html_path", "json_path"]) {
    if (path.resolve(artifact[field]) !== path.resolve(prior[field])) {
      throw new Error(`amendment must edit the approved RFC ${field} in place`);
    }
  }
  if (fs.realpathSync(artifact.repo_root) !== fs.realpathSync(prior.repo_root)) {
    throw new Error("amendment must stay in the approved RFC artifact repository");
  }
  const priorSidecar = readCommittedSidecar(prior);
  const nextSidecar = JSON.parse(fs.readFileSync(artifact.json_path, "utf8"));
  const maintenance = amendment.kind === "maintenance";
  const changes = (maintenance ? assertMaintenanceAmendment : assertOwnsOnlyAmendment)(
    priorSidecar,
    nextSidecar,
    amendment.amended_issue_nums
  );
  (maintenance ? assertMaintenanceHtml : assertOwnsOnlyHtml)(
    readCommittedHtml(prior),
    fs.readFileSync(artifact.html_path, "utf8"),
    changes
  );
  return changes;
}

// Historical human re-approval confirms its sidecar hash and reads the HTML, so
// the HTML must tell the same story and nothing more. Apart from the lifecycle
// and the sidecar hash it cites, the only allowed change is one new last line in
// the card of each issue that gains paths, listing exactly those paths. A fixed
// line at the card's top level renders wherever the card renders, needs no
// existing listing to sit beside, and leaves nothing to guess about placement.
// Nothing may be deleted.
function assertOwnsOnlyHtml(priorHtml, nextHtml, changes) {
  const prior = ownsOnlyCanonical(priorHtml);
  let next = ownsOnlyCanonical(nextHtml);
  for (const change of changes) {
    const shown = addedOwnsLine(change.added_owns);
    const line = collapseWhitespace(shown);
    const [, end] = issueSection(next, change.num);
    if (end < 0 || !next.startsWith(line, end - line.length)) {
      throw new Error(
        `amendment HTML must end issue ${change.num}'s card with its added owned files, exactly: ${shown}`
      );
    }
    next = next.slice(0, end - line.length) + next.slice(end);
  }
  if (prior !== next) {
    throw new Error(
      "amendment changed RFC HTML beyond the lifecycle and added owned paths; any other change is a new RFC design"
    );
  }
}

// Paths are HTML-escaped, so a listed path always renders as text and can never
// add markup that hides part of the RFC from the approver.

function readMaintenancePrior(session) {
  const file = path.join(
    session.source.repo_root,
    ".pm",
    "rfc-sessions",
    "completed",
    session.slug,
    session.amendment.of_run_id,
    "session.json"
  );
  const prior = JSON.parse(fs.readFileSync(file, "utf8"));
  assertValidSession(prior);
  const audit = readCommittedApprovalAudit(prior);
  if (prior.status !== "complete" || audit.sha256 !== session.amendment.prior_approval_sha256) {
    throw new Error("maintenance prior approval is not the exact completed approved run");
  }
  return prior;
}

function renderMaintenanceArtifact(session) {
  assertValidSession(session);
  verifySourceIdentity(session);
  verifyProposalIdentity(session);
  if (
    session.phase !== "review" ||
    session.status !== "active" ||
    session.amendment?.kind !== "maintenance"
  )
    throw new Error("render-maintenance requires an active maintenance review");
  const prior = session.amendment.prior_artifact;
  for (const file of [prior.html_path, prior.json_path]) {
    if (!fs.lstatSync(file).isFile())
      throw new Error("maintenance artifacts must be regular files");
    gitRelativePath(fs.realpathSync(prior.repo_root), fs.realpathSync(file));
  }
  const bytes = fs.readFileSync(prior.json_path);
  const next = JSON.parse(bytes.toString("utf8"));
  const valid = validateRfcSidecar(next, prior.json_path, {
    expectedSlug: session.slug,
    expectedDesignContext: session.context.design_context,
    previewSourceRoot: canonicalPreviewRoot(session.context.preview_source_root),
    repoRoot: prior.repo_root,
    requireCurrentDesignContext: true,
  });
  if (!valid.ok) throw new Error(valid.issues.map((i) => i.message).join("; "));
  const changes = assertMaintenanceAmendment(
    readCommittedSidecar(prior),
    next,
    session.amendment.amended_issue_nums
  );
  const original = readCommittedHtml(prior);
  let html = original;
  for (const change of changes) {
    const [, end] = issueSection(html, change.num);
    if (end < 0) throw new Error(`maintenance cannot find issue ${change.num}'s card`);
    html = html.slice(0, end) + maintenanceLines(change) + html.slice(end);
  }
  const markers = [
    lifecycleMarker(html),
    artifactLifecycleMarker(html),
    ...visibleLifecycleMarkers(html),
  ]
    .filter(Boolean)
    .sort((a, b) => b.valueStart - a.valueStart);
  for (const marker of markers)
    html = html.slice(0, marker.valueStart) + "draft" + html.slice(marker.valueEnd);
  html = html.replace(
    /(\bdata-sidecar-hash=["'])sha256:[0-9a-f]{64}(["'])/g,
    `$1${sha256(bytes)}$2`
  );
  assertMaintenanceHtml(original, html, changes);
  const current = fs.readFileSync(prior.html_path, "utf8");
  if (current !== original && current !== html) {
    // A fix/review round may start from the previous committed maintenance
    // render. Accept only that proven pair, never unexplained local HTML edits.
    try {
      const committedBytes = readGitFile(
        "HEAD",
        gitRelativePath(prior.repo_root, prior.json_path),
        prior.repo_root
      );
      const committedHtml = readGitFile(
        "HEAD",
        gitRelativePath(prior.repo_root, prior.html_path),
        prior.repo_root
      ).toString("utf8");
      if (current !== committedHtml || extractSidecarHash(current) !== sha256(committedBytes))
        throw new Error("current HTML is not the previous committed maintenance pair");
      assertMaintenanceHtml(
        original,
        current,
        assertMaintenanceAmendment(
          readCommittedSidecar(prior),
          JSON.parse(committedBytes.toString("utf8")),
          session.amendment.amended_issue_nums
        )
      );
    } catch (error) {
      throw new Error(
        `maintenance HTML has unrelated edits; preserve and reconcile them before rendering: ${error.message}`
      );
    }
  }
  return { html_path: prior.html_path, html, changes, sidecar_sha256: sha256(bytes) };
}

function maintenanceLines(change) {
  const labels = {
    approach: "Updated implementation approach (supersedes prior technical approach)",
    verification_commands: "Updated verification commands (supersedes prior commands)",
    test_hooks: "Updated test hooks (supersedes prior hooks)",
  };
  const technical = Object.entries(change.updated || {})
    .map(
      ([field, value]) =>
        `<p><strong>${labels[field]}:</strong> ${escapeHtml(Array.isArray(value) ? value.join("\n") : value)}</p>`
    )
    .join("");
  return technical + (change.added_owns.length ? addedOwnsLine(change.added_owns) : "");
}

function assertMaintenanceHtml(priorHtml, nextHtml, changes) {
  const prior = ownsOnlyCanonical(priorHtml);
  let next = ownsOnlyCanonical(nextHtml);
  for (const change of changes) {
    const line = collapseWhitespace(maintenanceLines(change));
    const [, end] = issueSection(next, change.num);
    if (end < 0 || !next.startsWith(line, end - line.length))
      throw new Error(
        `maintenance HTML must mirror issue ${change.num}'s current technical changes`
      );
    next = next.slice(0, end - line.length) + next.slice(end);
  }
  if (prior !== next)
    throw new Error(
      "maintenance changed RFC HTML beyond its reviewed technical updates; product changes require a user decision"
    );
}

function addedOwnsLine(paths) {
  const listed = paths.map((owned) => `<code>${escapeHtml(owned)}</code>`).join(", ");
  return `<p><strong>Added owned files:</strong> ${listed}</p>`;
}

function ownsOnlyCanonical(html) {
  return collapseWhitespace(
    canonicalizeLifecycle(html).replace(
      /(\bdata-sidecar-hash=["'])sha256:[0-9a-f]{64}(["'])/g,
      "$1<SIDECAR>$2"
    )
  );
}

// Whitespace between tags or after an inline list comma carries no RFC content,
// and adding a line may add a line break.
function collapseWhitespace(html) {
  return html.replace(/>\s+</g, "><").replace(/<\/code>\s*,\s*<code>/g, "</code>, <code>");
}

// An issue's section is its issue-detail card, from the card's opening tag to
// the matching close of the same element. Tags are read quote-aware and comments
// are blanked in place, so offsets still index the original HTML. A card's badge
// may read "1", "01" or "Issue 1", the forms approved RFCs use.
function issueSection(html, num) {
  const source = html.replace(/<!--[\s\S]*?-->/g, (comment) => " ".repeat(comment.length));
  const tags = startTags(source);
  for (const card of tags) {
    if (!hasClass(card, "issue-detail")) continue;
    const end = matchingCloseIndex(source, card);
    if (end < 0) continue;
    const badge = tags.find(
      (tag) => tag.start >= card.end && tag.start < end && hasClass(tag, "issue-detail-num")
    );
    const label = badge && source.slice(badge.end).match(/^\s*(?:issue\s+)?(\d+)\s*</i);
    if (label && Number(label[1]) === num) return [card.start, end];
  }
  return [-1, -1];
}

function hasClass(tag, name) {
  return (attributeValue(tag.attrs, ["class"]) || "").split(/\s+/).includes(name);
}

function matchingCloseIndex(source, card) {
  let depth = 1;
  for (let index = source.indexOf("<", card.end); index >= 0; index = source.indexOf("<", index)) {
    const open = readStartTagAt(source, index);
    if (open) {
      if (open.name === card.name) depth += 1;
      index = open.end;
      continue;
    }
    const close = readEndTagAt(source, index);
    if (close?.name === card.name && --depth === 0) return index;
    index = close ? close.end : index + 1;
  }
  return -1;
}

function applyContext(session, facts, options = {}) {
  assertValidSession(session);
  verifySourceIdentity(session);
  if (session.phase !== "intake" || session.status !== "active") {
    throw new Error("RFC context may only be configured during active intake");
  }
  if (!isObject(facts)) throw new Error("RFC context facts must be an object");
  const contextFields = new Set([
    "source_kind",
    "proposal_path",
    "linear_id",
    "size",
    "acceptance_criteria",
    "design_context",
    "artifact_repo_root",
    "preview_source_root",
  ]);
  for (const field of Object.keys(facts)) {
    if (!contextFields.has(field)) throw new Error(`unknown RFC context field: ${field}`);
  }
  if (!new Set(["proposal", "linear-issue"]).has(facts.source_kind)) {
    throw new Error("source_kind must be proposal or linear-issue");
  }
  if (facts.source_kind === "proposal" && !nonEmpty(facts.proposal_path)) {
    throw new Error("proposal source requires proposal_path");
  }
  if (facts.source_kind === "proposal" && !fs.existsSync(path.resolve(facts.proposal_path))) {
    throw new Error(`proposal_path does not exist: ${path.resolve(facts.proposal_path)}`);
  }
  const previewSourceRoot = canonicalPreviewRoot(
    facts.preview_source_root ?? session.context.preview_source_root
  );
  let canonical = null;
  let proposalIdentity = null;
  let deliveryDelegation = null;
  let effectiveDesignContext = null;
  let effectiveSize = facts.size;
  let effectiveAcceptanceCriteria = facts.acceptance_criteria;
  if (
    facts.source_kind === "proposal" &&
    path.extname(facts.proposal_path).toLowerCase() === ".json"
  ) {
    if (facts.design_context !== undefined) {
      throw new Error(
        "canonical proposal design_context is derived from its approved execution contract; omit the duplicate intake field"
      );
    }
    const absoluteProposal = fs.realpathSync(path.resolve(facts.proposal_path));
    let proposalRoot;
    try {
      proposalRoot = fs.realpathSync(findGitRoot(path.dirname(absoluteProposal)));
    } catch {
      throw new Error(`canonical proposal is not inside a Git worktree: ${absoluteProposal}`);
    }
    canonical = readApprovedProposal(absoluteProposal, {
      projectRoot: proposalRoot,
      previewSourceRoot,
      requireCurrentPrototypeIdentity: true,
      requireExperienceClassification: true,
    });
    if (!canonical.contract.design_context) {
      throw new Error(
        "approved canonical proposal lacks durable design_context; return to pm:groom to recertify design intent"
      );
    }
    const contractCriteria = canonical.contract.acceptance_criteria.map(formatAcceptanceCriterion);
    if (facts.size !== undefined && facts.size !== canonical.contract.size)
      throw new Error(
        `RFC size ${facts.size} contradicts canonical proposal size ${canonical.contract.size}`
      );
    if (
      facts.acceptance_criteria !== undefined &&
      JSON.stringify(facts.acceptance_criteria) !== JSON.stringify(contractCriteria)
    )
      throw new Error(
        "RFC acceptance_criteria contradict the canonical proposal execution contract"
      );
    deliveryDelegation = canonical.approval.delivery_delegation
      ? structuredClone(canonical.approval.delivery_delegation)
      : null;
    effectiveSize = canonical.contract.size;
    effectiveAcceptanceCriteria = contractCriteria;
    effectiveDesignContext = canonical.contract.design_context
      ? structuredClone(canonical.contract.design_context)
      : null;
    proposalIdentity = {
      kind: canonical.kind,
      trusted_approval: true,
      proposal_id: canonical.contract.proposal_id,
      slug: canonical.contract.slug,
      revision: canonical.contract.revision,
      lifecycle: canonical.contract.lifecycle,
      content_sha256: canonical.contract.content_sha256,
      approved_proposal_sha256: canonical.approval.proposal_sha256,
      current_proposal_sha256: canonical.source.bytesSha256,
      decision_id: canonical.approval.decision_id,
      decision_sha256: canonical.approval.decision_sha256,
      exact_approved_bytes_current: canonical.exactBytesCurrent,
    };
  } else {
    effectiveDesignContext =
      facts.design_context === undefined || facts.design_context === null
        ? null
        : structuredClone(facts.design_context);
  }
  if (!["M", "L", "XL"].includes(effectiveSize)) {
    throw new Error("RFC size must be M, L, or XL; route XS/S directly to pm:dev");
  }
  if (!Array.isArray(effectiveAcceptanceCriteria) || effectiveAcceptanceCriteria.length === 0) {
    throw new Error("RFC context requires acceptance_criteria");
  }
  if (effectiveAcceptanceCriteria.some((criterion) => !nonEmpty(criterion))) {
    throw new Error("every acceptance criterion must be a non-empty string");
  }
  if (facts.source_kind === "linear-issue" && !nonEmpty(facts.linear_id)) {
    throw new Error("linear-issue source requires linear_id");
  }
  if (!nonEmpty(facts.artifact_repo_root))
    throw new Error("RFC context requires artifact_repo_root from artifact preparation");
  let artifactOwnership;
  try {
    artifactOwnership = verifyArtifactWorktreeOwnership({
      worktree: facts.artifact_repo_root,
      slug: session.slug,
      kind: "rfc",
    });
  } catch (error) {
    throw new Error(`invalid RFC artifact_repo_root: ${error.message}`);
  }
  const artifactRepoRoot = artifactOwnership.worktree;
  if (facts.proposal_path) {
    const proposalPath = fs.realpathSync(path.resolve(facts.proposal_path));
    const relative = path.relative(artifactRepoRoot, proposalPath);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
      throw new Error("proposal_path must be inside artifact_repo_root");
  }
  if (effectiveDesignContext === null) {
    throw new Error(
      "legacy Markdown and Linear RFC intake require caller-confirmed design_context; recertify the source before generation"
    );
  }
  validateDesignContext(effectiveDesignContext, "RFC context design_context", {
    repoRoot: artifactRepoRoot,
    previewSourceRoot,
    requireCurrentPrototypeIdentity: true,
    requireExperienceClassification: true,
  });
  const next = structuredClone(session);
  next.context = {
    configured: true,
    source_kind: facts.source_kind,
    proposal_path: facts.proposal_path ? path.resolve(facts.proposal_path) : null,
    proposal_identity: proposalIdentity,
    delivery_delegation: deliveryDelegation,
    design_context: effectiveDesignContext,
    linear_id: facts.linear_id || null,
    size: effectiveSize,
    acceptance_criteria: [...effectiveAcceptanceCriteria],
    artifact_repo_root: artifactRepoRoot,
    artifact_ownership: "helper-v1",
    preview_source_root: previewSourceRoot,
  };
  next.updated_at = options.now || new Date().toISOString();
  assertValidSession(next);
  return next;
}

function formatAcceptanceCriterion(criterion) {
  return `${criterion.id}: Given ${criterion.given}, when ${criterion.when}, then ${criterion.then}`;
}

function nextDecision(session, sessionPath) {
  assertValidSession(session);
  verifySourceIdentity(session);
  verifyProposalIdentity(session);
  if (session.phase !== "intake") assertCurrentSessionDesignContext(session);
  const pluginRoot = path.resolve(__dirname, "..", "..");
  const step = loadPhaseStep("rfc", session.phase, session.source.repo_root, pluginRoot);
  const instructionPath =
    step.source === "default" ? path.relative(pluginRoot, step.filePath) : step.filePath;
  return {
    schema_version: 1,
    run_id: session.run_id,
    session_path: path.resolve(sessionPath),
    status: session.status,
    phase: session.phase,
    attempt: session.phase_attempt,
    instruction_path: instructionPath,
    required_references: step.requires,
    required_evidence: step.requiredEvidence,
    allowed_modes: step.allowedModes,
    result_schema: step.resultSchema,
    artifact_hash: session.artifact ? artifactFingerprint(session.artifact) : null,
    approval_required: session.phase === "approval",
    delivery_delegation: session.context.delivery_delegation
      ? {
          grant_sha256: session.context.delivery_delegation.grant_sha256,
          product_decision_sha256: session.context.proposal_identity.decision_sha256,
          generated_bytes_human_approved: false,
          material_boundaries: [...DELIVERY_BOUNDARIES],
        }
      : null,
    ...(session.amendment
      ? {
          amendment: {
            kind: session.amendment.kind || "owns-only",
            of_run_id: session.amendment.of_run_id,
            amended_issue_nums: session.amendment.amended_issue_nums,
            reason: session.amendment.reason,
            prior_sidecar_sha256: session.amendment.prior_artifact.sidecar_hash,
          },
        }
      : {}),
  };
}

function assertCurrentSessionDesignContext(session) {
  if (session.context.design_context === null) {
    throw new Error(
      "RFC session has legacy unbound design_context; run rfc-session recertify with current intake facts before generation or approval"
    );
  }
  validateDesignContext(session.context.design_context, "RFC context design_context", {
    repoRoot: session.context.artifact_repo_root,
    previewSourceRoot: canonicalPreviewRoot(session.context.preview_source_root),
    requireCurrentPrototypeIdentity: true,
    requireExperienceClassification: true,
  });
}

function recertifyContext(session, facts, options = {}) {
  assertValidSession(session);
  verifySourceIdentity(session);
  if (session.status === "complete") {
    throw new Error(
      "completed RFC sessions are immutable; initialize a new RFC run to recertify design context"
    );
  }
  if (!session.context.configured) {
    throw new Error("unconfigured RFC intake must use the context command");
  }
  let contextIsCurrent = true;
  try {
    assertCurrentSessionDesignContext(session);
  } catch {
    contextIsCurrent = false;
  }
  if (contextIsCurrent) {
    throw new Error(
      "RFC design_context is already current; use revise for reviewed content changes"
    );
  }

  const now = options.now || new Date().toISOString();
  const next = structuredClone(session);
  const priorPhase = next.phase;
  const priorArtifactHash = next.artifact ? artifactFingerprint(next.artifact) : null;
  next.status = "active";
  next.phase = "intake";
  next.phase_attempt = 1;
  next.context = emptyContext();
  next.artifact = null;
  next.review = {
    status: "not_started",
    artifact_hash: null,
    rounds: 0,
    verdicts: [],
    reviewed_at: null,
  };
  next.approval = {
    status: "pending",
    approved_by: null,
    approved_at: null,
    artifact_hash: null,
  };
  for (const blocker of next.blockers) {
    if (blocker.resolved_at) continue;
    blocker.resolved_at = now;
    blocker.resolution = "Superseded by explicit design-context recertification";
  }
  for (const action of AUTHORITY_ACTIONS) {
    if (next.authority[action] !== true) continue;
    next.authority[action] = false;
    next.authority_log.push({
      action,
      granted: false,
      reason: "Design-context recertification invalidated prior external authority",
      recorded_at: now,
    });
  }
  next.execution.runtime_session_id = null;
  next.updated_at = now;
  next.history.push(
    createTransition({
      priorPhase,
      nextPhase: "intake",
      reason: `legacy design-context recertification invalidated prior artifact ${priorArtifactHash || "(none)"}, review, approval, and external authority`,
      timestamp: now,
    })
  );
  assertValidSession(next);
  return applyContext(next, facts, { ...options, now });
}

function recordResult(session, result, options = {}) {
  assertValidSession(session);
  verifySourceIdentity(session);
  verifyProposalIdentity(session);
  if (session.phase === "approval") {
    throw new Error("approval phase requires the explicit approval command");
  }
  validateResultIdentity(session, result);
  const next = structuredClone(session);
  const now = options.now || new Date().toISOString();

  if (result.status === "passed") {
    validatePassedResult(next, result, options);
  }

  next.attempts.push({
    phase: session.phase,
    attempt: result.attempt,
    status: result.status,
    summary: result.summary,
    artifact_hash: result.artifact ? artifactFingerprint(result.artifact) : null,
    recorded_at: now,
    runtime: structuredClone(result.runtime),
    result_hash: hashResult(result),
  });
  if (result.runtime.session_id) {
    next.execution.runtime = result.runtime.provider;
    next.execution.model = result.runtime.model;
    next.execution.reasoning = result.runtime.reasoning;
    next.execution.runtime_session_id = result.runtime.session_id;
  }

  let reason = `phase ${result.status}`;
  if (result.status === "passed") {
    const currentIndex = PHASES.indexOf(session.phase);
    if (session.phase === "handoff") {
      next.status = "complete";
      reason = "approved RFC handoff completed";
    } else {
      next.phase = PHASES[currentIndex + 1];
      next.phase_attempt = 1;
      reason = "validated passed result";
      if (next.phase === "approval") next.status = "awaiting_approval";
      if (session.phase === "review" && !session.amendment && session.context.delivery_delegation) {
        next.approval = {
          status: "delegated",
          approved_by: session.context.delivery_delegation.approved_by,
          approved_at: session.context.delivery_delegation.approved_at,
          artifact_hash: next.review.artifact_hash,
        };
        next.status = "delegated";
        next.phase = "handoff";
        reason =
          "independently reviewed delegated derivation; original product decision retained; generated bytes are not human-approved";
      }
      if (session.phase === "review" && session.amendment?.kind === "maintenance") {
        const prior = readCommittedApprovalAudit(readMaintenancePrior(session));
        next.approval = {
          status: "maintained",
          approved_by: prior.audit.approved_by,
          approved_at: prior.audit.approved_at,
          artifact_hash: next.review.artifact_hash,
        };
        next.status = "maintained";
        next.phase = "handoff";
        reason = "reviewed in-scope maintenance; original human approval retained";
      }
    }
  } else if (result.status === "blocked") {
    next.status = "blocked";
    next.blockers.push({
      ...structuredClone(result.blocker),
      phase: session.phase,
      recorded_at: now,
    });
  } else if (result.status === "failed") {
    if (session.phase_attempt >= 3) {
      next.status = "blocked";
      next.blockers.push({
        code: "retry-budget-exhausted",
        reason: result.summary,
        remediation: "Resolve the repeated cause before resuming",
        phase: session.phase,
        recorded_at: now,
      });
      reason = "retry budget exhausted";
    } else {
      next.phase_attempt += 1;
      reason = "validated retry of the same phase";
    }
  }
  next.updated_at = now;
  next.history.push(
    createTransition({
      priorPhase: session.phase,
      nextPhase: next.phase,
      reason,
      timestamp: now,
    })
  );
  assertValidSession(next);
  return next;
}

function validatePassedResult(session, result, options) {
  if (session.phase === "intake") {
    if (!session.context.configured) throw new Error("intake requires configured RFC context");
    try {
      assertCurrentSessionDesignContext(session);
    } catch (error) {
      throw new Error(`intake requires current design_context before generation: ${error.message}`);
    }
    return;
  }
  if (session.phase === "generation") {
    requireEvidence(result, "artifact");
    verifyArtifact(result.artifact, {
      ...options,
      expectedSlug: session.slug,
      expectedRepoRoot: session.context.artifact_repo_root,
      expectedDesignContext: session.context.design_context,
      previewSourceRoot: canonicalPreviewRoot(session.context.preview_source_root),
      forbidApproved: true,
      requireHead: true,
    });
    session.artifact = structuredClone(result.artifact);
    return;
  }
  if (session.phase === "review") {
    requireEvidence(result, "review");
    verifyArtifact(result.artifact, {
      ...options,
      expectedSlug: session.slug,
      expectedRepoRoot: session.context.artifact_repo_root,
      expectedDesignContext: session.context.design_context,
      previewSourceRoot: canonicalPreviewRoot(session.context.preview_source_root),
      forbidApproved: true,
      requireHead: true,
    });
    assertAmendmentArtifact(session, result.artifact);
    validateReviewerVerdicts(
      result.reviewer_verdicts,
      artifactFingerprint(result.artifact),
      session.amendment?.kind === "maintenance",
      !session.amendment && session.context.delivery_delegation ? session : null
    );
    session.artifact = structuredClone(result.artifact);
    session.review = {
      status: "passed",
      artifact_hash: artifactFingerprint(result.artifact),
      rounds: session.review.rounds + 1,
      verdicts: structuredClone(result.reviewer_verdicts),
      reviewed_at: options.now || new Date().toISOString(),
    };
    return;
  }
  if (session.phase === "handoff") {
    requireEvidence(result, "handoff");
    requireEvidence(result, "lifecycle");
    if (!["approved", "maintained", "delegated"].includes(session.approval.status)) {
      throw new Error("handoff requires explicit human approval");
    }
    verifyArtifact(result.artifact, {
      ...options,
      expectedSlug: session.slug,
      expectedRepoRoot: session.context.artifact_repo_root,
      expectedDesignContext: session.context.design_context,
      previewSourceRoot: canonicalPreviewRoot(session.context.preview_source_root),
      requireApproved: true,
      expectedHandoffLifecycle: handoffLifecycle(session),
      requireHead: true,
    });
    if (result.artifact.sidecar_hash !== session.artifact.sidecar_hash) {
      throw new Error("handoff sidecar hash differs from the approved design");
    }
    if (
      result.artifact.html_hash !== session.artifact.html_hash &&
      !result.evidence.some((item) => item?.kind === "lifecycle" && item.exit_code === 0)
    ) {
      throw new Error("handoff HTML changed without passing lifecycle-only evidence");
    }
    if (result.artifact.html_hash !== session.artifact.html_hash) {
      verifyLifecycleOnlyTransition(session.artifact, result.artifact, handoffLifecycle(session));
    }
    requireEvidence(result, "approval-audit");
    validateApprovalAudit(session, result.artifact, result.evidence);
    session.artifact = structuredClone(result.artifact);
  }
}

// A supplied confirmation is always binding, even where it is optional and on
// an idempotent retry.
function assertConfirmedSidecar(session, input) {
  if (
    input.approvedSidecarSha256 !== undefined &&
    input.approvedSidecarSha256 !== session.artifact.sidecar_hash
  ) {
    throw new Error(
      `--approved-sidecar-sha256 does not match the reviewed ${
        session.amendment ? "amendment " : ""
      }sidecar ${session.artifact.sidecar_hash}`
    );
  }
}

function approveSession(session, input, options = {}) {
  assertValidSession(session);
  verifySourceIdentity(session);
  verifyProposalIdentity(session);
  if (session.execution.headless || options.loopWorker || process.env.PM_LOOP_WORKER === "1") {
    throw new Error("headless RFC sessions cannot record human approval");
  }
  if (
    session.phase === "handoff" &&
    session.status === "approved" &&
    session.approval.status === "approved" &&
    session.approval.approved_by === input?.approvedBy
  ) {
    verifyArtifact(session.artifact, {
      ...options,
      expectedSlug: session.slug,
      expectedRepoRoot: session.context.artifact_repo_root,
      expectedDesignContext: session.context.design_context,
      previewSourceRoot: canonicalPreviewRoot(session.context.preview_source_root),
      forbidApproved: true,
      requireHead: false,
    });
    if (artifactFingerprint(session.artifact) !== session.approval.artifact_hash) {
      throw new Error("artifact changed after approval; return to review");
    }
    assertConfirmedSidecar(session, input);
    return structuredClone(session);
  }
  if (session.phase !== "approval" || session.status !== "awaiting_approval") {
    throw new Error("RFC is not awaiting approval");
  }
  if (session.review.status !== "passed" || !session.review.artifact_hash || !session.artifact) {
    throw new Error("RFC must pass technical review before approval");
  }
  if (!nonEmpty(input?.approvedBy)) throw new Error("approval requires approvedBy");
  verifyArtifact(session.artifact, {
    ...options,
    expectedSlug: session.slug,
    expectedRepoRoot: session.context.artifact_repo_root,
    expectedDesignContext: session.context.design_context,
    previewSourceRoot: canonicalPreviewRoot(session.context.preview_source_root),
    forbidApproved: true,
    requireHead: false,
  });
  if (artifactFingerprint(session.artifact) !== session.review.artifact_hash) {
    throw new Error("artifact changed after review; return to review before approval");
  }
  if (session.amendment && !nonEmpty(input.approvedSidecarSha256)) {
    throw new Error(
      "amendment approval requires --approved-sidecar-sha256 with the reviewed sidecar hash the approver confirmed"
    );
  }
  assertConfirmedSidecar(session, input);
  if (session.amendment) assertAmendmentArtifact(session, session.artifact);
  const next = structuredClone(session);
  const now = options.now || new Date().toISOString();
  next.approval = {
    status: "approved",
    approved_by: input.approvedBy,
    approved_at: now,
    artifact_hash: session.review.artifact_hash,
  };
  next.status = "approved";
  next.phase = "handoff";
  next.phase_attempt = 1;
  next.updated_at = now;
  next.history.push(
    createTransition({
      priorPhase: "approval",
      nextPhase: "handoff",
      reason: "explicit human approval recorded",
      timestamp: now,
    })
  );
  assertValidSession(next);
  return next;
}

function reviseSession(session, input, options = {}) {
  assertValidSession(session);
  verifySourceIdentity(session);
  verifyProposalIdentity(session);
  if (!new Set(["approval", "handoff"]).has(session.phase) || session.status === "complete") {
    throw new Error(
      "RFC revision is allowed only while awaiting approval or before handoff completes"
    );
  }
  if (!nonEmpty(input?.reason)) throw new Error("RFC revision requires a reason");
  const next = structuredClone(session);
  const now = options.now || new Date().toISOString();
  next.phase = "review";
  next.phase_attempt = 1;
  next.status = "active";
  next.review = {
    status: "not_started",
    artifact_hash: null,
    rounds: next.review.rounds,
    verdicts: [],
    reviewed_at: null,
  };
  next.approval = {
    status: "pending",
    approved_by: null,
    approved_at: null,
    artifact_hash: null,
  };
  next.updated_at = now;
  next.history.push(
    createTransition({
      priorPhase: session.phase,
      nextPhase: "review",
      reason: `review invalidated: ${input.reason}`,
      timestamp: now,
    })
  );
  assertValidSession(next);
  return next;
}

function resumeBlocked(session, input, options = {}) {
  assertValidSession(session);
  verifySourceIdentity(session);
  verifyProposalIdentity(session);
  if (session.status !== "blocked") throw new Error("RFC session is not blocked");
  if (!nonEmpty(input?.resolution)) throw new Error("blocked resume requires a resolution");
  const next = structuredClone(session);
  const now = options.now || new Date().toISOString();
  const blocker = [...next.blockers].reverse().find((item) => !item.resolved_at);
  if (!blocker) throw new Error("blocked RFC session has no unresolved blocker");
  blocker.resolved_at = now;
  blocker.resolution = input.resolution;
  next.status = "active";
  next.phase_attempt = 1;
  next.updated_at = now;
  next.history.push(
    createTransition({
      priorPhase: session.phase,
      nextPhase: session.phase,
      reason: `blocker resolved: ${input.resolution}`,
      timestamp: now,
    })
  );
  assertValidSession(next);
  return next;
}

function grantAuthority(session, input, options = {}) {
  assertValidSession(session);
  verifySourceIdentity(session);
  verifyProposalIdentity(session);
  if (session.amendment) {
    throw new Error(
      "amendment runs grant no new authority; external effects belong to the original RFC handoff"
    );
  }
  if (!AUTHORITY_ACTIONS.includes(input?.action)) {
    throw new Error(`unknown RFC authority action: ${String(input?.action)}`);
  }
  if (!nonEmpty(input.reason)) throw new Error("authority grant requires a reason");
  const now = options.now || new Date().toISOString();
  const granted = grantActions({
    authority: session.authority,
    log: session.authority_log,
    actions: [input.action],
    allowedActions: new Set(AUTHORITY_ACTIONS),
    reason: input.reason,
    timestamp: now,
    entryBuilder: (entry) => ({
      action: entry.actions[0],
      granted: true,
      reason: entry.reason,
      recorded_at: entry.granted_at,
    }),
  });
  const next = structuredClone(session);
  next.authority = granted.authority;
  next.authority_log = granted.log;
  next.updated_at = now;
  assertValidSession(next);
  return next;
}

function migrateLegacyMarkdown(legacyPath, options = {}) {
  const absoluteLegacy = path.resolve(legacyPath);
  const text = fs.readFileSync(absoluteLegacy, "utf8");
  const table = (field) => markdownTableValue(text, field) || null;
  const sourceDir = options.sourceDir || findGitRoot(path.dirname(absoluteLegacy));
  const fallbackSlug = path.basename(absoluteLegacy, ".md");
  const session = createSession({
    slug: table("Slug") || fallbackSlug,
    sourceDir,
    now: options.now,
  });
  session.migration = {
    legacy_path: absoluteLegacy,
    legacy_stage: table("Stage") || "unknown",
    migrated_at: options.now || new Date().toISOString(),
    approval_trusted: false,
    reason: "legacy workflow could write approved before explicit human approval",
  };
  session.history.push(
    createTransition({
      priorPhase: "legacy",
      nextPhase: "intake",
      reason: "legacy RFC state requires context, artifact, review, and approval recertification",
      timestamp: session.migration.migrated_at,
    })
  );
  assertValidSession(session);
  return session;
}

function validateResultIdentity(session, result) {
  if (!isObject(result)) throw new Error("phase result must be an object");
  const allowed = new Set([
    "schema_version",
    "run_id",
    "phase",
    "attempt",
    "status",
    "summary",
    "artifact",
    "evidence",
    "reviewer_verdicts",
    "blocker",
    "runtime",
  ]);
  for (const field of Object.keys(result)) {
    if (!allowed.has(field)) throw new Error(`unknown phase result field: ${field}`);
  }
  for (const field of allowed) {
    if (!Object.prototype.hasOwnProperty.call(result, field)) {
      throw new Error(`phase result requires ${field}`);
    }
  }
  if (result.schema_version !== 1) throw new Error("phase result schema_version must equal 1");
  if (result.run_id !== session.run_id) throw new Error("phase result run_id mismatch");
  if (result.phase !== session.phase) throw new Error("phase result phase mismatch");
  if (result.attempt !== session.phase_attempt) throw new Error("phase result attempt mismatch");
  if (
    session.status !== "active" &&
    session.status !== "approved" &&
    session.status !== "maintained" &&
    session.status !== "delegated"
  ) {
    throw new Error(`session is ${session.status}, not recordable`);
  }
  if (result.status === "noop") throw new Error(`${session.phase} cannot be recorded as noop`);
  if (!RESULT_STATUSES.has(result.status)) throw new Error("phase result status is invalid");
  if (!nonEmpty(result.summary)) throw new Error("phase result summary is required");
  if (!Array.isArray(result.evidence)) throw new Error("phase result evidence must be an array");
  for (const [index, evidence] of result.evidence.entries()) {
    const evidenceIssues = evidenceRecordIssues(evidence, index);
    if (evidenceIssues.some((item) => item.message === "must be an object")) {
      throw new Error("phase result evidence entries must be objects");
    }
    if (evidenceIssues.some((item) => item.message === "unknown field")) {
      throw new Error("phase result evidence has unknown fields");
    }
    if (evidenceIssues.some((item) => item.message === "required field is missing")) {
      throw new Error("phase result evidence requires kind, command, exit_code, and artifact");
    }
    if (
      evidenceIssues.some((item) => item.path.endsWith(".kind") || item.path.endsWith(".exit_code"))
    ) {
      throw new Error("phase result evidence requires kind and integer exit_code");
    }
    const nullableIssue = evidenceIssues.find(
      (item) =>
        item.message === "must be null or a string" &&
        (item.path.endsWith(".command") || item.path.endsWith(".artifact"))
    );
    if (nullableIssue) {
      throw new Error(
        `phase result evidence.${nullableIssue.path.split(".").at(-1)} must be null or string`
      );
    }
  }
  if (!Array.isArray(result.reviewer_verdicts)) {
    throw new Error("phase result reviewer_verdicts must be an array");
  }
  const runtimeIssues = runtimeRecordIssues(result.runtime, "$.runtime", {
    requireSessionId: true,
  });
  if (runtimeIssues.some((item) => item.path === "$.runtime" || item.path.endsWith(".provider"))) {
    throw new Error("phase result runtime is required");
  }
  if (runtimeIssues.some((item) => item.message === "unknown field")) {
    throw new Error("phase result runtime has unknown fields");
  }
  for (const field of ["provider", "model", "reasoning"]) {
    if (runtimeIssues.some((item) => item.path.endsWith(`.${field}`)))
      throw new Error(`phase result runtime.${field} is required`);
  }
  if (
    runtimeIssues.some(
      (item) => item.path.endsWith(".session_id") && item.message === "required field is missing"
    )
  ) {
    throw new Error("phase result runtime requires provider, model, reasoning, and session_id");
  }
  if (runtimeIssues.some((item) => item.path.endsWith(".session_id"))) {
    throw new Error("phase result runtime.session_id must be null or string");
  }
  try {
    assertRuntimeMatchesAstraProfile({
      data: RFC_MODEL_PROFILES,
      execution: session.execution,
      runtime: result.runtime,
    });
  } catch (error) {
    throw new Error(`phase result runtime is invalid: ${error.message}`);
  }
  if (
    result.status === "blocked" &&
    (!isObject(result.blocker) ||
      !nonEmpty(result.blocker.code) ||
      !nonEmpty(result.blocker.reason) ||
      !nonEmpty(result.blocker.remediation))
  ) {
    throw new Error("blocked phase result requires blocker code, reason, and remediation");
  }
  if (result.status === "blocked") {
    const blockerFields = new Set([
      "code",
      "reason",
      "remediation",
      "phase",
      "recorded_at",
      "resolved_at",
      "resolution",
    ]);
    for (const field of Object.keys(result.blocker)) {
      if (!blockerFields.has(field)) throw new Error(`unknown blocker field: ${field}`);
    }
  }
}

function validateReviewerVerdicts(
  verdicts,
  expectedArtifactHash,
  maintenance = false,
  delegatedSession = null
) {
  if (!Array.isArray(verdicts)) throw new Error("reviewer verdicts must be an array");
  const byLens = new Map();
  const reviewerIds = new Set();
  for (const item of verdicts) {
    if (!isObject(item) || !REQUIRED_REVIEW_LENSES.includes(item.lens)) {
      throw new Error(`unknown review lens: ${String(item?.lens)}`);
    }
    if (byLens.has(item.lens)) throw new Error(`duplicate review lens: ${item.lens}`);
    const fields = [
      "lens",
      "artifact_hash",
      "verdict",
      "blocking",
      "advisory",
      "maintenance_scope",
      "delegation_scope",
    ];
    if (Object.keys(item).some((field) => !fields.includes(field))) {
      throw new Error(`review lens ${item.lens} has unknown fields`);
    }
    if (!new Set(["pass", "block"]).has(item.verdict)) {
      throw new Error(`invalid verdict for ${item.lens}`);
    }
    if (!Array.isArray(item.blocking) || !Array.isArray(item.advisory)) {
      throw new Error(`review lens ${item.lens} requires blocking and advisory arrays`);
    }
    if (item.artifact_hash !== expectedArtifactHash) {
      throw new Error(`review lens ${item.lens} is stale or bound to a different artifact`);
    }
    if (
      maintenance &&
      (!isObject(item.maintenance_scope) ||
        Object.keys(item.maintenance_scope).some(
          (key) => !["preserved", "rationale"].includes(key)
        ) ||
        item.maintenance_scope.preserved !== true ||
        !nonEmpty(item.maintenance_scope.rationale))
    ) {
      throw new Error(
        `review lens ${item.lens} must establish preserved product behavior, scope and significant risk for maintenance`
      );
    }
    if (delegatedSession) {
      validateDelegationAssessment(item.delegation_scope, delegatedSession, item.lens);
      if (reviewerIds.has(item.delegation_scope.reviewer_id))
        throw new Error("delegation requires independent technical lens reviewers");
      reviewerIds.add(item.delegation_scope.reviewer_id);
    }
    byLens.set(item.lens, item);
  }
  for (const lens of REQUIRED_REVIEW_LENSES) {
    if (!byLens.has(lens)) throw new Error(`missing review lens: ${lens}`);
  }
  if ([...byLens.values()].some((item) => item.verdict !== "pass" || item.blocking.length > 0)) {
    throw new Error("review has blocking reviewer findings");
  }
}

function validateDelegationAssessment(scope, session, lens) {
  const fields = [
    "grant_sha256",
    "product_decision_sha256",
    "reviewer_id",
    "boundaries",
    "rationale",
    "evidence",
  ];
  if (
    !isObject(scope) ||
    fields.some((field) => !Object.hasOwn(scope, field)) ||
    Object.keys(scope).some((field) => !fields.includes(field))
  )
    throw new Error(`review lens ${lens} requires a bound delegation scope assessment`);
  if (
    scope.grant_sha256 !== session.context.delivery_delegation.grant_sha256 ||
    scope.product_decision_sha256 !== session.context.proposal_identity.decision_sha256
  )
    throw new Error(`review lens ${lens} delegation grant/product decision is stale`);
  if (
    !isObject(scope.boundaries) ||
    Object.keys(scope.boundaries).length !== DELIVERY_BOUNDARIES.length ||
    DELIVERY_BOUNDARIES.some((key) => scope.boundaries[key] !== "preserved")
  )
    throw new Error(
      `review lens ${lens} delegation must preserve product, commercial, security, privacy and operational boundaries; material or uncertain changes require a product/risk decision`
    );
  if (
    !nonEmpty(scope.reviewer_id) ||
    !nonEmpty(scope.rationale) ||
    !Array.isArray(scope.evidence) ||
    !scope.evidence.length ||
    scope.evidence.some((entry) => !nonEmpty(entry))
  )
    throw new Error(
      `review lens ${lens} delegation requires independent reviewer identity and grounded preservation evidence`
    );
  const generator = session.attempts.findLast(
    (attempt) => attempt.phase === "generation" && attempt.status === "passed"
  )?.runtime?.session_id;
  if (generator && scope.reviewer_id === generator)
    throw new Error("delegation review must be independent of its generating worker");
}

function handoffLifecycle(session) {
  return session.approval.status === "delegated" ||
    (session.approval.status === "maintained" && session.context.delivery_delegation)
    ? "reviewed"
    : "approved";
}

function productDecisionIdentity(session) {
  const identity = session.context.proposal_identity;
  return {
    proposal_id: identity.proposal_id,
    revision: identity.revision,
    content_sha256: identity.content_sha256,
    decision_id: identity.decision_id,
    decision_sha256: identity.decision_sha256,
    grant_sha256: session.context.delivery_delegation.grant_sha256,
  };
}

function requireEvidence(result, kind) {
  if (!result.evidence.some((item) => item?.kind === kind && item.exit_code === 0)) {
    throw new Error(`${result.phase} requires passing ${kind} evidence`);
  }
}

function verifyArtifact(artifact, options = {}) {
  if (!isObject(artifact)) throw new Error("RFC artifact identity is required");
  for (const field of [
    "html_path",
    "json_path",
    "html_hash",
    "sidecar_hash",
    "repo_root",
    "commit",
  ]) {
    if (!nonEmpty(artifact[field])) throw new Error(`RFC artifact requires ${field}`);
  }
  const repoRoot = fs.realpathSync(artifact.repo_root);
  if (
    options.expectedRepoRoot &&
    repoRoot !== fs.realpathSync(path.resolve(options.expectedRepoRoot))
  ) {
    throw new Error("RFC artifact repository differs from the intake-bound artifact repository");
  }
  const actualRoot = findGitRoot(repoRoot);
  if (!actualRoot || fs.realpathSync(actualRoot) !== repoRoot) {
    throw new Error("RFC artifact repo_root is not a canonical Git worktree");
  }
  const htmlPath = fs.realpathSync(artifact.html_path);
  const jsonPath = fs.realpathSync(artifact.json_path);
  if (!path.isAbsolute(artifact.html_path) || !path.isAbsolute(artifact.json_path)) {
    throw new Error("RFC artifact paths must be absolute");
  }
  const htmlRelative = gitRelativePath(repoRoot, htmlPath);
  const jsonRelative = gitRelativePath(repoRoot, jsonPath);
  if (!htmlRelative.endsWith(".html") || !jsonRelative.endsWith(".json")) {
    throw new Error("RFC artifact paths must be HTML and JSON files inside artifact repo_root");
  }
  const jsonBytes = fs.readFileSync(jsonPath);
  const observed = sha256(jsonBytes);
  const htmlBytes = fs.readFileSync(htmlPath);
  const html = htmlBytes.toString("utf8");
  const observedHtml = sha256(Buffer.from(html));
  if (
    observed !== artifact.sidecar_hash ||
    observedHtml !== artifact.html_hash ||
    extractSidecarHash(html) !== observed
  ) {
    throw new Error("RFC artifact changed or HTML/sidecar binding is stale");
  }
  let sidecar;
  try {
    sidecar = JSON.parse(jsonBytes.toString("utf8"));
  } catch (error) {
    throw new Error(`RFC sidecar is malformed: ${error.message}`);
  }
  if (
    Object.prototype.hasOwnProperty.call(options, "expectedDesignContext") &&
    options.expectedDesignContext === null
  ) {
    throw new Error(
      "RFC session has legacy unbound design_context; run rfc-session recertify with current intake facts before generation or approval"
    );
  }
  const validation = validateRfcSidecar(sidecar, artifact.json_path, {
    expectedSlug: options.expectedSlug,
    htmlPath: artifact.html_path,
    storedHash: extractSidecarHash(html),
    sidecarHash: observed,
    repoRoot,
    expectedDesignContext: options.expectedDesignContext,
    previewSourceRoot: options.previewSourceRoot,
    requireCurrentDesignContext: true,
  });
  if (!validation.ok) {
    throw new Error(
      `RFC sidecar validation failed: ${validation.issues.map((item) => item.message).join("; ")}`
    );
  }
  validateHtmlStructure(html, sidecar);
  const artifactContract = inspectHtmlArtifact(htmlBytes, { expectedKind: "rfc" });
  if (!artifactContract.ok) {
    throw new Error(
      `RFC HTML artifact contract failed: ${artifactContract.issues
        .map((item) => `${item.path}: ${item.message}`)
        .join("; ")}`
    );
  }
  const lifecycleStatus = extractLifecycleStatus(html);
  if (options.forbidApproved && lifecycleStatus === "approved") {
    throw new Error("RFC artifact claims approval before explicit human approval");
  }
  if (
    options.requireApproved &&
    lifecycleStatus !== (options.expectedHandoffLifecycle || "approved")
  ) {
    throw new Error(
      `RFC handoff artifact must expose ${options.expectedHandoffLifecycle || "approved"} lifecycle status`
    );
  }
  if (options.requireHead !== false) {
    const head = (options.artifactHead || defaultArtifactHead)(artifact);
    if (head !== artifact.commit)
      throw new Error(`RFC artifact commit is stale; current HEAD is ${head}`);
  }
  let committedHtml;
  let committedJson;
  try {
    committedHtml = readGitFile(artifact.commit, htmlRelative, repoRoot, { timeout: 10_000 });
    committedJson = readGitFile(artifact.commit, jsonRelative, repoRoot, { timeout: 10_000 });
  } catch (error) {
    throw new Error(`RFC artifact is not tracked at commit ${artifact.commit}: ${error.message}`);
  }
  if (!committedHtml.equals(htmlBytes) || !committedJson.equals(jsonBytes)) {
    throw new Error("RFC artifact working bytes do not match the declared commit");
  }
  return artifact;
}

function validateHtmlStructure(html, sidecar) {
  for (const anchor of ["brief", "execution-contract", "appendix", "test-strategy"]) {
    if (!new RegExp(`id=["']${anchor}["']`).test(html)) {
      throw new Error(`RFC HTML is missing required anchor: ${anchor}`);
    }
  }
  for (const className of [
    "issue-detail",
    "issue-detail-num",
    "issue-detail-title",
    "issue-detail-size",
    "test-strategy",
    "test-strategy-block",
    "hooks-badge",
  ]) {
    if (!htmlHasClass(html, className)) {
      throw new Error(`RFC HTML is missing required class: ${className}`);
    }
  }
  const issueCount = [...html.matchAll(/class=["']([^"']*)["']/g)].filter((match) =>
    match[1].split(/\s+/).includes("issue-detail")
  ).length;
  if (issueCount !== sidecar.issues.length) {
    throw new Error(
      `RFC HTML/sidecar issue-count mismatch: HTML ${issueCount}, sidecar ${sidecar.issues.length}`
    );
  }
}

function htmlHasClass(html, className) {
  return [...html.matchAll(/class=["']([^"']*)["']/g)].some((match) =>
    match[1].split(/\s+/).includes(className)
  );
}

function verifyLifecycleOnlyTransition(
  previousArtifact,
  currentArtifact,
  expectedLifecycle = "approved"
) {
  if (fs.realpathSync(previousArtifact.repo_root) !== fs.realpathSync(currentArtifact.repo_root)) {
    throw new Error("RFC lifecycle transition changed artifact repository");
  }
  const repoRoot = fs.realpathSync(previousArtifact.repo_root);
  const relative = gitRelativePath(repoRoot, previousArtifact.html_path);
  const before = readGitFile(previousArtifact.commit, relative, repoRoot, {
    timeout: 10_000,
  }).toString("utf8");
  const after = fs.readFileSync(currentArtifact.html_path, "utf8");
  if (canonicalizeLifecycle(before) !== canonicalizeLifecycle(after)) {
    throw new Error("RFC handoff changed substantive HTML, not lifecycle metadata only");
  }
  const workflowLifecycle = lifecycleMarker(after);
  const artifactLifecycle = artifactLifecycleMarker(after);
  if (workflowLifecycle.status !== expectedLifecycle) {
    throw new Error(`RFC handoff lifecycle must be ${expectedLifecycle}`);
  }
  if (artifactLifecycle && artifactLifecycle.lifecycle !== expectedLifecycle) {
    throw new Error(`RFC handoff artifact metadata lifecycle must be ${expectedLifecycle}`);
  }
}

function canonicalizeLifecycle(html) {
  const marker = lifecycleMarker(html);
  let canonical = `${html.slice(0, marker.valueStart)}<LIFECYCLE>${html.slice(marker.valueEnd)}`;
  const artifactMarker = artifactLifecycleMarker(canonical);
  if (artifactMarker) {
    canonical = `${canonical.slice(0, artifactMarker.valueStart)}<LIFECYCLE>${canonical.slice(artifactMarker.valueEnd)}`;
  }
  for (const marker of visibleLifecycleMarkers(canonical)) {
    canonical =
      canonical.slice(0, marker.valueStart) + "<LIFECYCLE>" + canonical.slice(marker.valueEnd);
  }
  return canonical;
}

function visibleLifecycleMarkers(html) {
  // Capture real attributes as tokens so status words in titles and other values stay significant.
  const element =
    /<([a-z][a-z0-9-]*)\b((?:[^<>"']|"[^"]*"|'[^']*')*)>\s*(draft|reviewed|approved|superseded)\s*<\/\1>/dgi;
  const attributes = /\s+([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/dg;
  const markers = [];
  for (const match of html.matchAll(element)) {
    for (const attr of match[2].matchAll(attributes)) {
      if (attr[1].toLowerCase() !== "data-pm-lifecycle") continue;
      const [valueStart, valueEnd] = match.indices[3];
      // Replace right-to-left: the text follows the optional mirrored attribute.
      const ranges = [{ valueStart, valueEnd }];
      const value = attr[2] ?? attr[3] ?? attr[4];
      if (value && /^(draft|reviewed|approved|superseded)$/i.test(value)) {
        if (value.toLowerCase() !== match[3].toLowerCase())
          throw new Error("RFC lifecycle attribute and visible label disagree");
        const [start, end] = attr.indices[2] ?? attr.indices[3] ?? attr.indices[4];
        const offset = match.indices[2][0];
        ranges.push({ valueStart: offset + start, valueEnd: offset + end });
      }
      markers.push(ranges);
    }
  }
  if (markers.length !== 1)
    throw new Error("RFC HTML must contain exactly one visible data-pm-lifecycle marker");
  return markers[0];
}

function artifactLifecycleMarker(html) {
  const pattern = /<script\b(?=[^>]*\bid=["']pm-artifact["'])[^>]*>([\s\S]*?)<\/script>/gi;
  const matches = [...html.matchAll(pattern)];
  if (matches.length === 0) return null;
  if (matches.length !== 1) {
    throw new Error("RFC HTML must contain at most one #pm-artifact metadata marker");
  }
  const match = matches[0];
  const body = match[1];
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error("RFC #pm-artifact marker must contain valid JSON");
  }
  if (!isObject(parsed) || !Object.hasOwn(parsed, "lifecycle")) {
    throw new Error("RFC #pm-artifact marker must contain lifecycle");
  }
  const valueMatch = body.match(
    /(["']lifecycle["']\s*:\s*["'])(draft|reviewed|approved|superseded)(["'])/i
  );
  if (!valueMatch || body.match(/["']lifecycle["']\s*:/gi)?.length !== 1) {
    throw new Error("RFC #pm-artifact marker must use one explicit lifecycle field");
  }
  const bodyStart = match.index + match[0].indexOf(body);
  const valueOffset = valueMatch.index + valueMatch[1].length;
  return {
    lifecycle: String(parsed.lifecycle).toLowerCase(),
    valueStart: bodyStart + valueOffset,
    valueEnd: bodyStart + valueOffset + valueMatch[2].length,
  };
}

function lifecycleMarker(html) {
  const pattern = /<script\b(?=[^>]*\bid=["']rfc-lifecycle["'])[^>]*>([\s\S]*?)<\/script>/gi;
  const matches = [...html.matchAll(pattern)];
  if (matches.length !== 1) {
    throw new Error("RFC HTML must contain exactly one #rfc-lifecycle metadata marker");
  }
  const match = matches[0];
  const body = match[1];
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error("RFC #rfc-lifecycle marker must contain valid JSON");
  }
  if (!isObject(parsed) || Object.keys(parsed).length !== 1 || !Object.hasOwn(parsed, "status")) {
    throw new Error("RFC #rfc-lifecycle marker must contain only status");
  }
  const status = String(parsed.status).toLowerCase();
  if (!["draft", "awaiting-approval", "reviewed", "approved"].includes(status)) {
    throw new Error("RFC #rfc-lifecycle status is invalid");
  }
  const valueMatch = body.match(
    /(["']status["']\s*:\s*["'])(draft|awaiting-approval|reviewed|approved)(["'])/i
  );
  if (!valueMatch || body.match(/["']status["']\s*:/gi)?.length !== 1) {
    throw new Error("RFC #rfc-lifecycle marker must use one explicit status field");
  }
  const bodyStart = match.index + match[0].indexOf(body);
  const valueOffset = valueMatch.index + valueMatch[1].length;
  return {
    status,
    valueStart: bodyStart + valueOffset,
    valueEnd: bodyStart + valueOffset + valueMatch[2].length,
  };
}

function approvalTransitionDigest(session, artifact = session.artifact) {
  return sha256(
    Buffer.from(
      stableStringify({
        run_id: session.run_id,
        slug: session.slug,
        review: session.review,
        approval: session.approval,
        artifact: artifact && {
          html_path: artifact.html_path,
          json_path: artifact.json_path,
          html_hash: artifact.html_hash,
          sidecar_hash: artifact.sidecar_hash,
          repo_root: artifact.repo_root,
        },
        ...(session.amendment ? { amendment: session.amendment } : {}),
      })
    )
  );
}

function buildApprovalAudit(session, artifact, options = {}) {
  assertValidSession(session);
  verifySourceIdentity(session);
  verifyProposalIdentity(session);
  if (
    session.phase !== "handoff" ||
    !["approved", "maintained", "delegated"].includes(session.approval.status)
  ) {
    throw new Error("approval audit requires an explicitly approved handoff session");
  }
  verifyArtifact(artifact, {
    ...options,
    expectedSlug: session.slug,
    expectedRepoRoot: session.context.artifact_repo_root,
    expectedDesignContext: session.context.design_context,
    previewSourceRoot: canonicalPreviewRoot(session.context.preview_source_root),
    requireApproved: true,
    expectedHandoffLifecycle: handoffLifecycle(session),
    requireHead: true,
  });
  if (artifact.sidecar_hash !== session.artifact.sidecar_hash) {
    throw new Error("approval audit sidecar differs from the approved design");
  }
  verifyLifecycleOnlyTransition(session.artifact, artifact, handoffLifecycle(session));
  assertAmendmentArtifact(session, artifact);
  return approvalAuditRecord(session, artifact);
}

// The exact approval audit a session produces for an artifact: schema v1 for an
// original approval, historical v2 re-approval, or v3 reviewed maintenance.
function approvalAuditRecord(session, artifact) {
  const record = {
    schema_version:
      session.approval.status === "delegated"
        ? 4
        : session.amendment?.kind === "maintenance"
          ? session.context.delivery_delegation
            ? 5
            : 3
          : session.amendment
            ? 2
            : 1,
    run_id: session.run_id,
    slug: session.slug,
    status: session.approval.status,
    approved_by: session.approval.approved_by,
    approved_at: session.approval.approved_at,
    html_sha256: artifact.html_hash,
    sidecar_sha256: artifact.sidecar_hash,
    approval_transition_sha256: approvalTransitionDigest(session, artifact),
  };
  if ([4, 5].includes(record.schema_version)) {
    record.product_decision = productDecisionIdentity(session);
    record.delivery_delegation = structuredClone(session.context.delivery_delegation);
  }
  if (!session.amendment) return record;
  return {
    ...record,
    amends: {
      run_id: session.amendment.of_run_id,
      approval_sha256: session.amendment.prior_approval_sha256,
      sidecar_sha256: session.amendment.prior_artifact.sidecar_hash,
      html_sha256: session.amendment.prior_artifact.html_hash,
    },
    amended_issue_nums: [...session.amendment.amended_issue_nums],
    reason: session.amendment.reason,
  };
}

function validateApprovalAudit(session, artifact, evidence) {
  const record = evidence.find((item) => item?.kind === "approval-audit" && item.exit_code === 0);
  const expectedPath = artifact.json_path.replace(/\.json$/i, ".approval.json");
  if (!record || path.resolve(record.artifact || "") !== path.resolve(expectedPath)) {
    throw new Error("handoff approval-audit evidence must point to the sibling approval audit");
  }
  const bytes = fs.readFileSync(expectedPath);
  const observed = JSON.parse(bytes.toString("utf8"));
  const expected = buildApprovalAudit(session, artifact, { requireHead: true });
  if (stableStringify(observed) !== stableStringify(expected)) {
    throw new Error("handoff approval audit does not match the exact approved artifact");
  }
  const relative = gitRelativePath(artifact.repo_root, expectedPath);
  const committed = readGitFile(artifact.commit, relative, artifact.repo_root, { timeout: 10_000 });
  if (!committed.equals(bytes)) {
    throw new Error("handoff approval audit is not tracked at the declared artifact commit");
  }
}

function extractLifecycleStatus(html) {
  return lifecycleMarker(html).status;
}

function sha256(bytes) {
  return `sha256:${crypto.createHash("sha256").update(bytes).digest("hex")}`;
}

function artifactFingerprint(artifact) {
  return sha256(Buffer.from(`${artifact.html_hash}\n${artifact.sidecar_hash}\n`));
}

function defaultArtifactHead(artifact) {
  return runGit(["rev-parse", "HEAD"], artifact.repo_root, { timeout: 10_000 });
}

function validateSession(session) {
  const errors = [];
  if (!isObject(session)) return [{ path: "$", message: "session must be an object" }];
  validateExactFields(
    session,
    [
      "schema_version",
      "run_id",
      "slug",
      "status",
      "phase",
      "phase_attempt",
      "created_at",
      "updated_at",
      "source",
      "context",
      "artifact",
      "review",
      "approval",
      "authority",
      "authority_log",
      "execution",
      "attempts",
      "blockers",
      "history",
      "migration",
      // Optional so raw pre-amendment archives still validate without an upgrade.
      ...(Object.hasOwn(session, "amendment") ? ["amendment"] : []),
    ],
    "$",
    errors
  );
  if (session.schema_version !== 2) errors.push(issue("$.schema_version", "must equal 2"));
  if (!/^rfc_[A-Za-z0-9_-]+$/.test(session.run_id || "")) {
    errors.push(issue("$.run_id", "must be an rfc_ run identifier"));
  }
  if (!nonEmpty(session.slug)) errors.push(issue("$.slug", "required"));
  if (!STATUSES.has(session.status)) errors.push(issue("$.status", "invalid"));
  if (!PHASES.includes(session.phase)) errors.push(issue("$.phase", "invalid"));
  if (!Number.isInteger(session.phase_attempt) || session.phase_attempt < 1) {
    errors.push(issue("$.phase_attempt", "must be positive integer"));
  }
  for (const field of ["created_at", "updated_at"]) {
    if (!isIsoDate(session[field])) {
      errors.push(issue(`$.${field}`, "must be an ISO timestamp"));
    }
  }
  validateClosedObject(
    session.source,
    ["repo_root", "worktree", "branch", "base_commit"],
    "$.source",
    errors,
    (value, objectPath) => {
      for (const field of ["repo_root", "worktree", "branch", "base_commit"]) {
        if (!nonEmpty(value[field])) errors.push(issue(`${objectPath}.${field}`, "required"));
      }
    }
  );
  validateClosedObject(
    session.context,
    [
      "configured",
      "source_kind",
      "proposal_path",
      "proposal_identity",
      ...(Object.hasOwn(session.context || {}, "delivery_delegation")
        ? ["delivery_delegation"]
        : []),
      "design_context",
      "linear_id",
      "size",
      "acceptance_criteria",
      "artifact_repo_root",
      "artifact_ownership",
      ...(Object.hasOwn(session.context || {}, "preview_source_root")
        ? ["preview_source_root"]
        : []),
    ],
    "$.context",
    errors,
    (value, objectPath) => {
      if (
        value.preview_source_root !== undefined &&
        value.preview_source_root !== null &&
        (!nonEmpty(value.preview_source_root) || !path.isAbsolute(value.preview_source_root))
      )
        errors.push(
          issue(
            `${objectPath}.preview_source_root`,
            "must be null or an explicitly selected absolute preview worktree"
          )
        );
      if (typeof value.configured !== "boolean")
        errors.push(issue(`${objectPath}.configured`, "must be boolean"));
      if (![null, "proposal", "linear-issue"].includes(value.source_kind))
        errors.push(issue(`${objectPath}.source_kind`, "invalid"));
      if (![null, "M", "L", "XL"].includes(value.size))
        errors.push(issue(`${objectPath}.size`, "invalid"));
      if (value.artifact_repo_root !== null && !nonEmpty(value.artifact_repo_root)) {
        errors.push(issue(`${objectPath}.artifact_repo_root`, "must be null or a path"));
      }
      if (![null, "helper-v1"].includes(value.artifact_ownership))
        errors.push(issue(`${objectPath}.artifact_ownership`, "invalid"));
      validateProposalIdentity(value.proposal_identity, `${objectPath}.proposal_identity`, errors);
      if (value.delivery_delegation !== undefined && value.delivery_delegation !== null) {
        try {
          assertDeliveryDelegation(value.delivery_delegation);
        } catch (error) {
          errors.push(issue(`${objectPath}.delivery_delegation`, error.message));
        }
        if (
          !value.proposal_identity ||
          value.delivery_delegation.content_sha256 !== value.proposal_identity.content_sha256 ||
          value.delivery_delegation.proposal_id !== value.proposal_identity.proposal_id ||
          value.delivery_delegation.revision !== value.proposal_identity.revision
        )
          errors.push(
            issue(
              `${objectPath}.delivery_delegation`,
              "must match trusted canonical product identity"
            )
          );
      }
      if (value.design_context !== null) {
        try {
          validateDesignContext(value.design_context, `${objectPath}.design_context`, {
            repoRoot: nonEmpty(value.artifact_repo_root) ? value.artifact_repo_root : undefined,
            previewSourceRoot: value.preview_source_root || undefined,
          });
        } catch (error) {
          errors.push(issue(`${objectPath}.design_context`, error.message));
        }
      }
      if (
        !Array.isArray(value.acceptance_criteria) ||
        value.acceptance_criteria.some((item) => !nonEmpty(item))
      ) {
        errors.push(issue(`${objectPath}.acceptance_criteria`, "must contain non-empty strings"));
      }
    }
  );
  if (session.artifact !== null) validateArtifactShape(session.artifact, "$.artifact", errors);
  validateReviewShape(session.review, errors);
  validateApprovalShape(session.approval, errors);
  if (!isObject(session.authority)) errors.push(issue("$.authority", "invalid"));
  else {
    validateExactFields(session.authority, AUTHORITY_ACTIONS, "$.authority", errors);
    for (const action of AUTHORITY_ACTIONS) {
      if (typeof session.authority[action] !== "boolean") {
        errors.push(issue(`$.authority.${action}`, "must be boolean"));
      }
    }
  }
  for (const field of ["attempts", "blockers", "history", "authority_log"]) {
    if (!Array.isArray(session[field])) errors.push(issue(`$.${field}`, "must be an array"));
  }
  if (Array.isArray(session.attempts)) {
    session.attempts.forEach((value, index) => {
      validateAttempt(value, index, errors);
      if (isObject(session.execution) && isObject(value?.runtime)) {
        try {
          assertRuntimeMatchesAstraProfile({
            data: RFC_MODEL_PROFILES,
            execution: session.execution,
            runtime: value.runtime,
            legacyRead: true,
          });
        } catch (error) {
          errors.push(issue(`$.attempts[${index}].runtime`, error.message));
        }
      }
    });
  }
  if (Array.isArray(session.history)) {
    session.history.forEach((value, index) => validateHistory(value, index, errors));
  }
  if (Array.isArray(session.authority_log)) {
    session.authority_log.forEach((value, index) => validateAuthorityRecord(value, index, errors));
  }
  if (Array.isArray(session.blockers)) {
    session.blockers.forEach((value, index) => validateBlocker(value, index, errors));
  }
  if (session.migration !== null) {
    validateMigration(session.migration, errors);
  }
  if (session.amendment !== undefined && session.amendment !== null) {
    validateAmendmentShape(session.amendment, errors);
    if (session.amendment?.of_run_id === session.run_id) {
      errors.push(issue("$.amendment.of_run_id", "must name a different, earlier run"));
    }
  }
  if (session.approval?.status === "maintained") {
    if (
      session.amendment?.kind !== "maintenance" ||
      session.review?.status !== "passed" ||
      session.approval.artifact_hash !== session.review.artifact_hash
    )
      errors.push(issue("$.approval", "maintenance requires its current passed review"));
    try {
      validateReviewerVerdicts(session.review?.verdicts, session.review?.artifact_hash, true);
    } catch (error) {
      errors.push(issue("$.review", error.message));
    }
  }
  if (session.approval?.status === "delegated") {
    if (
      !session.context?.delivery_delegation ||
      session.amendment ||
      session.review?.status !== "passed" ||
      session.approval.artifact_hash !== session.review.artifact_hash ||
      session.approval.approved_by !== session.context.delivery_delegation.approved_by ||
      session.approval.approved_at !== session.context.delivery_delegation.approved_at
    )
      errors.push(
        issue(
          "$.approval",
          "delegated derivation requires original product grant and current reviewed artifact"
        )
      );
    try {
      validateReviewerVerdicts(
        session.review?.verdicts,
        session.review?.artifact_hash,
        false,
        session
      );
    } catch (error) {
      errors.push(issue("$.review", error.message));
    }
  }
  validateExecutionShape(session.execution, errors);
  if (session.status === "awaiting_approval" && session.phase !== "approval") {
    errors.push(issue("$.status", "awaiting_approval requires approval phase"));
  }
  if (
    ["approved", "maintained", "delegated"].includes(session.approval.status) &&
    session.phase === "approval"
  ) {
    errors.push(issue("$.approval", "approved session must advance to handoff"));
  }
  if (session.phase === "approval" && session.review?.status !== "passed") {
    errors.push(issue("$.review", "approval phase requires passed review"));
  }
  if (
    ["approved", "maintained", "delegated", "complete"].includes(session.status) &&
    !["approved", "maintained", "delegated"].includes(session.approval?.status)
  ) {
    errors.push(issue("$.approval", `${session.status} session requires explicit approval`));
  }
  if (session.status === "complete" && session.phase !== "handoff") {
    errors.push(issue("$.status", "complete session must remain at handoff"));
  }
  return errors;
}

function validateExactFields(value, fields, objectPath, errors) {
  const allowed = new Set(fields);
  for (const field of Object.keys(value)) {
    if (!allowed.has(field)) errors.push(issue(`${objectPath}.${field}`, "unknown field"));
  }
  for (const field of fields) {
    if (!Object.prototype.hasOwnProperty.call(value, field)) {
      errors.push(issue(`${objectPath}.${field}`, "required"));
    }
  }
}

function validateClosedObject(value, fields, objectPath, errors, validate) {
  if (!isObject(value)) {
    errors.push(issue(objectPath, "must be an object"));
    return;
  }
  validateExactFields(value, fields, objectPath, errors);
  validate(value, objectPath);
}

function validateRecordObject(value, fields, objectPath, errors) {
  if (!isObject(value)) {
    errors.push(issue(objectPath, "must be an object"));
    return;
  }
  validateExactFields(value, fields, objectPath, errors);
}

function validateAttempt(value, index, errors) {
  const objectPath = `$.attempts[${index}]`;
  const fields = [
    "phase",
    "attempt",
    "status",
    "summary",
    "artifact_hash",
    "recorded_at",
    "runtime",
    "result_hash",
  ];
  validateRecordObject(value, fields, objectPath, errors);
  if (!isObject(value)) return;
  if (!PHASES.filter((phase) => phase !== "approval").includes(value.phase))
    errors.push(issue(`${objectPath}.phase`, "invalid"));
  if (!Number.isInteger(value.attempt) || value.attempt < 1)
    errors.push(issue(`${objectPath}.attempt`, "invalid"));
  if (!RESULT_STATUSES.has(value.status)) errors.push(issue(`${objectPath}.status`, "invalid"));
  if (!nonEmpty(value.summary)) errors.push(issue(`${objectPath}.summary`, "required"));
  if (value.artifact_hash !== null && !/^sha256:[0-9a-f]{64}$/.test(value.artifact_hash || "")) {
    errors.push(issue(`${objectPath}.artifact_hash`, "invalid"));
  }
  if (!isIsoDate(value.recorded_at)) errors.push(issue(`${objectPath}.recorded_at`, "invalid"));
  validateRuntimeRecord(value.runtime, `${objectPath}.runtime`, errors);
  if (!/^sha256:[0-9a-f]{64}$/.test(value.result_hash || ""))
    errors.push(issue(`${objectPath}.result_hash`, "invalid"));
}

function validateRuntimeRecord(value, objectPath, errors) {
  const fields = ["provider", "model", "reasoning", "session_id"];
  validateRecordObject(value, fields, objectPath, errors);
  if (!isObject(value)) return;
  for (const field of ["provider", "model", "reasoning"]) {
    if (!nonEmpty(value[field])) errors.push(issue(`${objectPath}.${field}`, "required"));
  }
  if (value.session_id !== null && !nonEmpty(value.session_id)) {
    errors.push(issue(`${objectPath}.session_id`, "must be null or string"));
  }
}

function validateProposalIdentity(value, objectPath, errors) {
  if (value === null) return;
  const fields = [
    "kind",
    "trusted_approval",
    "proposal_id",
    "slug",
    "revision",
    "lifecycle",
    "content_sha256",
    "approved_proposal_sha256",
    "current_proposal_sha256",
    "decision_id",
    "decision_sha256",
    "exact_approved_bytes_current",
  ];
  validateRecordObject(value, fields, objectPath, errors);
  if (!isObject(value)) return;
  if (value.kind !== "approved-canonical-json")
    errors.push(issue(`${objectPath}.kind`, "must identify approved canonical JSON"));
  if (value.trusted_approval !== true)
    errors.push(issue(`${objectPath}.trusted_approval`, "must be true"));
  for (const field of ["proposal_id", "slug"]) {
    if (!nonEmpty(value[field])) errors.push(issue(`${objectPath}.${field}`, "required"));
  }
  if (!Number.isInteger(value.revision) || value.revision < 1)
    errors.push(issue(`${objectPath}.revision`, "must be a positive integer"));
  if (!["approved", "planned", "in-progress", "done"].includes(value.lifecycle))
    errors.push(issue(`${objectPath}.lifecycle`, "must preserve approved lineage"));
  for (const field of ["content_sha256", "approved_proposal_sha256", "current_proposal_sha256"]) {
    if (!/^sha256:[0-9a-f]{64}$/.test(value[field] || ""))
      errors.push(issue(`${objectPath}.${field}`, "must be sha256"));
  }
  if ((value.decision_id === null) !== (value.decision_sha256 === null))
    errors.push(issue(objectPath, "decision identity and hash must both be null or both be bound"));
  if (value.decision_id !== null && !nonEmpty(value.decision_id))
    errors.push(issue(`${objectPath}.decision_id`, "must be null or a string"));
  if (value.decision_sha256 !== null && !/^sha256:[0-9a-f]{64}$/.test(value.decision_sha256 || ""))
    errors.push(issue(`${objectPath}.decision_sha256`, "must be null or sha256"));
  if (typeof value.exact_approved_bytes_current !== "boolean")
    errors.push(issue(`${objectPath}.exact_approved_bytes_current`, "must be boolean"));
}

function validateHistory(value, index, errors) {
  const objectPath = `$.history[${index}]`;
  validateRecordObject(
    value,
    ["prior_phase", "next_phase", "reason", "timestamp"],
    objectPath,
    errors
  );
  if (!isObject(value)) return;
  for (const field of ["prior_phase", "next_phase", "reason"]) {
    if (!nonEmpty(value[field])) errors.push(issue(`${objectPath}.${field}`, "required"));
  }
  if (!isIsoDate(value.timestamp)) errors.push(issue(`${objectPath}.timestamp`, "invalid"));
}

function validateAuthorityRecord(value, index, errors) {
  const objectPath = `$.authority_log[${index}]`;
  validateRecordObject(value, ["action", "granted", "reason", "recorded_at"], objectPath, errors);
  if (!isObject(value)) return;
  if (!AUTHORITY_ACTIONS.includes(value.action))
    errors.push(issue(`${objectPath}.action`, "invalid"));
  if (typeof value.granted !== "boolean") errors.push(issue(`${objectPath}.granted`, "invalid"));
  if (!nonEmpty(value.reason)) errors.push(issue(`${objectPath}.reason`, "required"));
  if (!isIsoDate(value.recorded_at)) errors.push(issue(`${objectPath}.recorded_at`, "invalid"));
}

function validateBlocker(value, index, errors) {
  const objectPath = `$.blockers[${index}]`;
  const fields = [
    "code",
    "reason",
    "remediation",
    "phase",
    "recorded_at",
    "resolved_at",
    "resolution",
  ];
  if (!isObject(value)) {
    errors.push(issue(objectPath, "must be an object"));
    return;
  }
  for (const field of Object.keys(value)) {
    if (!fields.includes(field)) errors.push(issue(`${objectPath}.${field}`, "unknown field"));
  }
  for (const field of ["code", "reason", "remediation"]) {
    if (!nonEmpty(value[field])) errors.push(issue(`${objectPath}.${field}`, "required"));
  }
  if (value.phase !== undefined && !PHASES.includes(value.phase))
    errors.push(issue(`${objectPath}.phase`, "invalid"));
  for (const field of ["recorded_at", "resolved_at"]) {
    if (value[field] !== undefined && !isIsoDate(value[field]))
      errors.push(issue(`${objectPath}.${field}`, "invalid"));
  }
  if (value.resolution !== undefined && !nonEmpty(value.resolution))
    errors.push(issue(`${objectPath}.resolution`, "invalid"));
}

function validateMigration(value, errors) {
  const objectPath = "$.migration";
  validateRecordObject(
    value,
    ["legacy_path", "legacy_stage", "migrated_at", "approval_trusted", "reason"],
    objectPath,
    errors
  );
  if (!isObject(value)) return;
  for (const field of ["legacy_path", "legacy_stage", "reason"]) {
    if (!nonEmpty(value[field])) errors.push(issue(`${objectPath}.${field}`, "required"));
  }
  if (!isIsoDate(value.migrated_at)) errors.push(issue(`${objectPath}.migrated_at`, "invalid"));
  if (value.approval_trusted !== false)
    errors.push(issue(`${objectPath}.approval_trusted`, "must be false"));
}

function validateAmendmentShape(value, errors) {
  const objectPath = "$.amendment";
  validateRecordObject(
    value,
    [
      ...(Object.hasOwn(value || {}, "kind") ? ["kind"] : []),
      "of_run_id",
      "prior_artifact",
      "prior_approval_sha256",
      "amended_issue_nums",
      "reason",
      "created_at",
    ],
    objectPath,
    errors
  );
  if (!isObject(value)) return;
  if (!/^rfc_[A-Za-z0-9_-]+$/.test(value.of_run_id || "")) {
    errors.push(issue(`${objectPath}.of_run_id`, "must be an rfc_ run identifier"));
  }
  validateArtifactShape(value.prior_artifact, `${objectPath}.prior_artifact`, errors);
  if (!/^sha256:[0-9a-f]{64}$/.test(value.prior_approval_sha256 || "")) {
    errors.push(issue(`${objectPath}.prior_approval_sha256`, "must be sha256"));
  }
  if (value.kind !== undefined && !["maintenance", "owns-only"].includes(value.kind))
    errors.push(issue(`${objectPath}.kind`, "invalid"));
  const nums = value.amended_issue_nums;
  if (
    !Array.isArray(nums) ||
    nums.length === 0 ||
    nums.some(
      (num, index) => !Number.isInteger(num) || num < 1 || (index > 0 && num <= nums[index - 1])
    )
  ) {
    errors.push(
      issue(`${objectPath}.amended_issue_nums`, "must be ascending unique positive integers")
    );
  }
  if (!nonEmpty(value.reason)) errors.push(issue(`${objectPath}.reason`, "required"));
  if (!isIsoDate(value.created_at)) errors.push(issue(`${objectPath}.created_at`, "invalid"));
}

function validateArtifactShape(value, objectPath, errors) {
  validateClosedObject(
    value,
    ["html_path", "json_path", "html_hash", "sidecar_hash", "repo_root", "commit"],
    objectPath,
    errors,
    (artifact, artifactPath) => {
      for (const field of ["html_path", "json_path", "repo_root", "commit"]) {
        if (!nonEmpty(artifact[field])) errors.push(issue(`${artifactPath}.${field}`, "required"));
      }
      for (const field of ["html_hash", "sidecar_hash"]) {
        if (!/^sha256:[0-9a-f]{64}$/.test(artifact[field] || "")) {
          errors.push(issue(`${artifactPath}.${field}`, "must be sha256"));
        }
      }
    }
  );
}

function validateReviewShape(value, errors) {
  validateClosedObject(
    value,
    ["status", "artifact_hash", "rounds", "verdicts", "reviewed_at"],
    "$.review",
    errors,
    (review) => {
      if (!["not_started", "passed"].includes(review.status))
        errors.push(issue("$.review.status", "invalid"));
      if (!Number.isInteger(review.rounds) || review.rounds < 0)
        errors.push(issue("$.review.rounds", "invalid"));
      if (!Array.isArray(review.verdicts)) errors.push(issue("$.review.verdicts", "must be array"));
      if (review.status === "passed" && !/^sha256:[0-9a-f]{64}$/.test(review.artifact_hash || "")) {
        errors.push(issue("$.review.artifact_hash", "passed review requires artifact hash"));
      }
      if (review.reviewed_at !== null && !isIsoDate(review.reviewed_at)) {
        errors.push(issue("$.review.reviewed_at", "invalid"));
      }
      if (review.status === "passed" && !isIsoDate(review.reviewed_at)) {
        errors.push(issue("$.review.reviewed_at", "passed review requires timestamp"));
      }
      if (review.status === "passed" && Array.isArray(review.verdicts)) {
        try {
          validateReviewerVerdicts(review.verdicts, review.artifact_hash);
        } catch (error) {
          errors.push(issue("$.review.verdicts", error.message));
        }
      }
    }
  );
}

function validateApprovalShape(value, errors) {
  validateClosedObject(
    value,
    ["status", "approved_by", "approved_at", "artifact_hash"],
    "$.approval",
    errors,
    (approval) => {
      if (!["pending", "approved", "maintained", "delegated"].includes(approval.status))
        errors.push(issue("$.approval.status", "invalid"));
      if (["approved", "maintained", "delegated"].includes(approval.status)) {
        if (!nonEmpty(approval.approved_by))
          errors.push(issue("$.approval.approved_by", "required"));
        if (!isIsoDate(approval.approved_at))
          errors.push(issue("$.approval.approved_at", "invalid"));
        if (!/^sha256:[0-9a-f]{64}$/.test(approval.artifact_hash || ""))
          errors.push(issue("$.approval.artifact_hash", "invalid"));
      }
    }
  );
}

function validateExecutionShape(value, errors) {
  validateClosedObject(
    value,
    ["profile", "runtime", "model", "reasoning", "mode", "runtime_session_id", "headless"],
    "$.execution",
    errors,
    (execution) => {
      for (const field of ["profile", "runtime", "model", "reasoning", "mode"]) {
        if (!nonEmpty(execution[field])) errors.push(issue(`$.execution.${field}`, "required"));
      }
      if (execution.runtime_session_id !== null && !nonEmpty(execution.runtime_session_id))
        errors.push(issue("$.execution.runtime_session_id", "must be null or string"));
      if (typeof execution.headless !== "boolean") {
        errors.push(issue("$.execution.headless", "must be boolean"));
      }
      try {
        assertAstraProfileIntegrity({
          data: RFC_MODEL_PROFILES,
          provider: execution.runtime,
          profileName: execution.profile,
          model: execution.model,
          effort: execution.reasoning,
          profileWasExplicit: true,
          legacyRead: true,
        });
      } catch (error) {
        errors.push(issue("$.execution", error.message));
      }
    }
  );
}

function assertValidSession(session) {
  const errors = validateSession(session);
  if (errors.length) {
    throw new Error(
      `invalid RFC session: ${errors.map((item) => `${item.path} ${item.message}`).join("; ")}`
    );
  }
  return session;
}

function upgradeCompatibleSession(input) {
  if (!isObject(input) || input.schema_version !== 2) return input;
  const session = structuredClone(input);
  if (isObject(session.context) && !Object.hasOwn(session.context, "proposal_identity"))
    session.context.proposal_identity = null;
  if (isObject(session.context) && !Object.hasOwn(session.context, "preview_source_root"))
    session.context.preview_source_root = null;
  if (isObject(session.context) && !Object.hasOwn(session.context, "delivery_delegation"))
    session.context.delivery_delegation = null;
  if (isObject(session.context) && !Object.hasOwn(session.context, "design_context"))
    session.context.design_context = null;
  if (isObject(session.context) && !Object.hasOwn(session.context, "artifact_ownership"))
    session.context.artifact_ownership = null;
  if (!Object.hasOwn(session, "amendment")) session.amendment = null;
  return session;
}

function canonicalPreviewRoot(value) {
  if (value === undefined || value === null) return null;
  try {
    if (!nonEmpty(value) || !path.isAbsolute(value))
      throw new Error("must be an absolute selected worktree");
    const selected = fs.realpathSync(value);
    if (fs.realpathSync(findGitRoot(selected)) !== selected)
      throw new Error("must be a Git worktree root");
    return selected;
  } catch (error) {
    throw new Error(`invalid preview_source_root: ${error.message}`);
  }
}

function normalizeSlug(value) {
  const slug = String(value)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  if (!slug) throw new Error("RFC slug is empty after normalization");
  return slug;
}

function gitValue(cwd, args, fallback) {
  try {
    return runGit(args, cwd, { timeout: 10_000 }) || fallback;
  } catch {
    return fallback;
  }
}

function verifySourceIdentity(session) {
  canonicalPreviewRoot(session.context?.preview_source_root);
  const root = findGitRoot(session.source.worktree);
  if (!root || fs.realpathSync(root) !== fs.realpathSync(session.source.repo_root)) {
    throw new Error("source worktree no longer belongs to the recorded repository");
  }
  const branch = gitValue(session.source.worktree, ["branch", "--show-current"], "detached");
  if (branch !== session.source.branch) {
    throw new Error(
      `source branch changed: expected ${session.source.branch}, observed ${branch}; reinitialize or recertify workspace`
    );
  }
  if (session.context?.configured && session.context.artifact_ownership === "helper-v1") {
    try {
      verifyArtifactWorktreeOwnership({
        worktree: session.context.artifact_repo_root,
        slug: session.slug,
        kind: "rfc",
      });
    } catch (error) {
      throw new Error(`invalid RFC artifact_repo_root: ${error.message}`);
    }
  }
}

function verifyProposalIdentity(session) {
  const identity = session.context?.proposal_identity;
  if (!identity) return;
  let projectRoot;
  try {
    projectRoot = fs.realpathSync(findGitRoot(path.dirname(session.context.proposal_path)));
  } catch (error) {
    throw new Error(`proposal identity cannot resolve its Git worktree: ${error.message}`);
  }
  let trusted;
  try {
    trusted = readApprovedProposal(session.context.proposal_path, {
      projectRoot,
      previewSourceRoot: canonicalPreviewRoot(session.context.preview_source_root),
      requireCurrentPrototypeIdentity: true,
      requireExperienceClassification: true,
      expectedDecision: {
        id: identity.decision_id,
        sha256: identity.decision_sha256,
      },
    });
  } catch (error) {
    throw new Error(`proposal identity is no longer trusted: ${error.message}`);
  }
  const observed = {
    proposal_id: trusted.contract.proposal_id,
    slug: trusted.contract.slug,
    revision: trusted.contract.revision,
    content_sha256: trusted.contract.content_sha256,
    approved_proposal_sha256: trusted.approval.proposal_sha256,
    decision_id: trusted.approval.decision_id,
    decision_sha256: trusted.approval.decision_sha256,
  };
  for (const [field, value] of Object.entries(observed)) {
    if (identity[field] !== value)
      throw new Error(`proposal identity ${field} drifted; re-run RFC intake`);
  }
  if (
    stableStringify(session.context.delivery_delegation || null) !==
    stableStringify(trusted.approval.delivery_delegation || null)
  )
    throw new Error("proposal delivery delegation drifted; re-run RFC intake");
  const trustedDesignContext = trusted.contract.design_context || null;
  if (stableStringify(session.context.design_context) !== stableStringify(trustedDesignContext)) {
    throw new Error("proposal design_context drifted; re-run RFC intake");
  }
  const order = { approved: 0, planned: 1, "in-progress": 2, done: 3 };
  if (
    !(trusted.contract.lifecycle in order) ||
    order[trusted.contract.lifecycle] < order[identity.lifecycle]
  )
    throw new Error("proposal lifecycle moved backwards; re-run RFC intake");
}

function issue(pathValue, message) {
  return { path: pathValue, message };
}

function isObject(value) {
  return isRecordObject(value);
}

function nonEmpty(value) {
  return typeof value === "string" && value.trim().length > 0;
}

module.exports = {
  verifyProposalIdentity,
  handoffLifecycle,
  renderMaintenanceArtifact,
  assertMaintenanceHtml,
  maintenanceLines,
  AUTHORITY_ACTIONS,
  PHASES,
  REQUIRED_REVIEW_LENSES,
  applyContext,
  approveSession,
  approvalAuditRecord,
  assertOwnsOnlyHtml,
  approvalTransitionDigest,
  assertValidSession,
  buildApprovalAudit,
  createAmendmentSession,
  createSession,
  grantAuthority,
  hashResult,
  migrateLegacyMarkdown,
  nextDecision,
  readCommittedApprovalAudit,
  readCommittedHtml,
  readCommittedSidecar,
  recertifyContext,
  recordResult,
  resumeBlocked,
  reviseSession,
  validateSession,
  upgradeCompatibleSession,
  verifyArtifact,
  artifactFingerprint,
};
