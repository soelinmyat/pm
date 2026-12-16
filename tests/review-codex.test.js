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
  function run({ start = {}, end = {}, message, threadId = "t" } = {}) {
    const send = () => {};
    const receive = observe("review", send);
    receive({ id: 0, result: {} });
    receive({ id: 1, result: { ...thread, ...start } });
    receive({ id: 2, result: { turn: { id: "a", status: "inProgress" } } });
    if (message) receive(message);
    return receive({ method: "turn/completed", params: { threadId, turn: { ...turn, ...end } } });
  }
  assert.equal(run().launcher.turnId, "a");
  for (const change of [
    { start: { model: "gpt-6-astra" } },
    { start: { thread: { id: "t", modelProvider: "other" } } },
    { start: { thread: { id: "t", model: "gpt-6-astra" } } },
    { start: { thread: { id: "t", reasoningEffort: "high" } } },
    { start: { reasoningEffort: null } },
    { start: { sandbox: { type: "workspaceWrite" } } },
    { start: { modelProvider: "other" } },
    { threadId: "x" },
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
  const first = JSON.stringify({
    verdicts: [{ lens: "bug", outcome: "findings", summary: "One defect" }],
    findings: [finding],
  });
  assert.throws(() => validateIndependentReview(first, ["bug"], []), /retain/);
  assert.throws(
    () => validateIndependentReview(first, ["bug"], [{ ...finding, severity: "low" }]),
    /retain/
  );
  assert.doesNotThrow(() => validateIndependentReview(first, ["bug"], [{ ...finding }]));
});
