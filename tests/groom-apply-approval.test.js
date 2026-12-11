"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { approvedGroomFixture, hash } = require("./helpers/approved-scope-fixture");
const { makeRepo, makeOwnedArtifact } = require("./helpers/groom-session-fixture");
const { createSession } = require("../scripts/lib/groom-session-schema");
const slug = "structured-groom";
function fixture(t) {
  const repo = { root: fs.realpathSync(makeRepo()) };
  t.after(() => fs.rmSync(repo.root, { recursive: true, force: true }));
  const artifact = makeOwnedArtifact(repo.root, slug);
  const { session, pp } = approvedGroomFixture(repo, artifact, 6, {
    encode: (v) =>
      JSON.stringify(v, null, 4).replace(
        '"lifecycle": "reviewed"',
        '"life\\u0063ycle"  :  "\\u0072eviewed"'
      ) + "\r\n",
  });
  const sessionPath = path.join(repo.root, ".pm/groom-sessions", slug, "session.json");
  fs.mkdirSync(path.dirname(sessionPath), { recursive: true });
  const write = (s) => fs.writeFileSync(sessionPath, JSON.stringify(s));
  write(session);
  const run = (cmd = "apply-approval", args = []) =>
    spawnSync(
      process.execPath,
      [
        path.resolve(__dirname, "../scripts/groom-session.js"),
        cmd,
        "--session",
        sessionPath,
        "--json",
        ...args,
      ],
      { cwd: repo.root, encoding: "utf8" }
    );
  return { repo, pp, sessionPath, session, write, run };
}
test("applies exact recorded approval, preserves unrelated bytes, and supports replay and audit", (t) => {
  const f = fixture(t);
  fs.chmodSync(f.pp, 0o600);
  const reviewed = fs.readFileSync(f.pp);
  const state = fs.readFileSync(f.sessionPath);
  const before = JSON.parse(reviewed);
  const applied = f.run();
  assert.equal(applied.status, 0, applied.stderr);
  const current = fs.readFileSync(f.pp);
  assert.equal(fs.statSync(f.pp).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(current), { ...before, lifecycle: "approved" });
  assert.equal(current.toString(), reviewed.toString().replace('"\\u0072eviewed"', '"approved"'));
  assert.equal(JSON.parse(applied.stdout).content_sha256, f.session.approval.proposal_hash);
  const again = f.run();
  assert.equal(again.status, 0, again.stderr);
  assert.equal(JSON.parse(again.stdout).changed, false);
  assert.deepEqual(fs.readFileSync(f.pp), current);
  assert.deepEqual(fs.readFileSync(f.sessionPath), state);
  const audit = f.run("approval-audit");
  assert.equal(audit.status, 0, audit.stderr);
  assert.equal(JSON.parse(audit.stdout).approval.proposal_sha256, hash(current));
});
test("rejects changed reviewed or applied bytes, foreign decision, missing approval and alternate paths", (t) => {
  const f = fixture(t);
  const raw = fs.readFileSync(f.pp);
  const bad = () => {
    const r = f.run();
    assert.notEqual(r.status, 0);
  };
  fs.appendFileSync(f.pp, " ");
  bad();
  assert.deepEqual(fs.readFileSync(f.pp), Buffer.concat([raw, Buffer.from(" ")]));
  fs.writeFileSync(f.pp, raw);
  f.write({ ...f.session, approval: { ...f.session.approval, decision_sha256: hash("foreign") } });
  bad();
  f.write(createSession({ slug, sourceDir: f.repo.root, tier: "quick" }));
  bad();
  f.write(f.session);
  assert.notEqual(f.run("apply-approval", ["--proposal", "/different/file"]).status, 0);
  const target = path.join(f.repo.root, "unrelated.json");
  fs.renameSync(f.pp, target);
  fs.symlinkSync(target, f.pp);
  bad();
  assert.deepEqual(fs.readFileSync(target), raw);
  fs.unlinkSync(f.pp);
  fs.renameSync(target, f.pp);
  assert.equal(f.run().status, 0);
  fs.appendFileSync(f.pp, " ");
  bad();
});
test("resumes after retaining reviewed input and refuses a conflicting retention file or linked session", (t) => {
  const f = fixture(t),
    bytes = fs.readFileSync(f.pp);
  const retained = path.join(
    path.dirname(f.sessionPath),
    "approval-input",
    hash(bytes).slice(7) + ".json"
  );
  fs.mkdirSync(path.dirname(retained));
  fs.writeFileSync(retained, "other bytes", { mode: 0o600 });
  assert.notEqual(f.run().status, 0);
  assert.deepEqual(fs.readFileSync(f.pp), bytes);
  fs.writeFileSync(retained, bytes);
  const copy = f.sessionPath + ".saved";
  fs.renameSync(f.sessionPath, copy);
  fs.symlinkSync(copy, f.sessionPath);
  assert.notEqual(f.run().status, 0);
  assert.deepEqual(fs.readFileSync(f.pp), bytes);
  fs.unlinkSync(f.sessionPath);
  fs.renameSync(copy, f.sessionPath);
  const retry = f.run();
  assert.equal(retry.status, 0, retry.stderr);
  assert.deepEqual(fs.readFileSync(retained), bytes);
  assert.equal(f.run("approval-audit").status, 0);
});
