"use strict";

const ASTRA_MODEL = "gpt-6-astra";
const ASTRA_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max", "ultra"]);

// This is an explicit OpenAI Astra family contract, not a capability guess from a name.
// Availability and the exact selected identity still have to be observed at launch.
function astraVersion(model) {
  if (typeof model !== "string" || model.length > 80) return null;
  const match = /^gpt-([1-9][0-9]*)(?:\.(0|[1-9][0-9]*))?-astra$/.exec(model);
  if (!match || match[0] !== model) return null;
  const version = [Number(match[1]), Number(match[2] || 0)];
  return version.every(Number.isSafeInteger) ? version : null;
}

function meetsAstraFloor(model, floor) {
  const actual = astraVersion(model),
    minimum = astraVersion(floor);
  return !!(
    actual &&
    minimum &&
    minimum[0] >= 6 &&
    (actual[0] > minimum[0] || (actual[0] === minimum[0] && actual[1] >= minimum[1]))
  );
}

function assertAstraProfileIntegrity(input) {
  const { profileName, provider, model, effort } = input || {};
  const base =
    profileName && Object.hasOwn(input?.data?.profiles || {}, profileName)
      ? input.data.profiles[profileName]
      : null;
  const baseIsAstra = !!astraVersion(base?.model) || base?.modelFloor !== undefined;
  const effectiveIsAstra = !!astraVersion(model);
  const profileWasExplicit = input?.profileWasExplicit !== false && Boolean(profileName);

  // Earlier readers allowed non-6 overrides under generic profiles. Keep that
  // provenance readable without admitting it through new selection entrypoints.
  if (!baseIsAstra && (!effectiveIsAstra || (input.legacyRead === true && model !== ASTRA_MODEL)))
    return;
  if (
    effectiveIsAstra &&
    (!baseIsAstra || base.provider !== provider || provider !== "codex" || !profileWasExplicit)
  ) {
    throw new Error(
      `${ASTRA_MODEL} requires an explicitly selected named base profile that selects the OpenAI Codex Astra family`
    );
  }
  if (
    baseIsAstra &&
    (provider !== "codex" ||
      base.provider !== provider ||
      !profileWasExplicit ||
      (base.modelFloor !== undefined
        ? !meetsAstraFloor(base.model, base.modelFloor) || !meetsAstraFloor(model, base.modelFloor)
        : model !== base.model))
  ) {
    throw new Error(
      `${ASTRA_MODEL} base profiles cannot override model identity or provider outside their explicit floor`
    );
  }
  if (!ASTRA_EFFORTS.has(effort)) {
    throw new Error(`${ASTRA_MODEL} effort must be one of ${[...ASTRA_EFFORTS].join(", ")}`);
  }
}

function assertRuntimeMatchesAstraProfile({ data, execution, runtime, legacyRead = false }) {
  const base = data?.profiles?.[execution?.profile];
  const legacySelection =
    !base?.modelFloor &&
    !astraVersion(base?.model) &&
    execution?.model !== ASTRA_MODEL &&
    !!astraVersion(execution?.model);
  assertAstraProfileIntegrity({
    data,
    provider: runtime?.provider,
    profileName: execution?.profile,
    model: runtime?.model,
    effort: runtime?.reasoning,
    profileWasExplicit: true,
    legacyRead: legacyRead || legacySelection,
  });
  // New floor sessions freeze the chosen model AND effort. Old exact-profile
  // history retains its original validation rules; never rewrite provenance.
  if (
    (base?.modelFloor !== undefined || (legacySelection && !legacyRead)) &&
    (runtime?.provider !== execution.runtime ||
      runtime?.model !== execution.model ||
      runtime?.reasoning !== execution.reasoning)
  ) {
    throw new Error(
      "Astra runtime cannot override the exact selected session model, provider or effort"
    );
  }
}

function resolveModelProfile(input) {
  if (!input?.data || typeof input.data !== "object") {
    throw new TypeError("model profile data is required");
  }
  const selected = input.profileName ?? input.data.defaults?.[input.provider];
  if (!selected) throw new Error(`unknown runtime: ${String(input.provider)}`);
  const base = Object.hasOwn(input.data.profiles || {}, selected)
    ? input.data.profiles[selected]
    : null;
  if (!base || base.provider !== input.provider) {
    throw new Error(`unknown ${input.provider} model profile: ${selected}`);
  }
  const overrides = input.overrides || {};
  if (
    (overrides.name !== undefined && overrides.name !== selected) ||
    (overrides.provider !== undefined && overrides.provider !== base.provider) ||
    (overrides.modelFloor !== undefined && overrides.modelFloor !== base.modelFloor)
  )
    throw new Error("model profile overrides cannot change provider or configured floor");
  const resolved = { name: selected, ...structuredClone(base), ...overrides };
  assertAstraProfileIntegrity({
    data: input.data,
    legacyRead: input.legacyRead === true,
    provider: input.provider,
    profileName: selected,
    model: resolved.model,
    effort: resolved.effort,
    profileWasExplicit: input.profileName !== undefined && input.profileName !== null,
  });
  return resolved;
}

module.exports = {
  ASTRA_EFFORTS,
  ASTRA_MODEL,
  astraVersion,
  meetsAstraFloor,
  assertAstraProfileIntegrity,
  assertRuntimeMatchesAstraProfile,
  resolveModelProfile,
};
