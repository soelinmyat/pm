"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { fixture, digest, publishedHistory } = require("./helpers/qa-recovery-fixture");
const schema = require("../scripts/lib/release-transaction-schema");
const {
  assertUnpublishedTransaction,
  assertDesignRecoveryTransaction,
} = require("../scripts/lib/dev-recovery-transaction");
const { observeUnpublishedBranch } = require("../scripts/lib/dev-design-publication");

function absentHistory(f, { native = false, withQA = false, qaAlone = false, attempts = 1 } = {}) {
  let tx = JSON.parse(fs.readFileSync(f.transactionPath));
  const prior = "a".repeat(40);
  tx.release.prepared_commit = prior;
  const url = "https://github.com/test/repo.git";
  tx.source.push_url_sha256 = digest(url);
  if (!qaAlone) {
    const target = {
      ...(native ? { managed_native: true } : {}),
      remote: "origin",
      repository: "test/repo",
      branch: "fix/transport",
      commit: prior,
    };
    tx = schema.bindReleaseEvidence(tx, {
      kind: "review",
      commit: prior,
      artifact: "review.json",
      sha256: digest("review"),
    });
    tx = schema.planEffect(tx, { effect: "push", target });
    for (let n = 1; n <= attempts; n++) {
      tx = schema.beginEffect(tx, {
        effect: "push",
        actor: "root",
        authority: f.session.authority,
      }).transaction;
      tx = schema.reconcileEffect(tx, {
        effect: "push",
        outcome: "absent",
        expectedGeneration: tx.generation,
        expectedAttempt: n,
        observation: native
          ? { target, ref: "refs/heads/" + target.branch, receipt: { remote_tip: null } }
          : { target, remote_ref_absent: true, remote_tip: null },
        reason: "hook stopped push",
      }).transaction;
    }
  }
  if (withQA || qaAlone) {
    const commit = "b".repeat(40);
    if (qaAlone) tx.release.prepared_commit = commit;
    else tx = schema.advancePreparedCommit(tx, { commit, reason: "Merge protected main" });
    tx = schema.bindReleaseEvidence(tx, {
      kind: "qa",
      commit,
      artifact: "qa/report.json",
      sha256: digest("qa"),
    });
  }
  tx = schema.advancePreparedCommit(tx, { commit: f.head, reason: "Fix changed UI" });
  return { f, tx, url };
}

test("design recovery retains reconciled absent historical push and binds fresh remote reads", (t) => {
  const { f, tx, url } = absentHistory(fixture(t)),
    copy = structuredClone(tx),
    calls = [];
  const observe = (source) =>
    observeUnpublishedBranch(source, f.root, (command, args) => {
      calls.push([command, args]);
      if (command === "git") return args[0] === "remote" ? url : "";
      return "[]";
    });
  const proof = assertDesignRecoveryTransaction(tx, f.session, f.head, observe);
  assert.deepEqual(tx, copy);
  assert.equal(proof.repository, "test/repo");
  assert.equal(proof.branch, "fix/transport");
  assert.deepEqual(calls, [
    ["git", ["remote", "get-url", "--push", "--all", "--", "origin"]],
    ["git", ["ls-remote", "--refs", "--", url, "refs/heads/fix/transport"]],
    [
      "gh",
      [
        "api",
        "--hostname",
        "github.com",
        "repos/test/repo/pulls?state=all&head=test%3Afix%2Ftransport&per_page=1",
      ],
    ],
  ]);
  assert.throws(() => assertUnpublishedTransaction(tx, f.session, f.head), /uncertified/);
});

test("design recovery rejects inconsistent histories, unresolved or published effects and current bindings", (t) => {
  const { f, tx } = absentHistory(fixture(t));
  const edits = [
    (t) => (t.history[0].effects.push.attempts[0].status = "attempting"),
    (t) => (t.history[0].effects.push.attempts[0].observation.remote_ref_absent = false),
    (t) => (t.history[0].effects.push.attempts[0].observation.target.commit = "b".repeat(40)),
    (t) => (t.history[0].effects.push.attempts[0].receipt = {}),
    (t) => (t.history[0].effects.push.target.branch = "elsewhere"),
    (t) => (t.history[0].effects.push.attempts = []),
    (t) => (t.history[0].pr_body_attestation = {}),
    (t) => (t.history[0].effects.unknown = {}),
    (t) => (t.history[0].evidence.review.commit = f.head),
    (t) => (t.evidence.review = t.history[0].evidence.review),
    (t) => t.generation++,
  ];
  for (const edit of edits) {
    const changed = structuredClone(tx);
    edit(changed);
    assert.throws(
      () =>
        assertDesignRecoveryTransaction(changed, f.session, f.head, () =>
          assert.fail("unexpected read")
        ),
      /uncertified/
    );
  }
  assert.throws(
    () =>
      assertDesignRecoveryTransaction(publishedHistory(f), f.session, f.head, () =>
        assert.fail("unexpected read")
      ),
    /uncertified/
  );
});

function queuedReader(replies) {
  return () => {
    assert.ok(replies.length, "unexpected remote read");
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return reply;
  };
}

function ordinaryPlan(tx) {
  return schema.planEffect(tx, {
    effect: "push",
    target: {
      remote: tx.source.delivery_remote,
      repository: tx.source.repository,
      branch: tx.source.head_branch,
      commit: tx.release.prepared_commit,
    },
  });
}

test("design recovery preserves a never-attempted ordinary plan and all six absent managed attempts", (t) => {
  const {
    f,
    tx: archived,
    url,
  } = absentHistory(fixture(t), {
    native: true,
    withQA: true,
    attempts: 6,
  });
  for (const current of [JSON.parse(fs.readFileSync(f.transactionPath)), archived]) {
    current.source.push_url_sha256 = digest(url);
    const tx = ordinaryPlan(current);
    const before = JSON.stringify(tx);
    const recover = (replies) =>
      assertDesignRecoveryTransaction(tx, f.session, f.head, (source) =>
        observeUnpublishedBranch(source, f.root, queuedReader(replies))
      );
    assert.equal(recover([url, "", "[]"]).remote_ref_absent, true);
    assert.equal(JSON.stringify(tx), before);
    assert.equal(tx.effects.push.attempts.length, 0);
    assert.throws(() => assertUnpublishedTransaction(tx, f.session, f.head), /uncertified/);
    assert.throws(() => recover([url, f.head]), /branch is present/);
    assert.throws(() => recover([url, "", '[{"state":"closed"}]']), /pull requests/);
    assert.throws(() => recover([url, "", new Error("offline")]), /offline/);
    assert.equal(JSON.stringify(tx), before);
  }
  assert.equal(archived.generation, 3);
  assert.equal(archived.history[0].effects.push.attempts.length, 6);
});

test("planned ordinary Design recovery rejects attempted, certified, managed and conflicting transactions", (t) => {
  const { f, tx: archived } = absentHistory(fixture(t), { native: true, attempts: 6 });
  const planned = ordinaryPlan(archived);
  const denied = (tx, session = f.session, commit = f.head) => {
    const before = JSON.stringify(tx);
    assert.throws(
      () => assertDesignRecoveryTransaction(tx, session, commit, () => assert.fail("remote read")),
      /uncertified/
    );
    assert.equal(JSON.stringify(tx), before);
  };
  const edits = [
    (tx) => (tx.run_id += "-other"),
    (tx) => (tx.slug += "-other"),
    (tx) => (tx.source.head_branch = "other"),
    (tx) => (tx.source.base_branch = "other"),
    (tx) => (tx.source.delivery_remote = "other"),
    (tx) => (tx.effects.push.target.commit = "c".repeat(40)),
    (tx) => (tx.effects.push.target.repository = "other/repo"),
    (tx) => (tx.effects.push.idempotency_key = digest("wrong")),
    (tx) => (tx.effects.push.verified_receipt = {}),
    (tx) => (tx.pr_body_attestation = {}),
    (tx) => (tx.release.tag_created = true),
    (tx) => tx.history.pop(),
    (tx) => (tx.history[0].effects.push.attempts[0].observation.receipt.remote_tip = f.head),
  ];
  for (const edit of edits) {
    const tx = structuredClone(planned);
    edit(tx);
    denied(tx);
  }
  denied(planned, f.session, "c".repeat(40));
  for (const kind of ["candidate", "qa", "review", "verification"]) {
    denied(
      schema.bindReleaseEvidence(planned, {
        kind,
        commit: f.head,
        artifact: "report.json",
        sha256: digest("report"),
      })
    );
  }
  for (const extra of [{ managed_native: true }, { optimized: true }]) {
    const tx = structuredClone(archived);
    denied(
      schema.planEffect(tx, {
        effect: "push",
        target: { ...planned.effects.push.target, ...extra },
      })
    );
  }
  denied(
    schema.planEffect(planned, {
      effect: "create-pr",
      target: {
        repository: planned.source.repository,
        head: planned.source.head_branch,
        base: planned.source.base_branch,
        commit: f.head,
        draft: false,
        body_sha256: digest("body"),
      },
    })
  );
  const started = schema.beginEffect(planned, {
    effect: "push",
    actor: "root",
    authority: f.session.authority,
  }).transaction;
  denied(started);
  for (const outcome of ["absent", "matched", "conflict"]) {
    denied(
      schema.reconcileEffect(started, {
        effect: "push",
        outcome,
        receipt: { remote_tip: f.head },
        observation:
          outcome === "matched"
            ? { target: planned.effects.push.target, receipt: { remote_tip: f.head } }
            : { target: planned.effects.push.target, remote_ref_absent: true, remote_tip: null },
      }).transaction
    );
  }
  denied(schema.beginEffect(planned, { effect: "push", actor: "root", authority: {} }).transaction);
});

test("design remote observation fails closed for wrong destination, existing branch or PR and unavailable reads", (t) => {
  const { f, tx, url } = absentHistory(fixture(t));
  for (const replies of [
    [url + "\n" + url],
    [url.replace("test", "another")],
    [url, "unreadable"],
    [url, JSON.stringify([{ ref: "refs/heads/fix/transport" }])],
    [url, "", "[{}]"],
    [url, "", "null"],
    [url, "", new Error("not authorized")],
  ])
    assert.throws(() => observeUnpublishedBranch(tx.source, f.root, queuedReader(replies)));
});

test("an unrelated branch with the same prefix does not block an exact ref observation", (t) => {
  const { f, tx, url } = absentHistory(fixture(t));
  const { execFileSync } = require("node:child_process");
  const git = (args) => execFileSync("git", args, { cwd: f.root, encoding: "utf8" }).trim();
  const remote = git(["remote", "get-url", "origin"]);
  git(["push", "origin", "HEAD:refs/heads/fix/transport-v2"]);
  const observe = () =>
    observeUnpublishedBranch(tx.source, f.root, (cmd, args) => {
      if (cmd === "gh") return "[]";
      if (args[0] === "remote") return url;
      return git([...args.slice(0, 3), remote, args[4]]);
    });
  assert.equal(observe().remote_ref_absent, true);
  git(["push", "origin", "HEAD:refs/heads/fix/transport"]);
  assert.throws(observe, /branch is present/);
});

test("unpublished generation combinations", async (t) => {
  const seed = fixture(t);
  for (const options of [
    { qaAlone: true },
    { native: true },
    { withQA: true },
    { native: true, withQA: true },
  ]) {
    await t.test(`design recovery verifies unpublished history ${JSON.stringify(options)}`, () => {
      const { f, tx } = absentHistory(seed, options);
      const copy = structuredClone(tx);
      const proof = { remote_ref_absent: true, all_state_prs_absent: true };
      let reads = 0;
      const result = assertDesignRecoveryTransaction(tx, f.session, f.head, (source) => {
        assert.deepEqual(source, tx.source);
        reads++;
        return proof;
      });
      assert.equal(reads, 1);
      assert.equal(result, proof);
      assert.deepEqual(tx, copy);
      assert.throws(() => assertUnpublishedTransaction(tx, f.session, f.head), /uncertified/);
      assert.throws(
        () =>
          assertDesignRecoveryTransaction(tx, f.session, f.head, () => {
            throw new Error("remote publication not excluded");
          }),
        /remote publication not excluded/
      );
    });
  }

  await t.test("native absence and QA-only archives must each match their exact generation", () => {
    const { f, tx } = absentHistory(seed, { native: true, withQA: true });
    const edits = [
      (o) => (o.ref = "refs/heads/another"),
      (o) => (o.receipt.remote_tip = f.head),
      (o) => delete o.receipt.remote_tip,
      (o) => delete o.receipt,
      (o) => (o.target.branch = "another"),
      (o) => (o.target.commit = f.head),
      (o) => (o.remote_ref_absent = false),
      (o, qa) => (qa.evidence.qa.commit = f.head),
      (o, qa) => (qa.evidence.qa.sha256 = "bad"),
      (o, qa) => (qa.evidence.candidate = qa.evidence.qa),
      (o, qa) => (qa.evidence.review = qa.evidence.qa),
      (o, qa) => (qa.effects.push = tx.history[0].effects.push),
      (o, qa) => (qa.pr_body_attestation = {}),
      (o, qa, current) => (current.evidence.qa = { ...qa.evidence.qa, commit: f.head }),
    ];
    for (const edit of edits) {
      const changed = structuredClone(tx);
      edit(changed.history[0].effects.push.attempts[0].observation, changed.history[1], changed);
      assert.throws(
        () =>
          assertDesignRecoveryTransaction(changed, f.session, f.head, () =>
            assert.fail("unexpected read")
          ),
        /uncertified/
      );
    }
  });
});

test("legacy absence requires exact archived evidence and fresh publication checks on every call", (t) => {
  const { f, tx, url } = absentHistory(fixture(t), { attempts: 2 });
  const push = tx.history[0].effects.push;
  const legacy = {
    target: structuredClone(push.target),
    remote_tip: null,
    command: "git ls-remote origin refs/heads/fix/transport",
    exit_code: 0,
  };
  for (const attempt of push.attempts) attempt.observation = structuredClone(legacy);
  const copy = structuredClone(tx);
  function recover(...replies) {
    return assertDesignRecoveryTransaction(tx, f.session, f.head, (source) =>
      observeUnpublishedBranch(source, f.root, queuedReader(replies))
    );
  }
  assert.equal(recover(url, "", "[]").all_state_prs_absent, true);
  assert.deepEqual(tx, copy);
  assert.throws(() => recover(url, f.head), /branch is present/);
  assert.throws(() => recover(url, "", '[{"state":"closed"}]'), /pull requests/);
  assert.throws(() => recover(url, "", new Error("offline")), /offline/);
  assert.throws(() => recover(url, "", "null"), /pull requests/);
  assert.throws(() => assertUnpublishedTransaction(tx, f.session, f.head), /uncertified/);
  for (const change of [
    { target: { ...legacy.target, commit: f.head } },
    { command: legacy.command + "-other" },
    { command: legacy.command.replace("origin", "other") },
    { command: undefined },
    { exit_code: 1 },
    { exit_code: "0" },
    { remote_tip: f.head },
    { remote_ref_absent: false },
    { error: "ambiguous" },
  ]) {
    for (const attempt of push.attempts) {
      attempt.observation = { ...legacy, ...change };
      assert.throws(() => recover(), /uncertified/);
      attempt.observation = structuredClone(legacy);
    }
  }
  push.attempts[1].observation = { target: push.target, remote_tip: null, remote_ref_absent: true };
  assert.equal(recover(url, "", "[]").remote_ref_absent, true);
  tx.history[0].evidence.review.commit = f.head;
  assert.throws(() => recover(), /uncertified/);
});
