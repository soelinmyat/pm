"use strict";

const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { smallFile, digest } = require("./managed-native-contract");
const { readProjectInput } = require("./safe-project-output");
const { isManagedCaptureMemberPath } = require("./design-critique-capture-path");
const { stableStringify } = require("./workflow-runtime/records");
const { resolveArtifactPath } = require("../dev-gate-check");
const { expectedQaReportPath } = require("./qa-report-schema");

function canonicalQaReport(session, sessionPath) {
  if (!session.source?.repo_root) return null;
  const expected = expectedQaReportPath(session);
  return expected === path.join(path.dirname(sessionPath), "qa/report.json") ? expected : null;
}

const LIMIT = 64 * 1024 * 1024;
const TOTAL_LIMIT = 256 * 1024 * 1024;
function evidenceHash(file, budget) {
  const fd = fs.openSync(
    file,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
  );
  try {
    const stat = fs.fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.size > LIMIT ||
      (budget.bytes += stat.size) > TOTAL_LIMIT ||
      fs.realpathSync(file) !== file
    )
      throw Error("unsafe managed evidence");
    const hash = createHash("sha256"),
      buffer = Buffer.alloc(65536);
    let size = 0,
      n;
    while ((n = fs.readSync(fd, buffer, 0, buffer.length, null)) !== 0) {
      size += n;
      if (size > LIMIT) throw Error("managed evidence grew");
      hash.update(buffer.subarray(0, n));
    }
    const end = fs.fstatSync(fd);
    if (
      stat.size !== size ||
      end.size !== size ||
      end.mtimeMs !== stat.mtimeMs ||
      end.ctimeMs !== stat.ctimeMs
    )
      throw Error("managed evidence changed");
    return "sha256:" + hash.digest("hex");
  } finally {
    fs.closeSync(fd);
  }
}

function snapshot({ root, sessionPath, gatesPath, review, results }, consume) {
  const session = smallFile(sessionPath),
    gates = smallFile(gatesPath);
  const canonical = JSON.parse(session),
    manifest = JSON.parse(gates);
  if (consume) consume({ canonical, manifest });
  const files = new Set();
  // The runner has resolved this session through registered Git worktrees.
  // Admit only this session's documented origin-local workspace artifacts.
  const origin = canonical.source?.repo_root;
  const workspaceDir =
    origin &&
    canonical.source.worktree === root &&
    sessionPath === path.join(origin, ".pm/dev-sessions", canonical.slug, "session.json")
      ? path.join(path.dirname(sessionPath), "workspace")
      : null;
  const qaReport = canonicalQaReport(canonical, sessionPath);
  const qaEvidenceDir = qaReport && path.join(path.dirname(qaReport), "evidence");
  const splitQa =
    !!qaReport &&
    !qaReport.startsWith(root + path.sep) &&
    manifest.gates.some(
      (row) =>
        row.name === "qa" &&
        row.status === "passed" &&
        resolveArtifactPath(row.artifact, root) === qaReport
    );
  function add(file, scope = "source") {
    if (!file) return;
    const abs = path.resolve(root, file);
    if (
      !abs.startsWith(root + path.sep) &&
      !(
        splitQa &&
        scope === "qa" &&
        (abs === qaReport || abs.startsWith(qaEvidenceDir + path.sep))
      ) &&
      !(workspaceDir && scope === "workspace" && abs.startsWith(workspaceDir + path.sep))
    )
      throw Error("managed evidence is outside the checkout");
    files.add(abs);
    if (files.size > 2048) throw Error("managed evidence path budget exceeded");
  }
  let visited = 0;
  const budget = { bytes: 0 };
  const published = new Map();
  const verifiedBackings = new Set();

  function captureBundle(pointer) {
    const marker = path
      .relative(root, path.join(pointer, "capture.json"))
      .split(path.sep)
      .join("/");
    if (!isManagedCaptureMemberPath(marker))
      throw new Error("project path contains symlink outside supported managed captures");
    const { managedDirectory: bundle } = readProjectInput(root, marker, LIMIT, {
      allowManagedDirectoryPointers: true,
      requireStablePath: true,
    });
    if (!bundle || bundle.commitFile !== "capture.json")
      throw new Error("project path contains symlink without a managed capture inventory");
    // The project-input reader checks the branded pointer, exact immutable
    // manifest and *all* payload hashes. Bind them by their public paths.
    add(pointer);
    published.set(pointer, digest(bundle.pointerIdentity));
    for (const member of bundle.files) {
      const file = path.join(pointer, member.name);
      if (
        !isManagedCaptureMemberPath(path.relative(root, file)) ||
        member.size > LIMIT ||
        (budget.bytes += member.size) > TOTAL_LIMIT
      )
        throw new Error("managed capture member is unsupported or exceeds the evidence budget");
      add(file);
      published.set(file, member.sha256);
    }
    // Do not count the same authenticated bytes twice via their physical
    // siblings. Unmatched bundle-like directories remain ordinary evidence.
    verifiedBackings.add(path.join(path.dirname(pointer), bundle.target));
  }

  function tree(p, scope = "source") {
    if (++visited > 4096) throw Error("managed evidence entry budget exceeded");
    const s = fs.lstatSync(p);
    if (s.isSymbolicLink()) {
      if (scope !== "source") throw Error(`canonical ${scope} evidence cannot contain symlinks`);
      captureBundle(p);
      return;
    }
    if (s.isDirectory()) {
      if (verifiedBackings.has(p)) return;
      const children = fs.readdirSync(p, { withFileTypes: true });
      for (const n of children.filter((entry) => entry.isSymbolicLink()))
        tree(path.join(p, n.name), scope);
      for (const n of children.filter((entry) => !entry.isSymbolicLink()))
        tree(path.join(p, n.name), scope);
    } else add(p, scope);
  }
  for (const record of manifest.gates) {
    if (record.status !== "passed") continue;
    const artifact = resolveArtifactPath(record.artifact, root);
    // The originating session bytes already bind its inline TDD evidence.
    if (artifact !== sessionPath) add(artifact, record.name === "qa" ? "qa" : "source");
    add(resolveArtifactPath(record.render_manifest, root));
  }
  for (const [phase, evidence] of Object.entries(canonical.evidence || {})) {
    for (const record of [...(evidence.records || []), ...(evidence.verification_records || [])]) {
      if (record.exit_code !== 0 || !record.artifact) continue;
      let artifact = record.artifact;
      // These two evidence forms are identities already pinned by session
      // bytes (and the source worktree is checked by the push boundary).
      if (phase === "intake" && record.kind === "intake" && artifact === canonical.task?.reference)
        continue;
      if (phase === "workspace" && record.kind === "workspace" && artifact === root) continue;
      const workspace = phase === "workspace" && workspaceDir;
      if (workspace && !path.isAbsolute(artifact)) {
        // Baseline verification receipt paths are relative to the planner's
        // originating-project evidence root, not the feature worktree.
        const inOrigin = path.resolve(origin, artifact);
        if (inOrigin.startsWith(workspaceDir + path.sep)) artifact = inOrigin;
      }
      const scope = workspace
        ? "workspace"
        : phase === "qa" && artifact === qaReport
          ? "qa"
          : "source";
      add(artifact, scope);
    }
  }
  function optionalTree(directory, scope = "source") {
    if (!directory) return;
    try {
      fs.lstatSync(directory);
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    if (fs.realpathSync(directory) !== directory)
      throw Error(`canonical ${scope} evidence directory cannot contain symlinks`);
    tree(directory, scope);
  }
  if (splitQa) optionalTree(qaEvidenceDir, "qa");
  optionalTree(workspaceDir, "workspace");
  add(canonical.task?.rfc_sidecar?.path);
  add(review);
  const artifactsDir = path.dirname(gatesPath);
  for (const sub of ["review", "qa", "design-critique"]) optionalTree(path.join(artifactsDir, sub));
  // The ordinary verification gate also reads MCP coverage and its retained
  // evidence from the source worktree when the protected policy requires it.
  optionalTree(path.join(artifactsDir, "mcp-coverage.json"), "MCP");
  optionalTree(path.join(artifactsDir, "mcp-evidence"), "MCP");
  for (const item of results) add(item.artifact);
  const evidence = Object.fromEntries(
    [...files]
      .sort()
      .map((file) => [
        file.startsWith(root + path.sep) ? path.relative(root, file) : file,
        published.get(file) ?? evidenceHash(file, budget),
      ])
  );
  for (const item of results)
    if (evidence[path.relative(root, item.artifact)] !== item.sha256)
      throw Error("actual test transcript changed");
  return { session: digest(session), gates: digest(gates), evidence };
}

// The checker consumes these canonical files while ordinary writers are locked.
// Capture both edges so content changed during validation cannot be selected
// as the proof of a different check.
function captureChecked(inputs, check) {
  let consumed;
  const start = snapshot(inputs, (bytes) => {
    consumed = bytes;
  });
  if (!check(consumed)) return null;
  return matchesSnapshot(inputs, start) ? start : null;
}

function matchesSnapshot(inputs, expected) {
  try {
    return stableStringify(snapshot(inputs)) === stableStringify(expected);
  } catch {
    return false;
  }
}
module.exports = { canonicalQaReport, snapshot, captureChecked, matchesSnapshot };
