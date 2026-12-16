#!/usr/bin/env node
"use strict";
const { spawn } = require("node:child_process");
const { createHash } = require("node:crypto");
const { createInterface } = require("node:readline");
const { readProjectInput } = require("./lib/project-file");
const { reviewPathContext } = require("./lib/review-paths");
const { MAX_JSON_BYTES } = require("./lib/review-limits");
const { astra, nativeProfile, matchesProfile, validLauncher } = require("./lib/review-profiles");

// One ephemeral thread per allocation. Never override its settings on turn/start.
function observe(prompt, send) {
  let next = 0,
    thread,
    turnId;
  send({
    id: 0,
    method: "initialize",
    params: { clientInfo: { name: "pm_review", version: "1" } },
  });
  return ({ id, method, result, params, error }) => {
    if (error || ["error", "model/rerouted", "thread/settings/updated"].includes(method))
      throw new Error(
        "Codex launcher failed or changed model settings: " +
          (error?.message || params?.error?.message || method)
      );
    if (id !== undefined) {
      if (method || id !== next++ || !result) throw new Error("Unexpected Codex response");
      if (id === 0) {
        send({ method: "initialized", params: {} });
        send({
          id: 1,
          method: "thread/start",
          params: {
            ephemeral: true,
            model: astra.model,
            modelProvider: "openai",
            sandbox: "read-only",
            approvalPolicy: "never",
            config: { model_reasoning_effort: astra.effort },
          },
        });
      } else if (id === 1) {
        thread = result;
        if (
          !thread.thread?.id ||
          thread.model !== astra.model ||
          thread.modelProvider !== "openai" ||
          thread.reasoningEffort !== astra.effort ||
          thread.sandbox?.type !== "readOnly" ||
          thread.sandbox.networkAccess !== false ||
          thread.approvalPolicy !== "never"
        )
          throw new Error("Unexpected Codex launcher settings");
        send({
          id: 2,
          method: "turn/start",
          params: { threadId: thread.thread.id, input: [{ type: "text", text: prompt }] },
        });
      } else if (id === 2 && result.turn?.status === "inProgress" && result.turn.id)
        turnId = result.turn.id;
      else throw new Error("Missing Codex turn");
      return;
    }
    if (method !== "turn/completed") return;
    const { threadId, turn } = params;
    if (
      !turnId ||
      threadId !== thread.thread.id ||
      turn.id !== turnId ||
      turn.error ||
      turn.status !== "completed"
    )
      throw new Error("Expected matching completed Codex turn");
    const messages = turn.items.filter(
      (x) => x.type === "agentMessage" && x.phase === "final_answer"
    );
    if (messages.length !== 1) throw new Error("Expected one final review message");
    const output = JSON.parse(messages[0].text);
    if (
      !Array.isArray(output?.verdicts) ||
      !Array.isArray(output.findings) ||
      Object.keys(output).length !== 2
    )
      throw new Error("Return only verdicts and findings");
    const { modelProvider, model, reasoningEffort } = thread;
    const launcher = {
      threadId,
      turnId,
      modelProvider,
      model,
      reasoningEffort,
      status: turn.status,
    };
    if (!validLauncher(launcher)) throw new Error("Invalid launcher observation");
    return { ...output, launcher };
  };
}

async function launch(prompt) {
  const child = spawn("codex", ["app-server", "--listen", "stdio://"], {
    stdio: ["pipe", "pipe", "inherit"],
    timeout: 600000,
  });
  child.on("error", (error) => child.stdout.destroy(error));
  child.stdin.on("error", (error) => child.stdout.destroy(error));
  const lines = createInterface({ input: child.stdout });
  let bytes = 0;
  child.stdout.on("data", (chunk) => {
    bytes += chunk.length;
    if (bytes > 16 * MAX_JSON_BYTES) child.stdout.destroy(new Error("Review stream too large"));
  });
  try {
    const receive = observe(prompt, (message) => child.stdin.write(JSON.stringify(message) + "\n"));
    for await (const line of lines) {
      const result = receive(JSON.parse(line));
      if (result) return result;
    }
    throw new Error("Codex closed before review completed");
  } finally {
    lines.close();
    child.stdin.end();
    child.kill();
  }
}

async function main([targetPath, workerId]) {
  const { bytes } = readProjectInput(process.cwd(), targetPath, MAX_JSON_BYTES);
  const target = JSON.parse(bytes);
  reviewPathContext(targetPath, target.review_round, target.run_id);
  const worker = target.allocation.find((w) => w.worker_id === workerId);
  if (worker?.profile !== nativeProfile || !matchesProfile(worker.profile, worker.runtime))
    throw new Error("Expected a frozen Astra 6.3 reviewer");
  let prompt = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    prompt += chunk;
    if (Buffer.byteLength(prompt) > MAX_JSON_BYTES) throw new Error("Review prompt too large");
  }
  if (!prompt.trim()) throw new Error("Supply the reviewer brief on stdin");
  const output = await launch(
    prompt +
      "\nRead only. Review " +
      JSON.stringify(target.source) +
      " for " +
      worker.lenses.join(", ") +
      ". Return ONLY a JSON object with verdicts and findings arrays. No envelope, runtime, or Markdown."
  );
  const { worker_id, profile, runtime, lenses } = worker;
  console.log(
    JSON.stringify({
      schema_version: 1,
      run_id: target.run_id,
      review_round: target.review_round,
      target: { path: targetPath, sha256: createHash("sha256").update(bytes).digest("hex") },
      source: target.source,
      worker_id,
      profile,
      runtime,
      lenses,
      ...output,
      checked_at: new Date().toISOString(),
    })
  );
}
module.exports = { observe, launch };
if (require.main === module)
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
