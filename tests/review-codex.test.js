"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { observe } = require("../scripts/review-codex");
const thread = {
  thread: { id: "t" },
  model: "gpt-6.3-astra",
  modelProvider: "openai",
  reasoningEffort: "medium",
  sandbox: { type: "readOnly", networkAccess: false },
  approvalPolicy: "never",
};
test("Astra 6.3 uses only a completed native turn with no override or reroute", () => {
  const item = {
    type: "agentMessage",
    phase: "final_answer",
    text: '{"verdicts":[],"findings":[]}',
  };
  const turn = { id: "a", status: "completed", error: null, items: [item] };
  function run({ start = {}, opening = {}, before, end = {}, message, threadId = "t" } = {}) {
    const send = () => {};
    const receive = observe("review", send);
    receive({ id: 0, result: {} });
    receive({ id: 1, result: { ...thread, ...start } });
    if (before) receive(before);
    receive({ id: 2, result: { turn: { id: "a", status: "inProgress", ...opening } } });
    if (message) receive(message);
    return receive({ method: "turn/completed", params: { threadId, turn: { ...turn, ...end } } });
  }
  assert.equal(run().launcher.turnId, "a");
  const started = (threadId, id) => ({
    method: "turn/started",
    params: { threadId, turn: { id, status: "inProgress" } },
  });
  assert.equal(run({ before: started("t", "a") }).launcher.turnId, "a");
  assert.equal(run({ message: started("t", "a") }).launcher.turnId, "a");
  for (const change of [
    { before: started("x", "a") },
    { before: started("t", "b") },
    { message: started("x", "a") },
    { message: started("t", "b") },
    { message: { method: "thread/started", params: { thread: { id: "x" } } } },
    { message: { method: "item/started", params: { threadId: "t", turnId: "b" } } },
    { start: { model: "gpt-6-astra" } },
    { start: { thread: { id: "t", modelProvider: "other" } } },
    { start: { thread: { id: "t", model: "gpt-6-astra" } } },
    { start: { thread: { id: "t", reasoningEffort: "high" } } },
    { start: { reasoningEffort: null } },
    { start: { sandbox: { type: "workspaceWrite" } } },
    { start: { modelProvider: "other" } },
    { threadId: "x" },
    { opening: { model: "gpt-6-astra" } },
    {
      message: {
        method: "turn/started",
        params: { threadId: "t", turn: { id: "a", modelProvider: "other" } },
      },
    },
    { end: { reasoningEffort: "high" } },
    { end: { modelProvider: "other" } },
    { end: { model: "unknown" } },
    { end: { id: "b" } },
    { end: { status: "failed" } },
    { end: { items: [] } },
    { end: { items: [{ ...item, text: '{"runtime":{},"verdicts":[],"findings":[]}' }] } },
    { message: { method: "model/rerouted" } },
    { message: { method: "error" } },
    {
      message: {
        method: "item/completed",
        params: {
          threadId: "t",
          turnId: "a",
          item: { type: "agentMessage", phase: "final_answer" },
        },
      },
    },
  ])
    assert.throws(() => run(change));
});

test("carried hypotheses reach only a separate follow-up on the same thread", () => {
  const sent = [];
  function start() {
    const receive = observe("independent", (message) => sent.push(message), "carry this", ["bug"]);
    receive({ id: 0, result: {} });
    receive({ id: 1, result: thread });
    assert.equal(sent.at(-1).params.input[0].text, "independent");
    return receive;
  }
  const incomplete = start();
  incomplete({ id: 2, result: { turn: { id: "a", status: "inProgress" } } });
  assert.throws(
    () =>
      incomplete({
        method: "turn/completed",
        params: {
          threadId: "t",
          turn: {
            id: "a",
            status: "completed",
            error: null,
            items: [
              {
                type: "agentMessage",
                phase: "final_answer",
                text: '{"verdicts":[],"findings":[]}',
              },
            ],
          },
        },
      }),
    /independent/
  );
  const receive = start();
  function complete(id, turnId) {
    receive({ id, result: { turn: { id: turnId, status: "inProgress" } } });
    return receive(completedTurn(turnId));
  }
  assert.equal(complete(2, "a"), undefined);
  assert.equal(sent.at(-1).params.threadId, "t");
  assert.match(sent.at(-1).params.input[0].text, /carry this/);
  const result = complete(3, "b");
  assert.equal(result.launcher.turnId, "b");
  assert.equal(result.independent.launcher.turnId, "a");
});

test("carry consolidation cannot discard or weaken an independent finding", () => {
  const { validateIndependentReview } = require("../scripts/review-check");
  const finding = { category: "bug", id: "original", severity: "high" };
  const first = {
    verdicts: [{ lens: "bug", outcome: "findings", summary: "One defect" }],
    findings: [finding],
  };
  assert.throws(() => validateIndependentReview(first, ["bug"], []), /retain/);
  assert.throws(
    () => validateIndependentReview(first, ["bug"], [{ ...finding, severity: "low" }]),
    /retain/
  );
  assert.doesNotThrow(() => validateIndependentReview(first, ["bug"], [{ ...finding }]));
});

test("protocol budget includes outgoing and incoming bytes across turns", () => {
  const charge = require("../scripts/review-codex").protocolBudget(6);
  charge("é");
  charge(Buffer.alloc(3));
  charge("x");
  assert.throws(() => charge(Buffer.alloc(1)), /transport budget/);
});

function completedTurn(id) {
  return {
    method: "turn/completed",
    params: {
      threadId: "t",
      turn: {
        id,
        status: "completed",
        error: null,
        items: [
          {
            type: "agentMessage",
            phase: "final_answer",
            text: '{"verdicts":[{"lens":"bug","outcome":"clean","summary":"Checked source"}],"findings":[]}',
          },
        ],
      },
    },
  };
}

// Deterministic clock and process: no sleeps and no real Codex child.
function launchHarness(carry, missingPipes = false) {
  const { readFileSync } = require("node:fs");
  const { createRequire } = require("node:module");
  const { EventEmitter } = require("node:events");
  const { PassThrough } = require("node:stream");
  const { runInNewContext } = require("node:vm");
  const filename = require.resolve("../scripts/review-codex");
  const localRequire = createRequire(filename);
  const timers = new Map();
  let now = 0,
    serial = 0;
  const calls = [],
    killed = [],
    sent = [];
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stdin.on("data", (chunk) => sent.push(JSON.parse(chunk)));
  child.kill = (signal) => {
    killed.push(signal);
    return true;
  };
  let unreferenced = false;
  child.unref = () => {
    unreferenced = true;
  };
  const module = { exports: {} };
  runInNewContext(readFileSync(filename, "utf8"), {
    module,
    require: (name) =>
      name === "node:child_process"
        ? {
            spawn: (...args) => {
              calls.push(args);
              if (missingPipes) {
                child.stdin = undefined;
                child.stdout = undefined;
                process.nextTick(() => child.emit("error", new Error("EMFILE secret")));
              }
              return child;
            },
          }
        : name === "node:perf_hooks"
          ? { performance: { now: () => now } }
          : localRequire(name),
    setTimeout: (fn, delay) => {
      const id = ++serial;
      timers.set(id, { fn, at: now + delay });
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
    TextDecoder,
    Buffer,
    process,
  });
  const promise = module.exports.launch("independent", carry, ["bug"]);
  // Observe failures immediately while the test advances the fake clock.
  promise.catch(() => {});
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  async function emit(value) {
    child.stdout.write(JSON.stringify(value) + "\n");
    await flush();
  }
  async function tick(ms) {
    now += ms;
    for (const [id, timer] of timers)
      if (timer.at <= now) {
        timers.delete(id);
        timer.fn();
      }
    await flush();
  }
  async function start() {
    await emit({ id: 0, result: {} });
    await emit({ id: 1, result: thread });
    await emit({ id: 2, result: { turn: { id: "a", status: "inProgress" } } });
  }
  async function complete(id) {
    await emit(completedTurn(id));
  }
  return {
    promise,
    isUnreferenced: () => unreferenced,
    child,
    calls,
    killed,
    sent,
    timers,
    tick,
    advance: (ms) => {
      now += ms;
    },
    emit,
    start,
    complete,
    flush,
  };
}

test("independent and carry receive separate fixed 30-minute budgets", async () => {
  const h = launchHarness("carry");
  await h.tick(60_000);
  await h.start();
  await h.tick(29 * 60_000);
  await h.complete("a");
  assert.equal(h.sent.at(-1).id, 3);
  await h.emit({ id: 3, result: { turn: { id: "b", status: "inProgress" } } });
  await h.tick(29 * 60_000);
  await h.complete("b");
  const result = await h.promise;
  assert.equal(result.launcher.turnId, "b");
  assert.equal(result.independent.launcher.turnId, "a");
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0][0], "codex");
  assert.equal(h.calls[0][2].timeout, undefined);
  assert.deepEqual(Array.from(h.calls[0][1]), ["app-server", "--listen", "stdio://"]);
  assert.deepEqual(h.killed, ["SIGKILL"]);
  assert.equal(h.timers.size, 0);
});

for (const stage of ["startup", "independent", "carry"]) {
  test(`${stage} timeout is bounded, sanitized, and cleans up even if kill never closes`, async () => {
    const h = launchHarness("carry");
    if (stage !== "startup") await h.start();
    if (stage === "carry") {
      await h.complete("a");
      // No turn/start acknowledgement: the requested turn is already bounded.
    }
    const limit = stage === "startup" ? 120_000 : 1_800_000;
    await h.tick(limit - 1);
    await h.emit({ method: "progress", params: { message: "secret prompt" } });
    assert.equal(h.killed.length, 0);
    await h.tick(1);
    await assert.rejects(h.promise, (error) => {
      assert.match(error.message, new RegExp(`timeout.*stage=${stage}.*stage_elapsed_ms=${limit}`));
      assert.match(error.message, /total_elapsed_ms=/);
      assert.doesNotMatch(error.message, /secret prompt/);
      return true;
    });
    assert.deepEqual(h.killed, ["SIGKILL"]);
    assert.equal(h.timers.size, 0);
    assert.equal(h.child.stdout.destroyed, true);
  });
}

test("no-carry review succeeds without a follow-up timer", async () => {
  const h = launchHarness();
  await h.start();
  await h.complete("a");
  assert.equal((await h.promise).launcher.turnId, "a");
  assert.equal(h.sent.filter((m) => m.method === "turn/start").length, 1);
  assert.equal(h.timers.size, 0);
});

test("process exit, stream close, and spawn/write errors cannot look like timeout", async () => {
  for (const failure of ["exit", "signal", "stdout", "spawn", "stdin", "protocol"]) {
    const h = launchHarness();
    await h.start();
    await h.tick(25);
    if (failure === "exit") h.child.emit("exit", 7, null);
    if (failure === "signal") h.child.emit("exit", null, "SIGTERM");
    if (failure === "stdout") h.child.stdout.end();
    if (failure === "spawn") h.child.emit("error", new Error("secret"));
    if (failure === "stdin") h.child.stdin.emit("error", new Error("secret"));
    if (failure === "protocol")
      await h.emit({ method: "error", params: { error: { message: "secret" } } });
    await assert.rejects(h.promise, (error) => {
      assert.match(error.message, /failure.*stage=independent.*stage_elapsed_ms=25/);
      if (failure === "exit") assert.match(error.message, /exit_code=7/);
      if (failure === "signal") assert.match(error.message, /signal=SIGTERM/);
      assert.doesNotMatch(error.message, /timeout|secret/);
      return true;
    });
    assert.equal(h.timers.size, 0);
    assert.deepEqual(h.killed, ["SIGKILL"]);
  }
});

for (const stage of ["startup", "independent", "carry"]) {
  test(`${stage} rejects overdue buffered responses before timer callback runs`, async () => {
    const h = launchHarness("carry");
    if (stage !== "startup") await h.start();
    if (stage === "carry") {
      await h.complete("a");
      await h.emit({ id: 3, result: { turn: { id: "b", status: "inProgress" } } });
    }
    h.advance(stage === "startup" ? 120_001 : 1_800_001);
    if (stage === "startup") await h.emit({ id: 0, result: {} });
    else await h.complete(stage === "independent" ? "a" : "b");
    await assert.rejects(h.promise, new RegExp(`timeout.*stage=${stage}`));
    assert.equal(h.timers.size, 0);
  });
}

test("child stderr cannot bypass sanitized lifecycle diagnostics", async () => {
  const h = launchHarness();
  h.child.emit("exit", 7, null);
  await assert.rejects(h.promise, /failure.*exit_code=7/);
  assert.equal(h.calls[0][2].stdio[2], "ignore");
});

test("spawn failure without stdio keeps sanitized diagnostic and cleanup", async () => {
  const h = launchHarness(undefined, true);
  await assert.rejects(h.promise, /launcher failure: stage=startup/);
  assert.deepEqual(h.killed, ["SIGKILL"]);
  assert.equal(h.timers.size, 0);
});

for (const carry of [undefined, "carry"]) {
  test(`clean exit drains a buffered ${carry ? "carry" : "independent"} completion`, async () => {
    const h = launchHarness(carry);
    await h.start();
    if (carry) {
      await h.complete("a");
      await h.emit({ id: 3, result: { turn: { id: "b", status: "inProgress" } } });
    }
    const id = carry ? "b" : "a";
    h.child.stdout.end(JSON.stringify(completedTurn(id)) + "\n");
    h.child.emit("exit", 0, null);
    assert.equal((await h.promise).launcher.turnId, id);
  });
}

test("clean exit without completed output remains bounded", async () => {
  const h = launchHarness();
  await h.start();
  h.child.emit("exit", 0, null);
  await h.tick(1_800_000);
  await assert.rejects(h.promise, /timeout.*stage=independent/);
  assert.equal(h.isUnreferenced(), true);
});

test("timeout releases the child handle even when termination fails", async () => {
  const h = launchHarness();
  h.child.kill = () => false;
  await h.tick(120_000);
  await assert.rejects(h.promise, /timeout.*stage=startup/);
  assert.equal(h.isUnreferenced(), true);
});

test("clean exit cannot start a carry turn or reset its deadline", async () => {
  const h = launchHarness("carry");
  await h.start();
  await h.tick(1_799_999);
  h.child.stdout.write(JSON.stringify(completedTurn("a")) + "\n");
  h.child.emit("exit", 0, null);
  await assert.rejects(h.promise, /process failure.*stage=independent/);
  assert.equal(h.sent.filter((m) => m.method === "turn/start").length, 1);
});

test("malformed UTF-8 retains a specific sanitized stream diagnostic", async () => {
  const h = launchHarness();
  h.child.stdout.write(Buffer.from([0xff]));
  await assert.rejects(h.promise, /UTF-8 stream failure.*stage=startup/);
});

test("known model-unavailable code remains actionable without arbitrary server text", async () => {
  const h = launchHarness();
  await h.start();
  await h.emit({
    method: "error",
    params: { error: { message: "model_not_in_accessible_catalog" } },
  });
  await assert.rejects(h.promise, /model_not_in_accessible_catalog failure.*stage=independent/);
});

for (const stage of ["startup", "independent", "carry"]) {
  for (const event of ["exit", "error", "stdin", "stdout"]) {
    test(`${stage} expiry takes precedence over late ${event} failure`, async () => {
      const h = launchHarness("carry");
      if (stage !== "startup") await h.start();
      if (stage === "carry") await h.complete("a");
      h.advance(stage === "startup" ? 120_001 : 1_800_001);
      if (event === "exit") h.child.emit("exit", 7, null);
      if (event === "error") h.child.emit("error", new Error("secret"));
      if (event === "stdin") h.child.stdin.emit("error", new Error("secret"));
      if (event === "stdout") h.child.stdout.end();
      await assert.rejects(h.promise, new RegExp(`timeout.*stage=${stage}`));
      assert.equal(h.timers.size, 0);
    });
  }
}

test("non-string model error cannot impersonate the allowlisted token", async () => {
  const h = launchHarness();
  await h.start();
  await h.emit({
    method: "error",
    params: { error: { message: ["model_not_in_accessible_catalog"] } },
  });
  await assert.rejects(h.promise, /protocol or stream failure/);
});

test("oversized completed turn remains diagnostic only", () => {
  for (const size of [2, 5]) {
    const observations = [];
    const receive = observe(
      "review",
      () => {},
      "carry",
      ["bug"],
      undefined,
      (turn, value) => observations.push(value)
    );
    receive({ id: 0, result: {} });
    receive({ id: 1, result: thread });
    receive({ id: 2, result: { turn: { id: "a", status: "inProgress" } } });
    const text = "x".repeat(size * 1024 * 1024);
    assert.throws(
      () =>
        receive({
          method: "turn/completed",
          params: {
            threadId: "t",
            turn: {
              id: "a",
              status: "completed",
              items: [{ type: "agentMessage", phase: "final_answer", text }],
            },
          },
        }),
      /budget/
    );
    assert.equal(observations.length, 1);
    assert.equal(observations[0].launcher.turnId, "a");
    if (size === 2) assert.equal(observations[0].text, text);
    else assert.equal(observations[0].oversized, true);
  }
});

test("initial carry can only append distinct findings to the exact independent answer", () => {
  const { parseReviewMessage } = require("../scripts/lib/review-profiles");
  const first = { findings: [{ id: "one", rule: "r", impact: "two words", severity: "high" }] };
  const delta = (rows) => JSON.stringify({ verdicts: [], additional_findings: rows });
  assert.deepEqual(parseReviewMessage(delta([]), first).findings, first.findings);
  assert.throws(() => parseReviewMessage(delta([])), /only verdicts/);
  for (const row of [
    { ...first.findings[0], impact: "words" },
    {
      ...first.findings[0],
      id: "two",
      severity: "low",
      evidence: [{ kind: "source", ref: "x:1" }],
    },
  ])
    assert.throws(() => parseReviewMessage(delta([row]), first), /Conflicting/);
  assert.throws(
    () => parseReviewMessage('{"verdicts":[],"additional_findings":[],"findings":[]}', first),
    /only verdicts/
  );
});

test("successor transport rejects impossible JSON-escaped native diffs", () => {
  const { checkSuccessorTransport } = require("../scripts/review-codex");
  const record = { allocation: [{ worker_id: "a" }], observations: [] };
  assert.throws(
    () => checkSuccessorTransport(Buffer.alloc(11 * 1024 * 1024, 1), record),
    /transport budget/
  );
});

test("duplicate JSON keys cannot hide independent findings or carry additions", () => {
  const { parseReviewMessage } = require("../scripts/lib/review-profiles");
  const independent = { findings: [] };
  for (const key of ["findings", "additional_findings"]) {
    const raw = JSON.stringify({ verdicts: [], [key]: [{ id: "signal" }] });
    assert.throws(
      () => parseReviewMessage(raw.slice(0, -1) + ',"' + key + '":[]}', independent),
      /Duplicate/
    );
  }
  assert.throws(
    () => parseReviewMessage(String.raw`{"verdicts":[],"findings":[{"id":"a","\u0069d":"b"}]}`),
    /Duplicate/
  );
  assert.doesNotThrow(() =>
    parseReviewMessage(
      JSON.stringify({ verdicts: [], findings: [{ issue: '":' }, { issue: ":\\" }] })
    )
  );
});
