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
  const allLabels = new Set();
  const nodes = [];
  function visit(node) {
    const a = node.attributes;
    const label = (a.accessibilityText || a.text || a.title || "").trim();
    for (const text of [a.accessibilityText, a.title, a.text]) {
      if (text?.trim()) allLabels.add(text.trim());
    }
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
  return { allLabels, labels, viewport, windowName: windows[0].attributes.accessibilityText };
}

// Spaces delimit entire tokens, including punctuation-separated native text.
function phrase(text) {
  if (typeof text !== "string") return null;
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu);
  return words ? " " + words.join(" ") + " " : null;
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
    // Only one label in the original problem description may identify the target.
    if (typeof finding.summary !== "string") return;
    const summary = finding.summary;
    const named = new Set();
    // Use explicit names rather than picking a word that happens to occur in prose.
    for (const match of summary.matchAll(/["“]([^"”\n]+)["”]|(?:^|\s)'([^'\n]+)'/gu))
      named.add(match[1] || match[2]);
    const namedAfter =
      /\b(?:reads?|says?|label(?:ed|led)|changing to|changes to)\s+([^.!?;:\n]+)[.!?;:\n]?/giu;
    for (const match of summary.matchAll(namedAfter)) named.add(match[1].trim());
    const matches = Array.from(b.labels).filter(
      ([label, region]) => region && a.labels.get(label) && named.has(label)
    );
    if (matches.length !== 1) return;
    const [label, region] = matches[0];
    const old = a.labels.get(label);
    if (
      old.x >= region.x + region.width ||
      region.x >= old.x + old.width ||
      old.y >= region.y + region.height ||
      region.y >= old.y + old.height
    )
      return;
    // Compare the matching parts in label-local coordinates. Repositioning a badge
    // or inserting a banner above it is insufficient evidence of a fix.
    const size = {
      width: Math.min(old.width, region.width),
      height: Math.min(old.height, region.height),
    };
    yield {
      regions: [
        { ...old, ...size },
        { ...region, ...size },
      ],
      labelCapture: 1,
    };
    return;
  }
  for (const [old, current, coverage, labelCapture] of [
    [a, b, right, 1],
    [b, a, left, 0],
  ]) {
    const statements = [coverage.reason, current.caption]
      .filter(Boolean)
      .map(phrase)
      .filter(Boolean);
    for (const [label, region] of current.labels) {
      if (
        region &&
        !old.allLabels.has(label) &&
        label.split(/\s+/u).length >= 2 &&
        statements.some((statement) => statement.includes(phrase(label) || "\0"))
      )
        yield { regions: [region, region], labelCapture };
    }
  }
}

module.exports = { maestroAppLabels, maestroLabelRegions };
