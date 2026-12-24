"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { resolveReviewProfile } = require("../scripts/review-target");
test("Review resolves policy but preserves explicit and persisted model identity", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-review-profile-"));
  try {
    fs.mkdirSync(path.join(root, ".pm"));
    fs.writeFileSync(
      path.join(root, ".pm/execution-policy.json"),
      JSON.stringify({
        schema_version: 1,
        defaults: { codex: { model: "gpt-6-astra", effort: "medium" } },
        workflows: {},
      })
    );
    const env = { HOME: root };
    assert.deepEqual(resolveReviewProfile({ env }, root), {
      name: "codex-astra",
      runtime: {
        provider: "codex",
        model: "gpt-6-astra",
        effort: "medium",
        external_effects: false,
      },
    });
    assert.equal(
      resolveReviewProfile({ env, profile: "codex-workhorse" }, root).runtime.model,
      "gpt-5.6-sol"
    );
    const execution = {
      runtime: "codex",
      profile: "codex-astra",
      model: "gpt-6-astra",
      reasoning: "high",
    };
    assert.equal(resolveReviewProfile({ env }, root, execution).runtime.effort, "high");
    fs.writeFileSync(
      path.join(root, ".pm/execution-policy.json"),
      JSON.stringify({
        schema_version: 1,
        defaults: { codex: { model: "gpt-6-astra", effort: "medium" } },
        workflows: { review: { codex: { model: "gpt-6-astra", effort: "xhigh" } } },
      })
    );
    assert.equal(resolveReviewProfile({ env }, root, execution).runtime.effort, "xhigh");
    const retained = {
      name: "codex-astra",
      runtime: { provider: "codex", model: "gpt-6-astra", effort: "high", external_effects: false },
    };
    assert.deepEqual(resolveReviewProfile({ env }, root, execution, retained), retained);
    assert.equal(
      resolveReviewProfile({ env, profile: "codex-workhorse" }, root, execution, retained).runtime
        .model,
      "gpt-5.6-sol"
    );
    const claude = {
      runtime: "claude",
      profile: "claude-workhorse",
      model: "claude-opus-4-8",
      reasoning: "xhigh",
    };
    assert.equal(resolveReviewProfile({ env }, root, claude).runtime.provider, "claude");
    fs.rmSync(path.join(root, ".pm/execution-policy.json"));

    assert.throws(
      () => resolveReviewProfile({ env }, root, { ...execution, model: "gpt-5.6-sol" }),
      /persisted Dev execution/
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Review opts into exact Astra 6.3 medium without changing Dev or retained profiles", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-63-"));
  try {
    const env = { HOME: root },
      profile = "codex-astra-63",
      runtime = {
        provider: "codex",
        model: "gpt-6.3-astra",
        effort: "medium",
        external_effects: false,
      };
    const { validateRegisteredPolicy } = require("../scripts/pm-execution-policy");
    const policy = {
      schema_version: 1,
      defaults: {},
      workflows: { review: { codex: { model: runtime.model, effort: runtime.effort } } },
    };
    assert.equal(resolveReviewProfile({ env }, root).name, "codex-workhorse");
    assert.deepEqual(resolveReviewProfile({ profile }, root), { name: profile, runtime });
    fs.mkdirSync(path.join(root, ".pm"));
    fs.writeFileSync(
      path.join(root, ".pm/execution-policy.json"),
      JSON.stringify(validateRegisteredPolicy(policy))
    );
    const dev = {
      runtime: "codex",
      profile: "codex-astra",
      model: "gpt-6-astra",
      reasoning: "high",
    };
    assert.deepEqual(resolveReviewProfile({ env }, root, dev), { name: profile, runtime });
    assert.throws(() =>
      validateRegisteredPolicy({
        ...policy,
        workflows: { dev: { codex: { ...policy.workflows.review.codex, profile } } },
      })
    );
    for (const change of [
      { model: "gpt-6-astra" },
      { provider: "claude" },
      { effort: "high" },
      { effort: null },
    ])
      assert.throws(() =>
        resolveReviewProfile({ env }, root, dev, {
          name: profile,
          runtime: { ...runtime, ...change },
        })
      );
    policy.workflows.review.codex.profile = profile;
    for (const change of [{ model: "gpt-6.30-astra" }, { effort: "high" }]) {
      Object.assign(
        policy.workflows.review.codex,
        { model: runtime.model, effort: "medium" },
        change
      );
      assert.throws(() => validateRegisteredPolicy(policy));
      fs.writeFileSync(path.join(root, ".pm/execution-policy.json"), JSON.stringify(policy));
      assert.throws(() => resolveReviewProfile({ env }, root));
      const show = require("node:child_process").spawnSync(
        process.execPath,
        [require.resolve("../scripts/pm-execution-policy"), "show", "--source-dir", root],
        { env, encoding: "utf8" }
      );
      assert.equal(show.status, 2, show.stdout);
      assert.match(show.stderr, /unsupported/);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
