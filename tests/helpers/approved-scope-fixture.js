"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const groom = require("../../scripts/lib/groom-session-schema");
const { proposalContentHash, readApprovedProposal } = require("../../scripts/lib/proposal-schema");
const {
  advanceTo,
  passed,
  proposalIdentity,
  passCurrentReview,
  bindSessionReviewContractObject,
  makeOwnedArtifact,
} = require("./groom-session-fixture");
const { materializeProposalSources } = require("./groom-review-fixture");
const {
  completeApprovedRun,
  makeRfcRepo,
  defaultIssues,
  markOwnedRfcRoot,
} = require("./rfc-run-fixture");
const { rfcIssuesToDevWorkUnits } = require("../../scripts/lib/rfc-work-units");
const {
  applyRouting,
  createSession,
  writeSession,
} = require("../../scripts/lib/dev-session-schema");
const template = require("../fixtures/proposals/strong-v1.json");
const slug = template.slug;
const hash = (bytes) => "sha256:" + crypto.createHash("sha256").update(bytes).digest("hex");

function approvedGroomFixture(repo, artifactDir, revision, options = {}) {
  const p = structuredClone(template);
  p.revision = revision;
  p.acceptance_criteria[0].then += " Product revision " + revision + ".";
  const relative = "pm/backlog/proposals/" + slug + ".json";
  let s = groom.applyContext(groom.createSession({ slug, sourceDir: repo.root, tier: "quick" }), {
    title: p.title,
    outcome: p.outcome,
    source_kind: "idea",
    evidence_refs: [],
    artifact_repo_root: artifactDir,
  });
  p.lifecycle = "reviewed";
  bindSessionReviewContractObject(s, p, { complete: true });
  materializeProposalSources(artifactDir, p);
  p.review = {
    status: "passed",
    revision,
    content_sha256: proposalContentHash(p),
    completed_at: new Date().toISOString(),
  };
  const pp = path.join(artifactDir, relative);
  fs.mkdirSync(path.dirname(pp), { recursive: true });
  fs.writeFileSync(pp, (options.encode || ((value) => JSON.stringify(value, null, 2) + "\n"))(p));
  s = advanceTo(s, "draft");
  s = groom.recordResult(s, passed(s, { proposal: proposalIdentity(pp, revision) }));
  s = passCurrentReview(s, proposalIdentity(pp, revision));
  s = groom.approveSession(s, { approvedBy: "Fixture product owner" });
  return { session: s, p, pp, relative };
}

function reviewedPackage(repo, artifactDir, revision) {
  const { session, p, pp, relative } = approvedGroomFixture(repo, artifactDir, revision);
  let s = session;
  p.lifecycle = "approved";
  fs.writeFileSync(pp, JSON.stringify(p, null, 2) + "\n");
  const approval = groom.buildApprovalAudit(s);
  fs.writeFileSync(
    pp.replace(/\.json$/, ".approval.json"),
    JSON.stringify(approval, null, 2) + "\n"
  );
  s = groom.recordResult(s, passed(s, { proposal: proposalIdentity(pp, revision) }));
  s = groom.recordResult(s, passed(s));
  const completed = path.join(
    repo.root,
    ".pm/groom-sessions/completed",
    slug,
    s.run_id,
    "session.json"
  );
  fs.mkdirSync(path.dirname(completed), { recursive: true });
  fs.writeFileSync(completed, JSON.stringify(s));
  for (const lineage of p.source.lineage) {
    const source = path.join(repo.root, lineage.path);
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.copyFileSync(path.join(artifactDir, lineage.path), source);
  }
  fs.cpSync(path.join(artifactDir, "pm"), path.join(repo.root, "pm"), { recursive: true });
  const proposalPath = path.join(repo.root, relative);
  const checked = readApprovedProposal(proposalPath, { projectRoot: repo.root });
  const issues = defaultIssues();
  issues[0].acceptance_criteria = p.acceptance_criteria.map((a) => a.then);
  const rfc = completeApprovedRun(repo, slug, {
    proposalPath,
    designContext: p.design_context,
    size: p.size,
    issues,
  });
  const rfcArchive = JSON.parse(fs.readFileSync(rfc.archivePath));
  const sidecarPath = rfcArchive.artifact.json_path;
  const bytes = fs.readFileSync(sidecarPath),
    sidecar = JSON.parse(bytes);
  return {
    checked,
    proposalPath,
    sidecarPath,
    designContext: p.design_context,
    sidecar,
    identity: { path: sidecarPath, sha256: hash(bytes), slug, schema_version: 3 },
    groomArchive: completed,
    rfcArchive: rfc.archivePath,
  };
}

function scopeFixture(t) {
  const repo = makeRfcRepo();
  repo.root = fs.realpathSync(repo.root);
  repo.own = (slug) => markOwnedRfcRoot(repo.root, slug);
  t.after(() => repo.cleanup());
  fs.appendFileSync(path.join(repo.root, ".git/info/exclude"), "\n.pm/\n.owned/\n");
  const artifact = makeOwnedArtifact(repo.root, slug);
  const old = reviewedPackage(repo, artifact, 1);
  const git = (...args) => execFileSync("git", args, { cwd: repo.root, encoding: "utf8" }).trim();
  const wt = repo.root + "-delivery";
  t.after(() => fs.rmSync(wt, { recursive: true, force: true }));
  git("worktree", "add", "-b", "codex/" + slug, wt);
  const before = rfcIssuesToDevWorkUnits(old.sidecar, { repoRoot: repo.root });
  let session = createSession({ slug, sourceDir: repo.root, allowSlugMismatch: true });
  session.source.branch = "codex/" + slug;
  session.source.worktree = fs.realpathSync(wt);
  session = applyRouting(
    session,
    {
      kind: "proposal",
      size: "L",
      risk: { security: 3, ui: 2, behavioral: 2 },
      ui_platform: "web",
      proposal_path: old.proposalPath,
      work_units: before,
    },
    { rfcSidecar: old.identity }
  );
  session.phase = "review";
  const sessionPath = path.join(repo.root, ".pm/dev-sessions", slug, "session.json");
  fs.mkdirSync(path.dirname(sessionPath), { recursive: true });
  writeSession(sessionPath, session);
  const revised = reviewedPackage(repo, artifact, 2);
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: wt, encoding: "utf8" }).trim();
  return { sessionPath, wt, head, old, revised };
}
module.exports = { scopeFixture, hash, approvedGroomFixture };
