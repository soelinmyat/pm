"use strict";

const { ASTRA_EFFORTS, meetsAstraFloor } = require("./workflow-runtime/model-profile");
const dev = require("../../skills/dev/references/model-profiles.json");
const nativeProfile = "codex-astra-63";
const astra = {
  provider: "codex",
  model: "gpt-6.3-astra",
  effort: "medium",
  externalEffects: false,
};
const registry = { ...dev, profiles: { ...dev.profiles, [nativeProfile]: astra } };

function isNativeProfile(name) {
  return name === nativeProfile || name === "codex-astra-floor";
}

function matchesProfile(name, runtime) {
  if (typeof name !== "string" || !Object.hasOwn(registry.profiles, name) || !runtime) return false;
  const base = registry.profiles[name];
  return (
    !!base &&
    base.provider === runtime?.provider &&
    (base.modelFloor !== undefined
      ? meetsAstraFloor(runtime.model, base.modelFloor)
      : base.model === runtime.model) &&
    runtime.external_effects === false &&
    (name === nativeProfile || base.provider === "inline"
      ? runtime.effort === base.effort
      : ASTRA_EFFORTS.has(runtime.effort))
  );
}

// Local launcher observation. A selected model or an in-progress turn is insufficient.
function matchesLauncherSettings(value, runtime = astra) {
  return (
    runtime?.provider === "codex" &&
    meetsAstraFloor(runtime.model, "gpt-6-astra") &&
    ASTRA_EFFORTS.has(runtime.effort) &&
    value?.modelProvider === "openai" &&
    value.model === runtime.model &&
    value.reasoningEffort === runtime.effort
  );
}
function validLauncher(value, runtime = astra) {
  return (
    matchesLauncherSettings(value, runtime) &&
    value.status === "completed" &&
    [value.threadId, value.turnId].every(
      (id) => typeof id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(id)
    ) &&
    Object.keys(value).length === 6
  );
}

// In valid JSON each object member contributes exactly one unquoted colon.
// Compare with the surviving keys so even escaped aliases cannot hide data.
function parseObservation(text) {
  let members = 0;
  const value = JSON.parse(text, (_, item) => {
    if (item && typeof item === "object" && !Array.isArray(item))
      members += Object.keys(item).length;
    return item;
  });
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    if (quoted && text[i] === "\\") i++;
    else if (text[i] === '"') quoted = !quoted;
    else if (!quoted && text[i] === ":") members--;
  }
  if (members !== 0) throw new Error("Duplicate JSON member in review observation");
  return value;
}

function parseReviewMessage(text, independent) {
  if (typeof text !== "string") throw new Error("Expected review message");
  const output = parseObservation(text);
  // Only an initial carry may supply additions. Legacy full answers still
  // undergo the exact retention check and are never repaired here.
  if (independent && Object.hasOwn(output ?? {}, "additional_findings")) {
    const { verdicts, additional_findings: additions } = output;
    if (!Array.isArray(verdicts) || !Array.isArray(additions) || Object.keys(output).length !== 2)
      throw new Error("Expected only verdicts and additional_findings");
    const { findingId } = require("./review-contract");
    const location = (row) => findingId({ ...row, evidence: [] });
    const ids = new Set(independent.findings.map((row) => row.id));
    const occupied = new Set(independent.findings.map(location));
    for (const row of additions) {
      if (!row?.id || ids.has(row.id) || occupied.has(location(row)))
        throw new Error("Conflicting carry finding");
      ids.add(row.id);
    }
    return { verdicts, findings: independent.findings.concat(additions) };
  }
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
  parseObservation,
  registry,
  nativeProfile,
  isNativeProfile,
  astra,
  matchesProfile,
  validLauncher,
};
