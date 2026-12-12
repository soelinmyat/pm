"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { fixture, digest } = require("./helpers/qa-recovery-fixture");
const { writeSession } = require("../scripts/lib/dev-session-schema");

test("first QA archives evidence for a legitimate linked worktree", (t) => {
  const f = fixture(t);
  const git = (...args) => execFileSync("git", args, { cwd: f.root, stdio: "pipe" });
  const linked = path.join(f.root, "linked");
  git("switch", "main");
  git("worktree", "add", linked, "fix/transport");
  f.session.source.worktree = fs.realpathSync(linked);
  writeSession(f.sessionPath, f.session);
  const sessionBytes = fs.readFileSync(f.sessionPath);
  const tx = path.join(linked, path.relative(f.root, f.transactionPath));
  fs.mkdirSync(path.dirname(tx), { recursive: true });
  fs.renameSync(f.transactionPath, tx);
  const gatesPath = path.join(path.dirname(tx), "..", "gates.json");
  const gateBytes = Buffer.from('{"fixture":"linked gates"}\n');
  fs.writeFileSync(gatesPath, gateBytes);
  const txBytes = fs.readFileSync(tx);
  f.args[4] = digest(sessionBytes);
  const result = f.run();
  assert.equal(JSON.parse(fs.readFileSync(f.sessionPath)).phase, "qa");
  assert.deepEqual(fs.readFileSync(tx), txBytes);
  assert.equal(result.status, 0, result.stderr);
  const recovered = JSON.parse(fs.readFileSync(f.sessionPath));
  const archive = JSON.parse(
    fs.readFileSync(path.join(f.root, recovered.routing.qa_recovery.archive.path))
  );
  assert.equal(archive.session, sessionBytes.toString());
  assert.equal(archive.transaction, txBytes.toString());
  assert.equal(archive.gates, gateBytes.toString());
  assert.deepEqual(fs.readFileSync(gatesPath), gateBytes);
  const {
    assertRecoveryDeliveryReady,
    assertCanonicalDeliveryEvidence,
  } = require("../scripts/lib/dev-qa-recovery");
  const transaction = JSON.parse(txBytes);
  assert.throws(
    () => assertRecoveryDeliveryReady(recovered, transaction, "push"),
    /completed QA and fresh Review/
  );
  assert.throws(
    () =>
      assertCanonicalDeliveryEvidence(
        recovered,
        transaction,
        "push",
        archive.recorded_at,
        "QA recovery"
      ),
    /requires fresh qa release binding/
  );
  assert.equal(f.run().status, 0);
  assert.equal(fs.existsSync(path.join(linked, ".pm/dev-sessions/transport/session.json")), false);
  const qaPath = path.join(path.dirname(f.sessionPath), "qa/report.json");
  const qaBytes = Buffer.from('{"fixture":"hash-layer only, not a QA report"}\n');
  fs.mkdirSync(path.dirname(qaPath), { recursive: true });
  fs.writeFileSync(qaPath, qaBytes);
  transaction.evidence.qa = {
    artifact: qaPath,
    commit: f.head,
    sha256: digest(qaBytes),
    checked_at: archive.recorded_at,
  };
  const check = () =>
    assertCanonicalDeliveryEvidence(
      recovered,
      transaction,
      "push",
      archive.recorded_at,
      "QA recovery"
    );
  assert.throws(check, /requires fresh review release binding/);
  transaction.evidence.qa.artifact = path.join(linked, path.relative(f.root, qaPath));
  assert.throws(check, /requires the canonical QA report binding/);
  transaction.evidence.qa.artifact = qaPath;
  fs.appendFileSync(qaPath, "changed");
  assert.throws(check, /qa release binding is stale or changed/);
});
