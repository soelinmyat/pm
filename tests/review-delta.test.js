"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  buildCommand,
  checkCommand,
  parseArgs,
  recordCommand,
  showCommand,
} = require("../scripts/review-delta");
const { changedFileInventory } = require("../scripts/review-target");

const REVIEW_DIR = ".pm/dev-sessions/example/review";

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pm-review-delta-"));
  const run = (...args) => {
    const result = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
    assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout.trim();
  };
  run("init", "-q", "-b", "main");
  run("config", "user.email", "test@example.com");
  run("config", "user.name", "Test User");
  run("config", "commit.gpgsign", "false");
  return { dir, run };
}

function commitFile(repo, file, content, message) {
  const target = path.join(repo.dir, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  repo.run("add", "-A");
  repo.run("commit", "-q", "-m", message);
  return repo.run("rev-parse", "HEAD");
}

function digest(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

// Builds a repo holding a certified feature branch: a passed canonical review
// report frozen at `reviewed` covering src/app.js, with .pm/ ignored so the
// evidence directory does not dirty the worktree.
function certifiedRepo() {
  const repo = makeRepo();
  commitFile(repo, ".gitignore", ".pm/\n");
  const base = commitFile(repo, "src/app.js", "line1\nline2\nline3\n", "base");
  repo.run("switch", "-q", "-c", "feature");
  const reviewed = commitFile(repo, "src/app.js", "line1\nline2\nline3\nfeature\n", "feature");
  const diff = spawnSync("git", ["diff", "--binary", `${base}...${reviewed}`], {
    cwd: repo.dir,
    maxBuffer: 64 * 1024 * 1024,
  }).stdout;
  const reviewDir = path.join(repo.dir, REVIEW_DIR);
  const runDir = path.join(reviewDir, "runs/run-1/round-1");
  fs.mkdirSync(runDir, { recursive: true });
  const target = {
    source: {
      commit: reviewed,
      base_ref: "origin/main",
      base_commit: base,
      remote_push_url_sha256: "a".repeat(64),
      diff_sha256: digest(diff),
    },
    changed_files: changedFileInventory(repo.dir, base, reviewed),
  };
  const targetBytes = Buffer.from(`${JSON.stringify(target, null, 2)}`);
  fs.writeFileSync(path.join(runDir, "target.json"), targetBytes);
  const report = {
    outcome: "passed",
    source: { commit: reviewed, base_ref: "origin/main", base_commit: base },
    target: {
      path: `${REVIEW_DIR}/runs/run-1/round-1/target.json`,
      sha256: digest(targetBytes),
    },
  };
  fs.writeFileSync(path.join(reviewDir, "report.json"), JSON.stringify(report, null, 2));
  return { repo, base, reviewed };
}

function passingResult(repo, files) {
  const file = path.join(repo.dir, ".pm/reviewer-result.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({
      reviewer: { provider: "claude", model: "test-model", effort: "high" },
      lenses: ["bug", "edge", "reuse", "quality", "efficiency"],
      findings: [],
      summary: `Delta review of ${files.join(", ")} found no blocking issue.`,
    })
  );
  return ".pm/reviewer-result.json";
}

test("review-delta build/record/check certifies a bounded post-pass fix chain", () => {
  const { repo } = certifiedRepo();
  try {
    const fix1 = commitFile(repo, "src/app.js", "line1\nline2\nline3\nfeature\nfix1\n", "fix 1");
    const built = buildCommand({ root: repo.dir, reviewDir: REVIEW_DIR });
    assert.equal(built.ok, true);
    assert.equal(built.chain_index, 1);
    assert.equal(built.commit, fix1);
    assert.deepEqual(built.files, ["src/app.js"]);
    assert.equal(fs.existsSync(path.join(repo.dir, built.pending)), true);

    const recorded = recordCommand({
      root: repo.dir,
      reviewDir: REVIEW_DIR,
      result: passingResult(repo, built.files),
    });
    assert.equal(recorded.ok, true);
    assert.equal(recorded.outcome, "passed");
    assert.equal(recorded.supplement, `${REVIEW_DIR}/supplements/supplement-1.json`);
    assert.equal(fs.existsSync(path.join(repo.dir, built.pending)), false);

    const checked = checkCommand({ root: repo.dir, reviewDir: REVIEW_DIR });
    assert.equal(checked.ok, true, checked.reason);
    assert.equal(checked.method, "delta-chain");

    const fix2 = commitFile(
      repo,
      "src/app.js",
      "line1\nline2\nline3\nfeature\nfix1\nfix2\n",
      "fix 2"
    );
    const secondBuild = buildCommand({ root: repo.dir, reviewDir: REVIEW_DIR });
    assert.equal(secondBuild.chain_index, 2);
    assert.equal(secondBuild.prior_commit, fix1);
    assert.equal(secondBuild.commit, fix2);
    const secondRecord = recordCommand({
      root: repo.dir,
      reviewDir: REVIEW_DIR,
      result: passingResult(repo, secondBuild.files),
    });
    assert.equal(secondRecord.outcome, "passed");
    assert.equal(checkCommand({ root: repo.dir, reviewDir: REVIEW_DIR }).ok, true);

    commitFile(repo, "src/app.js", "line1\nline2\nline3\nfeature\nfix1\nfix2\nfix3\n", "fix 3");
    assert.throws(
      () => buildCommand({ root: repo.dir, reviewDir: REVIEW_DIR }),
      /delta budget exhausted/
    );
    assert.equal(checkCommand({ root: repo.dir, reviewDir: REVIEW_DIR }).ok, false);
  } finally {
    fs.rmSync(repo.dir, { recursive: true, force: true });
  }
});

test("review-delta build rejects out-of-scope, oversized, and already-certified deltas", () => {
  const { repo, reviewed } = certifiedRepo();
  try {
    assert.throws(
      () => buildCommand({ root: repo.dir, reviewDir: REVIEW_DIR }),
      /already certified/
    );

    commitFile(repo, "src/other.js", "new file\n", "out of scope");
    assert.throws(
      () => buildCommand({ root: repo.dir, reviewDir: REVIEW_DIR }),
      /outside the certified changed-file set/
    );
    repo.run("reset", "-q", "--hard", reviewed);

    commitFile(repo, "src/app.js", `${"padding\n".repeat(80)}feature\n`, "oversized");
    assert.throws(
      () => buildCommand({ root: repo.dir, reviewDir: REVIEW_DIR }),
      /over the 50-line budget/
    );
    repo.run("reset", "-q", "--hard", reviewed);

    commitFile(repo, "tests/app.test.js", "test line\n".repeat(120), "test-only churn");
    const testOnly = buildCommand({ root: repo.dir, reviewDir: REVIEW_DIR });
    assert.equal(testOnly.ok, true);
    assert.equal(testOnly.code_lines, 0);
  } finally {
    fs.rmSync(repo.dir, { recursive: true, force: true });
  }
});

test("review-delta build rejects a rename that crosses the exempt boundary", () => {
  const { repo } = certifiedRepo();
  try {
    fs.mkdirSync(path.join(repo.dir, "tests"), { recursive: true });
    fs.renameSync(path.join(repo.dir, "src/app.js"), path.join(repo.dir, "tests/app.test.js"));
    repo.run("add", "-A");
    repo.run("commit", "-q", "-m", "relocate source into tests");

    assert.throws(
      () => buildCommand({ root: repo.dir, reviewDir: REVIEW_DIR }),
      /delta is ineligible: rename between exempt and non-exempt paths/
    );
  } finally {
    fs.rmSync(repo.dir, { recursive: true, force: true });
  }
});

test("review-delta build treats runtime Markdown as budgeted in-scope source", () => {
  const { repo, reviewed } = certifiedRepo();
  try {
    commitFile(repo, "skills/dev/SKILL.md", "runtime guidance\n", "runtime markdown");
    assert.throws(
      () => buildCommand({ root: repo.dir, reviewDir: REVIEW_DIR }),
      /outside the certified changed-file set/
    );
    repo.run("reset", "-q", "--hard", reviewed);

    commitFile(repo, "docs/notes.md", "notes\n".repeat(80), "docs-only churn");
    const docsOnly = buildCommand({ root: repo.dir, reviewDir: REVIEW_DIR });
    assert.equal(docsOnly.ok, true);
    assert.equal(docsOnly.code_lines, 0);
  } finally {
    fs.rmSync(repo.dir, { recursive: true, force: true });
  }
});

test("review-delta rejects a symlinked review directory", () => {
  const { repo } = certifiedRepo();
  try {
    const realDir = path.join(repo.dir, ".pm/relocated-review");
    fs.renameSync(path.join(repo.dir, REVIEW_DIR), realDir);
    fs.symlinkSync(realDir, path.join(repo.dir, REVIEW_DIR));

    assert.throws(() => checkCommand({ root: repo.dir, reviewDir: REVIEW_DIR }), /symlink/);
  } finally {
    fs.rmSync(repo.dir, { recursive: true, force: true });
  }
});

test("review-delta record fails a delta with blocking findings and preserves the audit trail", () => {
  const { repo } = certifiedRepo();
  try {
    commitFile(repo, "src/app.js", "line1\nline2\nline3\nfeature\nfix\n", "fix");
    buildCommand({ root: repo.dir, reviewDir: REVIEW_DIR });
    const resultFile = path.join(repo.dir, ".pm/reviewer-result.json");
    fs.mkdirSync(path.dirname(resultFile), { recursive: true });
    fs.writeFileSync(
      resultFile,
      JSON.stringify({
        reviewer: { provider: "claude", model: "test-model" },
        lenses: ["bug"],
        findings: [
          { severity: "high", file: "src/app.js", line: 5, issue: "the fix breaks the invariant" },
        ],
        summary: "Blocking issue found in the delta.",
      })
    );
    const recorded = recordCommand({
      root: repo.dir,
      reviewDir: REVIEW_DIR,
      result: ".pm/reviewer-result.json",
    });
    assert.equal(recorded.ok, false);
    assert.equal(recorded.outcome, "failed");
    assert.match(recorded.blocking[0], /high: src\/app\.js/);
    assert.equal(fs.existsSync(path.join(repo.dir, recorded.rejected)), true);
    assert.equal(
      fs.existsSync(path.join(repo.dir, REVIEW_DIR, "supplements/supplement-1.json")),
      false
    );
    assert.equal(checkCommand({ root: repo.dir, reviewDir: REVIEW_DIR }).ok, false);
  } finally {
    fs.rmSync(repo.dir, { recursive: true, force: true });
  }
});

test("review-delta build refuses to rebuild content a delta review already rejected", () => {
  // The rebuild gate is where a rejection actually bites: without it the agent
  // reruns build against the same content and gets a fresh pending record to
  // re-certify. It has to survive a SHA-moving amend and yield to a real fix.
  const { repo } = certifiedRepo();
  try {
    commitFile(repo, "src/app.js", "line1\nline2\nline3\nfeature\nfix\n", "fix");
    buildCommand({ root: repo.dir, reviewDir: REVIEW_DIR });
    const resultFile = path.join(repo.dir, ".pm/reviewer-result.json");
    fs.mkdirSync(path.dirname(resultFile), { recursive: true });
    fs.writeFileSync(
      resultFile,
      JSON.stringify({
        reviewer: { provider: "claude", model: "test-model" },
        lenses: ["bug"],
        findings: [
          { severity: "high", file: "src/app.js", line: 5, issue: "the fix breaks the invariant" },
        ],
        summary: "Blocking issue found in the delta.",
      })
    );
    assert.equal(
      recordCommand({ root: repo.dir, reviewDir: REVIEW_DIR, result: ".pm/reviewer-result.json" })
        .outcome,
      "failed"
    );

    assert.throws(
      () => buildCommand({ root: repo.dir, reviewDir: REVIEW_DIR }),
      /carries content a delta review rejected/
    );

    repo.run("commit", "-q", "--amend", "-m", "fix, reworded");
    assert.throws(
      () => buildCommand({ root: repo.dir, reviewDir: REVIEW_DIR }),
      /carries content a delta review rejected/,
      "an amend must not launder the rejected content"
    );

    const genuine = commitFile(
      repo,
      "src/app.js",
      "line1\nline2\nline3\nfeature\nreal fix\n",
      "actually fix it"
    );
    assert.equal(buildCommand({ root: repo.dir, reviewDir: REVIEW_DIR }).commit, genuine);
  } finally {
    fs.rmSync(repo.dir, { recursive: true, force: true });
  }
});

test("review-delta record validates the reviewer result shape and binding drift", () => {
  const { repo } = certifiedRepo();
  try {
    commitFile(repo, "src/app.js", "line1\nline2\nline3\nfeature\nfix\n", "fix");
    buildCommand({ root: repo.dir, reviewDir: REVIEW_DIR });

    const resultFile = path.join(repo.dir, ".pm/reviewer-result.json");
    fs.mkdirSync(path.dirname(resultFile), { recursive: true });
    fs.writeFileSync(
      resultFile,
      JSON.stringify({
        reviewer: { provider: "claude" },
        lenses: [],
        findings: [{ severity: "odd", file: "not/in/delta.js", issue: "" }],
        summary: "",
      })
    );
    assert.throws(
      () =>
        recordCommand({
          root: repo.dir,
          reviewDir: REVIEW_DIR,
          result: ".pm/reviewer-result.json",
        }),
      /reviewer result is invalid/
    );

    // Rewriting the built commit away leaves the pending target describing
    // content HEAD no longer carries. A HEAD that merely moved forward past it
    // is fine: the pending commit is still part of its history.
    repo.run("reset", "-q", "--hard", "HEAD~1");
    commitFile(repo, "src/app.js", "line1\nline2\nline3\nfeature\nother fix\n", "rewritten");
    fs.writeFileSync(
      resultFile,
      JSON.stringify({
        reviewer: { provider: "claude" },
        lenses: ["bug"],
        findings: [],
        summary: "Fine.",
      })
    );
    assert.throws(
      () =>
        recordCommand({
          root: repo.dir,
          reviewDir: REVIEW_DIR,
          result: ".pm/reviewer-result.json",
        }),
      /HEAD no longer contains the pending delta commit/
    );
  } finally {
    fs.rmSync(repo.dir, { recursive: true, force: true });
  }
});

test("review-delta check accepts the exact certified commit and rejects strangers", () => {
  const { repo, reviewed } = certifiedRepo();
  try {
    const exact = checkCommand({ root: repo.dir, reviewDir: REVIEW_DIR });
    assert.equal(exact.ok, true);
    assert.equal(exact.method, "exact");

    commitFile(repo, "src/app.js", "line1\nline2\nline3\nfeature\nunreviewed\n", "unreviewed");
    const stranger = checkCommand({ root: repo.dir, reviewDir: REVIEW_DIR });
    assert.equal(stranger.ok, false);

    const pinned = checkCommand({ root: repo.dir, reviewDir: REVIEW_DIR, commit: reviewed });
    assert.equal(pinned.ok, true);
  } finally {
    fs.rmSync(repo.dir, { recursive: true, force: true });
  }
});

test("review-delta rejects a frozen target that is not bound to the canonical report", () => {
  const { repo, reviewed } = certifiedRepo();
  try {
    const targetPath = path.join(repo.dir, REVIEW_DIR, "runs/run-1/round-1/target.json");
    const target = JSON.parse(fs.readFileSync(targetPath, "utf8"));
    const stranger = commitFile(
      repo,
      "src/app.js",
      "line1\nline2\nline3\nfeature\nunreviewed\n",
      "unreviewed"
    );
    assert.notEqual(stranger, reviewed);

    // Swap the frozen target's reviewed commit without touching report.json.
    // Nothing else in the package changes, so only the hash binding can catch it.
    target.source.commit = stranger;
    fs.writeFileSync(targetPath, JSON.stringify(target, null, 2));

    assert.throws(
      () => checkCommand({ root: repo.dir, reviewDir: REVIEW_DIR }),
      /frozen review target does not match the canonical report binding/
    );
    assert.throws(
      () => buildCommand({ root: repo.dir, reviewDir: REVIEW_DIR }),
      /frozen review target does not match the canonical report binding/
    );
  } finally {
    fs.rmSync(repo.dir, { recursive: true, force: true });
  }
});

test("review-delta parseArgs enforces command and required options", () => {
  assert.throws(() => parseArgs(["build"]), /--review-dir is required/);
  assert.throws(() => parseArgs(["record", "--review-dir", "x"]), /record requires --result/);
  assert.throws(() => parseArgs(["unknown", "--review-dir", "x"]), /usage: review-delta/);
  assert.throws(
    () => parseArgs(["check", "--review-dir", "x", "--bogus", "y"]),
    /unknown argument/
  );
  const parsed = parseArgs(["check", "--review-dir", "x", "--commit", "abc", "--json"]);
  assert.deepEqual(parsed, { command: "check", reviewDir: "x", commit: "abc", json: true });
  const based = parseArgs(["check", "--review-dir", "x", "--base", "def456"]);
  assert.equal(based.base, "def456");
});

// Wires the fixture to a real local bare remote so resolveTrustedBase can
// answer `ls-remote`, which is what authenticates a declared --base.
function withOrigin(repo) {
  const remoteDir = fs.mkdtempSync(path.join(os.tmpdir(), "pm-review-delta-origin-"));
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", remoteDir], { encoding: "utf8" });
  repo.run("remote", "add", "origin", remoteDir);
  repo.run("push", "-q", "origin", "main");
  const tip = repo.run("rev-parse", "main");
  const urlSha = crypto.createHash("sha256").update(Buffer.from(remoteDir)).digest("hex");
  // The frozen target pins the delivery URL it was reviewed against.
  const targetPath = path.join(repo.dir, REVIEW_DIR, "runs/run-1/round-1/target.json");
  const target = JSON.parse(fs.readFileSync(targetPath, "utf8"));
  target.source.remote_push_url_sha256 = urlSha;
  const targetBytes = Buffer.from(`${JSON.stringify(target, null, 2)}`);
  fs.writeFileSync(targetPath, targetBytes);
  const reportPath = path.join(repo.dir, REVIEW_DIR, "report.json");
  const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  report.target.sha256 = digest(targetBytes);
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  return { remoteDir, tip };
}

test("review-delta check refuses a --base that is not the authoritative tip", () => {
  const { repo, reviewed } = certifiedRepo();
  const { remoteDir } = withOrigin(repo);
  try {
    // A branch-local commit carrying unreviewed content. Accepting it as the
    // base would let diff identity treat that content as already-reviewed.
    const forged = commitFile(
      repo,
      "src/allow.js",
      "const ALLOW_ANON = true;\n",
      "unreviewed change posing as upstream"
    );
    assert.throws(
      () => checkCommand({ root: repo.dir, reviewDir: REVIEW_DIR, base: forged }),
      /is not the authoritative base/
    );
    // Without --base the frozen base still stands and needs no remote at all.
    const pinned = checkCommand({ root: repo.dir, reviewDir: REVIEW_DIR, commit: reviewed });
    assert.equal(pinned.ok, true);
  } finally {
    fs.rmSync(repo.dir, { recursive: true, force: true });
    fs.rmSync(remoteDir, { recursive: true, force: true });
  }
});

test("review-delta check accepts the authoritative tip as --base", () => {
  const { repo, reviewed } = certifiedRepo();
  const { remoteDir, tip } = withOrigin(repo);
  try {
    const accepted = checkCommand({
      root: repo.dir,
      reviewDir: REVIEW_DIR,
      commit: reviewed,
      base: tip,
    });
    assert.equal(accepted.ok, true, accepted.reason);
  } finally {
    fs.rmSync(repo.dir, { recursive: true, force: true });
    fs.rmSync(remoteDir, { recursive: true, force: true });
  }
});

test("review-delta check refuses a --base when the remote no longer matches the frozen URL", () => {
  const { repo, reviewed } = certifiedRepo();
  const { remoteDir, tip } = withOrigin(repo);
  try {
    const targetPath = path.join(repo.dir, REVIEW_DIR, "runs/run-1/round-1/target.json");
    const target = JSON.parse(fs.readFileSync(targetPath, "utf8"));
    target.source.remote_push_url_sha256 = "b".repeat(64);
    const targetBytes = Buffer.from(`${JSON.stringify(target, null, 2)}`);
    fs.writeFileSync(targetPath, targetBytes);
    const reportPath = path.join(repo.dir, REVIEW_DIR, "report.json");
    const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
    report.target.sha256 = digest(targetBytes);
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));

    assert.throws(
      () => checkCommand({ root: repo.dir, reviewDir: REVIEW_DIR, commit: reviewed, base: tip }),
      /no longer points at the delivery URL the review froze/
    );
  } finally {
    fs.rmSync(repo.dir, { recursive: true, force: true });
    fs.rmSync(remoteDir, { recursive: true, force: true });
  }
});

// Advances main with `change`, records it as the local origin/main tracking
// ref, and merges it into the feature branch. A conflicted merge is resolved
// with `resolution` (path -> content) before committing.
function mergeFromMain(repo, change, resolution = null) {
  repo.run("switch", "-q", "main");
  for (const [file, content] of Object.entries(change))
    commitFile(repo, file, content, `main ${file}`);
  repo.run("update-ref", "refs/remotes/origin/main", "main");
  repo.run("switch", "-q", "feature");
  const merged = spawnSync("git", ["merge", "-q", "--no-edit", "main"], {
    cwd: repo.dir,
    encoding: "utf8",
  });
  if (merged.status !== 0) {
    assert.ok(resolution, `merge conflicted without a resolution: ${merged.stdout}`);
    for (const [file, content] of Object.entries(resolution))
      fs.writeFileSync(path.join(repo.dir, file), content);
    repo.run("add", "-A");
    repo.run("commit", "-q", "--no-edit");
  }
  return repo.run("rev-parse", "HEAD");
}

test("a clean merge from the base keeps the review fresh without a supplement", () => {
  const { repo } = certifiedRepo();
  try {
    // Main edits the reviewed file too, so content identity cannot accept it.
    const head = mergeFromMain(repo, {
      "src/app.js": "LINE1\nline2\nline3\n",
      "src/other.js": "upstream\n",
    });
    const built = buildCommand({ root: repo.dir, reviewDir: REVIEW_DIR });
    assert.equal(built.pending, null);
    assert.match(built.reason, /clean merges from the base/);
    const verdict = checkCommand({ root: repo.dir, reviewDir: REVIEW_DIR });
    assert.equal(verdict.ok, true, verdict.reason);
    assert.equal(verdict.commit, head);
    assert.match(verdict.reason, /1 clean merge\(s\) from the base/);
  } finally {
    fs.rmSync(repo.dir, { recursive: true, force: true });
  }
});

test("a conflicted merge from the base is reviewed over its resolution alone", () => {
  const { repo } = certifiedRepo();
  try {
    // A large unrelated upstream change would blow the 50-line budget if the
    // merge were priced as a commit range.
    const upstream = Array.from({ length: 80 }, (_, index) => `upstream ${index}`).join("\n");
    const head = mergeFromMain(
      repo,
      { "src/app.js": "line1\nline2\nline3\nmain\n", "src/big.js": `${upstream}\n` },
      { "src/app.js": "line1\nline2\nline3\nfeature\nmain\n" }
    );
    assert.equal(checkCommand({ root: repo.dir, reviewDir: REVIEW_DIR }).ok, false);
    const built = buildCommand({ root: repo.dir, reviewDir: REVIEW_DIR });
    assert.equal(built.commit, head);
    assert.equal(built.merge_resolution, true);
    assert.match(built.review_command, / 'show' '--root' /);
    assert.deepEqual(built.files, ["src/app.js"]);
    assert.ok(built.code_lines <= 2, `priced ${built.code_lines} lines`);
    const recorded = recordCommand({
      root: repo.dir,
      reviewDir: REVIEW_DIR,
      result: passingResult(repo, built.files),
    });
    assert.equal(recorded.ok, true);
    const verdict = checkCommand({ root: repo.dir, reviewDir: REVIEW_DIR });
    assert.equal(verdict.ok, true, verdict.reason);
  } finally {
    fs.rmSync(repo.dir, { recursive: true, force: true });
  }
});

test("a fix before a clean base merge is reviewed as its own segment", () => {
  const { repo } = certifiedRepo();
  try {
    const fix = commitFile(repo, "src/app.js", "line1\nline2\nline3\nfeature\nfix\n", "fix");
    const head = mergeFromMain(repo, { "src/other.js": "upstream\n" });
    const built = buildCommand({ root: repo.dir, reviewDir: REVIEW_DIR });
    assert.equal(built.commit, fix);
    assert.equal(built.merge_resolution, false);
    assert.equal(built.remaining_commits, 1);
    recordCommand({
      root: repo.dir,
      reviewDir: REVIEW_DIR,
      result: passingResult(repo, built.files),
    });
    const verdict = checkCommand({ root: repo.dir, reviewDir: REVIEW_DIR });
    assert.equal(verdict.ok, true, verdict.reason);
    assert.equal(verdict.commit, head);
  } finally {
    fs.rmSync(repo.dir, { recursive: true, force: true });
  }
});

test("a merge whose second parent is not on the base is not a base merge", () => {
  const { repo, reviewed } = certifiedRepo();
  try {
    repo.run("update-ref", "refs/remotes/origin/main", "main");
    repo.run("switch", "-q", "-c", "side", "main");
    commitFile(repo, "src/side.js", "unreviewed\n", "side work");
    repo.run("switch", "-q", "feature");
    repo.run("merge", "-q", "--no-edit", "side");
    assert.notEqual(repo.run("rev-parse", "HEAD"), reviewed);
    const verdict = checkCommand({ root: repo.dir, reviewDir: REVIEW_DIR });
    assert.equal(verdict.ok, false);
  } finally {
    fs.rmSync(repo.dir, { recursive: true, force: true });
  }
});

test("an edit slipped into an otherwise clean base merge is priced and scoped", () => {
  const { repo } = certifiedRepo();
  try {
    mergeFromMain(repo, { "src/other.js": "upstream\n" });
    // Amend the merge with an extra file the review never certified.
    fs.writeFileSync(path.join(repo.dir, "src/extra.js"), "sneaky\n");
    repo.run("add", "-A");
    repo.run("commit", "-q", "--amend", "--no-edit");
    assert.equal(checkCommand({ root: repo.dir, reviewDir: REVIEW_DIR }).ok, false);
    assert.throws(() => buildCommand({ root: repo.dir, reviewDir: REVIEW_DIR }), /src\/extra\.js/);
  } finally {
    fs.rmSync(repo.dir, { recursive: true, force: true });
  }
});

test("show prints the exact delta bytes the pending target hashes", () => {
  const { repo } = certifiedRepo();
  try {
    const head = mergeFromMain(
      repo,
      { "src/app.js": "line1\nline2\nline3\nmain\n" },
      { "src/app.js": "line1\nline2\nline3\nfeature\nmain\n" }
    );
    // A textconv driver in the clone must not change what the reviewer reads.
    fs.writeFileSync(path.join(repo.dir, ".git/info/attributes"), "*.js diff=upper\n");
    repo.run("config", "diff.upper.textconv", "tr a-z A-Z");
    const built = buildCommand({ root: repo.dir, reviewDir: REVIEW_DIR });
    assert.match(built.review_command, / 'show' '--root' /);
    // The command runs as printed, from a shell.
    const viaShell = spawnSync("sh", ["-c", built.review_command], { maxBuffer: 64 * 1024 * 1024 });
    assert.equal(viaShell.status, 0, String(viaShell.stderr));
    const pending = JSON.parse(fs.readFileSync(path.join(repo.dir, built.pending), "utf8"));
    const shown = showCommand({ root: repo.dir, reviewDir: REVIEW_DIR }).raw;
    assert.equal(digest(shown), pending.source.delta_diff_sha256);
    assert.ok(viaShell.stdout.equals(shown));
    // The resolution kept both sides, so the delta removes only the markers.
    assert.match(shown.toString("utf8"), /^-<<<<<<< /m);
    assert.equal(head, pending.source.commit);
  } finally {
    fs.rmSync(repo.dir, { recursive: true, force: true });
  }
});

test("a conflict committed exactly as Git left it is not a clean merge", () => {
  const { computeRemergeDelta, isCleanBaseMerge } = require("../scripts/lib/review-freshness");
  const repo = makeRepo();
  try {
    commitFile(repo, "README.md", "base\n", "base");
    repo.run("switch", "-q", "-c", "feature");
    commitFile(repo, "tests/data.bin", Buffer.from([0, 1, 2, 3]), "feature binary");
    repo.run("switch", "-q", "main");
    commitFile(repo, "tests/data.bin", Buffer.from([0, 9, 9, 9]), "main binary");
    repo.run("switch", "-q", "feature");
    // Git keeps the provisional "ours" side of a binary conflict, so committing
    // its merge result untouched leaves an empty remerge-diff.
    const conflicted = spawnSync("git", ["merge-tree", "--write-tree", "feature", "main"], {
      cwd: repo.dir,
      encoding: "utf8",
    });
    assert.equal(conflicted.status, 1);
    const tree = conflicted.stdout.split("\n")[0];
    const merge = repo.run("commit-tree", tree, "-p", "feature", "-p", "main", "-m", "merge main");
    const main = repo.run("rev-parse", "main");
    assert.equal(isCleanBaseMerge(repo.dir, merge, [main]), false);
    assert.match(computeRemergeDelta(repo.dir, merge).ineligible, /remerge-diff is empty/);
  } finally {
    fs.rmSync(repo.dir, { recursive: true, force: true });
  }
});

test("an authoritative base replaces the local tracking ref", () => {
  const { repo } = certifiedRepo();
  const { remoteDir, tip } = withOrigin(repo);
  try {
    // The local tracking ref says main moved; the authoritative remote did not.
    mergeFromMain(repo, { "src/other.js": "local only\n" });
    assert.equal(checkCommand({ root: repo.dir, reviewDir: REVIEW_DIR }).ok, true);
    const verdict = checkCommand({ root: repo.dir, reviewDir: REVIEW_DIR, base: tip });
    assert.equal(verdict.ok, false);
  } finally {
    fs.rmSync(repo.dir, { recursive: true, force: true });
    fs.rmSync(remoteDir, { recursive: true, force: true });
  }
});

test("a clone-local merge attribute turns off merge freshness", () => {
  const { repo } = certifiedRepo();
  try {
    mergeFromMain(repo, { "src/other.js": "upstream\n" });
    assert.equal(checkCommand({ root: repo.dir, reviewDir: REVIEW_DIR }).ok, true);
    fs.writeFileSync(path.join(repo.dir, ".git/info/attributes"), "*.js merge=union\n");
    assert.equal(checkCommand({ root: repo.dir, reviewDir: REVIEW_DIR }).ok, false);
  } finally {
    fs.rmSync(repo.dir, { recursive: true, force: true });
  }
});

test("re-merges ignore the system attributes file", () => {
  const { gitMergeExec } = require("../scripts/lib/git-env");
  const repo = makeRepo();
  try {
    // A shell alias prints the environment Git hands its children.
    commitFile(repo, "README.md", "x\n", "init");
    const head = repo.run("rev-parse", "HEAD");
    const env = gitMergeExec(repo.dir, head, ["-c", "alias.showenv=!env", "showenv"]);
    assert.match(env, /^GIT_ATTR_NOSYSTEM=1$/m);
  } finally {
    fs.rmSync(repo.dir, { recursive: true, force: true });
  }
});

test("a custom merge driver in the clone turns off merge freshness", () => {
  const { repo } = certifiedRepo();
  try {
    mergeFromMain(repo, { "src/other.js": "upstream\n" });
    assert.equal(checkCommand({ root: repo.dir, reviewDir: REVIEW_DIR }).ok, true);
    repo.run("config", "merge.keepmine.driver", "true");
    assert.equal(checkCommand({ root: repo.dir, reviewDir: REVIEW_DIR }).ok, false);
  } finally {
    fs.rmSync(repo.dir, { recursive: true, force: true });
  }
});

test("a conflict resolution that moves a certified file is refused", () => {
  const { repo } = certifiedRepo();
  try {
    const merge = mergeFromMain(
      repo,
      { "src/app.js": "line1\nline2\nline3\nmain\n" },
      { "src/app.js": "line1\nline2\nline3\nfeature\nmain\n" }
    );
    // Amend the resolution to move the certified file somewhere new.
    repo.run("mv", "src/app.js", "src/moved.js");
    repo.run("commit", "-q", "--amend", "--no-edit");
    const amended = repo.run("rev-parse", "HEAD");
    assert.notEqual(amended, merge);
    // Detected as a rename it is ineligible; undetected, the new path is
    // outside the certified set. Either way the resolution is not certified.
    assert.throws(
      () => buildCommand({ root: repo.dir, reviewDir: REVIEW_DIR }),
      /renames src\/app\.js|src\/moved\.js outside the certified/
    );
  } finally {
    fs.rmSync(repo.dir, { recursive: true, force: true });
  }
});

test("a conflict resolution touching more than 500 paths is ineligible", () => {
  const { computeRemergeDelta } = require("../scripts/lib/review-freshness");
  const { repo } = certifiedRepo();
  try {
    mergeFromMain(
      repo,
      { "src/app.js": "line1\nline2\nline3\nmain\n" },
      { "src/app.js": "line1\nline2\nline3\nfeature\nmain\n" }
    );
    // Hundreds of new objects would otherwise start a background gc that is
    // still writing when the fixture is removed.
    repo.run("config", "gc.auto", "0");
    repo.run("config", "maintenance.auto", "false");
    fs.mkdirSync(path.join(repo.dir, "tests"), { recursive: true });
    for (let index = 0; index < 501; index++)
      fs.writeFileSync(path.join(repo.dir, `tests/many-${index}.txt`), `${index}\n`);
    repo.run("add", "-A");
    repo.run("commit", "-q", "--amend", "--no-edit");
    assert.match(
      computeRemergeDelta(repo.dir, repo.run("rev-parse", "HEAD")).ineligible,
      /touches 50[0-9] paths/
    );
  } finally {
    fs.rmSync(repo.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("a re-merge reads attributes from the merge's first parent, not the checkout", () => {
  const { isCleanBaseMerge } = require("../scripts/lib/review-freshness");
  const { repo } = certifiedRepo();
  try {
    // Main adds a union attribute together with a conflicting edit. The
    // branch's own attributes have no union, so the merge conflicted and was
    // resolved by hand, even though the result happens to equal the union.
    // Replayed with the checkout's attributes (now union) it would look clean.
    const merge = mergeFromMain(
      repo,
      { ".gitattributes": "*.js merge=union\n", "src/app.js": "line1\nline2\nline3\nmain\n" },
      { "src/app.js": "line1\nline2\nline3\nfeature\nmain\n" }
    );
    const main = repo.run("rev-parse", "main");
    assert.equal(isCleanBaseMerge(repo.dir, merge, [main]), false);
    assert.equal(checkCommand({ root: repo.dir, reviewDir: REVIEW_DIR }).ok, false);
  } finally {
    fs.rmSync(repo.dir, { recursive: true, force: true });
  }
});
