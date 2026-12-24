"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { resolveProfile } = require("../scripts/dev-runtime");
const { resolveGroomProfile } = require("../scripts/lib/groom-runtime-profile");
const { resolveRfcProfile } = require("../scripts/lib/rfc-runtime-profile");
const {
  assertRuntimeMatchesAstraProfile,
  resolveModelProfile,
} = require("../scripts/lib/workflow-runtime/model-profile");
const devProfiles = require("../skills/dev/references/model-profiles.json");
const { matchesProfile, validLauncher } = require("../scripts/lib/review-profiles");
const { observe } = require("../scripts/review-codex");

const floor = "codex-astra-floor";
const resolve = [
  (model) =>
    resolveProfile({ provider: "codex", profileName: floor, overrides: { model }, env: {} }),
  (model) => resolveGroomProfile({ runtime: "codex", profile: floor, model }),
  (model) => resolveRfcProfile({ runtime: "codex", profile: floor, model }),
];
test("explicit Astra floor selects exact numeric successors across Dev, Groom and RFC", () => {
  for (const model of [
    "gpt-6-astra",
    "gpt-6.2-astra",
    "gpt-6.3-astra",
    "gpt-6.10-astra",
    "gpt-7-astra",
    "gpt-10-astra",
  ])
    for (const select of resolve) assert.equal(select(model).model, model);
});
test("floor rejects lower, malformed, unknown family and provider overrides", () => {
  for (const model of [
    "gpt-5.9-astra",
    "gpt-06-astra",
    "gpt-6.03-astra",
    "gpt-6-astra-preview",
    "gpt-7",
    "gpt-7-sol",
    "astra-7",
    "gpt-6.3.1-astra",
    "gpt-9007199254740992-astra",
    "gpt-6-astra\n",
  ])
    for (const select of resolve) assert.throws(() => select(model));
  assert.throws(() =>
    resolveProfile({
      provider: "codex",
      profileName: floor,
      overrides: { provider: "claude" },
      env: {},
    })
  );
  assert.throws(() =>
    resolveProfile({
      provider: "codex",
      profileName: floor,
      overrides: { modelFloor: "gpt-5-astra", model: "gpt-5-astra" },
      env: {},
    })
  );
  assert.throws(() =>
    resolveProfile({
      provider: "codex",
      profileName: floor,
      overrides: { effort: "extreme" },
      env: {},
    })
  );
  assert.throws(() =>
    resolveProfile({ provider: "codex", env: { PM_DEV_CODEX_MODEL: "gpt-7-astra" } })
  );
});
test("configured floors compare version components numerically and cannot relax exact profiles", () => {
  const data = {
    defaults: { codex: floor },
    profiles: {
      [floor]: {
        provider: "codex",
        model: "gpt-6.3-astra",
        modelFloor: "gpt-6.3-astra",
        effort: "high",
      },
    },
  };
  assert.equal(
    resolveModelProfile({
      data,
      provider: "codex",
      profileName: floor,
      overrides: { model: "gpt-6.10-astra" },
    }).model,
    "gpt-6.10-astra"
  );
  assert.throws(() =>
    resolveModelProfile({
      data,
      provider: "codex",
      profileName: floor,
      overrides: { model: "gpt-6.2-astra" },
    })
  );
  assert.throws(() => resolveModelProfile({ data, provider: "codex" }));
  assert.throws(() =>
    resolveProfile({
      provider: "codex",
      profileName: "codex-astra",
      overrides: { model: "gpt-6.3-astra" },
      env: {},
    })
  );
});
test("a floor is selection permission, not permission to change a frozen runtime", () => {
  const execution = { profile: floor, runtime: "codex", model: "gpt-6.3-astra", reasoning: "high" };
  const runtime = { provider: "codex", model: execution.model, reasoning: execution.reasoning };
  assert.doesNotThrow(() =>
    assertRuntimeMatchesAstraProfile({ data: devProfiles, execution, runtime })
  );
  for (const change of [
    { model: "gpt-7-astra" },
    { model: "gpt-6-astra" },
    { provider: "claude" },
    { reasoning: "medium" },
  ])
    assert.throws(() =>
      assertRuntimeMatchesAstraProfile({
        data: devProfiles,
        execution,
        runtime: { ...runtime, ...change },
      })
    );
});
test("native Review floor binds completed observations to the exact selected runtime", () => {
  for (const model of ["gpt-6-astra", "gpt-6.3-astra", "gpt-7-astra"]) {
    const runtime = { provider: "codex", model, effort: "high", external_effects: false };
    assert.equal(matchesProfile(floor, runtime), true);
    const launcher = {
      modelProvider: "openai",
      model,
      reasoningEffort: "high",
      threadId: "t",
      turnId: "a",
      status: "completed",
    };
    assert.equal(validLauncher(launcher, runtime), true);
    for (const change of [
      { model: "gpt-8-astra" },
      { modelProvider: "codex" },
      { reasoningEffort: "medium" },
      { status: "inProgress" },
    ])
      assert.equal(validLauncher({ ...launcher, ...change }, runtime), false);
    const sent = [];
    const receive = observe("review", (m) => sent.push(m), undefined, undefined, runtime);
    receive({ id: 0, result: {} });
    assert.equal(sent.at(-1).params.model, model);
    assert.equal(sent.at(-1).params.config.model_reasoning_effort, "high");
    receive({
      id: 1,
      result: {
        modelProvider: "openai",
        model,
        reasoningEffort: "high",
        thread: { id: "t" },
        sandbox: { type: "readOnly", networkAccess: false },
        approvalPolicy: "never",
      },
    });
    receive({ id: 2, result: { turn: { id: "a", status: "inProgress" } } });
    const result = receive({
      method: "turn/completed",
      params: {
        threadId: "t",
        turn: {
          id: "a",
          status: "completed",
          items: [
            { type: "agentMessage", phase: "final_answer", text: '{"verdicts":[],"findings":[]}' },
          ],
        },
      },
    });
    assert.deepEqual(result.launcher, launcher);
  }
  assert.equal(
    matchesProfile("codex-astra-63", {
      provider: "codex",
      model: "gpt-6.3-astra",
      effort: "medium",
      external_effects: false,
    }),
    true
  );
  assert.equal(
    matchesProfile("codex-astra-63", {
      provider: "codex",
      model: "gpt-6-astra",
      effort: "high",
      external_effects: false,
    }),
    false
  );
});

test("policy CLI and session entrypoints keep an explicit successor, and reject unknown identity", (t) => {
  const fs = require("node:fs"),
    os = require("node:os"),
    path = require("node:path");
  const { execFileSync, spawnSync } = require("node:child_process");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-floor-entry-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const run = (script, args) =>
    execFileSync(process.execPath, [path.resolve("scripts", script), ...args], {
      cwd: root,
      env: {
        ...process.env,
        HOME: root,
        PM_EXECUTION_POLICY_FILE: path.join(root, ".pm/execution-policy.json"),
      },
      encoding: "utf8",
    });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-qm",
      "fixture",
    ],
    { cwd: root }
  );
  const input = path.join(root, "policy-input.json");
  const policy = {
    schema_version: 1,
    defaults: { codex: { profile: floor, model: "gpt-6.10-astra", effort: "high" } },
    workflows: {},
  };
  fs.writeFileSync(input, JSON.stringify(policy));
  const saved = JSON.parse(
    run("pm-execution-policy.js", ["set", "--source-dir", root, "--input", input])
  );
  for (const workflow of ["dev", "groom", "rfc", "review"]) {
    assert.equal(saved.resolved[workflow].codex.model, "gpt-6.10-astra");
    const selection = require("../scripts/review-target").resolveReviewProfile(
      { env: { PM_EXECUTION_POLICY_FILE: saved.path } },
      root
    );
    assert.equal(selection.runtime.model, "gpt-6.10-astra");
  }
  for (const workflow of ["dev", "groom", "rfc"]) {
    const output = JSON.parse(
      run(`${workflow}-session.js`, [
        "init",
        "--slug",
        `floor-${workflow}`,
        "--source-dir",
        root,
        "--runtime",
        "codex",
        "--json",
      ])
    );
    assert.equal(output.session.execution.model, "gpt-6.10-astra");
    assert.equal(output.session.execution.profile, floor);
  }
  policy.defaults.codex.model = "gpt-7-unknown";
  fs.writeFileSync(input, JSON.stringify(policy));
  const bad = spawnSync(
    process.execPath,
    [path.resolve("scripts/pm-execution-policy.js"), "set", "--source-dir", root, "--input", input],
    { encoding: "utf8" }
  );
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /unsupported/);
  assert.equal(JSON.parse(fs.readFileSync(saved.path)).defaults.codex.model, "gpt-6.10-astra");
});

test("Review selects an exact model and effort under a floor and retains old rounds", () => {
  const { resolveReviewProfile } = require("../scripts/review-target");
  const runtime = {
    provider: "codex",
    model: "gpt-6.2-astra",
    effort: "xhigh",
    external_effects: false,
  };
  const selected = resolveReviewProfile(
    { profile: floor, model: runtime.model, effort: runtime.effort },
    process.cwd()
  );
  assert.deepEqual(selected, { name: floor, runtime });
  assert.deepEqual(resolveReviewProfile({ env: {} }, process.cwd(), null, selected), selected);
  for (const options of [
    { model: "gpt-5.9-astra" },
    { model: "random-super-model" },
    { effort: "extreme" },
  ])
    assert.throws(() => resolveReviewProfile({ profile: floor, ...options }, process.cwd()));
  assert.throws(() =>
    resolveReviewProfile({ profile: "codex-astra-63", model: "gpt-6-astra" }, process.cwd())
  );
});

test("retained Review selection, not unrelated Dev identity, owns explicit override negotiation", () => {
  const { resolveReviewProfile } = require("../scripts/review-target");
  const execution = {
    runtime: "codex",
    profile: "codex-workhorse",
    model: "gpt-5.6-sol",
    reasoning: "high",
  };
  const retained = {
    name: floor,
    runtime: { provider: "codex", model: "gpt-6.3-astra", effort: "high", external_effects: false },
  };
  assert.equal(
    resolveReviewProfile({ effort: "medium", env: {} }, process.cwd(), execution, retained).runtime
      .effort,
    "medium"
  );
  assert.equal(
    resolveReviewProfile({ model: "gpt-7-astra", env: {} }, process.cwd(), execution, retained)
      .runtime.model,
    "gpt-7-astra"
  );
  assert.throws(() =>
    resolveReviewProfile({ effort: "medium", env: {} }, process.cwd(), execution, {
      ...retained,
      runtime: { ...retained.runtime, provider: "claude" },
    })
  );
});

test("repeating the retained floor profile cannot silently downgrade its exact selection", () => {
  const { resolveReviewProfile } = require("../scripts/review-target");
  const retained = {
    name: floor,
    runtime: { provider: "codex", model: "gpt-7-astra", effort: "xhigh", external_effects: false },
  };
  assert.deepEqual(
    resolveReviewProfile({ profile: floor, env: {} }, process.cwd(), null, retained),
    retained
  );
  assert.equal(
    resolveReviewProfile({ profile: floor, effort: "high", env: {} }, process.cwd(), null, retained)
      .runtime.model,
    "gpt-7-astra"
  );
  assert.equal(
    resolveReviewProfile(
      { profile: floor, model: "gpt-6.3-astra", env: {} },
      process.cwd(),
      null,
      retained
    ).runtime.effort,
    "xhigh"
  );
});
