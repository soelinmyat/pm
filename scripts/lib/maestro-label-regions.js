"use strict";

// The normalizer has validated the complete tree and the route's declared controls.
// The system status bar is a sibling of the app window in Maestro's iOS hierarchy.
function maestroAppLabels({ platform, hierarchy, controls, viewport }) {
  if (platform !== "maestro-ios") return null;
  const { width, height, scale } = viewport;
  const windows = hierarchy.children.filter(
    ({ attributes }) =>
      attributes.bounds === `[0,0][${width},${height}]` && attributes.accessibilityText
  );
  if (windows.length !== 1 || !controls.length) return null;
  const labels = new Map();
  const nodes = [];
  function visit(node) {
    const a = node.attributes;
    const label = (a.accessibilityText || a.text || a.title || "").trim();
    nodes.push({ label, id: a["resource-id"] });
    if (label && node.children.length === 0 && a.bounds) {
      const coordinates = a.bounds.match(/-?\d+/g)?.map(Number);
      if (coordinates?.length === 4) {
        const [x, y, r, b] = coordinates;
        const region = {
          x: x * scale,
          y: y * scale,
          width: (r - x) * scale,
          height: (b - y) * scale,
        };
        if (
          x >= 0 &&
          y >= 0 &&
          r <= width &&
          b <= height &&
          r > x &&
          b > y &&
          (r - x) * (b - y) <= (width * height) / 8 &&
          Object.values(region).every(Number.isInteger)
        )
          labels.set(label, labels.has(label) ? null : region);
      }
    }
    node.children.forEach(visit);
  }
  visit(windows[0]);
  if (
    !controls.every(({ by, value }) =>
      nodes.some((node) => (by === "id" ? node.id : node.label) === value)
    )
  )
    return null;
  return { labels, viewport, windowName: windows[0].attributes.accessibilityText };
}

function* maestroLabelRegions(a, b, left, right, finding) {
  if (
    !a ||
    !b ||
    !left ||
    !right ||
    left.subject_id !== right.subject_id ||
    left.viewport !== right.viewport ||
    a.windowName !== b.windowName ||
    !["width", "height", "scale"].every((key) => a.viewport[key] === b.viewport[key])
  )
    return;
  if (finding) {
    if (left.id !== right.id || finding.subject_id !== right.subject_id) return;
    const words = (finding.summary + " " + finding.remediation).toLocaleLowerCase();
    for (const [label, region] of b.labels) {
      const old = a.labels.get(label);
      if (
        region &&
        old &&
        label.length >= 3 &&
        words.split(/[^\p{L}\p{N}]+/u).includes(label.toLocaleLowerCase()) &&
        region.x < old.x + old.width &&
        old.x < region.x + region.width &&
        region.y < old.y + old.height &&
        old.y < region.y + region.height
      )
        yield { region, labelCapture: 1 };
    }
    return;
  }
  for (const [old, current, coverage, labelCapture] of [
    [a, b, right, 1],
    [b, a, left, 0],
  ]) {
    // A short shared prose word ("the", "now") cannot identify a state.
    // Match the exact visible phrase or a named acronym in the routed reason.
    const reason = coverage.reason || "";
    const identifiers = new Set(reason.match(/\b[A-Z][A-Z0-9]{2,}\b/g));
    for (const [label, region] of current.labels) {
      if (
        region &&
        !old.labels.has(label) &&
        label.split(/\s+/u).length >= 2 &&
        (reason.toLowerCase().includes(label.toLowerCase()) ||
          (label.match(/\b[A-Z][A-Z0-9]{2,}\b/g) || []).some((term) => identifiers.has(term)))
      )
        yield { region, labelCapture };
    }
  }
}

module.exports = { maestroAppLabels, maestroLabelRegions };
