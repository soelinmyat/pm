"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { digest } = require("../scripts/lib/managed-native-contract");
const { captureChecked, matchesSnapshot } = require("../scripts/lib/managed-native-proof");

test("the ordinary check's session, gate and retained test bytes cannot be laundered into a seal", (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pm-native-byte-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const [sessionPath, gatesPath, review, artifact] = [
    "session.json",
    "gates.json",
    "review.json",
    "rails.log",
  ].map((p) => path.join(root, p));
  const session = '{"evidence":{}}\n';
  const gates = JSON.stringify({ gates: [{ status: "passed", artifact: review }] });
  fs.writeFileSync(sessionPath, session);
  fs.writeFileSync(gatesPath, gates);
  fs.writeFileSync(review, "source review");
  fs.writeFileSync(artifact, "a real test result");
  const input = {
    root,
    sessionPath,
    gatesPath,
    review,
    results: [{ artifact, sha256: digest("a real test result") }],
  };
  for (const file of [sessionPath, gatesPath, review, artifact]) {
    const original = fs.readFileSync(file);
    assert.equal(
      captureChecked(input, () => {
        fs.appendFileSync(file, " ");
        return true;
      }),
      null
    );
    fs.writeFileSync(file, original);
    const approved = captureChecked(input, () => true);
    assert.ok(approved);
    fs.appendFileSync(file, " ");
    assert.equal(matchesSnapshot(input, approved), false);
    fs.writeFileSync(file, original);
  }
});

test("seal binds the real native capture pointer, inventory, and all published payloads", (t) => {
  const { writeProjectDirectoryAtomic } = require("../scripts/lib/project-atomic-write");
  const { snapshot } = require("../scripts/lib/managed-native-proof");
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pm-native-capture-proof-")));
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pm-capture-outside-")));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });
  const sessionRoot = ".pm/dev-sessions/example";
  const dir = path.join(root, sessionRoot);
  const capture = `${sessionRoot}/design-critique/runs/dc_example/round-1/round-1/capture-primary-desktop-r1`;
  const data = [
    ["capture.png", Buffer.from([1, 2, 3])],
    ["capture.json", '{"kind":"native test capture"}\n'],
    ["dom-audit-raw.json", '{"audit":"clean"}\n'],
    ["network-ledger.json", "[]\n"],
  ];
  const publish = () =>
    writeProjectDirectoryAtomic(root, capture, data, {
      commitFile: "capture.json",
      directoryMode: 0o700,
      fileMode: 0o600,
    });
  publish();
  const pointer = path.join(root, capture);
  const real = fs.realpathSync(pointer);
  assert.equal(fs.lstatSync(pointer).isSymbolicLink(), true);
  const sessionPath = path.join(dir, "session.json");
  const gatesPath = path.join(dir, "gates.json");
  const review = path.join(dir, "report.json");
  fs.writeFileSync(sessionPath, '{"evidence":{}}\n');
  fs.writeFileSync(
    gatesPath,
    JSON.stringify({
      gates: [{ status: "passed", artifact: `${capture}/capture.json` }],
    })
  );
  fs.writeFileSync(review, "source Review");
  const input = { root, sessionPath, gatesPath, review, results: [] };
  const ordinary = path.join(dir, "design-critique", "ordinary");
  fs.symlinkSync(real, ordinary, "dir");
  assert.throws(() => snapshot(input), /symlink outside supported managed captures/);
  fs.unlinkSync(ordinary);
  const approved = captureChecked(input, () => true);
  assert.ok(approved);
  assert.equal(
    Object.hasOwn(approved.evidence, path.relative(root, path.join(real, "capture.png"))),
    false
  );
  for (const [filename, bytes] of data) {
    assert.equal(approved.evidence[`${capture}/${filename}`], digest(bytes));
  }
  // Even recreating the link to the same bundle must not certify the old pointer.
  const target = fs.readlinkSync(pointer);
  fs.unlinkSync(pointer);
  fs.symlinkSync(target, pointer, "dir");
  assert.equal(fs.realpathSync(pointer), real);
  assert.equal(matchesSnapshot(input, approved), false);
  const recreated = snapshot(input);
  // A new atomic publication with byte-identical contents is distinct too.
  fs.unlinkSync(pointer);
  publish();
  assert.notEqual(fs.realpathSync(pointer), real);
  assert.equal(matchesSnapshot(input, recreated), false);
  const replaced = snapshot(input);
  fs.writeFileSync(path.join(pointer, "capture.png"), Buffer.from([3, 2, 1]));
  assert.equal(matchesSnapshot(input, replaced), false);
  assert.throws(() => snapshot(input), /managed project directory.*inventory/);
  // A normal outside redirect at an otherwise allowed capture path is never a bundle.
  fs.unlinkSync(pointer);
  fs.writeFileSync(path.join(outside, "capture.json"), "external file");
  fs.symlinkSync(outside, pointer, "dir");
  assert.throws(() => snapshot(input), /project path contains symlink/);
  fs.unlinkSync(pointer);
  fs.symlinkSync("does-not-exist", pointer, "dir");
  assert.throws(() => snapshot(input), /project path contains symlink/);
});

test("inline TDD locators bind only the canonical originating session and source-local evidence", (t) => {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pm-native-layout-")));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const root = path.join(scratch, "feature");
  const dir = ".pm/dev-sessions/example";
  const originDir = path.join(scratch, "original", dir);
  const sessionPath = path.join(originDir, "session.json");
  const gatesPath = path.join(root, dir, "gates.json");
  const review = path.join(root, dir, "review/report.json");
  const otherSourceEvidence = path.join(root, dir, "review/target.json");
  const unrelated = path.join(originDir, "unrelated.json");
  fs.mkdirSync(originDir, { recursive: true });
  fs.mkdirSync(path.dirname(review), { recursive: true });
  fs.writeFileSync(sessionPath, '{"evidence":{"implementation":{}}}\n');
  fs.writeFileSync(review, "source report");
  fs.writeFileSync(otherSourceEvidence, "source Review target");
  fs.writeFileSync(unrelated, "unrelated");
  const gate = (artifact) =>
    fs.writeFileSync(gatesPath, JSON.stringify({ gates: [{ status: "passed", artifact }] }));
  gate(sessionPath + "#evidence.implementation");
  const input = { root, sessionPath, gatesPath, review, results: [] };
  const checked = captureChecked(input, () => true);
  assert.equal(checked.session, digest(fs.readFileSync(sessionPath)));
  assert.equal(
    checked.evidence[path.relative(root, otherSourceEvidence)],
    digest("source Review target")
  );
  fs.appendFileSync(sessionPath, " ");
  assert.equal(matchesSnapshot(input, checked), false);
  gate(unrelated + "#evidence.implementation");
  assert.throws(() => captureChecked(input, () => true), /outside the checkout/);
});

test("workspace evidence uses only its registered origin namespace, and MCP evidence stays source-local", (t) => {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pm-native-workspace-")));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const origin = path.join(scratch, "origin");
  const root = path.join(scratch, "source");
  const namespace = ".pm/dev-sessions/example";
  const sessionPath = path.join(origin, namespace, "session.json");
  const gatesPath = path.join(root, namespace, "gates.json");
  const receipt = path.join(origin, namespace, "workspace/receipt.log");
  const other = path.join(origin, ".pm/dev-sessions/other/workspace/receipt.log");
  const mcpReport = path.join(root, namespace, "mcp-coverage.json");
  const mcpOutput = path.join(root, namespace, "mcp-evidence/check.log");
  for (const file of [sessionPath, gatesPath, receipt, other, mcpOutput])
    fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const file of [receipt, other, mcpReport, mcpOutput]) fs.writeFileSync(file, "fixture");
  fs.writeFileSync(gatesPath, '{"gates":[]}\n');
  const setReceipt = (artifact) =>
    fs.writeFileSync(
      sessionPath,
      JSON.stringify({
        source: { repo_root: origin, worktree: root },
        slug: "example",
        evidence: { workspace: { records: [{ artifact, exit_code: 0 }] } },
      })
    );
  setReceipt(path.relative(origin, receipt));
  const inputs = { root, sessionPath, gatesPath, results: [] };
  const approved = captureChecked(inputs, () => true);
  assert.equal(approved.evidence[receipt], digest("fixture"));
  assert.equal(approved.evidence[path.relative(root, mcpReport)], digest("fixture"));
  assert.equal(approved.evidence[path.relative(root, mcpOutput)], digest("fixture"));
  for (const file of [receipt, mcpOutput]) {
    fs.writeFileSync(file, "change!");
    assert.equal(matchesSnapshot(inputs, approved), false);
    fs.writeFileSync(file, "fixture");
  }
  setReceipt(other);
  assert.throws(() => captureChecked(inputs, () => true), /outside the checkout/);
  setReceipt(path.relative(origin, receipt));
  fs.unlinkSync(receipt);
  fs.symlinkSync(other, receipt);
  assert.throws(() => captureChecked(inputs, () => true), /canonical workspace evidence.*symlinks/);
});
