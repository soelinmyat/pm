"use strict";

const { ASTRA_EFFORTS } = require("./workflow-runtime/model-profile");
const dev = require("../../skills/dev/references/model-profiles.json");
const nativeProfile = "codex-astra-63";
const astra = {
  provider: "codex",
  model: "gpt-6.3-astra",
  effort: "medium",
  externalEffects: false,
};
const registry = { ...dev, profiles: { ...dev.profiles, [nativeProfile]: astra } };

function matchesProfile(name, runtime) {
  if (typeof name !== "string" || !Object.hasOwn(registry.profiles, name) || !runtime) return false;
  const base = registry.profiles[name];
  return (
    !!base &&
    base.provider === runtime?.provider &&
    base.model === runtime.model &&
    runtime.external_effects === false &&
    (name === nativeProfile || base.provider === "inline"
      ? runtime.effort === base.effort
      : ASTRA_EFFORTS.has(runtime.effort))
  );
}

// Local launcher observation. A selected model or an in-progress turn is insufficient.
function matchesLauncherSettings(value) {
  return (
    value?.modelProvider === "openai" &&
    value.model === astra.model &&
    value.reasoningEffort === astra.effort
  );
}
function validLauncher(value) {
  return (
    matchesLauncherSettings(value) &&
    value.status === "completed" &&
    [value.threadId, value.turnId].every(
      (id) => typeof id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(id)
    ) &&
    Object.keys(value).length === 6
  );
}

function parseReviewMessage(text) {
  if (typeof text !== "string") throw new Error("Expected review message");
  const output = JSON.parse(text);
  if (
    !Array.isArray(output?.verdicts) ||
    !Array.isArray(output.findings) ||
    Object.keys(output).length !== 2
  )
    throw new Error("Return only verdicts and findings");
  return output;
}
module.exports = {
  matchesLauncherSettings,
  parseReviewMessage,
  registry,
  nativeProfile,
  astra,
  matchesProfile,
  validLauncher,
};
