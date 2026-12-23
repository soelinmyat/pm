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
    return receive({
      method: "turn/completed",
      params: {
        threadId: "t",
        turn: {
          id: turnId,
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
    });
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

test("launch gives both review turns one bounded 30-minute child budget", async () => {
  const { readFileSync } = require("node:fs");
  const { createRequire } = require("node:module");
  const { EventEmitter } = require("node:events");
  const { PassThrough, Readable } = require("node:stream");
  const { runInNewContext } = require("node:vm");
  const filename = require.resolve("../scripts/review-codex");
  const localRequire = createRequire(filename);
  const calls = [];
  const killed = [];
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = Readable.from([]);
  child.kill = (signal) => killed.push(signal);
  const module = { exports: {} };
  runInNewContext(readFileSync(filename, "utf8"), {
    module,
    require: (name) =>
      name === "node:child_process"
        ? {
            spawn: (...args) => {
              calls.push(args);
              return child;
            },
          }
        : localRequire(name),
    TextDecoder,
    Buffer,
    process,
  });
  await assert.rejects(
    module.exports.launch("independent", "carry", ["bug"]),
    /before review completed/
  );
  assert.equal(calls.length, 1);
  const [command, args, options] = calls[0];
  assert.equal(command, "codex");
  assert.deepEqual(Array.from(args), ["app-server", "--listen", "stdio://"]);
  assert.equal(options.timeout, 30 * 60 * 1000);
  assert.equal(options.killSignal, "SIGKILL");
  assert.deepEqual(Array.from(options.stdio), ["pipe", "pipe", "inherit"]);
  assert.deepEqual(killed, ["SIGKILL"]);
  assert.equal(child.stdin.writableEnded, true);
});
