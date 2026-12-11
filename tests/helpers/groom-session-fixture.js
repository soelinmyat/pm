"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { recordResult } = require("../../scripts/lib/groom-session-schema");
const { materializeProposalSources, reviewOutcome, reviewRow } = require("./groom-review-fixture");
function advanceTo(session, target) {
  while (session.phase !== target) session = recordResult(session, passed(session));
  return session;
}

function passCurrentReview(session, proposal) {
  assert.equal(session.phase, "review");
  return recordResult(
    session,
    passed(session, {
      proposal,
      question_outcomes: session.routing.review_questions.map((question, index) =>
        reviewOutcome(question, proposal.content_hash, index)
      ),
      evidence: [evidence("review")],
    })
  );
}

function passed(session, overrides = {}) {
  const evidenceKinds = {
    intake: ["intake"],
    research: ["research"],
    scope: ["scope"],
    synthesis: ["synthesis"],
    design: ["design"],
    draft: ["proposal", "artifact"],
    review: ["review"],
    presentation: ["presentation", "artifact"],
    handoff: ["handoff"],
    retro: ["retro"],
  };
  return {
    schema_version: 1,
    run_id: session.run_id,
    phase: session.phase,
    attempt: session.phase_attempt,
    status: "passed",
    summary: `${session.phase} complete`,
    proposal: null,
    evidence: (evidenceKinds[session.phase] || []).map(evidence),
    question_outcomes: [],
    capability_downgrades: [],
    blocker: null,
    runtime: { provider: "inline", model: "test", reasoning: "high", session_id: null },
    ...overrides,
  };
}

function evidence(kind) {
  return { kind, command: "test", exit_code: 0, artifact: null };
}

function proposalIdentity(jsonPath, revision) {
  const { proposalBytesHash, proposalContentHash } = require("../../scripts/lib/proposal-schema");
  const bytes = fs.readFileSync(jsonPath);
  const proposal = JSON.parse(bytes);
  return {
    json_path: jsonPath,
    proposal_sha256: proposalBytesHash(bytes),
    content_hash: proposalContentHash(proposal),
    revision,
    lifecycle: proposal.lifecycle || "draft",
  };
}

function bindSessionReviewContract(session, proposalPath, options = {}) {
  const proposal = JSON.parse(fs.readFileSync(proposalPath, "utf8"));
  bindSessionReviewContractObject(session, proposal, options);
  const projectRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: path.dirname(proposalPath),
    encoding: "utf8",
  }).trim();
  materializeProposalSources(projectRoot, proposal);
  fs.writeFileSync(proposalPath, `${JSON.stringify(proposal)}\n`);
}

function bindSessionReviewContractObject(session, proposal, { complete = false } = {}) {
  if (!proposal.design_context) {
    proposal.design_context = {
      design_requirements: ["Keep the proposal decision state understandable to its reviewer."],
      ui_impact: false,
      prototype: null,
      critical_states: ["draft", "reviewed", "approved"],
      experience_invariants: [
        "Every lifecycle transition preserves a clear current decision state for the reviewer.",
      ],
      visual_invariants: [],
    };
  }
  if (!Array.isArray(proposal.evidence)) {
    proposal.evidence = [
      {
        id: "evidence:baseline",
        kind: "research",
        path: "pm/research/baseline.md",
        summary: "Baseline observations for the proposal review contract.",
        observed_at: "2026-07-14T00:00:00.000Z",
      },
    ];
  }
  proposal.source = {
    ...(proposal.source || {}),
    kind: "groom-session",
    session_id: session.run_id,
    lineage:
      Array.isArray(proposal.source?.lineage) && proposal.source.lineage.length
        ? proposal.source.lineage
        : [
            {
              id: "source:baseline",
              path: "pm/research/baseline.md",
              sha256: `sha256:${"0".repeat(64)}`,
            },
          ],
  };
  proposal.review_contract = {
    session_id: session.run_id,
    tier: session.context.tier,
    required_question_ids: session.routing.review_questions.map((question) => question.id),
  };
  proposal.question_reviews = complete
    ? session.routing.review_questions.map((question, index) => reviewRow(question, index))
    : [];
}

function makeRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-groom-session-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
  fs.writeFileSync(path.join(root, "README.md"), "test\n");
  execFileSync("git", ["add", "."], { cwd: root });
  execFileSync("git", ["commit", "-qm", "init"], { cwd: root });
  return root;
}

function makeOwnedArtifact(repo, slug) {
  const branch = `codex/${slug}-groom`;
  const worktree = path.join(repo, ".owned", slug);
  execFileSync("git", ["remote", "add", "origin", repo], { cwd: repo });
  execFileSync("git", ["worktree", "add", "-q", "-b", branch, worktree], { cwd: repo });
  const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  const urlHash = crypto.createHash("sha256").update(repo).digest("hex");
  for (const [key, value] of [
    [`branch.${branch}.pmArtifactBase`, base],
    [`branch.${branch}.pmArtifactKind`, "groom"],
    [`branch.${branch}.pmArtifactRemote`, "origin"],
    [`branch.${branch}.pmArtifactDefaultBranch`, "main"],
    [`branch.${branch}.pmArtifactRemoteUrlSha256`, urlHash],
  ])
    execFileSync("git", ["config", key, value], { cwd: repo });
  return worktree;
}

module.exports = {
  advanceTo,
  passCurrentReview,
  passed,
  evidence,
  proposalIdentity,
  bindSessionReviewContract,
  bindSessionReviewContractObject,
  makeRepo,
  makeOwnedArtifact,
};
