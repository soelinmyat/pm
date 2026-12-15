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
