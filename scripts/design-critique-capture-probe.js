#!/usr/bin/env node
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const { inspectPngVisualBytes } = require("./lib/media-inspect");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { pendingRequestsReady } = require("./lib/capture-loading-readiness");
const { validateCaptureActions } = require("./design-critique-capture");
const { dateGridButtons } = require("./lib/design-critique-date-grid");

const MAX_CDP_MESSAGE_CHARS = 96 * 1024 * 1024;
const BROWSER_CDP_COMMAND_TIMEOUT_MS = 10_000;
const MAX_CAPTURE_BYTES = 64 * 1024 * 1024;
const MAX_RESULT_BYTES = 2 * 1024 * 1024;
const MAX_LANDMARKS = 100;
const MAX_CONTROLS = 1000;
const MAX_DOM_ISSUES = 200;
const MAX_NETWORK_REQUESTS = 2000;
const MIN_EFFECTIVE_OPACITY = 0.01;
const NETWORK_POLICY_OBSERVATION_MS = 500;
const INTERNAL_SCHEMES = new Set(["about:", "data:"]);
const NETWORK_CHILD_TARGET_TYPES = new Set([
  "iframe",
  "page",
  "service_worker",
  "shared_worker",
  "worker",
]);
const WORKER_TARGET_TYPES = new Set(["service_worker", "shared_worker", "worker"]);
const NETWORK_TARGET_FILTER = [
  ...[...NETWORK_CHILD_TARGET_TYPES].sort().map((type) => ({ type, exclude: false })),
  { exclude: true },
];
const ALLOWED_NETWORK_PROTOCOLS = new Set(["http:", "https:", "ws:", "wss:"]);
const BROWSER_INTERNAL_TARGET_PROTOCOLS = new Set([
  "chrome-extension:",
  "chrome-search:",
  "chrome-untrusted:",
  "chrome:",
  "devtools:",
]);
const COVERING_MASK_REPEATS = new Set(["repeat", "repeat repeat"]);
const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function digest(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function redactedUrlIdentity(rawUrl) {
  const parsed = new URL(rawUrl);
  if (parsed.username || parsed.password) throw new Error("page URL cannot contain credentials");
  const internal = INTERNAL_SCHEMES.has(parsed.protocol);
  return {
    origin: internal ? parsed.protocol : parsed.origin,
    pathname: internal ? "" : parsed.pathname,
    has_query: parsed.search.length > 0,
    has_fragment: parsed.hash.length > 0,
    full_url_sha256: digest(Buffer.from(parsed.href)),
  };
}

function appendBoundedEvidence(collection, value, limit, label) {
  if (collection.length >= limit) throw new Error(`${label} exceed the ${limit}-item budget`);
  collection.push(value);
}

function writeExclusiveFile(outputPath, encoded, label) {
  if (typeof encoded !== "string" || encoded.length > Math.ceil((MAX_CAPTURE_BYTES * 4) / 3) + 4)
    throw new Error(`${label} exceeds the ${MAX_CAPTURE_BYTES}-byte capture budget`);
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length > MAX_CAPTURE_BYTES)
    throw new Error(`${label} exceeds the ${MAX_CAPTURE_BYTES}-byte capture budget`);
  let descriptor;
  try {
    descriptor = fs.openSync(
      outputPath,
      fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        fs.constants.O_EXCL |
        (fs.constants.O_NOFOLLOW || 0),
      0o600
    );
    fs.writeFileSync(descriptor, bytes);
    fs.fsyncSync(descriptor);
    const stat = fs.fstatSync(descriptor, { bigint: true });
    return {
      dev: String(stat.dev),
      ino: String(stat.ino),
      size: String(stat.size),
      mtime_ns: String(stat.mtimeNs),
      ctime_ns: String(stat.ctimeNs),
      sha256: digest(bytes),
    };
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

function requestJson(url, method = "GET", timeoutMs = 2_000) {
  return new Promise((resolve, reject) => {
    const request = http
      .request(url, { method }, (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          body += chunk;
          if (body.length > 1024 * 1024)
            request.destroy(new Error("CDP HTTP response exceeds limit"));
        });
        response.on("end", () => {
          try {
            resolve(JSON.parse(body));
          } catch (error) {
            reject(error);
          }
        });
      })
      .on("error", reject);
    request.setTimeout?.(timeoutMs, () => request.destroy(new Error("CDP HTTP request timed out")));
    request.end();
  });
}

async function connect(url, commandTimeoutMs = 0) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error("CDP WebSocket connection timed out")),
      5_000
    );
    socket.addEventListener(
      "open",
      () => {
        clearTimeout(timeout);
        resolve();
      },
      { once: true }
    );
    socket.addEventListener(
      "error",
      () => {
        clearTimeout(timeout);
        reject(new Error("CDP WebSocket connection failed"));
      },
      { once: true }
    );
  });
  let nextId = 1;
  const pending = new Map();
  const listeners = new Map();
  socket.addEventListener("close", () => {
    for (const waiter of pending.values())
      waiter.reject(new Error(`CDP command ${waiter.method}: WebSocket closed`));
  });
  socket.addEventListener("message", (event) => {
    const raw = String(event.data);
    if (raw.length > MAX_CDP_MESSAGE_CHARS) {
      for (const waiter of pending.values()) waiter.reject(new Error("CDP response exceeds limit"));
      socket.close();
      return;
    }
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (message.id && pending.has(message.id)) {
      const waiter = pending.get(message.id);
      if (message.error) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result || {});
      return;
    }
    for (const listener of listeners.get(message.method) || [])
      listener(message.params || {}, message.sessionId || null);
  });
  return {
    send(method, params = {}, sessionId = null) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const settle = (complete) => (value) => {
          clearTimeout(timeout);
          pending.delete(id);
          complete(value);
        };
        const fail = settle(reject);
        const timeout = commandTimeoutMs
          ? setTimeout(() => fail(new Error(`CDP command ${method} timed out`)), commandTimeoutMs)
          : null;
        pending.set(id, { method, resolve: settle(resolve), reject: fail });
        try {
          socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
        } catch (error) {
          fail(error);
        }
      });
    },
    on(method, listener) {
      if (!listeners.has(method)) listeners.set(method, []);
      listeners.get(method).push(listener);
    },
    close() {
      socket.close();
    },
  };
}

function originForPolicy(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return "invalid:";
  }
  if (INTERNAL_SCHEMES.has(parsed.protocol)) return parsed.protocol;
  if (parsed.protocol === "blob:") {
    try {
      return new URL(rawUrl.slice("blob:".length)).origin;
    } catch {
      return "blob:";
    }
  }
  return parsed.origin === "null" ? parsed.protocol : parsed.origin;
}

function sanitizeRequest(request, sequence) {
  const method = String(request.method || "GET");
  const resourceType = String(request.resourceType || "Other");
  const origin = originForPolicy(request.url);
  if (!method || method.length > 20) throw new Error("network method exceeds 20 characters");
  if (!resourceType || resourceType.length > 40)
    throw new Error("network resource type exceeds 40 characters");
  if (!origin || origin.length > 4096) throw new Error("network origin exceeds 4096 characters");
  return {
    sequence,
    method,
    resource_type: resourceType,
    origin,
    url_sha256: digest(Buffer.from(String(request.url || ""))),
  };
}

function requestAllowed(rawUrl, allowedOrigins) {
  const origin = originForPolicy(rawUrl);
  return INTERNAL_SCHEMES.has(origin) || allowedOrigins.has(origin);
}

function requiresNetworkCompletion(rawUrl) {
  return ALLOWED_NETWORK_PROTOCOLS.has(new URL(rawUrl).protocol);
}

function browserInternalTarget(rawUrl) {
  try {
    return BROWSER_INTERNAL_TARGET_PROTOCOLS.has(new URL(rawUrl).protocol);
  } catch {
    return false;
  }
}

function normalizeAllowedOrigins(rawOrigins) {
  if (!Array.isArray(rawOrigins) || rawOrigins.length > 100)
    throw new Error("network allowed origins must be an array of at most 100 origins");
  const normalized = new Set();
  for (const raw of rawOrigins) {
    if (typeof raw !== "string" || raw.length < 1 || raw.length > 4096)
      throw new Error("network allowed origin is invalid");
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      throw new Error("network allowed origin must be an absolute origin");
    }
    if (!ALLOWED_NETWORK_PROTOCOLS.has(parsed.protocol))
      throw new Error("network allowed origin has an unsupported scheme");
    if (
      parsed.username ||
      parsed.password ||
      parsed.hostname.includes("*") ||
      parsed.pathname !== "/" ||
      parsed.search ||
      parsed.hash ||
      parsed.origin !== raw
    )
      throw new Error("network allowed origin must be canonical and wildcard-free");
    if (normalized.has(raw)) throw new Error("network allowed origins must be unique");
    normalized.add(raw);
  }
  return normalized;
}

function webSocketPolicyOrigins(allowedOrigins) {
  return new Set(allowedOrigins);
}

function webSocketBlockPatterns(allowedOrigins) {
  const allowPatterns = [...webSocketPolicyOrigins(allowedOrigins)]
    .filter((origin) => origin.startsWith("ws://") || origin.startsWith("wss://"))
    .sort()
    .map((origin) => ({ urlPattern: `${origin}/*`, block: false }));
  return [
    ...allowPatterns,
    { urlPattern: "ws://*:*/*", block: true },
    { urlPattern: "wss://*:*/*", block: true },
  ];
}

function childTargetBlockPatterns(allowedOrigins) {
  const allowPatterns = [...allowedOrigins]
    .filter((origin) => /^(?:http|https|ws|wss):\/\//.test(origin))
    .sort()
    .map((origin) => ({ urlPattern: `${origin}/*`, block: false }));
  return [
    ...allowPatterns,
    { urlPattern: "http://*:*/*", block: true },
    { urlPattern: "https://*:*/*", block: true },
    { urlPattern: "ws://*:*/*", block: true },
    { urlPattern: "wss://*:*/*", block: true },
  ];
}

function targetNetworkConditions(allowedOrigins) {
  const conditions = (urlPattern, offline) => ({
    urlPattern,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
    offline,
  });
  const allowConditions = [...allowedOrigins]
    .filter((origin) => /^(?:http|https|ws|wss):\/\//.test(origin))
    .sort()
    .map((origin) => conditions(`${origin}/*`, false));
  return [
    ...allowConditions,
    conditions("http://*:*/*", true),
    conditions("https://*:*/*", true),
    conditions("ws://*:*/*", true),
    conditions("wss://*:*/*", true),
  ];
}

async function installTargetNetworkIsolation(client, allowedOrigins, sessionId) {
  const blockMode = await installWebSocketPolicy(client, allowedOrigins, sessionId, true);
  try {
    await client.send(
      "Network.emulateNetworkConditionsByRule",
      { matchedNetworkConditions: targetNetworkConditions(allowedOrigins) },
      sessionId
    );
  } catch (error) {
    throw new Error(`browser cannot install target pre-connect isolation: ${error.message}`);
  }
  return blockMode;
}

async function installWebSocketPolicy(
  client,
  allowedOrigins,
  sessionId = null,
  includeHttp = false
) {
  try {
    await client.send(
      "Network.setBlockedURLs",
      {
        urlPatterns: includeHttp
          ? childTargetBlockPatterns(allowedOrigins)
          : webSocketBlockPatterns(allowedOrigins),
      },
      sessionId
    );
    return "ordered-patterns";
  } catch (patternError) {
    // Older Chromium releases only expose the deprecated wildcard form. It
    // cannot express allow-before-deny, so block every socket and fail a
    // capture if the page attempts even an otherwise-allowed WebSocket.
    try {
      await client.send(
        "Network.setBlockedURLs",
        {
          urls: includeHttp
            ? ["http://*", "https://*", "ws://*", "wss://*"]
            : ["ws://*", "wss://*"],
        },
        sessionId
      );
      return "block-all-fallback";
    } catch (fallbackError) {
      throw new Error(
        `browser cannot install the pre-connect WebSocket policy: ${
          fallbackError.message || patternError.message
        }`
      );
    }
  }
}

function valueOf(property) {
  if (property?.value && typeof property.value === "object") return property.value.value;
  return property?.value;
}

function snapshotNodeModel(snapshot) {
  const strings = snapshot.strings || [];
  if (snapshot.documents?.length !== 1)
    throw new Error("trusted capture does not support iframe documents");
  const document = snapshot.documents?.[0];
  if (!document?.nodes || !document?.layout) throw new Error("DOM snapshot omitted its document");
  const nodes = document.nodes;
  const count = nodes.nodeName?.length || 0;
  if (count < 1 || count > 50_000) throw new Error("DOM snapshot node count is outside bounds");
  const layoutByNode = new Map();
  for (let index = 0; index < document.layout.nodeIndex.length; index += 1) {
    const nodeIndex = document.layout.nodeIndex[index];
    layoutByNode.set(nodeIndex, {
      bounds: document.layout.bounds[index],
      clientRect: document.layout.clientRects?.[index],
      scrollRect: document.layout.scrollRects?.[index],
      styles: (document.layout.styles[index] || []).map((value) => strings[value] || ""),
    });
  }
  const model = [];
  for (let index = 0; index < count; index += 1) {
    const attributes = {};
    const rawAttributes = nodes.attributes?.[index] || [];
    for (let offset = 0; offset + 1 < rawAttributes.length; offset += 2)
      attributes[strings[rawAttributes[offset]] || ""] = strings[rawAttributes[offset + 1]] || "";
    model.push({
      index,
      backendNodeId: nodes.backendNodeId?.[index],
      parentIndex: nodes.parentIndex?.[index] ?? -1,
      nodeType: nodes.nodeType?.[index],
      nodeName: (strings[nodes.nodeName[index]] || "").toLowerCase(),
      attributes,
      layout: layoutByNode.get(index) || null,
    });
  }
  return model;
}

function nodeLocator(node) {
  let locator;
  if (node.attributes.id) locator = `${node.nodeName}#${node.attributes.id}`;
  else if (node.attributes["data-testid"])
    locator = `[data-testid="${node.attributes["data-testid"]}"]`;
  const classes = (node.attributes.class || "").split(/\s+/).filter(Boolean).slice(0, 3).join(".");
  locator ||= `${node.nodeName || "node"}${classes ? `.${classes}` : ""}[backend=${node.backendNodeId}]`;
  if (locator.length > 500) throw new Error("accessibility locator exceeds 500 characters");
  return locator;
}

function tabIndexForNode(node, properties) {
  if (Object.prototype.hasOwnProperty.call(node.attributes, "tabindex")) {
    const value = Number(node.attributes.tabindex);
    return Number.isInteger(value) && value >= -1 && value <= 32767 ? value : -1;
  }
  return properties.get("focusable") === true ? 0 : -1;
}

const COMPOSITE_OWNER_ROLES = Object.freeze({
  button: new Set(["grid"]),
  menuitem: new Set(["menu", "menubar"]),
  menuitemcheckbox: new Set(["menu", "menubar"]),
  menuitemradio: new Set(["menu", "menubar"]),
  option: new Set(["combobox", "listbox"]),
  radio: new Set(["radiogroup"]),
  tab: new Set(["tablist"]),
});
const COMPOSITE_ARROW_KEYS = Object.freeze({
  grid: Object.freeze(["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp"]),
  combobox: Object.freeze(["ArrowDown", "ArrowUp"]),
  listbox: Object.freeze(["ArrowDown", "ArrowUp"]),
  menu: Object.freeze(["ArrowDown", "ArrowUp", "ArrowRight", "ArrowLeft"]),
  menubar: Object.freeze(["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp"]),
  radiogroup: Object.freeze(["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp"]),
  tablist: Object.freeze(["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp"]),
});

function hasDomAncestor(node, model, predicate) {
  const visited = new Set();
  let parentIndex = node.parentIndex;
  while (Number.isInteger(parentIndex) && parentIndex >= 0 && !visited.has(parentIndex)) {
    visited.add(parentIndex);
    const parent = model[parentIndex];
    if (!parent) return false;
    if (predicate(parent)) return true;
    parentIndex = parent.parentIndex;
  }
  return false;
}

function controlledListboxOwners(axTree) {
  const owners = new Map();
  for (const node of axTree.nodes || []) {
    if (node.ignored === true || String(valueOf(node.role) || "").toLowerCase() !== "combobox")
      continue;
    const controls = (node.properties || []).find((property) => property.name === "controls");
    for (const target of controls?.value?.relatedNodes || []) {
      const id = target.backendDOMNodeId;
      if (!Number.isInteger(id)) continue;
      // An ambiguous relationship cannot supply a keyboard owner. A listbox
      // may still prove its own native keyboard navigation independently.
      if (!owners.has(id)) owners.set(id, node);
      else if (owners.get(id)?.nodeId !== node.nodeId) owners.set(id, null);
    }
  }
  return owners;
}

function compositeOwnerForNode(axNode, role, byAxId, listboxOwners) {
  const ownerRoles = COMPOSITE_OWNER_ROLES[role];
  if (!ownerRoles) return null;
  const visited = new Set();
  let gridCell = false;
  let gridRow = false;
  let parentId = axNode.parentId;
  while (parentId && !visited.has(parentId)) {
    visited.add(parentId);
    const parent = byAxId.get(parentId);
    if (!parent) return null;
    const parentRole = String(valueOf(parent.role) || "").toLowerCase();
    if (role === "button") {
      if (parentRole === "gridcell") {
        if (gridCell || gridRow) return null;
        gridCell = true;
      } else if (parentRole === "row") {
        if (!gridCell || gridRow) return null;
        gridRow = true;
      }
    }
    if (ownerRoles.has(parentRole)) {
      if (role === "button" && (!gridCell || !gridRow)) return null;
      // Editable comboboxes retain DOM focus on the input while their options
      // live in a separate popup. AX controls identifies that owner; actual
      // Tab and arrow events below must still prove every reachable option.
      if (role === "option" && parentRole === "listbox")
        return listboxOwners.get(parent.backendDOMNodeId) || parent;
      return parent;
    }
    parentId = parent.parentId;
  }
  return null;
}

function axProperties(axNode) {
  return new Map((axNode.properties || []).map((item) => [item.name, valueOf(item)]));
}

function disabledControl(node, properties) {
  return (
    properties.get("disabled") === true ||
    Object.prototype.hasOwnProperty.call(node.attributes, "disabled") ||
    node.attributes["aria-disabled"] === "true"
  );
}

function documentTabStopIndex(node, properties) {
  if (Object.prototype.hasOwnProperty.call(node.attributes, "tabindex")) {
    return tabIndexForNode(node, properties);
  }
  const nativeTabStop =
    ["button", "input", "select", "summary", "textarea"].includes(node.nodeName) ||
    (["a", "area"].includes(node.nodeName) &&
      Object.prototype.hasOwnProperty.call(node.attributes, "href")) ||
    node.attributes.contenteditable === "" ||
    node.attributes.contenteditable === "true";
  return nativeTabStop && properties.get("focusable") === true ? 0 : -1;
}

function documentKeyboardEntryProbes(axTree, byBackendId, model) {
  const entries = [];
  for (const axNode of axTree.nodes || []) {
    if (axNode.ignored === true) continue;
    const node = byBackendId.get(axNode.backendDOMNodeId);
    if (!node) continue;
    const role = String(valueOf(axNode.role) || "").toLowerCase();
    if (role === "option" && hasDomAncestor(node, model, (parent) => parent.nodeName === "select"))
      continue;
    const properties = axProperties(axNode);
    const tabIndex = documentTabStopIndex(node, properties);
    if (properties.get("focusable") === true && tabIndex >= 0 && !disabledControl(node, properties))
      entries.push({ backendNodeId: node.backendNodeId, documentIndex: node.index, tabIndex });
  }
  entries.sort((left, right) => {
    const leftOrder = left.tabIndex > 0 ? 0 : 1;
    const rightOrder = right.tabIndex > 0 ? 0 : 1;
    return (
      leftOrder - rightOrder ||
      left.tabIndex - right.tabIndex ||
      left.documentIndex - right.documentIndex
    );
  });
  const probes = new Map();
  for (const [index, entry] of entries.entries()) {
    if (index > 0) {
      probes.set(entry.backendNodeId, {
        from_backend_node_id: entries[index - 1].backendNodeId,
        modifiers: 0,
      });
    } else if (entries.length > 1) {
      probes.set(entry.backendNodeId, {
        from_backend_node_id: entries[1].backendNodeId,
        modifiers: 8,
      });
    }
  }
  return probes;
}

function selectionState(role, properties) {
  if (role !== "radio" && role !== "tab") return null;
  const value = properties.get(role === "radio" ? "checked" : "selected");
  if (value === true || value === "true") return true;
  if (value === false || value === "false") return false;
  return null;
}

function isElementNode(node) {
  // Snapshot pseudo-elements have element type but are not live DOM children,
  // and a doctype shares its root element's name.
  if (!node?.nodeName || /^(#|::)/.test(node.nodeName)) return false;
  return node.nodeType === undefined || node.nodeType === 1;
}

// Element-only child positions from the document root identify a remounted
// node in the same place; shadow and detached subtrees have no such path.
function frozenElementPath(model, byIndex) {
  const positions = new Map();
  const counts = new Map();
  for (const node of model) {
    if (!isElementNode(node)) continue;
    const position = counts.get(node.parentIndex) || 0;
    positions.set(node.index, position);
    counts.set(node.parentIndex, position + 1);
  }
  return (node) => {
    const path = [];
    let current = node;
    while (isElementNode(current) && path.length < 512) {
      path.push([current.nodeName, positions.get(current.index)]);
      current = byIndex.get(current.parentIndex);
    }
    return current?.nodeName === "#document" && path.length > 0 ? path.reverse() : null;
  };
}

function axIdentity(axNode) {
  if (!axNode) return null;
  const role = String(valueOf(axNode.role) || "").toLowerCase();
  return JSON.stringify([role, String(valueOf(axNode.name) || "")]);
}

// Resolve a frozen node's element path and accessible identity on demand, so
// only a remounted widget pays for it. Sample comparison skips this function.
function frozenCompositeNodes(axTree, model) {
  let lookup;
  return (backendNodeId) => {
    if (!lookup) {
      const byIndex = new Map(model.map((node) => [node.index, node]));
      const byBackendId = new Map(
        model
          .filter((node) => Number.isInteger(node.backendNodeId))
          .map((node) => [node.backendNodeId, node])
      );
      const axByBackendId = new Map(
        (axTree.nodes || [])
          .filter((node) => Number.isInteger(node.backendDOMNodeId))
          .map((node) => [node.backendDOMNodeId, node])
      );
      const elementPath = frozenElementPath(model, byIndex);
      lookup = (id) => {
        const node = byBackendId.get(id);
        const path = node ? (node.nodeName === "#document" ? [] : elementPath(node)) : null;
        return path ? { path, identity: axIdentity(axByBackendId.get(id)) } : null;
      };
    }
    return lookup(backendNodeId);
  };
}

function calendarScope(owner, byAxId) {
  const seen = new Set();
  let parent = byAxId.get(owner.parentId);
  while (parent && !seen.has(parent.nodeId)) {
    seen.add(parent.nodeId);
    const role = String(valueOf(parent.role) || "").toLowerCase();
    if (
      ["dialog", "alertdialog", "main", "region", "complementary", "rootwebarea"].includes(role) &&
      (["main", "rootwebarea"].includes(role) || String(valueOf(parent.name) || "").trim())
    )
      return parent;
    parent = byAxId.get(parent.parentId);
  }
  return null;
}

function compositeKeyboardCandidates(
  axTree,
  model,
  ownedPopupScopes = new Set(),
  computedStyles = []
) {
  const dates = dateGridButtons(model);
  const byBackendId = new Map(
    model
      .filter((node) => Number.isInteger(node.backendNodeId))
      .map((node) => [node.backendNodeId, node])
  );
  const entryProbes = documentKeyboardEntryProbes(axTree, byBackendId, model);
  const byAxId = new Map(
    (axTree.nodes || [])
      .filter((node) => typeof node.nodeId === "string" && node.nodeId)
      .map((node) => [node.nodeId, node])
  );
  const groups = new Map();
  const listboxOwners = controlledListboxOwners(axTree);
  for (const axNode of axTree.nodes || []) {
    const role = String(valueOf(axNode.role) || "").toLowerCase();
    const calendar = dates.get(axNode.backendDOMNodeId);
    if (role === "button" && !calendar) continue;
    const owner = compositeOwnerForNode(axNode, role, byAxId, listboxOwners);
    if (!owner) continue;
    if (role === "button" && owner.backendDOMNodeId !== calendar.grid.backendNodeId) continue;
    const node = byBackendId.get(axNode.backendDOMNodeId);
    if (
      !node ||
      (role === "option" && hasDomAncestor(node, model, (parent) => parent.nodeName === "select"))
    )
      continue;
    if (!groups.has(owner.nodeId)) {
      groups.set(owner.nodeId, {
        owner_backend_node_id: owner.backendDOMNodeId,
        owner_role: String(valueOf(owner.role) || "").toLowerCase(),
        member_backend_node_ids: [],
        selected_backend_node_ids: [],
        entry_backend_node_ids: [],
        entry_probes: {},
      });
    }
    const group = groups.get(owner.nodeId);
    const properties = axProperties(axNode);
    if (["menu", "listbox", "grid"].includes(group.owner_role) && disabledControl(node, properties))
      continue;
    group.member_backend_node_ids.push(node.backendNodeId);
    if (group.owner_role === "grid") {
      group.calendar_days ??= {};
      group.calendar_days[node.backendNodeId] = calendar.day;
      group.calendar_scope_backend_node_id = calendarScope(owner, byAxId)?.backendDOMNodeId ?? null;
      group.calendar_computed_styles = computedStyles;
      group.calendar_rtl =
        calendar.grid.layout?.styles?.[computedStyles.indexOf("direction")] === "rtl";
    }
    if (selectionState(role, properties) === true)
      group.selected_backend_node_ids.push(node.backendNodeId);
    if (
      properties.get("focusable") === true &&
      documentTabStopIndex(node, properties) >= 0 &&
      !disabledControl(node, properties)
    )
      group.entry_backend_node_ids.push(node.backendNodeId);
  }
  for (const [ownerId, group] of groups) {
    const owner = byAxId.get(ownerId);
    const node = byBackendId.get(owner.backendDOMNodeId);
    if (!node) continue;
    const properties = axProperties(owner);
    if (
      properties.get("focusable") === true &&
      documentTabStopIndex(node, properties) >= 0 &&
      !disabledControl(node, properties)
    )
      group.entry_backend_node_ids.push(node.backendNodeId);
  }
  // A modal popup's background trigger is omitted from the open AX tree.
  // Retain its unique DOM ownership, then prove native exit/re-entry below.
  for (const group of groups.values()) {
    if (!["menu", "listbox"].includes(group.owner_role)) continue;
    const owner = (axTree.nodes || []).find(
      (item) => item.backendDOMNodeId === group.owner_backend_node_id
    );
    const ownerNode = byBackendId.get(group.owner_backend_node_id);
    const name = String(valueOf(owner?.name) || "");
    const labelledBy = ownerNode?.attributes["aria-labelledby"];
    const popupId = ownerNode?.attributes.id;
    if (
      (group.owner_role === "menu" && !name.trim()) ||
      !popupId ||
      model.filter((item) => item.attributes.id === popupId).length !== 1
    )
      continue;
    if (
      labelledBy &&
      labelledBy
        .trim()
        .split(/\s+/)
        .some((id) => model.filter((item) => item.attributes.id === id).length !== 1)
    )
      continue;
    if (group.owner_role === "menu" && (!labelledBy || /\s/.test(labelledBy))) continue;
    const triggers = model.filter((item) =>
      group.owner_role === "menu"
        ? item.attributes.id === labelledBy
        : item.attributes["aria-controls"] === popupId
    );
    const trigger = triggers.length === 1 ? triggers[0] : null;
    if (
      !trigger ||
      trigger.nodeName !== "button" ||
      (group.owner_role === "menu"
        ? trigger.attributes["aria-haspopup"] !== "menu"
        : trigger.attributes["aria-haspopup"] !== undefined &&
          trigger.attributes["aria-haspopup"] !== "listbox") ||
      (group.owner_role === "listbox" && trigger.attributes.role !== "combobox") ||
      trigger.attributes["aria-controls"] !== popupId ||
      trigger.attributes["aria-expanded"] !== "true"
    )
      continue;
    group.popup_trigger_backend_node_id = trigger.backendNodeId;
    group.popup_requires_owned_reentry = ownedPopupScopes.has(group.owner_backend_node_id);
    group.popup_id = popupId;
    group.popup_labelledby = labelledBy || null;
    group.popup_name = name;
    group.popup_trigger_locator = nodeLocator(trigger);
    if (group.popup_requires_owned_reentry && group.entry_backend_node_ids.length === 0)
      group.entry_backend_node_ids.push(group.owner_backend_node_id);
  }
  const popupAncestor = (node) => {
    while (node) {
      if (
        node.nodeName === "dialog" ||
        ["dialog", "alertdialog", "menu", "listbox"].includes(node.attributes.role)
      )
        return node.index;
      node = model[node.parentIndex];
    }
    return null;
  };
  const candidates = [];
  for (const group of groups.values()) {
    group.member_backend_node_ids = [...new Set(group.member_backend_node_ids)];
    if (group.calendar_days) {
      const days = Object.values(group.calendar_days);
      group.calendar_min_day = Math.min(...days);
      group.calendar_max_day = Math.max(...days);
    }
    group.entry_backend_node_ids = [...new Set(group.entry_backend_node_ids)];
    for (const backendNodeId of group.entry_backend_node_ids) {
      const probe = entryProbes.get(backendNodeId);
      if (probe) {
        const entryNode = byBackendId.get(backendNodeId);
        const popup = popupAncestor(entryNode);
        const predecessorPopup = popupAncestor(byBackendId.get(probe.from_backend_node_id));
        // A search input can precede an inner listbox in the same dialog.
        // Prefer returning through that input before forward Tab dismisses it.
        // This orders the probe only; native exit, return and arrows still run.
        const samePopup =
          popup !== null &&
          predecessorPopup !== null &&
          (popup === predecessorPopup ||
            hasDomAncestor(entryNode, model, (ancestor) => ancestor.index === predecessorPopup));
        group.entry_probes[backendNodeId] = {
          ...probe,
          preferred_exit_modifiers: samePopup ? (probe.modifiers === 8 ? 0 : 8) : 0,
        };
      }
    }
    if (
      group.member_backend_node_ids.length > 0 &&
      group.entry_backend_node_ids.length > 0 &&
      COMPOSITE_ARROW_KEYS[group.owner_role]
    )
      appendBoundedEvidence(candidates, group, MAX_CONTROLS, "composite keyboard candidates");
  }
  // Reverse DOM pre-order visits descendants before their ancestors and later
  // independent groups before earlier ones. Unrelated layout wrappers must not
  // give an earlier controller priority over the controls its selection changes.
  const ownerIndex = (candidate) => byBackendId.get(candidate.owner_backend_node_id)?.index ?? -1;
  // A body portal can be shallower than the background tabs that dismiss it.
  // Native named-dialog ancestry establishes popup order without granting reach.
  const axByBackendId = new Map(
    [...byAxId.values()]
      .filter((node) => node.ignored !== true && Number.isInteger(node.backendDOMNodeId))
      .map((node) => [node.backendDOMNodeId, node])
  );
  const dialogDepths = new Map();
  const ownerDialogDepth = (candidate) => {
    const owner = axByBackendId.get(candidate.owner_backend_node_id);
    let node = owner;
    const trail = [];
    const seen = new Set();
    while (node && !dialogDepths.has(node.nodeId) && !seen.has(node.nodeId)) {
      seen.add(node.nodeId);
      trail.push(node);
      node = byAxId.get(node.parentId);
    }
    let depth = node ? dialogDepths.get(node.nodeId) || 0 : 0;
    for (const ancestor of trail.reverse()) {
      const role = String(valueOf(ancestor.role) || "").toLowerCase();
      if (
        ancestor.ignored !== true &&
        ["dialog", "alertdialog"].includes(role) &&
        String(valueOf(ancestor.name) || "").trim()
      )
        depth += 1;
      dialogDepths.set(ancestor.nodeId, depth);
    }
    return dialogDepths.get(owner?.nodeId) || 0;
  };
  return candidates.sort(
    (left, right) =>
      ownerDialogDepth(right) - ownerDialogDepth(left) || ownerIndex(right) - ownerIndex(left)
  );
}

function extendOwnedPopupFocus(axTree, byBackendId, axById, focusedAncestors, controlRoles) {
  const popupRoles = new Set(["dialog", "alertdialog", "listbox", "menu", "tree", "grid"]);
  const axByBackendId = new Map(
    (axTree.nodes || [])
      .filter((node) => node.ignored !== true && Number.isInteger(node.backendDOMNodeId))
      .map((node) => [node.backendDOMNodeId, node])
  );
  const owners = new Map();
  for (const owner of axTree.nodes || []) {
    const properties = axProperties(owner);
    if (
      owner.ignored === true ||
      !byBackendId.has(owner.backendDOMNodeId) ||
      !controlRoles.has(String(valueOf(owner.role) || "").toLowerCase()) ||
      properties.get("expanded") !== true
    )
      continue;
    const controls = (owner.properties || []).find((item) => item.name === "controls");
    for (const target of controls?.value?.relatedNodes || []) {
      const popup = axByBackendId.get(target.backendDOMNodeId);
      const role = String(valueOf(popup?.role) || "").toLowerCase();
      if (
        !popupRoles.has(role) ||
        properties.get("hasPopup") !== role ||
        axProperties(popup).get("modal") === true ||
        !byBackendId.has(target.backendDOMNodeId)
      )
        continue;
      if (!owners.has(target.backendDOMNodeId)) owners.set(target.backendDOMNodeId, owner);
      else if (owners.get(target.backendDOMNodeId)?.nodeId !== owner.nodeId)
        owners.set(target.backendDOMNodeId, null);
    }
  }

  const physicalModals = new Map();
  const physicalModal = (owner) => {
    const path = [],
      seen = new Set();
    let current = owner,
      result = null;
    while (current && !seen.has(current.nodeId)) {
      seen.add(current.nodeId);
      if (physicalModals.has(current.nodeId)) {
        result = physicalModals.get(current.nodeId);
        break;
      }
      if (
        ["dialog", "alertdialog"].includes(String(valueOf(current.role) || "").toLowerCase()) &&
        axProperties(current).get("modal") === true
      ) {
        result = current.backendDOMNodeId;
        break;
      }
      path.push(current.nodeId);
      current = axById.get(current.parentId);
    }
    for (const id of path) physicalModals.set(id, result);
    return result;
  };
  // Physical ancestry and controls ownership form one graph. Include both
  // edges so unowned wrappers and modal boundaries cannot hide a cycle.
  const nearestPopup = new Map();
  const popupParent = (node) => {
    const path = [],
      seen = new Set();
    let current = axById.get(node.parentId),
      result = null;
    while (current && !seen.has(current.nodeId)) {
      seen.add(current.nodeId);
      if (nearestPopup.has(current.nodeId)) {
        result = nearestPopup.get(current.nodeId);
        break;
      }
      if (owners.get(current.backendDOMNodeId)) {
        result = current;
        break;
      }
      path.push(current.nodeId);
      current = axById.get(current.parentId);
    }
    for (const id of path) nearestPopup.set(id, result);
    return result;
  };
  const graph = new Map();
  for (const [id, owner] of owners) {
    graph.set(
      id,
      owner
        ? [
            ...new Set(
              [
                popupParent(owner)?.backendDOMNodeId,
                popupParent(axByBackendId.get(id))?.backendDOMNodeId,
              ].filter((parent) => owners.get(parent))
            ),
          ]
        : []
    );
  }
  const checked = new Set(),
    cyclic = new Set(),
    visiting = new Set();
  for (const id of owners.keys()) {
    if (checked.has(id)) continue;
    const stack = [{ id, next: 0, unsafe: false }];
    visiting.add(id);
    while (stack.length) {
      const frame = stack[stack.length - 1],
        parents = graph.get(frame.id);
      if (frame.next < parents.length) {
        const parent = parents[frame.next++];
        if (visiting.has(parent) || cyclic.has(parent)) frame.unsafe = true;
        else if (!checked.has(parent)) {
          visiting.add(parent);
          stack.push({ id: parent, next: 0, unsafe: false });
        }
      } else {
        stack.pop();
        visiting.delete(frame.id);
        checked.add(frame.id);
        if (frame.unsafe) {
          cyclic.add(frame.id);
          if (stack.length) stack[stack.length - 1].unsafe = true;
        }
      }
    }
  }

  const focusedModal = [...focusedAncestors]
    .map((id) => axById.get(id))
    .find((node) => physicalModal(node) === node?.backendDOMNodeId);
  const queue = [...focusedAncestors].filter(
    (id) => !focusedModal || physicalModal(axById.get(id)) === focusedModal.backendDOMNodeId
  );
  for (let index = 0; index < queue.length; index += 1) {
    const popup = axById.get(queue[index]);
    const owner = cyclic.has(popup?.backendDOMNodeId) ? null : owners.get(popup?.backendDOMNodeId);
    if (focusedModal && physicalModal(owner) !== focusedModal.backendDOMNodeId) continue;
    for (
      let current = owner;
      current && !focusedAncestors.has(current.nodeId);
      current = axById.get(current.parentId)
    ) {
      focusedAncestors.add(current.nodeId);
      queue.push(current.nodeId);
      if (physicalModal(current) === current.backendDOMNodeId) break;
    }
  }
  // Other expanded popups owned by the same modal are foreground too, even
  // when focus is in a sibling popup. Retain their modal membership for DOM QA.
  const popupModals = new Map();
  for (const id of owners.keys()) {
    const path = [];
    let current = id,
      result = null;
    while (owners.get(current) && !cyclic.has(current) && !popupModals.has(current)) {
      path.push(current);
      const owner = owners.get(current);
      result = physicalModal(owner);
      if (result !== null) break;
      current = popupParent(owner)?.backendDOMNodeId;
    }
    if (popupModals.has(current)) result = popupModals.get(current);
    for (const item of path) popupModals.set(item, result);
  }
  return popupModals;
}

function accessibilityEvidence(axTree, model, compositeBackendNodeIds = new Set()) {
  const byBackendId = new Map(
    model
      .filter((node) => Number.isInteger(node.backendNodeId))
      .map((node) => [node.backendNodeId, node])
  );
  const landmarks = [];
  const dialogs = [];
  const popups = [];
  const popupMemberBackendNodeIds = [];
  const popupOwnerBackendNodeIds = [];
  const activeModalBackendIds = [];
  const axById = new Map((axTree.nodes || []).map((node) => [node.nodeId, node]));
  const focusedAncestors = new Set();
  const focusedBackendNodeIds = new Set();
  for (const focused of axTree.nodes || []) {
    if (focused.ignored === true || axProperties(focused).get("focused") !== true) continue;
    if (Number.isInteger(focused.backendDOMNodeId))
      focusedBackendNodeIds.add(focused.backendDOMNodeId);
    const visited = new Set();
    for (
      let current = focused;
      current && !visited.has(current.nodeId);
      current = axById.get(current.parentId)
    ) {
      visited.add(current.nodeId);
      focusedAncestors.add(current.nodeId);
    }
  }
  const controls = [];
  const controlBackendNodeIds = [];
  const landmarkRoles = new Set([
    "banner",
    "navigation",
    "main",
    "complementary",
    "contentinfo",
    "form",
    "region",
    "search",
  ]);
  const controlRoles = new Set([
    "button",
    "link",
    "checkbox",
    "radio",
    "switch",
    "tab",
    "menuitem",
    "menuitemcheckbox",
    "menuitemradio",
    "option",
    "slider",
    "spinbutton",
    "textbox",
    "combobox",
    "searchbox",
  ]);
  const evidenceRoles = new Set([
    ...landmarkRoles,
    ...controlRoles,
    "menu",
    "listbox",
    "dialog",
    "alertdialog",
  ]);
  const popupModalOwners = extendOwnedPopupFocus(
    axTree,
    byBackendId,
    axById,
    focusedAncestors,
    controlRoles
  );
  for (const axNode of axTree.nodes || []) {
    if (axNode.ignored === true || !Number.isInteger(axNode.backendDOMNodeId)) continue;
    const role = String(valueOf(axNode.role) || "").toLowerCase();
    if (!evidenceRoles.has(role)) continue;
    const node = byBackendId.get(axNode.backendDOMNodeId);
    if (!node) continue;
    const name = String(valueOf(axNode.name) || "")
      .replace(/\s+/g, " ")
      .trim();
    if (name.length > 1000) throw new Error("accessible name exceeds 1000 characters");
    const locator = nodeLocator(node);
    if (["menu", "listbox"].includes(role)) {
      const memberRoles =
        role === "menu" ? ["menuitem", "menuitemcheckbox", "menuitemradio"] : ["option"];
      const members = (axTree.nodes || [])
        .filter((member) => {
          if (member.ignored === true || !memberRoles.includes(valueOf(member.role))) return false;
          if (axProperties(member).get("disabled") === true) return false;
          const trail = new Set();
          for (
            let current = member;
            current && !trail.has(current.nodeId);
            current = axById.get(current.parentId)
          ) {
            if (current.nodeId === axNode.nodeId) return true;
            trail.add(current.nodeId);
          }
          return false;
        })
        .map((member) => byBackendId.get(member.backendDOMNodeId))
        .filter(Boolean);
      const hiddenMain = model.some(
        (item) =>
          (item.nodeName === "main" || item.attributes.role === "main") &&
          item.layout &&
          (item.attributes["aria-hidden"] === "true" ||
            hasDomAncestor(
              item,
              model,
              (ancestor) => ancestor.attributes["aria-hidden"] === "true"
            ))
      );
      // Ordinary document listboxes retain the existing composite contract.
      // The added popup context concerns only a focused hidden-background listbox.
      if (role === "listbox" && (!hiddenMain || !focusedAncestors.has(axNode.nodeId))) continue;
      appendBoundedEvidence(
        popups,
        {
          role,
          name,
          locator,
          contains_focus: focusedAncestors.has(axNode.nodeId),
          background_main_hidden: hiddenMain,
          keyboard_navigation_verified: false,
          member_locators: members.map(nodeLocator),
        },
        MAX_LANDMARKS,
        "accessibility popups"
      );
      popupMemberBackendNodeIds.push(members.map((item) => item.backendNodeId));
      popupOwnerBackendNodeIds.push(axNode.backendDOMNodeId);
    }
    if (["dialog", "alertdialog"].includes(role)) {
      if (name && axProperties(axNode).get("modal") === true && focusedAncestors.has(axNode.nodeId))
        activeModalBackendIds.push(axNode.backendDOMNodeId);
      appendBoundedEvidence(
        dialogs,
        {
          role,
          name,
          locator,
          modal: axProperties(axNode).get("modal") === true,
          contains_focus: focusedAncestors.has(axNode.nodeId),
        },
        MAX_LANDMARKS,
        "accessibility dialogs"
      );
    }
    if (landmarkRoles.has(role)) {
      appendBoundedEvidence(
        landmarks,
        { role, name, locator },
        MAX_LANDMARKS,
        "accessibility landmarks"
      );
    }
    if (controlRoles.has(role)) {
      const properties = axProperties(axNode);
      const tabIndex = documentTabStopIndex(node, properties);
      const compositeDescendant =
        compositeBackendNodeIds.has(node.backendNodeId) ||
        (role === "option" &&
          hasDomAncestor(node, model, (parent) => parent.nodeName === "select"));
      const focusContext =
        compositeDescendant && (tabIndex < 0 || node.nodeName === "option")
          ? "composite"
          : "document";
      appendBoundedEvidence(
        controls,
        {
          role,
          name,
          locator,
          disabled: disabledControl(node, properties),
          tab_index: tabIndex,
          focus_context: focusContext,
          document_index: node.index,
        },
        MAX_CONTROLS,
        "accessibility controls"
      );
      controlBackendNodeIds.push(node.backendNodeId);
    }
  }
  return {
    observations: { landmarks, controls, dialogs, ...(popups.length ? { popups } : {}) },
    popupMemberBackendNodeIds,
    popupOwnerBackendNodeIds,
    controlBackendNodeIds,
    focusedBackendNodeIds,
    activeModalBackendNodeId: activeModalBackendIds.length === 1 ? activeModalBackendIds[0] : null,
    activeModalPopupBackendNodeIds: new Set(
      [...popupModalOwners.entries()]
        .filter(
          ([, modal]) => activeModalBackendIds.length === 1 && modal === activeModalBackendIds[0]
        )
        .map(([id]) => id)
    ),
  };
}

function accessibilityObservations(axTree, model, compositeBackendNodeIds = new Set()) {
  return accessibilityEvidence(axTree, model, compositeBackendNodeIds).observations;
}

function cssLengthPixels(value, reference) {
  const match = String(value || "")
    .trim()
    .match(/^(-?(?:\d+(?:\.\d+)?|\.\d+))(px|%)?$/i);
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount)) return null;
  if (match[2] === "%") return (amount / 100) * reference;
  if (!match[2] && amount !== 0) return null;
  return amount;
}

function expandedBoxValues(values) {
  if (values.length === 1) return [values[0], values[0], values[0], values[0]];
  if (values.length === 2) return [values[0], values[1], values[0], values[1]];
  if (values.length === 3) return [values[0], values[1], values[2], values[1]];
  return values.length === 4 ? values : null;
}

function insetClipRectangle(value, bounds) {
  const match = String(value || "")
    .trim()
    .match(/^inset\((.*)\)$/i);
  if (!match || !Array.isArray(bounds)) return null;
  const insetValues = match[1]
    .split(/\s+round\s+/i, 1)[0]
    .trim()
    .split(/\s+/);
  const expanded = expandedBoxValues(insetValues);
  if (!expanded) return null;
  const [top, right, bottom, left] = expanded.map((item, index) =>
    cssLengthPixels(item, index % 2 === 0 ? bounds[3] : bounds[2])
  );
  if ([top, right, bottom, left].some((item) => item === null)) return null;
  return {
    left: bounds[0] + left,
    top: bounds[1] + top,
    right: bounds[0] + bounds[2] - right,
    bottom: bounds[1] + bounds[3] - bottom,
  };
}

function zeroRadiusClip(value, bounds) {
  const match = String(value || "")
    .trim()
    .match(/^(circle|ellipse)\((.*?)\)$/i);
  if (!match || !Array.isArray(bounds)) return false;
  const radii = match[2]
    .split(/\s+at\s+/i, 1)[0]
    .trim()
    .split(/\s+/);
  const expected = match[1].toLowerCase() === "circle" ? 1 : 2;
  if (radii.length < expected) return false;
  const resolved = radii
    .slice(0, expected)
    .map((item, index) => cssLengthPixels(item, index === 0 ? bounds[2] : bounds[3]));
  return resolved.every((item) => item !== null) && resolved.some((item) => item <= 0);
}

function filterOpacity(value) {
  let opacity = 1;
  for (const match of String(value || "").matchAll(
    /opacity\(\s*(-?(?:\d+(?:\.\d+)?|\.\d+))(%)?\s*\)/gi
  )) {
    const amount = Number(match[1]);
    if (!Number.isFinite(amount)) continue;
    opacity *= match[2] ? amount / 100 : amount;
  }
  return Math.max(0, Math.min(1, opacity));
}

function topLevelParts(value, delimiter) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] === "(") depth += 1;
    else if (value[index] === ")") depth = Math.max(0, depth - 1);
    else if (value[index] === delimiter && depth === 0) {
      parts.push(value.slice(start, index).trim());
      start = index + 1;
    }
  }
  parts.push(value.slice(start).trim());
  return parts;
}

function numericAlpha(value) {
  const match = String(value || "").match(/^(-?(?:\d+(?:\.\d+)?|\.\d+))(%)?$/);
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount)) return null;
  return Math.max(0, Math.min(1, match[2] ? amount / 100 : amount));
}

function colorFunctionAlpha(name, body) {
  if (
    !new Set(["rgb", "rgba", "hsl", "hsla", "hwb", "lab", "lch", "oklab", "oklch", "color"]).has(
      name
    )
  )
    return null;
  const slashParts = topLevelParts(body, "/");
  if (slashParts.length === 2) return numericAlpha(slashParts[1]);
  if (slashParts.length > 2) return null;
  const commaParts = topLevelParts(body, ",");
  if (["rgba", "hsla"].includes(name))
    return commaParts.length === 4 ? numericAlpha(commaParts[3]) : null;
  return 1;
}

function maskColorStop(value) {
  const normalized = value.trim().toLowerCase();
  const transparent = normalized.match(/^transparent(?=\s|$)/);
  if (transparent)
    return { alpha: 0, positioned: normalized.slice(transparent[0].length).trim().length > 0 };

  const hex = normalized.match(/^#([0-9a-f]{3,8})(?=\s|$)/);
  if (hex) {
    let alpha;
    if ([3, 6].includes(hex[1].length)) alpha = 1;
    else if (hex[1].length === 4) alpha = Number.parseInt(hex[1][3], 16) / 15;
    else if (hex[1].length === 8) alpha = Number.parseInt(hex[1].slice(6), 16) / 255;
    else return null;
    return { alpha, positioned: normalized.slice(hex[0].length).trim().length > 0 };
  }

  const functionStart = normalized.match(/^([a-z][a-z0-9-]*)\(/);
  if (functionStart) {
    let depth = 0;
    let end = -1;
    for (let index = functionStart[1].length; index < normalized.length; index += 1) {
      if (normalized[index] === "(") depth += 1;
      else if (normalized[index] === ")") {
        depth -= 1;
        if (depth === 0) {
          end = index;
          break;
        }
      }
    }
    if (end === -1) return null;
    const alpha = colorFunctionAlpha(
      functionStart[1],
      normalized.slice(functionStart[1].length + 1, end)
    );
    return alpha === null
      ? null
      : { alpha, positioned: normalized.slice(end + 1).trim().length > 0 };
  }

  const identifier = normalized.match(/^([a-z][a-z0-9-]*)(?=\s|$)/);
  if (!identifier) return null;
  if (new Set(["at", "circle", "ellipse", "from", "in", "to"]).has(identifier[1])) return null;
  return { alpha: 1, positioned: normalized.slice(identifier[0].length).trim().length > 0 };
}

function colorHint(value) {
  return /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:%|px|deg|grad|rad|turn)$/.test(value.trim());
}

function gradientPreludeSupported(kind, value) {
  const normalized = value.trim();
  const number = "-?(?:\\d+(?:\\.\\d+)?|\\.\\d+)";
  const angle = `${number}(?:deg|grad|rad|turn)`;
  const direction = "(?:top|bottom|left|right)";
  return (
    kind === "linear" &&
    new RegExp(`^(?:to\\s+${direction}(?:\\s+${direction})?|${angle})$`).test(normalized)
  );
}

function gradientMaskPaintState(value) {
  const gradient = value.match(/^(?:repeating-)?(linear)-gradient\((.*)\)$/);
  if (!gradient) return "unknown";
  const parts = topLevelParts(gradient[2], ",");
  const stops = [];
  let positioned = false;
  for (const [index, part] of parts.entries()) {
    const stop = maskColorStop(part);
    if (stop !== null) {
      stops.push(stop);
      continue;
    }
    if (colorHint(part)) {
      positioned = true;
      continue;
    }
    if (index === 0 && parts.length > 2 && gradientPreludeSupported(gradient[1], part)) continue;
    return "unknown";
  }
  if (stops.length < 2) return "unknown";
  if (stops.every((stop) => stop.alpha === 0)) return "transparent";
  if (positioned || stops.some((stop) => stop.positioned)) return "unknown";
  return stops.some((stop) => stop.alpha === 1) ? "visible" : "unknown";
}

function maskSourceModeIsProvablyAlpha(image, mode) {
  if (mode === "alpha") return true;
  if (!["match-source", "auto"].includes(mode)) return false;
  return /^(?:repeating-)?linear-gradient\(/.test(image);
}

function coordinatedMaskValue(value, index) {
  const normalized = String(value || "")
    .trim()
    .toLowerCase();
  if (!normalized) return null;
  const values = topLevelParts(normalized, ",");
  if (values.length === 0 || values.some((item) => !item)) return null;
  return values[index % values.length];
}

function maskGeometryIsProvablyCovering(geometry) {
  const size = coordinatedMaskValue(geometry.size, 0);
  const position = coordinatedMaskValue(geometry.position, 0);
  const repeat = coordinatedMaskValue(geometry.repeat, 0);
  const origin = coordinatedMaskValue(geometry.origin, 0);
  const clip = coordinatedMaskValue(geometry.clip, 0);
  const composite = coordinatedMaskValue(geometry.composite, 0);
  return (
    size === "auto" &&
    position === "0% 0%" &&
    COVERING_MASK_REPEATS.has(repeat) &&
    origin === "border-box" &&
    clip === "border-box" &&
    composite === "add"
  );
}

function maskBlocksVisibility(imageValue, modeValue, geometry) {
  const normalizedImages = String(imageValue || "")
    .trim()
    .toLowerCase();
  if (!normalizedImages || normalizedImages === "none") return false;
  const images = topLevelParts(normalizedImages, ",");
  if (images.length !== 1 || !images[0]) return true;

  const [image] = images;
  const mode = coordinatedMaskValue(modeValue, 0);
  if (!maskSourceModeIsProvablyAlpha(image, mode)) return true;
  if (!maskGeometryIsProvablyCovering(geometry)) return true;
  return gradientMaskPaintState(image) !== "visible";
}

function maskConfigurationBlocksVisibility(style, node) {
  const webkitMaskBoxImageSource = String(style(node, "-webkit-mask-box-image-source") || "")
    .trim()
    .toLowerCase();
  if (webkitMaskBoxImageSource && webkitMaskBoxImageSource !== "none") return true;

  const standardImage = style(node, "mask-image");
  const webkitImage = style(node, "-webkit-mask-image");
  const normalizedStandardImage = String(standardImage || "")
    .trim()
    .toLowerCase();
  const normalizedWebkitImage = String(webkitImage || "")
    .trim()
    .toLowerCase();
  const standardActive = normalizedStandardImage && normalizedStandardImage !== "none";
  const webkitActive = normalizedWebkitImage && normalizedWebkitImage !== "none";
  if (!standardActive && !webkitActive) return false;
  if (standardActive && webkitActive && normalizedStandardImage !== normalizedWebkitImage)
    return true;

  if (standardActive)
    return maskBlocksVisibility(standardImage, style(node, "mask-mode"), {
      size: style(node, "mask-size"),
      position: style(node, "mask-position"),
      repeat: style(node, "mask-repeat"),
      origin: style(node, "mask-origin"),
      clip: style(node, "mask-clip"),
      composite: style(node, "mask-composite"),
    });
  return true;
}

function createVisibilityEvaluator(model, style, metrics) {
  const viewport = metrics.cssVisualViewport;
  const rootState = Object.freeze({
    blocked: false,
    effectiveOpacity: 1,
    left: viewport.pageX,
    top: viewport.pageY,
    right: viewport.pageX + viewport.clientWidth,
    bottom: viewport.pageY + viewport.clientHeight,
  });
  const states = new Array(model.length);
  const positions = new Map(model.map((candidate, index) => [candidate, index]));
  const visitGeneration = new Uint32Array(model.length);
  let generation = 0;

  const extend = (parentState, current) => {
    const rawOpacity = Number.parseFloat(style(current, "opacity") || "1");
    const opacity = Number.isFinite(rawOpacity) ? Math.max(0, Math.min(1, rawOpacity)) : 1;
    let left = parentState.left;
    let top = parentState.top;
    let right = parentState.right;
    let bottom = parentState.bottom;
    const bounds = current?.layout?.bounds;
    let paintClipped = false;
    if (Array.isArray(bounds)) {
      const overflowX = style(current, "overflow-x") || style(current, "overflow");
      const overflowY = style(current, "overflow-y") || style(current, "overflow");
      if (overflowX && overflowX !== "visible") {
        left = Math.max(left, bounds[0]);
        right = Math.min(right, bounds[0] + bounds[2]);
      }
      if (overflowY && overflowY !== "visible") {
        top = Math.max(top, bounds[1]);
        bottom = Math.min(bottom, bounds[1] + bounds[3]);
      }
      const clipPath = style(current, "clip-path");
      const insetClip = insetClipRectangle(clipPath, bounds);
      if (insetClip) {
        left = Math.max(left, insetClip.left);
        top = Math.max(top, insetClip.top);
        right = Math.min(right, insetClip.right);
        bottom = Math.min(bottom, insetClip.bottom);
      } else if (zeroRadiusClip(clipPath, bounds)) paintClipped = true;
    }
    const blockedMask = maskConfigurationBlocksVisibility(style, current);
    return {
      blocked:
        parentState.blocked ||
        style(current, "display") === "none" ||
        style(current, "content-visibility") === "hidden" ||
        paintClipped ||
        blockedMask ||
        right <= left ||
        bottom <= top,
      effectiveOpacity:
        parentState.effectiveOpacity * opacity * filterOpacity(style(current, "filter")),
      left,
      top,
      right,
      bottom,
    };
  };

  const ensureState = (startIndex) => {
    if (states[startIndex]) return;
    generation += 1;
    const path = [];
    let currentIndex = startIndex;
    while (
      currentIndex >= 0 &&
      currentIndex < model.length &&
      !states[currentIndex] &&
      visitGeneration[currentIndex] !== generation
    ) {
      visitGeneration[currentIndex] = generation;
      path.push(currentIndex);
      const parentIndex = model[currentIndex]?.parentIndex;
      currentIndex = Number.isInteger(parentIndex) ? parentIndex : -1;
    }
    let inherited =
      currentIndex >= 0 && currentIndex < model.length && states[currentIndex]
        ? states[currentIndex]
        : rootState;
    for (let index = path.length - 1; index >= 0; index -= 1) {
      const position = path[index];
      states[position] = extend(inherited, model[position]);
      inherited = states[position];
    }
  };

  for (let index = 0; index < model.length; index += 1) ensureState(index);

  return (node) => {
    const bounds = node?.layout?.bounds;
    if (!Array.isArray(bounds) || bounds[2] <= 0 || bounds[3] <= 0) return null;
    const index = positions.get(node);
    if (index === undefined) return null;
    const state = states[index];
    if (
      state.blocked ||
      state.effectiveOpacity < MIN_EFFECTIVE_OPACITY ||
      ["hidden", "collapse"].includes(style(node, "visibility"))
    )
      return null;
    const left = Math.max(bounds[0], state.left);
    const top = Math.max(bounds[1], state.top);
    const right = Math.min(bounds[0] + bounds[2], state.right);
    const bottom = Math.min(bounds[1] + bounds[3], state.bottom);
    if (right <= left || bottom <= top) return null;
    return { left, top, right, bottom, effectiveOpacity: state.effectiveOpacity };
  };
}

function visibleIntersection(node, model, style, metrics, visibilityEvaluator = null) {
  const evaluate = visibilityEvaluator || createVisibilityEvaluator(model, style, metrics);
  return evaluate(node);
}

function nodeVisibleInViewport(node, model, style, metrics, visibilityEvaluator = null) {
  return visibleIntersection(node, model, style, metrics, visibilityEvaluator) !== null;
}

function visibilityEvaluatorFor(model, style, metrics, candidate) {
  if (typeof candidate === "function") return candidate;
  return createVisibilityEvaluator(model, style, metrics);
}

function isNodeOrDescendant(hitBackendNodeId, assertedNode, model, byBackendId = null) {
  const hit = byBackendId
    ? byBackendId.get(hitBackendNodeId)
    : model.find((node) => node.backendNodeId === hitBackendNodeId);
  if (!hit) return false;
  let current = hit;
  const seen = new Set();
  while (current && !seen.has(current.index)) {
    if (current.index === assertedNode.index) return true;
    seen.add(current.index);
    current = current.parentIndex >= 0 ? model[current.parentIndex] : null;
  }
  return false;
}

function descendantChain(hitBackendNodeId, assertedNode, model) {
  let current = model.find((node) => node.backendNodeId === hitBackendNodeId);
  if (!current) return [];
  const seen = new Set();
  const chain = [];
  while (current && !seen.has(current.index)) {
    if (current.index === assertedNode.index) return chain;
    seen.add(current.index);
    chain.push(current);
    current = current.parentIndex >= 0 ? model[current.parentIndex] : null;
  }
  return [];
}

function positionedDescendantCovers(
  node,
  assertedIntersection,
  model,
  style,
  metrics,
  visibilityEvaluator
) {
  if (!node || !new Set(["absolute", "fixed", "sticky"]).has(style(node, "position"))) return false;
  const descendantIntersection = visibleIntersection(
    node,
    model,
    style,
    metrics,
    visibilityEvaluator
  );
  if (!descendantIntersection) return false;
  const left = Math.max(assertedIntersection.left, descendantIntersection.left);
  const top = Math.max(assertedIntersection.top, descendantIntersection.top);
  const right = Math.min(assertedIntersection.right, descendantIntersection.right);
  const bottom = Math.min(assertedIntersection.bottom, descendantIntersection.bottom);
  const assertedArea =
    (assertedIntersection.right - assertedIntersection.left) *
    (assertedIntersection.bottom - assertedIntersection.top);
  const overlapArea = Math.max(0, right - left) * Math.max(0, bottom - top);
  return assertedArea > 0 && overlapArea / assertedArea >= 0.9;
}

const FOCUS_STYLE_NAMES = [
  "outline-style",
  "outline-width",
  "outline-offset",
  "outline-color",
  "box-shadow",
];

function focusIndicatorRegions(node, style, prior, metrics, requireVisibleColor = false) {
  if (!prior || !node.layout?.bounds) return [];
  const current = Object.fromEntries(FOCUS_STYLE_NAMES.map((key) => [key, style(node, key)]));
  let outer = 0;
  let inset = 0;
  if (
    FOCUS_STYLE_NAMES.slice(0, 4).some((key) => current[key] !== prior[key]) &&
    !["", "none", "hidden"].includes(current["outline-style"]) &&
    (!requireVisibleColor ||
      (maskColorStop(current["outline-color"])?.alpha ?? 0) >= MIN_EFFECTIVE_OPACITY)
  ) {
    const width = Number.parseFloat(current["outline-width"]);
    const offset = Number.parseFloat(current["outline-offset"]);
    if (!Number.isFinite(width) || !Number.isFinite(offset) || width <= 0) return [];
    outer = Math.max(0, width + offset) + 1;
    inset = Math.max(0, -offset);
  }
  if (
    current["box-shadow"] &&
    current["box-shadow"] !== "none" &&
    current["box-shadow"] !== prior["box-shadow"]
  ) {
    const unchanged = (prior["box-shadow"] || "").split(/,(?![^()]*\))/).map((s) => s.trim());
    for (const shadow of current["box-shadow"].split(/,(?![^()]*\))/)) {
      const existing = unchanged.indexOf(shadow.trim());
      if (existing >= 0) {
        unchanged.splice(existing, 1);
        continue;
      }
      const isInset = /\binset\b/.test(shadow);
      const color = shadow.match(/(?:rgba?|hsla?|hwb|color|oklab|oklch|lab|lch)\([^)]*\)/);
      if (
        requireVisibleColor &&
        (!color || (maskColorStop(color[0])?.alpha ?? 0) < MIN_EFFECTIVE_OPACITY)
      )
        continue;
      if (isInset && (!color || (maskColorStop(color[0])?.alpha ?? 0) <= 0)) continue;
      const lengths = shadow
        .replace(/(?:rgba?|hsla?|hwb|color|oklab|oklch|lab|lch)\([^)]*\)/g, "")
        .replace(/\binset\b/g, "")
        .trim()
        .split(/\s+/);
      if (
        lengths.length < 2 ||
        lengths.length > 4 ||
        lengths.some((value) => !/^-?(?:\d+\.?\d*|\.\d+)px$/.test(value))
      ) {
        if (isInset) continue;
        return [];
      }
      const [x, y, blur = 0, spread = 0] = lengths.map(Number.parseFloat);
      if (blur < 0 && !isInset) return [];
      if (isInset) {
        // Only a centered, sharp inset ring has bounded, unambiguous bands.
        // Inset shadows start at the native padding edge, inside the border.
        if (x !== 0 || y !== 0 || blur !== 0 || spread <= 0) continue;
        const borders = ["top", "right", "bottom", "left"].map((side) =>
          Number.parseFloat(style(node, `border-${side}-width`))
        );
        if (borders.some((width) => !Number.isFinite(width) || width < 0)) continue;
        const depth = spread + Math.max(...borders);
        if (depth > 16 || node.layout.bounds[2] <= depth * 2 || node.layout.bounds[3] <= depth * 2)
          continue;
        inset = Math.max(inset, depth);
      } else {
        outer = Math.max(outer, Math.max(Math.abs(x), Math.abs(y)) + blur * 1.5 + spread + 1);
      }
    }
  }
  if ((outer <= 0 && inset <= 0) || outer > 16 || inset > 16) return [];
  const [x, y, width, height] = node.layout.bounds;
  if (width <= inset * 2 || height <= inset * 2) return [];
  const left = x - outer,
    top = y - outer,
    right = x + width + outer,
    bottom = y + height + outer;
  const innerLeft = x + inset,
    innerTop = y + inset;
  const innerRight = x + width - inset,
    innerBottom = y + height - inset;
  const viewport = metrics.cssVisualViewport;
  return [
    [left, top, right, innerTop],
    [left, innerBottom, right, bottom],
    [left, innerTop, innerLeft, innerBottom],
    [innerRight, innerTop, right, innerBottom],
  ]
    .map(([l, t, r, b]) => {
      const sx = Math.max(0, Math.ceil(l - viewport.pageX));
      const sy = Math.max(0, Math.ceil(t - viewport.pageY));
      return {
        x: sx,
        y: sy,
        width: Math.min(viewport.clientWidth, Math.floor(r - viewport.pageX)) - sx,
        height: Math.min(viewport.clientHeight, Math.floor(b - viewport.pageY)) - sy,
      };
    })
    .filter((region) => region.width > 0 && region.height > 0);
}

// The focused target and its pre-Tab reference must identify the same native
// enabled file input and its physical label; caller locators never supply geometry.
function nativeFileLabelTarget(
  assertion,
  model,
  axTree,
  style,
  metrics,
  evaluateVisibility,
  focused
) {
  const locate = (locator) =>
    model.filter(
      (node) => node.attributes[locator.by === "id" ? "id" : "data-testid"] === locator.value
    );
  const inputs = locate(assertion.focus_label.control);
  const labels = locate(assertion.focus_label.label);
  if (inputs.length !== 1 || labels.length !== 1)
    throw new Error("native file label association requires unique control and label");
  const input = inputs[0];
  const label = labels[0];
  const ax = axTree.nodes.find(
    (node) => !node.ignored && node.backendDOMNodeId === input.backendNodeId
  );
  let nearestLabel = model[input.parentIndex];
  const visited = new Set();
  while (nearestLabel && nearestLabel.nodeName !== "label" && !visited.has(nearestLabel.index)) {
    visited.add(nearestLabel.index);
    nearestLabel = model[nearestLabel.parentIndex];
  }
  const id = input.attributes.id;
  const bounds = visibleIntersection(label, model, style, metrics, evaluateVisibility);
  if (
    input.nodeName !== "input" ||
    input.attributes.type?.toLowerCase() !== "file" ||
    Object.hasOwn(input.attributes, "disabled") ||
    input.attributes["aria-disabled"] === "true" ||
    !ax ||
    axProperties(ax).get("disabled") === true ||
    (axProperties(ax).get("focused") === true) !== focused ||
    !id ||
    model.filter((node) => node.attributes.id === id).length !== 1 ||
    label.nodeName !== "label" ||
    label.attributes.for !== id ||
    nearestLabel?.index !== label.index ||
    !bounds ||
    bounds.right - bounds.left < 32 ||
    bounds.bottom - bounds.top < 20
  )
    throw new Error("native file label association, focus or visible target geometry is invalid");
  return {
    input,
    label,
    proof: {
      control_backend_node_id: input.backendNodeId,
      label_backend_node_id: label.backendNodeId,
      control_focused: focused,
      label_bounds: {
        x: Math.floor(bounds.left - metrics.cssVisualViewport.pageX),
        y: Math.floor(bounds.top - metrics.cssVisualViewport.pageY),
        width: Math.floor(bounds.right - bounds.left),
        height: Math.floor(bounds.bottom - bounds.top),
      },
    },
  };
}

// Every admitted backdrop, including secondary top-layer owners, must satisfy
// the same live native membership and nonpainting style contract.
async function isNonpaintingPopoverBackdrop(client, { parent, pseudo, treeRoot }) {
  const validId = (id) => Number.isSafeInteger(id) && id > 0;
  if (pseudo.nodeName !== "::backdrop") return false;
  const { nodeIds } = await client.send("DOM.querySelectorAll", {
    nodeId: treeRoot,
    selector: ":popover-open",
  });
  if (
    !Array.isArray(nodeIds) ||
    !nodeIds.every(validId) ||
    new Set(nodeIds).size !== nodeIds.length ||
    !nodeIds.includes(parent.nodeId)
  )
    return false;
  const { computedStyle } = await client.send("CSS.getComputedStyleForNode", {
    nodeId: pseudo.nodeId,
  });
  const css = new Map(computedStyle.map(({ name, value }) => [name, value]));
  if (css.size !== computedStyle.length) return false;
  for (const alias of [
    "mask-border-source",
    "-webkit-mask-box-image-source",
    "-webkit-mask-image",
  ]) {
    if (css.has(alias) && css.get(alias) !== "none") return false;
  }
  // Deliberately recognize only unambiguous native defaults. Unknown colors,
  // images, masks and effects fail closed, even if they might be transparent.
  const expected = {
    display: "block",
    appearance: "none",
    "pointer-events": "none",
    "background-color": "rgba(0, 0, 0, 0)",
    "background-image": "none",
    "border-image-source": "none",
    "box-shadow": "none",
    "outline-style": "none",
    filter: "none",
    "backdrop-filter": "none",
    "mask-image": "none",
    "mask-border-source": "none",
    "mix-blend-mode": "normal",
    content: "normal",
  };
  // Chromium exposes mask-border-source under its legacy property name.
  if (!css.has("mask-border-source")) {
    delete expected["mask-border-source"];
    expected["-webkit-mask-box-image-source"] = "none";
  }
  for (const side of ["top", "right", "bottom", "left"]) expected[`border-${side}-width`] = "0px";
  if (!Object.entries(expected).every(([name, value]) => css.get(name) === value)) return false;
  return true;
}

// DOMSnapshot text bounds can extend beyond an empty CSS clip. Admit only
// direct text with a freshly bound native parent; never exempt covering elements.
async function isEmptyClippedDirectText(client, nodes, layout, index) {
  if (nodes.nodeType[index] !== 3) return false;
  const parentIndex = nodes.parentIndex[index];
  if (nodes.nodeType[parentIndex] !== 1) return false;
  const parentBounds = layout.bounds[layout.nodeIndex.indexOf(parentIndex)];
  if (
    !Array.isArray(parentBounds) ||
    parentBounds.length !== 4 ||
    !parentBounds.every(Number.isFinite) ||
    parentBounds[2] <= 0 ||
    parentBounds[3] <= 0
  )
    return false;
  const parentBackendId = nodes.backendNodeId[parentIndex];
  const textBackendId = nodes.backendNodeId[index];
  const { node: parent } = await client.send("DOM.describeNode", {
    backendNodeId: parentBackendId,
    depth: 1,
  });
  if (
    parent.backendNodeId !== parentBackendId ||
    parent.nodeType !== 1 ||
    !Number.isSafeInteger(parent.nodeId) ||
    parent.nodeId <= 0 ||
    !Array.isArray(parent.children) ||
    parent.children.filter((child) => child.backendNodeId === textBackendId).length !== 1 ||
    !parent.children.some(
      (child) =>
        child.backendNodeId === textBackendId && child.nodeType === 3 && child.nodeName === "#text"
    )
  )
    return false;
  const { computedStyle } = await client.send("CSS.getComputedStyleForNode", {
    nodeId: parent.nodeId,
  });
  const css = new Map(computedStyle.map(({ name, value }) => [name, value]));
  return (
    css.size === computedStyle.length &&
    css.get("display") === "block" &&
    css.get("position") === "absolute" &&
    css.get("clip") === "rect(0px, 0px, 0px, 0px)" &&
    css.get("overflow-x") === "hidden" &&
    css.get("overflow-y") === "hidden"
  );
}

// Chromium's strict hit test can return a nonpainting native popover backdrop.
// Prove the exact pseudo-element and its live owner using browser-owned CDP data;
// author attributes or page JavaScript cannot supply this exception.
async function nonpaintingPopoverBackdropHit(
  client,
  backendNodeId,
  coordinates,
  matchesHit,
  targetBackendId,
  textBackendId,
  model
) {
  try {
    const { root } = await client.send("DOM.getDocument", { depth: -1, pierce: true });
    const backdrops = [];
    const pending = [{ parent: root, treeRoot: root.nodeId }];
    let visited = 0;
    const frontendIds = new Set();
    const backendIds = new Set();
    const validId = (id) => Number.isSafeInteger(id) && id > 0;
    const recordIdentity = (node) => {
      if (
        !validId(node.nodeId) ||
        !validId(node.backendNodeId) ||
        frontendIds.has(node.nodeId) ||
        backendIds.has(node.backendNodeId)
      )
        return false;
      frontendIds.add(node.nodeId);
      backendIds.add(node.backendNodeId);
      return true;
    };
    while (pending.length) {
      if (++visited > 50_000) return false;
      const { parent, treeRoot } = pending.pop();
      if (!recordIdentity(parent)) return false;
      for (const pseudo of parent.pseudoElements || []) {
        if (!recordIdentity(pseudo)) return false;
        if (pseudo.pseudoType === "backdrop" || pseudo.nodeName === "::backdrop") {
          if (pseudo.pseudoType !== "backdrop" || pseudo.nodeName !== "::backdrop") return false;
          backdrops.push({ parent, pseudo, treeRoot });
        }
      }
      for (const child of parent.children || []) pending.push({ parent: child, treeRoot });
      for (const shadow of parent.shadowRoots || [])
        pending.push({ parent: shadow, treeRoot: shadow.nodeId });
    }
    const owners = backdrops.filter(({ pseudo }) => pseudo.backendNodeId === backendNodeId);
    if (owners.length !== 1) return false;
    const { parent, pseudo, treeRoot } = owners[0];
    if (!(await isNonpaintingPopoverBackdrop(client, { parent, pseudo, treeRoot }))) return false;
    const ordinary = await client.send("DOM.getNodeForLocation", {
      ...coordinates,
      includeUserAgentShadowDOM: false,
      ignorePointerEventsNone: false,
    });
    if (!matchesHit(ordinary.backendNodeId)) return false;
    // An ordinary hit also skips unrelated pointer-events:none or inert overlays. Never
    // let this exception hide one beneath the transparent top-layer backdrop.
    const paintProperties = [
      "pointer-events",
      "visibility",
      "box-shadow",
      "outline-style",
      "filter",
      "text-shadow",
      "backdrop-filter",
      "border-image-source",
      "-webkit-box-reflect",
      "-webkit-text-stroke-width",
      "text-decoration-line",
      "text-emphasis-style",
      "z-index",
    ];
    const snapshot = await client.send("DOMSnapshot.captureSnapshot", {
      computedStyles: paintProperties,
      includePaintOrder: true,
    });
    if (snapshot.documents.length !== 1) return false;
    const { nodes, layout } = snapshot.documents[0];
    const validOrder = (order) => Number.isSafeInteger(order) && order >= 0;
    if (
      ![
        nodes.backendNodeId,
        nodes.parentIndex,
        nodes.nodeType,
        layout.nodeIndex,
        layout.paintOrders,
        layout.bounds,
        layout.styles,
      ].every(Array.isArray) ||
      nodes.backendNodeId.length !== nodes.parentIndex.length ||
      nodes.nodeType?.length !== nodes.backendNodeId.length ||
      layout.bounds?.length !== layout.nodeIndex.length ||
      layout.styles?.length !== layout.nodeIndex.length ||
      !nodes.parentIndex.every(
        (index) => Number.isInteger(index) && index >= -1 && index < nodes.backendNodeId.length
      ) ||
      new Set(layout.nodeIndex).size !== layout.nodeIndex.length ||
      !nodes.backendNodeId.every((id) => Number.isSafeInteger(id) && id > 0) ||
      new Set(nodes.backendNodeId).size !== nodes.backendNodeId.length ||
      layout.paintOrders?.length !== layout.nodeIndex.length ||
      !layout.paintOrders.every(validOrder) ||
      !layout.nodeIndex.every(
        (index) => Number.isInteger(index) && index >= 0 && index < nodes.backendNodeId.length
      )
    )
      return false;
    const backendIndices = new Map(nodes.backendNodeId.map((id, index) => [id, index]));
    const layoutIndices = new Map(layout.nodeIndex.map((index, row) => [index, row]));
    if (nodes.nodeType[backendIndices.get(parent.backendNodeId)] !== 1) return false;
    const hitIndex = backendIndices.get(ordinary.backendNodeId);
    const hitLayout = layoutIndices.get(hitIndex);
    const hitOrder = layout.paintOrders?.[hitLayout];
    if (hitIndex === undefined || nodes.nodeType[hitIndex] !== 1 || !validOrder(hitOrder))
      return false;
    const containsPoint = (bounds) =>
      Array.isArray(bounds) &&
      bounds.length === 4 &&
      bounds.every(Number.isFinite) &&
      bounds[2] > 0 &&
      bounds[3] > 0 &&
      coordinates.x >= bounds[0] &&
      coordinates.x < bounds[0] + bounds[2] &&
      coordinates.y >= bounds[1] &&
      coordinates.y < bounds[1] + bounds[3];
    const assertedIndex = backendIndices.get(textBackendId ?? targetBackendId);
    if (
      !containsPoint(layout.bounds[hitLayout]) ||
      !containsPoint(layout.bounds[layoutIndices.get(assertedIndex)])
    )
      return false;
    // A text host is only a proxy for the original, still-attached text node.
    if (textBackendId !== null) {
      const textIndex = assertedIndex;
      if (
        textIndex === undefined ||
        nodes.nodeType?.[textIndex] !== 3 ||
        nodes.backendNodeId[nodes.parentIndex[textIndex]] !== targetBackendId
      )
        return false;
    }
    const ancestors = new Set();
    for (let index = hitIndex; index !== -1; index = nodes.parentIndex[index]) {
      if (
        !Number.isInteger(index) ||
        index < 0 ||
        index >= nodes.parentIndex.length ||
        ancestors.has(index)
      )
        return false;
      ancestors.add(index);
    }
    const freshChain = [...ancestors].map((index) => nodes.backendNodeId[index]);
    const targetPosition = freshChain.indexOf(targetBackendId);
    const originalTarget = model.find((node) => node.backendNodeId === targetBackendId);
    if (targetPosition < 0 || !originalTarget) return false;
    const originalChain = [
      ...descendantChain(ordinary.backendNodeId, originalTarget, model).map(
        (node) => node.backendNodeId
      ),
      targetBackendId,
    ];
    if (JSON.stringify(freshChain.slice(0, targetPosition + 1)) !== JSON.stringify(originalChain))
      return false;
    for (let i = 0; i < layout.nodeIndex.length; i++) {
      const index = layout.nodeIndex[i];
      if (ancestors.has(index) && nodes.nodeType[index] === 1) {
        const zIndex = snapshot.strings[layout.styles[i]?.[paintProperties.indexOf("z-index")]];
        // Layer paint order cannot resolve a negative descendant behind an
        // in-flow ancestor background. Do not authorize that ambiguity.
        if (zIndex !== "auto" && (typeof zIndex !== "string" || !/^\d+$/.test(zIndex)))
          return false;
      }
      if (
        (ancestors.has(index) && layout.paintOrders[i] <= hitOrder) ||
        (nodes.nodeType?.[index] === 3 && nodes.parentIndex[index] === hitIndex)
      )
        continue;
      if (layout.paintOrders[i] < hitOrder) continue;
      const indices = layout.styles[i];
      if (
        !Array.isArray(indices) ||
        !indices.every(
          (index) => Number.isInteger(index) && index >= 0 && index < snapshot.strings.length
        )
      )
        return false;
      const values = indices.map((index) => snapshot.strings[index]);
      if (
        values.length !== paintProperties.length ||
        values.some((value) => typeof value !== "string" || !value)
      )
        return false;
      const paint = Object.fromEntries(paintProperties.map((name, index) => [name, values[index]]));
      if (
        !["auto", "none"].includes(paint["pointer-events"]) ||
        !["visible", "hidden", "collapse"].includes(paint.visibility)
      )
        return false;
      // Unsupported overflow paint remains conservative even outside layout bounds.
      if (
        paintProperties
          .slice(2)
          .filter((name) => name !== "z-index")
          .some((name) =>
            name === "outline-style"
              ? !["none", "hidden"].includes(paint[name])
              : name === "-webkit-text-stroke-width"
                ? paint[name] !== "0px"
                : paint[name] !== "none"
          )
      )
        return false;
      if (paint.visibility !== "visible") continue;
      const bounds = layout.bounds[i];
      if (bounds?.length !== 4 || !bounds.every(Number.isFinite) || bounds[2] < 0 || bounds[3] < 0)
        return false;
      const [x, y, width, height] = bounds;
      if (
        coordinates.x >= x &&
        coordinates.x < x + width &&
        coordinates.y >= y &&
        coordinates.y < y + height
      ) {
        if (await isEmptyClippedDirectText(client, nodes, layout, index)) continue;
        return false;
      }
    }
    // DOMSnapshot omits native backdrops. Account for other top-layer owners
    // separately rather than assuming the strict hit was the only backdrop.
    for (const other of backdrops) {
      if (other.pseudo.backendNodeId === backendNodeId) continue;
      const index = backendIndices.get(other.parent.backendNodeId);
      const order = layout.paintOrders[layoutIndices.get(index)];
      if (!validOrder(order) || nodes.nodeType[index] !== 1) return false;
      if (order > hitOrder && !(await isNonpaintingPopoverBackdrop(client, other))) return false;
    }
    return ordinary;
  } catch {
    return false;
  }
}

async function verifyAssertionHitTargets(
  client,
  requirements,
  model,
  style,
  metrics,
  visibilityEvaluator = null,
  baselineStyles = null
) {
  const evaluateVisibility = visibilityEvaluatorFor(model, style, metrics, visibilityEvaluator);
  const checks = [];
  for (const requirement of requirements) {
    const intersection = visibleIntersection(
      requirement.node,
      model,
      style,
      metrics,
      evaluateVisibility
    );
    if (!intersection) throw new Error(`${requirement.label} is not visibly rendered`);
    const width = intersection.right - intersection.left;
    const height = intersection.bottom - intersection.top;
    const pageX = metrics.cssVisualViewport.pageX;
    const pageY = metrics.cssVisualViewport.pageY;
    const points = [
      [0.5, 0.5],
      [0.1, 0.1],
      [0.9, 0.1],
      [0.1, 0.9],
      [0.9, 0.9],
    ].map(([xRatio, yRatio]) => ({
      x: Math.floor(intersection.left + width * xRatio - pageX),
      y: Math.floor(intersection.top + height * yRatio - pageY),
    }));
    // Native hit-testing returns a text node's author element host.
    const textHost = requirement.node.nodeType === 3 ? model[requirement.node.parentIndex] : null;
    const matchesHit = (backendNodeId) =>
      (textHost?.nodeType === 1 && backendNodeId === textHost.backendNodeId) ||
      isNodeOrDescendant(backendNodeId, requirement.node, model);
    const accepted = [];
    let encounteredBackdrop = false;
    const rejectBackdrop = () => {
      throw new Error(
        accepted.length === 0
          ? `${requirement.label} is fully occluded`
          : `${requirement.label} has incomplete backdrop hit proof`
      );
    };
    for (const [pointIndex, point] of points.entries()) {
      let hit = await client
        .send("DOM.getNodeForLocation", {
          // CDP takes document coordinates; evidence retains viewport coordinates.
          x: Math.floor(point.x + pageX),
          y: Math.floor(point.y + pageY),
          // DOMSnapshot does not retain native control implementation nodes.
          // Hit-test their author-visible host in the same snapshot model.
          includeUserAgentShadowDOM: false,
          ignorePointerEventsNone: true,
        })
        .catch((error) => {
          throw new Error(
            `${error.message} (${requirement.label}, x=${point.x}, y=${point.y}, scroll=${pageX},${pageY})`
          );
        });
      let acceptedHit = matchesHit(hit.backendNodeId);
      if (!acceptedHit) {
        const described = await client
          .send("DOM.describeNode", { backendNodeId: hit.backendNodeId })
          .catch(() => null);
        const node = described?.node;
        if (
          !node ||
          node.backendNodeId !== hit.backendNodeId ||
          typeof node.nodeName !== "string" ||
          !node.nodeName
        )
          rejectBackdrop();
        if (node.pseudoType === "backdrop" || node.nodeName === "::backdrop") {
          if (!encounteredBackdrop && accepted.length !== pointIndex) rejectBackdrop();
          encounteredBackdrop = true;
          if (node.pseudoType !== "backdrop" || node.nodeName !== "::backdrop") rejectBackdrop();
          const ordinary = await nonpaintingPopoverBackdropHit(
            client,
            hit.backendNodeId,
            {
              x: Math.floor(point.x + pageX),
              y: Math.floor(point.y + pageY),
            },
            matchesHit,
            textHost?.backendNodeId || requirement.node.backendNodeId,
            textHost ? requirement.node.backendNodeId : null,
            model
          );
          if (!ordinary) rejectBackdrop();
          hit = ordinary;
          acceptedHit = true;
        }
      }
      if (encounteredBackdrop && !acceptedHit) rejectBackdrop();
      if (acceptedHit) accepted.push({ ...point, backend_node_id: hit.backendNodeId });
    }
    if (accepted.length === 0) throw new Error(`${requirement.label} is fully occluded`);
    if (requirement.label === "state marker" && accepted.length === points.length) {
      const chains = accepted.map((hit) =>
        descendantChain(hit.backend_node_id, requirement.node, model)
      );
      const commonCoveringDescendant = (chains[0] || []).find(
        (node) =>
          chains.every((chain) => chain.some((candidate) => candidate.index === node.index)) &&
          positionedDescendantCovers(node, intersection, model, style, metrics, evaluateVisibility)
      );
      if (commonCoveringDescendant)
        throw new Error(`${requirement.label} is covered by a positioned descendant`);
    }
    const acceptedPoint = accepted[0];
    // Derive the comparison area from native layout/computed style, not a
    // hit-point neighbourhood that could include unrelated adjacent content.
    const outlineStyle = style(requirement.node, "outline-style");
    const outlineWidth = Number.parseFloat(style(requirement.node, "outline-width")) || 0;
    const outlineOffset = Number.parseFloat(style(requirement.node, "outline-offset")) || 0;
    const outset =
      outlineStyle && outlineStyle !== "none" && outlineStyle !== "hidden"
        ? Math.max(0, outlineWidth + outlineOffset) + 1
        : 0;
    let visualBounds = null;
    if (Number.isFinite(outset) && outset <= 16) {
      const x = Math.max(0, Math.floor(intersection.left - pageX - outset));
      const y = Math.max(0, Math.floor(intersection.top - pageY - outset));
      const right = Math.min(
        metrics.cssVisualViewport.clientWidth,
        Math.ceil(intersection.right - pageX + outset)
      );
      const bottom = Math.min(
        metrics.cssVisualViewport.clientHeight,
        Math.ceil(intersection.bottom - pageY + outset)
      );
      if (right > x && bottom > y) visualBounds = { x, y, width: right - x, height: bottom - y };
    }
    const focusRegions = focusIndicatorRegions(
      requirement.node,
      style,
      baselineStyles?.get(requirement.node.backendNodeId),
      metrics,
      Boolean(requirement.focusLabel)
    );
    if (requirement.focusLabel && focusRegions.length < 2)
      throw new Error("native file label requires changed native focus-indicator bands");
    checks.push({
      label: requirement.label,
      asserted_backend_node_id: requirement.node.backendNodeId,
      hit_backend_node_id: acceptedPoint.backend_node_id,
      x: acceptedPoint.x,
      y: acceptedPoint.y,
      ...(visualBounds ? { visual_bounds: visualBounds } : {}),
      focus_indicator_regions: focusRegions,
    });
  }
  return {
    method: "cdp-dom-get-node-for-location-v1",
    effective_opacity_floor: MIN_EFFECTIVE_OPACITY,
    verified_nodes: checks.length,
    checks,
  };
}

// Live-region message content is not its author-supplied accessible name.
// Bind one literal native text descendant to its physical DOM region. A paired
// visible text guard separately enforces text visibility and native hit testing.
function nativeLiveRegionTextMatches(root, text, axById, byBackendId, model) {
  const region = byBackendId.get(root.backendDOMNodeId);
  if (!region || !["status", "alert"].includes(String(valueOf(root.role) || "").toLowerCase()))
    return false;
  const pending = (root.childIds || []).map((id) => ({ id, parent: root.nodeId }));
  const seen = new Set([root.nodeId]);
  let matched = false;
  while (pending.length) {
    const { id, parent } = pending.pop();
    if (seen.has(id)) return false;
    seen.add(id);
    const node = axById.get(id);
    if (!node || node.parentId !== parent) return false;
    if (
      node.ignored !== true &&
      String(valueOf(node.role) || "").toLowerCase() === "statictext" &&
      String(valueOf(node.name) || "")
        .trim()
        .replace(/\s+/g, " ") === text &&
      isNodeOrDescendant(node.backendDOMNodeId, region, model, byBackendId)
    )
      matched = true;
    for (const child of node.childIds || []) pending.push({ id: child, parent: id });
  }
  return matched;
}

function evaluateStateAssertion(
  assertion,
  model,
  axTree,
  computedStyles,
  metrics,
  visibilityEvaluator = null
) {
  const styleIndex = new Map(computedStyles.map((name, index) => [name, index]));
  const style = (node, name) => node.layout?.styles?.[styleIndex.get(name)] || "";
  const evaluateVisibility = visibilityEvaluatorFor(model, style, metrics, visibilityEvaluator);
  const visible = (node) => nodeVisibleInViewport(node, model, style, metrics, evaluateVisibility);
  const byBackendId = new Map(
    model
      .filter((node) => Number.isInteger(node.backendNodeId))
      .map((node) => [node.backendNodeId, node])
  );
  const axByBackendId = new Map(
    (axTree.nodes || [])
      .filter((node) => node.ignored !== true && Number.isInteger(node.backendDOMNodeId))
      .map((node) => [node.backendDOMNodeId, node])
  );
  const axById = new Map((axTree.nodes || []).map((node) => [node.nodeId, node]));
  const locate = (locator) => {
    let matches;
    if (locator.by === "id") matches = model.filter((node) => node.attributes.id === locator.value);
    else if (locator.by === "test-id")
      matches = model.filter((node) => node.attributes["data-testid"] === locator.value);
    else {
      const separator = locator.value.indexOf(":");
      const role = locator.value.slice(0, separator).trim().toLowerCase();
      const name = locator.value
        .slice(separator + 1)
        .trim()
        .replace(/\s+/g, " ");
      matches = (axTree.nodes || [])
        .filter(
          (node) =>
            node.ignored !== true &&
            Number.isInteger(node.backendDOMNodeId) &&
            String(valueOf(node.role) || "").toLowerCase() === role &&
            (locator.by === "role-text"
              ? nativeLiveRegionTextMatches(node, name, axById, byBackendId, model)
              : String(valueOf(node.name) || "")
                  .trim()
                  .replace(/\s+/g, " ") === name)
        )
        .map((node) => byBackendId.get(node.backendDOMNodeId))
        .filter(Boolean);
    }
    return matches;
  };
  const stateMatches = locate(assertion.state_marker.locator);
  if (stateMatches.length !== 1)
    throw new Error(`state marker expected exactly one match; observed ${stateMatches.length}`);
  const stateNode = stateMatches[0];
  let focusLabel = null;
  if (assertion.focus_label) {
    if (
      assertion.focus_label.policy !== "native-file-input-label-v1" ||
      !["focus", "keyboard"].includes(assertion.state)
    )
      throw new Error("unsupported native file label focus policy");
    focusLabel = nativeFileLabelTarget(
      assertion,
      model,
      axTree,
      style,
      metrics,
      evaluateVisibility,
      true
    ).label;
    if (stateNode.index !== focusLabel.index)
      throw new Error("native file label must be the actual state marker");
  }
  if (!visible(stateNode)) throw new Error("state marker must be visibly rendered in the viewport");
  if (stateNode.attributes[assertion.state_marker.attribute] !== assertion.state_marker.value)
    throw new Error("state marker does not establish the routed state");

  const hitRequirements = [
    { label: "state marker", node: stateNode, focusLabel: stateNode === focusLabel },
  ];

  for (const [index, clause] of assertion.all.entries()) {
    const matches = locate(clause.locator);
    if (clause.expect.kind === "absent") {
      if (matches.length !== 0)
        throw new Error(`state assertion clause ${index + 1} expected absence`);
      continue;
    }
    if (matches.length !== 1)
      throw new Error(
        `state assertion clause ${index + 1} expected exactly one match; observed ${matches.length}`
      );
    const node = matches[0];
    const axNode = axByBackendId.get(node.backendNodeId);
    if (clause.expect.kind === "visible" && !visible(node))
      throw new Error(`state assertion clause ${index + 1} expected a visible node`);
    if (clause.expect.kind === "visible")
      hitRequirements.push({
        label: `state assertion clause ${index + 1}`,
        node,
        focusLabel: node === focusLabel,
      });
    if (
      clause.expect.kind === "attribute-equals" &&
      node.attributes[clause.expect.name] !== clause.expect.value
    )
      throw new Error(`state assertion clause ${index + 1} attribute did not match`);
    if (
      clause.expect.kind === "accessible-name-equals" &&
      String(valueOf(axNode?.name) || "")
        .trim()
        .replace(/\s+/g, " ") !== clause.expect.value
    )
      throw new Error(`state assertion clause ${index + 1} accessible name did not match`);
    if (clause.expect.kind === "focused") {
      const focused = (axNode?.properties || []).find((property) => property.name === "focused");
      if (valueOf(focused) !== true)
        throw new Error(`state assertion clause ${index + 1} expected focus`);
    }
  }
  return hitRequirements;
}

function parsePixels(value) {
  const parsed = Number.parseFloat(String(value || "0"));
  return Number.isFinite(parsed) ? parsed : 0;
}

function normalizedClassTokens(node) {
  return [
    ...new Set(
      String(node.attributes.class || "")
        .split(/\s+/)
        .filter(Boolean)
    ),
  ].sort();
}

function declaredComponentVariantIdentity(
  node,
  groupName,
  focused = false,
  currentDate = null,
  calendarSelected = null
) {
  const component = String(node.attributes["data-component"] || "").trim() || null;
  const variant = String(node.attributes["data-variant"] || "").trim() || null;
  const inputType =
    node.nodeName === "input"
      ? String(node.attributes.type || "text")
          .trim()
          .toLowerCase() || "text"
      : null;
  const disabled =
    Object.prototype.hasOwnProperty.call(node.attributes, "disabled") ||
    String(node.attributes["aria-disabled"] || "")
      .trim()
      .toLowerCase() === "true";
  // ARIA selection is a visual state, not a styling discrepancy. Radix tabs
  // share class tokens and apply active styles through data-state selectors.
  // Use the semantic state rather than trusting arbitrary data-state values.
  const role = String(node.attributes.role || "")
    .trim()
    .toLowerCase();
  const selectedValue = String(node.attributes["aria-selected"] || "")
    .trim()
    .toLowerCase();
  const selectionRoles = new Set([
    "tab",
    "option",
    "treeitem",
    "row",
    "gridcell",
    "columnheader",
    "rowheader",
  ]);
  const selected =
    selectionRoles.has(role) && ["true", "false"].includes(selectedValue)
      ? selectedValue === "true"
      : calendarSelected;
  const checkedValue = String(node.attributes["aria-checked"] || "")
    .trim()
    .toLowerCase();
  const checkedRoles = new Set([
    "checkbox",
    "radio",
    "switch",
    "menuitemcheckbox",
    "menuitemradio",
  ]);
  const checked =
    checkedRoles.has(role) && ["true", "false", "mixed"].includes(checkedValue)
      ? checkedValue
      : null;
  const pressedValue = String(node.attributes["aria-pressed"] || "")
    .trim()
    .toLowerCase();
  const isButton = role === "button" || (!role && node.nodeName === "button");
  const pressed =
    isButton && ["true", "false", "mixed"].includes(pressedValue) ? pressedValue : null;
  const nativeState = {
    input_type: inputType,
    disabled,
    selected,
    checked,
    pressed,
    focused,
    current_date: currentDate,
  };
  const declaration = variant
    ? { group: groupName, element: node.nodeName, component, variant, ...nativeState }
    : {
        group: groupName,
        element: node.nodeName,
        component,
        ...nativeState,
        classes: normalizedClassTokens(node),
      };
  return digest(Buffer.from(JSON.stringify(declaration)));
}

function repeatedContainerIdentity(node) {
  const component = String(node.attributes["data-component"] || "").trim();
  const variant = String(node.attributes["data-variant"] || "").trim();
  const classes = normalizedClassTokens(node);
  if (!component && !variant && classes.length === 0) return null;
  return declaredComponentVariantIdentity(node, "container");
}

function domObservations(
  model,
  metrics,
  computedStyles,
  visibilityEvaluator = null,
  viewport = metrics.cssLayoutViewport,
  activeModalBackendNodeId = null,
  focusedBackendNodeIds = new Set(),
  activePopupBackendNodeIds = new Set()
) {
  const styleIndex = new Map(computedStyles.map((name, index) => [name, index]));
  const style = (node, name) => node.layout?.styles?.[styleIndex.get(name)] || "";
  const evaluateVisibility = visibilityEvaluatorFor(model, style, metrics, visibilityEvaluator);
  const issue = (code, node, detail) => {
    const locator = typeof node === "string" ? node : nodeLocator(node);
    const description = String(detail);
    if (locator.length > 500) throw new Error("DOM issue locator exceeds 500 characters");
    if (description.length > 1000) throw new Error("DOM issue detail exceeds 1000 characters");
    return { code, locator, detail: description };
  };
  const hierarchy = [];
  const edgeAlignment = [];
  const consistency = [];
  const asymmetry = [];
  const addIssue = (collection, value, kind) => {
    appendBoundedEvidence(collection, value, MAX_DOM_ISSUES, `${kind} observations`);
  };
  const visibleIntersections = new Map();
  const visibleNodes = model.filter((node) => {
    const intersection = evaluateVisibility(node);
    if (!intersection) return false;
    visibleIntersections.set(node, intersection);
    return true;
  });
  // Compare typography only within the nearest semantic region. A navigation
  // heading does not establish a size hierarchy for a sibling main or dialog.
  const regionTags = new Set([
    "main",
    "nav",
    "aside",
    "section",
    "article",
    "form",
    "dialog",
    "search",
  ]);
  const regionRoles = new Set([
    "main",
    "navigation",
    "complementary",
    "banner",
    "contentinfo",
    "region",
    "article",
    "form",
    "dialog",
    "alertdialog",
    "tabpanel",
    "search",
  ]);
  // ARIA uses the first recognized concrete role token, not the first region
  // token: role="button main" is a button, while role="unknown main" is main.
  const concreteRoles = new Set(
    "alert alertdialog application article banner blockquote button caption cell checkbox code columnheader combobox complementary contentinfo definition deletion dialog directory document emphasis feed figure form generic grid gridcell group heading img insertion link list listbox listitem log main marquee math menu menubar menuitem menuitemcheckbox menuitemradio meter navigation none note option paragraph presentation progressbar radio radiogroup region row rowgroup rowheader scrollbar search searchbox separator slider spinbutton status strong subscript superscript switch tab table tablist tabpanel term textbox time timer toolbar tooltip tree treegrid treeitem".split(
      " "
    )
  );
  const isRegion = (node) => {
    const explicitRole = String(node.attributes.role || "")
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .find((role) => concreteRoles.has(role));
    return explicitRole ? regionRoles.has(explicitRole) : regionTags.has(node.nodeName);
  };
  const byIndex = new Map(model.map((node) => [node.index, node]));
  const nearestRegion = new Map();
  const calendarDates = dateGridButtons(model);
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const currentCalendarDate = (node) => {
    const entry = calendarDates.get(node.backendNodeId);
    if (!entry) return null;
    // A data flag alone cannot exempt a control from consistency checks.
    // Its semantic grid/cell date must independently match the capture day.
    return (
      entry.isoDate === today &&
      (entry.cell.attributes["data-today"] === "true" ||
        entry.cell.attributes["aria-current"] === "date" ||
        entry.button.attributes["aria-current"] === "date")
    );
  };
  const calendarSelection = (node) => {
    const entry = calendarDates.get(node.backendNodeId);
    if (!entry) return null;
    // Day buttons inherit selection from their semantic gridcell. Date and
    // ownership validation above prevents arbitrary data flags or ordinary
    // button aria-selected attributes from splitting consistency peers.
    const selected = String(entry.cell.attributes["aria-selected"] || "")
      .trim()
      .toLowerCase();
    return ["true", "false"].includes(selected) ? selected === "true" : null;
  };
  const resolveRegion = (start) => {
    const trail = [];
    const seen = new Set();
    let current = start;
    let region = null;
    while (current && !seen.has(current.index)) {
      if (nearestRegion.has(current.index)) {
        region = nearestRegion.get(current.index);
        break;
      }
      seen.add(current.index);
      trail.push(current);
      if (isRegion(current)) {
        region = current;
        break;
      }
      current = byIndex.get(current.parentIndex);
    }
    for (const node of trail) nearestRegion.set(node.index, region);
    return region;
  };
  // Typography belongs to the active, named modal while it owns focus. Keep
  // the CSS visibility evaluator unchanged: aria-hidden content can still be
  // painted, and other geometry audits must continue observing those pixels.
  const modalRoot =
    activeModalBackendNodeId === null
      ? null
      : model.find((node) => node.backendNodeId === activeModalBackendNodeId);
  const modalRoots = new Set([
    modalRoot,
    ...(activePopupBackendNodeIds.size
      ? model.filter((node) => activePopupBackendNodeIds.has(node.backendNodeId))
      : []),
  ]);
  const inModal = new Map();
  const withinTypographyScope = (node) => {
    if (!modalRoot) return true;
    const trail = [];
    const seen = new Set();
    let current = node;
    let included = false;
    while (current && !seen.has(current.index)) {
      if (modalRoots.has(current) || inModal.has(current.index)) {
        included = modalRoots.has(current) || inModal.get(current.index);
        break;
      }
      seen.add(current.index);
      trail.push(current);
      current = byIndex.get(current.parentIndex);
    }
    for (const item of trail) inModal.set(item.index, included);
    return included;
  };
  const regions = new Map();
  for (const node of visibleNodes
    .filter(withinTypographyScope)
    .filter((candidate) => candidate.nodeName === "p" || /^h[1-6]$/.test(candidate.nodeName))) {
    const region = resolveRegion(byIndex.get(node.parentIndex));
    if (!regions.has(region)) regions.set(region, []);
    regions.get(region).push(node);
  }
  for (const regionNodes of regions.values()) {
    const headings = new Map();
    for (const node of regionNodes.filter((candidate) => /^h[1-6]$/.test(candidate.nodeName))) {
      if (!headings.has(node.nodeName)) headings.set(node.nodeName, []);
      headings.get(node.nodeName).push(node);
    }
    const levels = [...headings.keys()].sort();
    const majorityNumber = (nodes, property) => {
      const counts = new Map();
      for (const node of nodes) {
        const value = parsePixels(style(node, property));
        counts.set(value, (counts.get(value) || 0) + 1);
      }
      return (
        [...counts.entries()].sort(
          (left, right) => right[1] - left[1] || left[0] - right[0]
        )[0]?.[0] || 0
      );
    };
    for (let index = 0; index + 1 < levels.length; index += 1) {
      const upper = levels[index];
      const lower = levels[index + 1];
      const upperSize = majorityNumber(headings.get(upper), "font-size");
      const lowerSize = majorityNumber(headings.get(lower), "font-size");
      const upperWeight = majorityNumber(headings.get(upper), "font-weight");
      const lowerWeight = majorityNumber(headings.get(lower), "font-weight");
      if (lowerSize > upperSize || (lowerSize === upperSize && lowerWeight >= upperWeight))
        addIssue(
          hierarchy,
          issue(
            lowerSize > upperSize ? "inverted-heading-size" : "collapsed-heading-size",
            `${upper}>${lower}`,
            `${lower} (${lowerSize}px) does not have a smaller size or lighter equal-size weight than ${upper} (${upperSize}px).`
          ),
          "hierarchy"
        );
      if (lowerWeight - upperWeight >= 200)
        addIssue(
          hierarchy,
          issue(
            "inverted-heading-weight",
            `${upper}>${lower}`,
            `${lower} (${lowerWeight}) is substantially bolder than ${upper} (${upperWeight}).`
          ),
          "hierarchy"
        );
    }
    // The latest heading in this region owns the following paragraphs. A
    // lead before a metric subheading belongs to the earlier region heading,
    // not to the smallest heading found anywhere in the region. Paragraphs
    // before all headings conservatively use the region's highest level.
    const bodies = new Map();
    let owner = headings.get(levels[0])?.[0];
    for (const node of regionNodes) {
      if (node.nodeName !== "p") owner = node;
      else if (owner) {
        if (!bodies.has(owner)) bodies.set(owner, []);
        bodies.get(owner).push(node);
      }
    }
    for (const [heading, paragraphs] of bodies) {
      const bodySize = majorityNumber(paragraphs, "font-size");
      const headingSize = parsePixels(style(heading, "font-size"));
      const bodyWeight = majorityNumber(paragraphs, "font-weight");
      const headingWeight = parsePixels(style(heading, "font-weight"));
      if (bodySize > headingSize || (bodySize === headingSize && bodyWeight >= headingWeight))
        addIssue(
          hierarchy,
          issue(
            "body-exceeds-heading",
            heading.nodeName,
            `Body text (${bodySize}px/${bodyWeight}) is not subordinate to ${heading.nodeName} (${headingSize}px/${headingWeight}).`
          ),
          "hierarchy"
        );
    }
  }

  const byParent = new Map();
  const glyphChildren = new Map();
  for (const node of model) {
    if (!glyphChildren.has(node.parentIndex)) glyphChildren.set(node.parentIndex, []);
    glyphChildren.get(node.parentIndex).push(node);
    if (!visibleIntersections.has(node)) continue;
    if (!byParent.has(node.parentIndex)) byParent.set(node.parentIndex, []);
    byParent.get(node.parentIndex).push(node);
  }
  const completeGlyphObservations = new Map();
  const fixedControlGlyphGeometry = (node) => {
    if (node.nodeName !== "button" || !["checkbox", "switch"].includes(node.attributes.role))
      return null;
    const bounds = node.layout?.bounds;
    if (!Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(Number.isFinite))
      return null;
    const [x, y, width, height] = bounds;
    const geometry = [["button", 0, 0, width, height]];
    const subtree = [node];
    const pending = [...(glyphChildren.get(node.index) || [])];
    const collected = new Set([node.index]);
    while (pending.length) {
      const child = pending.pop();
      if (collected.has(child.index)) return null;
      collected.add(child.index);
      subtree.push(child);
      pending.push(...(glyphChildren.get(child.index) || []));
    }
    const positions = new Map(subtree.map((child, index) => [child.index, index]));
    const localModel = subtree.map((child) => ({
      ...child,
      parentIndex: child === node ? -1 : positions.get(child.parentIndex),
    }));
    const measuredBounds = subtree
      .map((child) => child.layout?.bounds)
      .filter(
        (value) =>
          Array.isArray(value) &&
          value.length === 4 &&
          value.every(Number.isFinite) &&
          value[2] > 0 &&
          value[3] > 0
      );
    const left = Math.min(...measuredBounds.map((value) => value[0]));
    const top = Math.min(...measuredBounds.map((value) => value[1]));
    const right = Math.max(...measuredBounds.map((value) => value[0] + value[2]));
    const bottom = Math.max(...measuredBounds.map((value) => value[1] + value[3]));
    // Observe potential glyph painting without the document viewport/ancestor
    // crop. The same evaluator still applies local CSS clipping and hiding.
    // Fold measured ancestor opacity into the local root without double filtering.
    const potentialPainting = createVisibilityEvaluator(
      localModel,
      (child, property) =>
        child === localModel[0] && property === "opacity"
          ? String(visibleIntersections.get(node).effectiveOpacity)
          : child === localModel[0] && property === "filter"
            ? "none"
            : style(child, property),
      {
        ...metrics,
        cssVisualViewport: {
          pageX: left,
          pageY: top,
          clientWidth: right - left,
          clientHeight: bottom - top,
        },
      }
    );
    const viewport = metrics.cssVisualViewport;
    let observedLeft = viewport.pageX;
    let observedTop = viewport.pageY;
    let observedRight = observedLeft + viewport.clientWidth;
    let observedBottom = observedTop + viewport.clientHeight;
    const ancestors = new Set([node.index]);
    let ancestor = byIndex.get(node.parentIndex);
    while (ancestor && !ancestors.has(ancestor.index)) {
      ancestors.add(ancestor.index);
      const box = ancestor.layout?.bounds;
      const client = ancestor.layout?.clientRect;
      const scroll = ancestor.layout?.scrollRect;
      const measured = [box, client, scroll].every(
        (rect) =>
          Array.isArray(rect) &&
          rect.length === 4 &&
          rect.every(Number.isFinite) &&
          rect[2] > 0 &&
          rect[3] > 0
      );
      // Native client/scroll rects use local CSS coordinates. Restrict this
      // exemption to matching borderless boxes; transformed or bordered boxes
      // need additional coordinate evidence before they can remove comparisons.
      if (
        measured &&
        client[0] === 0 &&
        client[1] === 0 &&
        client[2] === box[2] &&
        client[3] === box[3] &&
        scroll[0] >= 0 &&
        scroll[1] >= 0
      ) {
        for (const [axis, offset, size] of [
          ["x", 0, 2],
          ["y", 1, 3],
        ]) {
          const overflow = style(ancestor, `overflow-${axis}`) || style(ancestor, "overflow");
          if (!["auto", "scroll", "overlay"].includes(overflow) || scroll[size] <= client[size])
            continue;
          if (axis === "x") {
            observedLeft = Math.max(observedLeft, box[offset]);
            observedRight = Math.min(observedRight, box[offset] + client[size]);
          } else {
            observedTop = Math.max(observedTop, box[offset]);
            observedBottom = Math.min(observedBottom, box[offset] + client[size]);
          }
        }
      }
      ancestor = byIndex.get(ancestor.parentIndex);
    }
    const complete = localModel.slice(1).every((child) => {
      const painted = potentialPainting(child);
      return (
        !painted ||
        (painted.left >= observedLeft &&
          painted.top >= observedTop &&
          painted.right <= observedRight &&
          painted.bottom <= observedBottom)
      );
    });
    completeGlyphObservations.set(node, complete);
    const stack = [...(glyphChildren.get(node.index) || [])];
    const seen = new Set([node.index]);
    const graphicNodes = new Set([
      "span",
      "div",
      "svg",
      "g",
      "path",
      "circle",
      "ellipse",
      "rect",
      "line",
      "polyline",
      "polygon",
      "use",
      "img",
    ]);
    while (stack.length) {
      const child = stack.pop();
      if (seen.has(child.index)) return null;
      seen.add(child.index);
      // Nonpainting wrappers still connect their visible text and glyph descendants.
      stack.push(...(glyphChildren.get(child.index) || []));
      if (!visibleIntersections.has(child)) continue;
      // Text (including SVG text and generated content) keeps typography checks.
      if (!graphicNodes.has(child.nodeName)) return null;
      const childBounds = child.layout?.bounds;
      if (
        !Array.isArray(childBounds) ||
        childBounds.length !== 4 ||
        !childBounds.every(Number.isFinite)
      )
        return null;
      const [left, top, childWidth, childHeight] = childBounds;
      geometry.push([child.nodeName, left - x, top - y, childWidth, childHeight]);
    }
    return JSON.stringify(geometry);
  };

  const typographyProperties = new Set([
    "font-size",
    "font-weight",
    "line-height",
    "color",
    "letter-spacing",
    "text-transform",
    "text-decoration-line",
  ]);
  const signatures = [
    {
      name: "heading",
      match: (node) => /^h[1-6]$/.test(node.nodeName),
      properties: [
        "font-size",
        "font-weight",
        "line-height",
        "color",
        "letter-spacing",
        "text-transform",
        "text-decoration-line",
        "opacity",
      ],
    },
    {
      name: "button",
      match: (node) => node.nodeName === "button",
      properties: [
        "height",
        "min-height",
        "max-height",
        "padding-top",
        "padding-right",
        "padding-bottom",
        "padding-left",
        "font-size",
        "font-weight",
        "border-radius",
        "border-top-width",
        "border-top-style",
        "border-top-color",
        "background-color",
        "opacity",
      ],
    },
    {
      name: "input",
      match: (node) => ["input", "select", "textarea"].includes(node.nodeName),
      properties: [
        "height",
        "min-height",
        "max-height",
        "padding-top",
        "padding-right",
        "padding-bottom",
        "padding-left",
        "font-size",
        "border-radius",
        "border-top-width",
        "background-color",
        "opacity",
      ],
    },
  ];
  for (const group of signatures) {
    const byIdentity = new Map();
    for (const node of visibleNodes.filter(group.match)) {
      const key =
        group.name === "heading"
          ? `${resolveRegion(byIndex.get(node.parentIndex))?.index ?? "document"}:${declaredComponentVariantIdentity(node, group.name)}`
          : declaredComponentVariantIdentity(
              node,
              group.name,
              focusedBackendNodeIds.has(node.backendNodeId),
              currentCalendarDate(node),
              calendarSelection(node)
            );
      if (!byIdentity.has(key)) byIdentity.set(key, []);
      byIdentity.get(key).push(node);
    }
    for (const nodes of byIdentity.values()) {
      if (nodes.length < 2) continue;
      const glyphGeometry = new Map(nodes.map((node) => [node, fixedControlGlyphGeometry(node)]));
      const glyphOnly =
        group.name === "button" && [...glyphGeometry.values()].every((value) => value !== null);
      const properties = glyphOnly
        ? [
            ...group.properties.filter(
              (property) => !["font-size", "font-weight"].includes(property)
            ),
            "control-root-geometry",
            "glyph-geometry",
          ]
        : group.properties;
      const signatureValue = (node, property) =>
        property === "glyph-geometry"
          ? glyphGeometry.get(node)
          : property === "control-root-geometry"
            ? JSON.stringify(node.layout.bounds.slice(2))
            : property === "height" && node.intrinsicHeight === true
              ? "auto"
              : style(node, property);
      for (const property of properties) {
        // Root geometry remains measurable at viewport edges. Only the
        // descendant shape needs a complete viewport observation; touch padding
        // and local CSS clipping cannot exempt fully observed glyphs.
        const comparedNodes =
          property === "glyph-geometry"
            ? nodes.filter((node) => completeGlyphObservations.get(node))
            : typographyProperties.has(property)
              ? nodes.filter(withinTypographyScope)
              : nodes;
        const counts = new Map();
        for (const node of comparedNodes) {
          const value = signatureValue(node, property);
          counts.set(value, (counts.get(value) || 0) + 1);
        }
        if (counts.size < 2) continue;
        const majority = [...counts.entries()].sort(
          (left, right) => right[1] - left[1] || left[0].localeCompare(right[0])
        )[0][0];
        for (const node of comparedNodes.filter(
          (candidate) => signatureValue(candidate, property) !== majority
        )) {
          addIssue(
            consistency,
            issue(
              "visual-variance",
              node,
              property === "glyph-geometry"
                ? "Control glyph geometry differs from the repeated component baseline."
                : property === "control-root-geometry"
                  ? "Control root geometry differs from the repeated component baseline."
                  : `${group.name === "heading" ? node.nodeName : group.name} ${property}: ${signatureValue(
                      node,
                      property
                    )} differs from ${majority}.`
            ),
            "consistency"
          );
        }
      }
    }
  }

  const containerNames = new Set([
    "div",
    "section",
    "article",
    "aside",
    "main",
    "header",
    "footer",
  ]);
  const repeatedContainers = new Map();
  for (const node of visibleNodes.filter((candidate) => containerNames.has(candidate.nodeName))) {
    const identity = repeatedContainerIdentity(node);
    if (!identity) continue;
    if (!repeatedContainers.has(identity)) repeatedContainers.set(identity, []);
    repeatedContainers.get(identity).push({
      node,
      top: parsePixels(style(node, "padding-top")),
      right: parsePixels(style(node, "padding-right")),
      bottom: parsePixels(style(node, "padding-bottom")),
      left: parsePixels(style(node, "padding-left")),
    });
  }
  for (const rows of repeatedContainers.values()) {
    for (const [axis, start, end] of [
      ["vertical", "top", "bottom"],
      ["horizontal", "left", "right"],
    ]) {
      const counts = new Map();
      for (const row of rows) {
        const key = JSON.stringify([row[start], row[end]]);
        counts.set(key, (counts.get(key) || 0) + 1);
      }
      const majority = [...counts.entries()].sort(
        (leftEntry, rightEntry) =>
          rightEntry[1] - leftEntry[1] || leftEntry[0].localeCompare(rightEntry[0])
      )[0];
      if (!majority || majority[1] < 2 || majority[1] <= rows.length / 2) continue;
      const [baselineStart, baselineEnd] = JSON.parse(majority[0]);
      if (Math.abs(baselineStart - baselineEnd) > 4) continue;
      for (const row of rows) {
        if (
          JSON.stringify([row[start], row[end]]) === majority[0] ||
          row[start] <= 4 ||
          row[end] <= 4 ||
          Math.abs(row[start] - row[end]) <= 4
        )
          continue;
        addIssue(
          asymmetry,
          issue(
            "asymmetric-padding",
            row.node,
            `${axis}: ${start}=${row[start]}px ${end}=${row[end]}px differs from repeated component baseline ${baselineStart}px/${baselineEnd}px`
          ),
          "asymmetry"
        );
      }
    }
  }

  const alignmentParent = (node) => {
    const classes = node.attributes.class || "";
    return (
      ["main", "section", "article"].includes(node.nodeName) ||
      /(panel|drawer|sheet|column|body|content|list)/i.test(classes)
    );
  };
  for (const parent of visibleNodes.filter(alignmentParent)) {
    const children = (byParent.get(parent.index) || []).filter((node) => {
      // Positioned overlays do not participate in their parent's normal flow.
      // Relative and sticky children still do, as do unknown position values.
      if (["absolute", "fixed"].includes(style(node, "position"))) return false;
      const intersection = visibleIntersections.get(node);
      return (
        intersection.right - intersection.left >= 8 && intersection.bottom - intersection.top >= 8
      );
    });
    if (children.length < 3) continue;
    for (const [edge, offset] of [
      ["left", 0],
      ["right", 0],
    ]) {
      const values = children.map((node) => {
        const intersection = visibleIntersections.get(node);
        return {
          node,
          value: Math.round(edge === "left" ? intersection.left : intersection.right + offset),
        };
      });
      const buckets = new Map();
      for (const item of values) buckets.set(item.value, (buckets.get(item.value) || 0) + 1);
      const majority = [...buckets.entries()].sort(
        (left, right) => right[1] - left[1] || left[0] - right[0]
      )[0];
      if (!majority || majority[1] < 2) continue;
      for (const item of values) {
        const delta = Math.abs(item.value - majority[0]);
        if (delta >= 2)
          addIssue(
            edgeAlignment,
            issue(
              "stacked-sibling-edge",
              item.node,
              `${edge} edge differs from sibling majority by ${delta}px.`
            ),
            "edge-alignment"
          );
      }
    }
  }

  return {
    viewport: {
      inner_width: Math.round(viewport.clientWidth),
      client_width: Math.round(metrics.cssLayoutViewport.clientWidth),
      scroll_width: Math.max(
        Math.round(metrics.cssLayoutViewport.clientWidth),
        Math.ceil(metrics.cssContentSize.width)
      ),
    },
    hierarchy,
    edge_alignment: edgeAlignment,
    consistency,
    asymmetry,
  };
}

function nativeViewport(model) {
  // Blink's document layout box is the full viewport, even when a reserved
  // gutter or visible scrollbar reduces both protocol viewport client widths.
  const document = model.find((node) => node.parentIndex === -1 && node.nodeName === "#document");
  const bounds = document?.layout?.bounds;
  if (
    !Array.isArray(bounds) ||
    bounds.length !== 4 ||
    !bounds.every(Number.isFinite) ||
    bounds[2] <= 0 ||
    bounds[3] <= 0
  )
    throw new Error("DOM snapshot omitted native document viewport bounds");
  return { clientWidth: bounds[2], clientHeight: bounds[3] };
}

function pageIdentity(frameTree, metrics, viewport) {
  const frame = frameTree.frameTree?.frame;
  if (!frame?.id || !frame.loaderId || typeof frame.url !== "string")
    throw new Error("browser omitted main-frame identity");
  return {
    target_id: null,
    main_frame_id: frame.id,
    loader_id: frame.loaderId,
    final_url: frame.url,
    css_viewport: {
      inner_width: Math.round(viewport.clientWidth),
      inner_height: Math.round(viewport.clientHeight),
      client_width: Math.round(metrics.cssLayoutViewport.clientWidth),
      client_height: Math.round(metrics.cssLayoutViewport.clientHeight),
      scroll_width: Math.max(
        Math.round(metrics.cssLayoutViewport.clientWidth),
        Math.ceil(metrics.cssContentSize.width)
      ),
      scroll_height: Math.max(
        Math.round(metrics.cssLayoutViewport.clientHeight),
        Math.ceil(metrics.cssContentSize.height)
      ),
      device_scale_factor: 1,
      scroll_x: Math.round(metrics.cssVisualViewport.pageX),
      scroll_y: Math.round(metrics.cssVisualViewport.pageY),
      visual_scale: metrics.cssVisualViewport.scale,
      page_zoom: metrics.cssVisualViewport.zoom || 1,
    },
  };
}

const KEYBOARD_EVENT_BUDGET = 8192;
const KEY_DEFINITIONS = Object.freeze({
  Escape: Object.freeze({ code: "Escape", windowsVirtualKeyCode: 27 }),
  " ": Object.freeze({ code: "Space", windowsVirtualKeyCode: 32, text: " " }),
  Enter: Object.freeze({ code: "Enter", windowsVirtualKeyCode: 13, text: "\r" }),
  ArrowDown: Object.freeze({ code: "ArrowDown", windowsVirtualKeyCode: 40 }),
  ArrowLeft: Object.freeze({ code: "ArrowLeft", windowsVirtualKeyCode: 37 }),
  ArrowRight: Object.freeze({ code: "ArrowRight", windowsVirtualKeyCode: 39 }),
  ArrowUp: Object.freeze({ code: "ArrowUp", windowsVirtualKeyCode: 38 }),
  Tab: Object.freeze({ code: "Tab", windowsVirtualKeyCode: 9 }),
  Shift: Object.freeze({ code: "ShiftLeft", windowsVirtualKeyCode: 16 }),
});

async function dispatchKeyboardKey(client, key, budget, modifiers = 0) {
  if (budget.remaining < 1) return false;
  budget.remaining -= 1;
  const definition = KEY_DEFINITIONS[key];
  if (!definition) throw new Error(`unsupported composite keyboard probe key: ${key}`);
  const event = {
    key,
    code: definition.code,
    windowsVirtualKeyCode: definition.windowsVirtualKeyCode,
    // Native key codes are OS-specific; Windows codes can activate browser
    // chrome on macOS. Let Chromium derive them from the portable metadata.
    modifiers,
  };
  // Text keys need a character-producing keyDown: native buttons activate
  // from the keypress that rawKeyDown never generates.
  const down = definition.text
    ? { type: "keyDown", text: definition.text, unmodifiedText: definition.text }
    : { type: "rawKeyDown" };
  await client.send("Input.dispatchKeyEvent", { ...down, ...event });
  await client.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    ...event,
    modifiers: key === "Shift" ? 0 : modifiers,
  });
  await client.send("Runtime.evaluate", { expression: "void 0", returnByValue: true });
  return true;
}

async function focusedBackendNodeId(client, executionContextId) {
  const focused = await client.send("Runtime.evaluate", {
    expression: "document.activeElement",
    contextId: executionContextId,
    objectGroup: "pm-composite-keyboard-probe",
    returnByValue: false,
    silent: true,
  });
  if (!focused.result?.objectId || focused.exceptionDetails) return null;
  try {
    const described = await client.send("DOM.describeNode", {
      objectId: focused.result.objectId,
      depth: 0,
    });
    return Number.isInteger(described.node?.backendNodeId) ? described.node.backendNodeId : null;
  } finally {
    await client.send("Runtime.releaseObject", { objectId: focused.result.objectId });
  }
}

function activeDescendantBackendNodeId(axNode) {
  const property = (axNode?.properties || []).find((item) => item.name === "activedescendant");
  const related = property?.value?.relatedNodes;
  const backendNodeId = Array.isArray(related) ? related[0]?.backendDOMNodeId : null;
  return Number.isInteger(backendNodeId) ? backendNodeId : null;
}

async function axNode(client, backendNodeId) {
  const partialTree = await client.send("Accessibility.getPartialAXTree", {
    backendNodeId,
    fetchRelatives: false,
  });
  return (partialTree.nodes || []).find((item) => item.backendDOMNodeId === backendNodeId);
}

async function compositeFocusState(client, executionContextId, candidate) {
  const [focusedBackendNodeIdValue, owner] = await Promise.all([
    focusedBackendNodeId(client, executionContextId),
    axNode(client, candidate.owner_backend_node_id),
  ]);
  return {
    activeDescendantBackendNodeId: activeDescendantBackendNodeId(owner),
    focusedBackendNodeId: focusedBackendNodeIdValue,
  };
}

function focusedCompositeMember(state, candidate, members) {
  if (members.has(state.focusedBackendNodeId)) return state.focusedBackendNodeId;
  if (
    state.focusedBackendNodeId === candidate.owner_backend_node_id &&
    members.has(state.activeDescendantBackendNodeId)
  )
    return state.activeDescendantBackendNodeId;
  return null;
}

async function entryHasDocumentKeyboardReach(
  client,
  executionContextId,
  entryBackendNodeId,
  entryProbe,
  budget,
  memberBackendNodeIds = new Set(),
  ownerBackendNodeId = entryBackendNodeId,
  observedEntryMembers = new Set(),
  requireExitAndReturn = false
) {
  const groupBackendNodeIds = new Set([...memberBackendNodeIds, ownerBackendNodeId]);
  const focusInsideLiveOwner = () =>
    callOnNode(
      client,
      executionContextId,
      ownerBackendNodeId,
      "function () { return this.isConnected ? this.contains(this.ownerDocument.activeElement) : null; }"
    );
  // Keep a conditional popup alive while proving its native exit/return.
  // An outside predecessor can dismiss it before its entry node is tested.
  const firstLeave = entryProbe?.preferred_exit_modifiers === 8 ? 8 : 0;
  for (const [leaveModifiers, returnModifiers] of [
    [firstLeave, firstLeave === 8 ? 0 : 8],
    [firstLeave === 8 ? 0 : 8, firstLeave],
  ]) {
    await client.send("DOM.focus", { backendNodeId: entryBackendNodeId });
    const initialFocus = await focusedBackendNodeId(client, executionContextId);
    if (initialFocus !== entryBackendNodeId && !groupBackendNodeIds.has(initialFocus)) continue;
    if (!(await dispatchKeyboardKey(client, "Tab", budget, leaveModifiers))) return false;
    const departed = await focusedBackendNodeId(client, executionContextId);
    if (departed === entryBackendNodeId || groupBackendNodeIds.has(departed)) continue;
    // Frozen date coverage may omit newly displayed dates. Only a native
    // focus outside the complete live grid establishes document departure.
    if (requireExitAndReturn && (await focusInsideLiveOwner()) !== false) continue;
    if (!(await dispatchKeyboardKey(client, "Tab", budget, returnModifiers))) return false;
    const returnedFocus = await focusedBackendNodeId(client, executionContextId);
    if (
      returnedFocus === entryBackendNodeId ||
      groupBackendNodeIds.has(returnedFocus) ||
      (requireExitAndReturn && (await focusInsideLiveOwner()) === true)
    ) {
      if (memberBackendNodeIds.has(returnedFocus)) observedEntryMembers.add(returnedFocus);
      return true;
    }
  }
  if (requireExitAndReturn) return false;
  if (
    entryProbe &&
    entryProbe.from_backend_node_id !== entryBackendNodeId &&
    !groupBackendNodeIds.has(entryProbe.from_backend_node_id)
  ) {
    await client.send("DOM.focus", { backendNodeId: entryProbe.from_backend_node_id });
    const focusedFrom = await focusedBackendNodeId(client, executionContextId);
    if (focusedFrom === entryProbe.from_backend_node_id) {
      if (!(await dispatchKeyboardKey(client, "Tab", budget, entryProbe.modifiers))) return false;
      const focusedAfterTab = await focusedBackendNodeId(client, executionContextId);
      if (focusedAfterTab === entryBackendNodeId || groupBackendNodeIds.has(focusedAfterTab)) {
        if (memberBackendNodeIds.has(focusedAfterTab)) observedEntryMembers.add(focusedAfterTab);
        return true;
      }
    }
    // A redirected predecessor cannot establish document keyboard entry.
    // The live widget's exit/return paths above remain independently required.
  }
  return false;
}

const COMPOSITE_RESTORE_KEYS = Object.freeze({ radiogroup: " ", tablist: "Enter" });

// Calls one function on a backend node in the probe world and releases the
// handle; a node the browser cannot resolve yields undefined.
async function callOnNode(client, executionContextId, backendNodeId, functionDeclaration, args) {
  const resolved = await client.send("DOM.resolveNode", {
    backendNodeId,
    executionContextId,
    objectGroup: "pm-composite-keyboard-probe",
  });
  const objectId = resolved?.object?.objectId;
  if (!objectId) return undefined;
  try {
    const called = await client.send("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration,
      arguments: args,
      returnByValue: true,
      silent: true,
    });
    return called?.result?.value;
  } finally {
    await client.send("Runtime.releaseObject", { objectId }).catch(() => {});
  }
}

async function nodeConnected(client, executionContextId, backendNodeId) {
  try {
    const connected = await callOnNode(
      client,
      executionContextId,
      backendNodeId,
      "function () { return this.isConnected; }"
    );
    return connected !== false;
  } catch {
    return false;
  }
}

async function liveElementResolver(client) {
  const { root } = await client.send("DOM.getDocument", { depth: -1, pierce: false });
  const elementChildren = new Map();
  const childrenOf = (node) => {
    if (!elementChildren.has(node))
      elementChildren.set(
        node,
        (node.children || []).filter((child) => child.nodeType === 1)
      );
    return elementChildren.get(node);
  };
  return (path) => {
    let node = root;
    for (const [name, position] of path) {
      const element = node ? childrenOf(node)[position] : undefined;
      if (String(element?.localName || element?.nodeName || "").toLowerCase() !== name) return null;
      node = element;
    }
    return Number.isInteger(node?.backendNodeId) ? node.backendNodeId : null;
  };
}

async function liveAxNode(client, backendNodeId) {
  try {
    return await axNode(client, backendNodeId);
  } catch {
    return undefined;
  }
}

function candidateNodeIds(candidate) {
  return new Set([
    candidate.owner_backend_node_id,
    ...candidate.member_backend_node_ids,
    ...(candidate.selected_backend_node_ids ?? []),
    ...candidate.entry_backend_node_ids,
    ...Object.values(candidate.entry_probes).map((probe) => probe.from_backend_node_id),
    ...(candidate.popup_trigger_backend_node_id ? [candidate.popup_trigger_backend_node_id] : []),
  ]);
}

// Map a remounted widget's frozen nodes to live replacements in the same
// place with the same accessible role and name. Observed members still
// certify the frozen control rows through frozen_by_live.
async function remapCompositeCandidate(client, candidate, frozenNode, resolve) {
  const originalId = (id) => candidate.frozen_by_live?.get(id) ?? id;
  const live = new Map();
  for (const id of candidateNodeIds(candidate)) {
    const path = frozenNode(originalId(id))?.path;
    const replacement = path ? resolve(path) : null;
    if (replacement !== null) live.set(id, replacement);
  }
  const map = (items) => items.map((id) => live.get(id)).filter((id) => id !== undefined);
  const members = map(candidate.member_backend_node_ids);
  if (
    !live.has(candidate.owner_backend_node_id) ||
    members.length !== candidate.member_backend_node_ids.length
  )
    return null;
  const identities = await Promise.all(
    [candidate.owner_backend_node_id, ...candidate.member_backend_node_ids].map(async (id) => {
      const identity = frozenNode(originalId(id)).identity;
      return Boolean(identity) && axIdentity(await liveAxNode(client, live.get(id))) === identity;
    })
  );
  if (identities.includes(false)) return null;
  const entryProbes = {};
  for (const [entry, probe] of Object.entries(candidate.entry_probes)) {
    if (live.has(Number(entry)) && live.has(probe.from_backend_node_id))
      entryProbes[live.get(Number(entry))] = {
        ...probe,
        from_backend_node_id: live.get(probe.from_backend_node_id),
      };
  }
  return {
    ...candidate,
    owner_backend_node_id: live.get(candidate.owner_backend_node_id),
    member_backend_node_ids: members,
    selected_backend_node_ids: map(candidate.selected_backend_node_ids ?? []),
    entry_backend_node_ids: map(candidate.entry_backend_node_ids),
    entry_probes: entryProbes,
    ...(candidate.popup_trigger_backend_node_id
      ? {
          popup_trigger_backend_node_id: live.get(candidate.popup_trigger_backend_node_id),
        }
      : {}),
    frozen_by_live: new Map([...live].map(([prior, current]) => [current, originalId(prior)])),
  };
}

async function remapCalendarCandidate(client, contextId, candidate, frozenNode) {
  const originalId = (id) => candidate.frozen_by_live?.get(id) ?? id;
  const ownerId = originalId(candidate.owner_backend_node_id);
  const scopeId = originalId(candidate.calendar_scope_backend_node_id);
  const owner = frozenNode(ownerId);
  const scope = frozenNode(scopeId);
  if (!owner?.path || !scope?.path || !scope.identity) return null;
  const resolve = await liveElementResolver(client);
  const liveOwner = resolve(owner.path);
  const liveScope = resolve(scope.path);
  if (liveOwner === null || liveScope === null) return null;
  const styles = candidate.calendar_computed_styles;
  const [snapshot, axTree, metrics] = await Promise.all([
    client.send("DOMSnapshot.captureSnapshot", { computedStyles: styles }),
    client.send("Accessibility.getFullAXTree"),
    client.send("Page.getLayoutMetrics"),
  ]);
  const axById = new Map(axTree.nodes.map((node) => [node.nodeId, node]));
  const axByBackend = new Map(
    axTree.nodes.filter((node) => !node.ignored).map((node) => [node.backendDOMNodeId, node])
  );
  const liveGrid = axByBackend.get(liveOwner);
  if (
    String(valueOf(liveGrid?.role) || "").toLowerCase() !== "grid" ||
    axIdentity(axByBackend.get(liveScope)) !== scope.identity
  )
    return null;
  const visited = new Set();
  let ancestor = liveGrid;
  while (ancestor && ancestor.backendDOMNodeId !== liveScope && !visited.has(ancestor.nodeId)) {
    visited.add(ancestor.nodeId);
    ancestor = axById.get(ancestor.parentId);
  }
  if (ancestor?.backendDOMNodeId !== liveScope) return null;
  const model = snapshotNodeModel(snapshot);
  const styleIndex = new Map(styles.map((name, index) => [name, index]));
  const style = (node, name) => node.layout?.styles?.[styleIndex.get(name)] || "";
  const visibility = createVisibilityEvaluator(model, style, metrics);
  const frozenByDay = new Map(
    Object.entries(candidate.calendar_days).map(([id, day]) => [day, Number(id)])
  );
  const frozenByLive = new Map([
    [liveOwner, ownerId],
    [liveScope, scopeId],
  ]);
  const members = [];
  const liveDates = dateGridButtons(model);
  for (const entry of liveDates.values()) {
    if (entry.grid.backendNodeId !== liveOwner || !frozenByDay.has(entry.day)) continue;
    const prior = frozenByDay.get(entry.day);
    const live = axByBackend.get(entry.button.backendNodeId);
    if (
      !live ||
      axIdentity(live) !== frozenNode(prior)?.identity ||
      disabledControl(entry.button, axProperties(live))
    )
      return null;
    if (!visibility(entry.button)) continue;
    members.push(entry.button.backendNodeId);
    frozenByLive.set(entry.button.backendNodeId, prior);
  }
  const liveCandidate = { ...candidate, owner_backend_node_id: liveOwner };
  const state = await compositeFocusState(client, contextId, liveCandidate);
  const focused = focusedCompositeMember(state, liveCandidate, new Set(members));
  if (focused === null) return null;
  const focusedNode = liveDates.get(focused).button;
  await verifyAssertionHitTargets(
    client,
    [{ node: focusedNode, label: "remounted date focus" }],
    model,
    style,
    metrics,
    visibility
  );
  return {
    ...candidate,
    owner_backend_node_id: liveOwner,
    calendar_scope_backend_node_id: liveScope,
    member_backend_node_ids: members,
    frozen_by_live: frozenByLive,
  };
}

// A remounted previous tab stop also detaches the candidate: its entry probe
// would otherwise focus a stale node and skip an intact widget.
async function candidateDetached(client, executionContextId, candidate) {
  const connected = await Promise.all(
    [...candidateNodeIds(candidate)].map((id) => nodeConnected(client, executionContextId, id))
  );
  return connected.includes(false);
}

// Capture a tab reached during a native arrow even when its activation moves
// focus onward before a protocol poll. This isolated-world listener only reads
// focus events; it never changes the page or grants evidence to DOM.focus.
// Restrict transient identity to simple named tabs whose DOM name agrees with AX.
async function observeTransientTabFocus(
  client,
  executionContextId,
  candidate,
  members,
  frozenNode
) {
  const armed = [];
  if (candidate.owner_role !== "tablist")
    return { start: async () => {}, read: async () => [], close: async () => {} };
  try {
    for (const member of members) {
      const frozen = frozenNode(candidate.frozen_by_live?.get(member) ?? member);
      const live = await liveAxNode(client, member);
      if (!frozen?.identity || axIdentity(live) !== frozen.identity) continue;
      const name = String(valueOf(live?.name) || "");
      const installed = await callOnNode(
        client,
        executionContextId,
        member,
        `function (name, backendNodeId) {
          const normalized = value => String(value || "").replace(/\\s+/g, " ").trim();
          if (this.getAttribute("role") !== "tab" || this.hasAttribute("aria-labelledby") ||
              this.querySelector("[aria-labelledby], input, select, textarea, [contenteditable]") ||
              normalized(this.getAttribute("aria-label") || this.textContent) !== name ||
              !this.isConnected || this.disabled || this.getAttribute("aria-disabled") === "true") return false;
          const signature = () => JSON.stringify([this.getAttribute("role"), this.getAttribute("aria-label"),
            this.getAttribute("aria-labelledby"), this.textContent, this.innerHTML, this.disabled, this.getAttribute("aria-disabled")]);
          const initial = signature();
          const record = {seen: false, active: false, initial, signature, backendNodeId};
          record.listener = event => {
            if (record.active && event.isTrusted && event.target === this && document.activeElement === this &&
                this.isConnected && !this.closest('[aria-hidden="true"], [inert], [hidden]') && signature() === initial) record.seen = true;
          };
          globalThis.__pmTransientTabFocus ??= new Map();
          if (globalThis.__pmTransientTabFocus.has(this)) return false;
          globalThis.__pmTransientTabFocus.set(this, record);
          this.addEventListener("focus", record.listener, true);
          return true;
        }`,
        [{ value: name }, { value: member }]
      );
      if (installed === true) armed.push(member);
    }
  } catch {
    // Any partial setup still returns a cleanup function; absence fails closed.
  }
  const evaluate = async (expression) => {
    const result = await client.send("Runtime.evaluate", {
      expression,
      contextId: executionContextId,
      returnByValue: true,
      silent: true,
    });
    if (result.exceptionDetails) throw new Error("transient tab observation failed");
    return result.result?.value;
  };
  return {
    async start() {
      if (armed.length === 0) return;
      await evaluate(
        `(() => { for (const record of globalThis.__pmTransientTabFocus?.values() ?? []) {record.seen = false; record.active = true;} })()`
      );
    },
    async read() {
      if (armed.length === 0) return [];
      const ids = await evaluate(`(() => {
        const reached = [];
        for (const [node, record] of globalThis.__pmTransientTabFocus ?? []) {
          record.active = false;
          if (record.seen && node.isConnected && record.signature() === record.initial) reached.push(record.backendNodeId);
        }
        return reached;
      })()`);
      const reached = [];
      for (const id of Array.isArray(ids) ? ids : []) {
        if (!armed.includes(id)) continue;
        const frozen = frozenNode(candidate.frozen_by_live?.get(id) ?? id);
        const live = await liveAxNode(client, id);
        // Activation can hide an unchanged tab behind a new modal. Only the
        // event-time complete DOM signature can retain that ignored AX node.
        if (live?.ignored === true || (frozen?.identity && axIdentity(live) === frozen.identity))
          reached.push(id);
      }
      return reached;
    },
    async close() {
      await evaluate(`(() => {
        for (const [node, record] of globalThis.__pmTransientTabFocus ?? []) node.removeEventListener("focus", record.listener, true);
        globalThis.__pmTransientTabFocus?.clear();
      })()`).catch(() => {});
    },
  };
}

async function probeCompositeCandidate(
  client,
  executionContextId,
  candidate,
  budget,
  observedGlobal,
  frozenNode,
  ownedPopups
) {
  const calendarTargets = candidate.calendar_days
    ? new Set(Object.keys(candidate.calendar_days).map(Number))
    : null;
  // Reaching dates is provisional until the resulting live calendar still
  // permits a native document exit and return after arrow-driven changes.
  const observed = calendarTargets ? new Set() : observedGlobal;
  for (const originalEntryBackendNodeId of candidate.entry_backend_node_ids) {
    let entryBackendNodeId = originalEntryBackendNodeId;
    let liveCandidate = candidate;
    let members = new Set(candidate.member_backend_node_ids);
    let documentReachable = false;
    const observedEntryMembers = new Set();
    try {
      if (candidate.popup_requires_owned_reentry) {
        const reopened = await reopenPopupThroughKeyboard(
          client,
          executionContextId,
          candidate,
          budget,
          frozenNode
        );
        if (!reopened) continue;
        liveCandidate = reopened;
        members = new Set(reopened.member_backend_node_ids);
        const focused = await focusedBackendNodeId(client, executionContextId);
        entryBackendNodeId = focused;
        if (members.has(focused)) observedEntryMembers.add(focused);
        documentReachable = true;
      } else
        documentReachable = await entryHasDocumentKeyboardReach(
          client,
          executionContextId,
          entryBackendNodeId,
          candidate.entry_probes[entryBackendNodeId],
          budget,
          members,
          candidate.owner_backend_node_id,
          observedEntryMembers,
          candidate.owner_role === "grid"
        );
    } catch {
      continue;
    }
    if (!documentReachable) continue;
    // Leaving a combobox closes its popup; keyboard re-entry can remount the
    // same options. Keep the proven input/entry node, and rebind only through
    // the existing frozen path plus exact accessible role/name checks.
    if (
      !candidate.popup_requires_owned_reentry &&
      (await candidateDetached(client, executionContextId, candidate))
    ) {
      const resolve = await liveElementResolver(client);
      const replacement = await remapCompositeCandidate(client, candidate, frozenNode, resolve);
      if (
        !replacement ||
        replacement.owner_backend_node_id !== candidate.owner_backend_node_id ||
        !replacement.entry_backend_node_ids.includes(entryBackendNodeId)
      )
        continue;
      liveCandidate = replacement;
      members = new Set(replacement.member_backend_node_ids);
    }
    // An owner can delegate native Tab entry to a tab with tabindex -1.
    // Preserve that observed member even when arrows cannot move farther in
    // one direction. Programmatic focus alone never populates this set.
    for (const member of observedEntryMembers) {
      if (!members.has(member)) continue;
      const original = liveCandidate.frozen_by_live?.get(member) ?? member;
      const frozen = frozenNode(original);
      if (!frozen?.identity || !(await nodeConnected(client, executionContextId, member))) continue;
      if (axIdentity(await liveAxNode(client, member)) === frozen.identity) observed.add(original);
    }
    const focusObservation = await observeTransientTabFocus(
      client,
      executionContextId,
      liveCandidate,
      members,
      frozenNode
    );
    try {
      for (const key of COMPOSITE_ARROW_KEYS[candidate.owner_role]) {
        try {
          // Owned popups continue from native reopening and preceding arrows.
          // Resetting to the frozen owner can invent an unreachable entry path.
          if (!candidate.popup_requires_owned_reentry && candidate.owner_role !== "grid")
            await client.send("DOM.focus", { backendNodeId: entryBackendNodeId });
          let state = await compositeFocusState(client, executionContextId, liveCandidate);
          let previous = focusedCompositeMember(state, liveCandidate, members);
          for (let step = 0; step < (calendarTargets?.size ?? members.size); step += 1) {
            if (liveCandidate.calendar_days) {
              const frozen = liveCandidate.frozen_by_live?.get(previous) ?? previous;
              const day = liveCandidate.calendar_days[frozen];
              const horizontal = liveCandidate.calendar_rtl ? -1 : 1;
              const delta = {
                ArrowRight: horizontal,
                ArrowLeft: -horizontal,
                ArrowDown: 7,
                ArrowUp: -7,
              }[key];
              // Stay within the frozen date range. Native month replacements
              // inside that range require a separately verified identity map.
              if (
                !Number.isFinite(day) ||
                day + delta < liveCandidate.calendar_min_day ||
                day + delta > liveCandidate.calendar_max_day
              )
                break;
            }
            await focusObservation.start();
            let current;
            try {
              if (!(await dispatchKeyboardKey(client, key, budget))) return false;
              // Roving focus libraries commonly defer arrow focus to a timer.
              // Observe actual focus for a bounded window rather than treating
              // the first protocol response as the completed interaction.
              const deadline = Date.now() + 250;
              do {
                try {
                  state = await compositeFocusState(client, executionContextId, liveCandidate);
                  current = focusedCompositeMember(state, liveCandidate, members);
                } catch (error) {
                  if (!calendarTargets) throw error;
                  current = null;
                }
                if (current === null && calendarTargets) {
                  const replacement = await remapCalendarCandidate(
                    client,
                    executionContextId,
                    liveCandidate,
                    frozenNode
                  ).catch(() => null);
                  if (replacement) {
                    liveCandidate = replacement;
                    members = new Set(replacement.member_backend_node_ids);
                    state = await compositeFocusState(client, executionContextId, liveCandidate);
                    current = focusedCompositeMember(state, liveCandidate, members);
                  }
                }
                if (current !== null && current !== previous) break;
                if (Date.now() >= deadline) break;
                await sleep(10);
              } while (true);
            } finally {
              for (const member of await focusObservation.read()) {
                observed.add(liveCandidate.frozen_by_live?.get(member) ?? member);
              }
            }
            if (current === null) break;
            if (calendarTargets) {
              const original = liveCandidate.frozen_by_live?.get(current) ?? current;
              const scope = liveCandidate.calendar_scope_backend_node_id;
              const originalScope = liveCandidate.frozen_by_live?.get(scope) ?? scope;
              const owner = liveCandidate.owner_backend_node_id;
              const originalOwner = liveCandidate.frozen_by_live?.get(owner) ?? owner;
              if (
                axIdentity(await liveAxNode(client, current)) !== frozenNode(original)?.identity ||
                (!liveCandidate.frozen_by_live &&
                  axIdentity(await liveAxNode(client, owner)) !==
                    frozenNode(originalOwner)?.identity) ||
                (scope !== null &&
                  axIdentity(await liveAxNode(client, scope)) !==
                    frozenNode(originalScope)?.identity)
              )
                break;
            }
            if (current === previous) {
              // Native Tab entry already exposes an active sole member. At the
              // end of a one-item list, an arrow may correctly leave it in place.
              if (members.size === 1)
                observed.add(liveCandidate.frozen_by_live?.get(current) ?? current);
              break;
            }
            observed.add(liveCandidate.frozen_by_live?.get(current) ?? current);
            previous = current;
          }
        } catch {
          // A detached or replaced widget cannot certify the frozen control rows.
        }
        if (
          [...(calendarTargets ?? members)].every((member) =>
            observed.has(liveCandidate.frozen_by_live?.get(member) ?? member)
          )
        )
          break;
      }
    } finally {
      await focusObservation.close();
    }
    if (calendarTargets && [...calendarTargets].every((member) => observed.has(member))) {
      let exitVerified = false;
      try {
        const state = await compositeFocusState(client, executionContextId, liveCandidate);
        const focused = state.focusedBackendNodeId;
        if (focusedCompositeMember(state, liveCandidate, members) !== null)
          exitVerified = await entryHasDocumentKeyboardReach(
            client,
            executionContextId,
            focused,
            null,
            budget,
            members,
            liveCandidate.owner_backend_node_id,
            new Set(),
            true
          );
      } catch {
        // A detached state or failed native exit cannot certify these dates.
      }
      if (exitVerified) {
        for (const member of calendarTargets) observedGlobal.add(member);
        return true;
      }
    }
    if (
      candidate.popup_requires_owned_reentry &&
      candidate.member_backend_node_ids.length > 0 &&
      candidate.member_backend_node_ids.every((id) =>
        observed.has(candidate.frozen_by_live?.get(id) ?? id)
      )
    ) {
      const identitiesIntact = (
        await Promise.all(
          [liveCandidate.owner_backend_node_id, ...liveCandidate.member_backend_node_ids].map(
            async (id) => {
              const original = liveCandidate.frozen_by_live?.get(id) ?? id;
              return axIdentity(await liveAxNode(client, id)) === frozenNode(original)?.identity;
            }
          )
        )
      ).every(Boolean);
      if (
        identitiesIntact &&
        (await popupTriggerOwnershipIntact(client, executionContextId, liveCandidate, true))
      ) {
        if (
          liveCandidate.owner_role === "listbox" &&
          !(await verifyPopupOwnerAfterTraversal(client, executionContextId, liveCandidate, budget))
        )
          continue;
        ownedPopups.set(
          candidate.frozen_by_live?.get(candidate.owner_backend_node_id) ??
            candidate.owner_backend_node_id,
          liveCandidate.popup_owner_observation
        );
      }
    }
  }
  return true;
}

async function reopenPopupThroughKeyboard(client, contextId, candidate, budget, frozenNode) {
  const owner = candidate.owner_backend_node_id;
  const trigger = candidate.popup_trigger_backend_node_id;
  const focus = await focusedBackendNodeId(client, contextId);
  if (focus !== owner && !candidate.member_backend_node_ids.includes(focus)) return null;
  if (!(await dispatchKeyboardKey(client, "Escape", budget))) return null;
  const closedDeadline = Date.now() + 1000;
  let closedAx;
  do {
    closedAx = await client.send("Accessibility.getFullAXTree");
    const exposed = closedAx.nodes.some(
      (node) => node.backendDOMNodeId === owner && node.ignored !== true
    );
    if (!exposed) break;
    if (Date.now() >= closedDeadline) return null;
    await sleep(10);
  } while (true);
  const mainCount = closedAx.nodes.filter(
    (node) => node.ignored !== true && valueOf(node.role) === "main"
  ).length;
  const closedById = new Map(closedAx.nodes.map((node) => [node.nodeId, node]));
  const focusedAncestors = new Set();
  for (const focused of closedAx.nodes.filter(
    (node) => node.ignored !== true && axProperties(node).get("focused") === true
  )) {
    const trail = new Set();
    for (
      let node = focused;
      node && !trail.has(node.nodeId);
      node = closedById.get(node.parentId)
    ) {
      trail.add(node.nodeId);
      focusedAncestors.add(node.nodeId);
    }
  }
  const activeModals = closedAx.nodes.filter(
    (node) =>
      node.ignored !== true &&
      ["dialog", "alertdialog"].includes(valueOf(node.role)) &&
      String(valueOf(node.name) || "").trim() &&
      axProperties(node).get("modal") === true &&
      focusedAncestors.has(node.nodeId)
  );
  if (mainCount !== 1 && !(mainCount === 0 && activeModals.length === 1)) return null;
  const triggerNode = await liveAxNode(client, trigger);
  const triggerRole = candidate.owner_role === "listbox" ? "combobox" : "button";
  if (
    triggerNode?.ignored === true ||
    valueOf(triggerNode?.role) !== triggerRole ||
    !String(valueOf(triggerNode?.name) || "").trim() ||
    String(valueOf(triggerNode?.name) || "").length > 1000
  )
    return null;
  const triggerIdentity = axIdentity(triggerNode);
  if (
    candidate.owner_role === "menu" &&
    triggerIdentity !== JSON.stringify(["button", candidate.popup_name])
  )
    return null;
  if (!(await popupTriggerOwnershipIntact(client, contextId, candidate, false))) return null;
  if ((await focusedBackendNodeId(client, contextId)) !== trigger) return null;
  if (!(await entryHasDocumentKeyboardReach(client, contextId, trigger, undefined, budget)))
    return null;
  for (const key of ["ArrowDown", "Enter", " "]) {
    if ((await focusedBackendNodeId(client, contextId)) !== trigger) return null;
    if (key !== "ArrowDown" && (await restoreSubmitsForm(client, contextId, trigger, key)))
      continue;
    if (
      axIdentity(await liveAxNode(client, trigger)) !== triggerIdentity ||
      !(await popupTriggerOwnershipIntact(client, contextId, candidate, false))
    )
      return null;
    if (!(await dispatchKeyboardKey(client, key, budget))) return null;
    const reopened = await waitForReopenedPopup(client, contextId, candidate, trigger, frozenNode);
    if (reopened)
      return {
        ...reopened,
        popup_owner_observation: {
          role: triggerRole,
          name: String(valueOf(triggerNode.name) || ""),
          locator: candidate.popup_trigger_locator,
        },
        popup_trigger_identity: triggerIdentity,
      };
  }
  return null;
}

// Re-expose the native combobox after traversal to verify that its observed
// accessible name did not drift while the background owner was AX-hidden.
async function verifyPopupOwnerAfterTraversal(client, contextId, candidate, budget) {
  const focus = await focusedBackendNodeId(client, contextId);
  if (
    focus !== candidate.owner_backend_node_id &&
    !candidate.member_backend_node_ids.includes(focus)
  )
    return false;
  if (!(await dispatchKeyboardKey(client, "Escape", budget))) return false;
  const deadline = Date.now() + 1000;
  do {
    const owner = await liveAxNode(client, candidate.owner_backend_node_id);
    if (!owner || owner.ignored === true) {
      const trigger = await liveAxNode(client, candidate.popup_trigger_backend_node_id);
      if (
        trigger?.ignored !== true &&
        axIdentity(trigger) === candidate.popup_trigger_identity &&
        (await focusedBackendNodeId(client, contextId)) ===
          candidate.popup_trigger_backend_node_id &&
        (await popupTriggerOwnershipIntact(client, contextId, candidate, false))
      )
        return true;
    }
    if (Date.now() >= deadline) return false;
    await sleep(10);
  } while (true);
}

// Check the frozen relationship on both sides of native reopening. DOM reads
// never supply focus or names: native AX and trusted key events own those proofs.
async function popupTriggerOwnershipIntact(client, contextId, candidate, expanded) {
  return (
    (await callOnNode(
      client,
      contextId,
      candidate.popup_trigger_backend_node_id,
      `function (id, role, expanded) {
      const controls = this.getAttribute("aria-controls");
      const controllers = [...document.querySelectorAll("[aria-controls]")].filter(node => node.getAttribute("aria-controls") === id);
      const absentClosedMenuLink = role === "menu" && !expanded && controls === null;
      return this.tagName === "BUTTON" && (controls === id || absentClosedMenuLink) &&
        (role === "listbox" ? [null,"listbox"].includes(this.getAttribute("aria-haspopup")) : this.getAttribute("aria-haspopup") === role) &&
        this.getAttribute("aria-expanded") === String(expanded) &&
        (role !== "listbox" || this.getAttribute("role") === "combobox") &&
        controllers.length === (absentClosedMenuLink ? 0 : 1) &&
        (expanded ? [...document.querySelectorAll("[id]")].filter(node => node.id === id).length === 1 : true);
    }`,
      [{ value: candidate.popup_id }, { value: candidate.owner_role }, { value: expanded }]
    )) === true
  );
}

async function waitForReopenedPopup(client, contextId, candidate, trigger, frozenNode) {
  const reopenedDeadline = Date.now() + 1000;
  do {
    const replacement = await remapCompositeCandidate(
      client,
      candidate,
      frozenNode,
      await liveElementResolver(client)
    );
    if (replacement && replacement.popup_trigger_backend_node_id === trigger) {
      const ownership = await callOnNode(
        client,
        contextId,
        replacement.owner_backend_node_id,
        "function () { return {id:this.id,labelledby:this.getAttribute('aria-labelledby')}; }"
      );
      const active = await focusedBackendNodeId(client, contextId);
      if (
        ownership?.id === candidate.popup_id &&
        ownership.labelledby === candidate.popup_labelledby &&
        (await popupTriggerOwnershipIntact(client, contextId, replacement, true)) &&
        (active === replacement.owner_backend_node_id ||
          replacement.member_backend_node_ids.includes(active))
      )
        return replacement;
    }
    if (Date.now() >= reopenedDeadline) return null;
    await sleep(10);
  } while (true);
}

// A widget that re-rendered itself during its probe leaves the frozen
// selection detached; restore through its live replacement instead.
async function liveSelectedNode(client, executionContextId, candidate, frozenNode, selected) {
  if (await nodeConnected(client, executionContextId, selected)) return selected;
  const frozen = frozenNode(candidate.frozen_by_live?.get(selected) ?? selected);
  if (!frozen?.path || !frozen.identity) return null;
  const replacement = (await liveElementResolver(client))(frozen.path);
  if (replacement === null) return null;
  return axIdentity(await liveAxNode(client, replacement)) === frozen.identity ? replacement : null;
}

async function selectionLost(client, selected) {
  const node = await liveAxNode(client, selected);
  const role = String(valueOf(node?.role) || "").toLowerCase();
  return node ? selectionState(role, axProperties(node)) === false : false;
}

// A restore key clicks a native button, and Enter in any form field submits
// its form; either would send a request the capture never asked for.
async function restoreSubmitsForm(client, executionContextId, backendNodeId, key) {
  try {
    const submits = await callOnNode(
      client,
      executionContextId,
      backendNodeId,
      `function (key) {
        if (!this.form) return false;
        if (this instanceof HTMLButtonElement) return this.type === "submit";
        return this instanceof HTMLInputElement &&
          (key === "Enter" || this.type === "submit" || this.type === "image");
      }`,
      [{ value: key }]
    );
    return submits !== false;
  } catch {
    return true;
  }
}

const RESTORE_QUIET_MS = 150;
const RESTORE_SETTLE_MAX_MS = 600;

// A restored selection can re-render the widgets it controls from a timer or
// an exit animation, so the next candidate waits for the DOM to go quiet. A
// restore that navigates destroys this world; the URL checks then decide.
async function waitForDomQuiet(client, executionContextId) {
  await client
    .send("Runtime.evaluate", {
      expression: `new Promise((resolve) => {
      let quiet;
      const done = () => {
        observer.disconnect();
        clearTimeout(quiet);
        clearTimeout(cap);
        resolve(true);
      };
      const observer = new MutationObserver(() => {
        clearTimeout(quiet);
        quiet = setTimeout(done, ${RESTORE_QUIET_MS});
      });
      observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
      quiet = setTimeout(done, ${RESTORE_QUIET_MS});
      const cap = setTimeout(done, ${RESTORE_SETTLE_MAX_MS});
    })`,
      contextId: executionContextId,
      awaitPromise: true,
      returnByValue: true,
      silent: true,
    })
    .catch(() => {});
}

async function probeCompositeKeyboardAccess(
  client,
  candidates,
  frozenNode,
  ownedPopups = new Map()
) {
  if (candidates.length === 0) return new Set();
  const frameTree = await client.send("Page.getFrameTree");
  const frameId = frameTree.frameTree?.frame?.id;
  if (typeof frameId !== "string" || !frameId)
    throw new Error("browser omitted the frame for composite keyboard probing");
  const isolatedWorld = await client.send("Page.createIsolatedWorld", {
    frameId,
    worldName: "pm-composite-keyboard-probe",
    grantUniveralAccess: false,
  });
  if (!Number.isInteger(isolatedWorld.executionContextId))
    throw new Error("browser omitted the isolated composite keyboard context");
  const executionContextId = isolatedWorld.executionContextId;
  const budget = { remaining: KEYBOARD_EVENT_BUDGET };
  const observedMembers = new Set();
  const originalUrl = frameTree.frameTree?.frame?.url;
  try {
    let pending = candidates;
    // One bounded retry pass re-finds widgets that an earlier probe remounted.
    for (let pass = 0; pass < 2 && pending.length > 0; pass += 1) {
      const detached = [];
      // A retry probe can remount the widgets still waiting, so each probe
      // invalidates the live paths resolved before it.
      let resolve = null;
      for (const pendingCandidate of pending) {
        let candidate = pendingCandidate;
        if (pass > 0) {
          resolve ??= await liveElementResolver(client);
          candidate = await remapCompositeCandidate(client, candidate, frozenNode, resolve);
          if (!candidate) continue;
        }
        if (await candidateDetached(client, executionContextId, candidate)) {
          detached.push(pendingCandidate);
          continue;
        }
        resolve = null;
        const observed = new Set();
        const withinBudget = await probeCompositeCandidate(
          client,
          executionContextId,
          candidate,
          budget,
          observed,
          frozenNode,
          ownedPopups
        );
        for (const member of observed)
          observedMembers.add(candidate.frozen_by_live?.get(member) ?? member);
        if (!withinBudget) return observedMembers;
        // A widget that re-rendered while its own probe ran stopped short of
        // its remaining members; retry it through its live replacement.
        if (
          pass === 0 &&
          candidate.member_backend_node_ids.some((member) => !observed.has(member)) &&
          (await candidateDetached(client, executionContextId, candidate))
        )
          detached.push(pendingCandidate);
        // Restore this frozen selection while its nodes still exist: probing
        // an outer tab next may unmount this panel, and a changed selection
        // can hide the widgets it controls. Native handlers may each restore
        // only their own query state, so the final exact URL check stays decisive.
        const selected = candidate.selected_backend_node_ids;
        const restoreKey = COMPOSITE_RESTORE_KEYS[candidate.owner_role];
        if (!restoreKey || selected?.length !== 1) continue;
        // Roving focus can arrive before a controlled widget commits its
        // selection and URL. Read restoration eligibility after that commit.
        await waitForDomQuiet(client, executionContextId);
        const currentTree = await client.send("Page.getFrameTree");
        const urlDrift =
          typeof originalUrl === "string" && currentTree.frameTree?.frame?.url !== originalUrl;
        const liveSelected = await liveSelectedNode(
          client,
          executionContextId,
          candidate,
          frozenNode,
          selected[0]
        );
        if (liveSelected === null) continue;
        if (await restoreSubmitsForm(client, executionContextId, liveSelected, restoreKey))
          continue;
        if (
          !(urlDrift && candidate.owner_role === "tablist") &&
          !(await selectionLost(client, liveSelected))
        )
          continue;
        try {
          await client.send("DOM.focus", { backendNodeId: liveSelected });
        } catch {
          // An activedescendant member cannot take focus; leave its selection.
          continue;
        }
        if ((await focusedBackendNodeId(client, executionContextId)) !== liveSelected) continue;
        if (!(await dispatchKeyboardKey(client, restoreKey, budget))) return observedMembers;
        await waitForDomQuiet(client, executionContextId);
        if (!urlDrift) continue;
        const deadline = Date.now() + 250;
        do {
          const restored = await client.send("Page.getFrameTree");
          if (restored.frameTree?.frame?.url === originalUrl) break;
          await sleep(10);
        } while (Date.now() < deadline);
      }
      pending = detached;
    }
    return observedMembers;
  } finally {
    await client.send("Runtime.releaseObjectGroup", { objectGroup: "pm-composite-keyboard-probe" });
  }
}

// CSSOM height exposes the used pixel value, which varies legitimately when
// content wraps. Typed OM retains the computed `auto` keyword. Textareas also
// require an explicit native `field-sizing: content`; ordinary rows-based
// textareas retain used-height checks. Observe these computed values from the
// browser, never from a caller-controlled component attribute.
// Unsupported observations conservatively retain the used-height comparison.
async function observeIntrinsicButtonHeights(client, nodes, frameId) {
  if (nodes.length === 0) return;
  if (nodes.length > MAX_CONTROLS)
    throw new Error("control sizing observations exceed the control budget");
  if (typeof frameId !== "string" || !frameId)
    throw new Error("browser omitted the frame for control sizing observations");
  const isolatedWorld = await client.send("Page.createIsolatedWorld", {
    frameId,
    worldName: "pm-control-sizing",
    grantUniveralAccess: false,
  });
  if (!Number.isInteger(isolatedWorld.executionContextId))
    throw new Error("browser omitted the isolated control sizing context");
  try {
    for (const node of nodes) {
      const resolved = await client.send("DOM.resolveNode", {
        backendNodeId: node.backendNodeId,
        executionContextId: isolatedWorld.executionContextId,
        objectGroup: "pm-control-sizing",
      });
      if (!resolved.object?.objectId) throw new Error("control sizing node did not resolve");
      const response = await client.send("Runtime.callFunctionOn", {
        objectId: resolved.object.objectId,
        functionDeclaration: `function () {
          if (typeof Element.prototype.computedStyleMap !== "function" || typeof CSSKeywordValue !== "function") return false;
          const height = Element.prototype.computedStyleMap.call(this).get("height");
          if (!(height instanceof CSSKeywordValue) || height.value !== "auto") return false;
          if (this.localName !== "textarea") return true;
          const sizing = Element.prototype.computedStyleMap.call(this).get("field-sizing");
          return sizing instanceof CSSKeywordValue && sizing.value === "content";
        }`,
        returnByValue: true,
        silent: true,
      });
      if (response.exceptionDetails || typeof response.result?.value !== "boolean")
        throw new Error("control sizing observation failed");
      node.intrinsicHeight = response.result.value;
    }
  } finally {
    await client.send("Runtime.releaseObjectGroup", { objectGroup: "pm-control-sizing" });
  }
}

// Reuse each existing AX/DOM sample to reject deferred key-handler mutations.
// An explicitly declared later Tab may move focus; its earlier field value and
// native identity still must remain unchanged. No private values leave this check.
function validateCaretValueProofs(axTree, model, proofs) {
  if (proofs.length === 0) return;
  const axByBackend = new Map((axTree.nodes || []).map((node) => [node.backendDOMNodeId, node]));
  for (const proof of proofs) {
    const matches = model.filter((node) => node.attributes[proof.attribute] === proof.locator);
    const node = matches.length === 1 ? matches[0] : null;
    const native = axByBackend.get(proof.backendNodeId);
    const properties = axProperties(native || {});
    if (
      !node ||
      node.backendNodeId !== proof.backendNodeId ||
      node.nodeName !== "input" ||
      (node.attributes.type || "text") !== proof.inputType ||
      Object.hasOwn(node.attributes, "disabled") ||
      Object.hasOwn(node.attributes, "readonly") ||
      !native ||
      native.ignored === true ||
      axIdentity(native) !== proof.identity ||
      valueOf(native.value) !== proof.value ||
      properties.get("disabled") === true ||
      properties.get("readonly") === true ||
      (proof.retainsFocus && properties.get("focused") !== true)
    )
      throw new Error(
        "caret preparation field value, identity, editability or focus changed during capture settlement"
      );
  }
}

// Keep private AX values in memory only. Shift may change computed focus styles,
// but must not change any DOM structure/attributes or accessible page semantics.
function modalityIdentity(model, axTree, snapshot) {
  const nodes = snapshot.documents[0].nodes;
  const strings = snapshot.strings;
  const parentIndices = new Set(model.map((node) => node.parentIndex));
  const exposed = new Set(
    axTree.nodes.filter((node) => !node.ignored).map((node) => node.backendDOMNodeId)
  );
  const pseudoTypes = new Map(
    (nodes.pseudoType?.index || []).map((index, offset) => [
      index,
      strings[nodes.pseudoType.value[offset]],
    ])
  );
  // Empty native CSS decorations have no authored children or AX semantics.
  const decorations = new Set(
    model
      .filter(
        (node) =>
          ["before", "after"].includes(pseudoTypes.get(node.index)) &&
          !parentIndices.has(node.index) &&
          !exposed.has(node.backendNodeId)
      )
      .map((node) => node.backendNodeId)
  );
  // InlineTextBox IDs describe paint fragments; StaticText and DOM text retain
  // their actual content when a focus decoration regenerates those fragments.
  const ignoredAx = new Set(
    axTree.nodes
      .filter(
        (node) => valueOf(node.role) === "InlineTextBox" || decorations.has(node.backendDOMNodeId)
      )
      .map((node) => node.nodeId)
  );
  const backendIds = (indices = []) => indices.map((index) => model[index].backendNodeId);
  const rareText = (key) => ({
    index: backendIds(nodes[key]?.index),
    value: (nodes[key]?.value || []).map((index) => strings[index] || ""),
  });
  return digest(
    Buffer.from(
      JSON.stringify({
        dom: model
          .filter((node) => !decorations.has(node.backendNodeId))
          .map(({ index, backendNodeId, parentIndex, nodeName, attributes }) => ({
            backendNodeId,
            parent: model[parentIndex]?.backendNodeId ?? null,
            nodeName,
            attributes,
            text: strings[nodes.nodeValue?.[index]] || "",
          })),
        inputValue: rareText("inputValue"),
        textValue: rareText("textValue"),
        inputChecked: backendIds(nodes.inputChecked?.index),
        optionSelected: backendIds(nodes.optionSelected?.index),
        // A fresh native key may activate the browser document. Only that
        // RootWebArea focus flag is contextual; every element focus stays bound.
        ax: axTree.nodes
          .filter((node) => !ignoredAx.has(node.nodeId))
          .map((node) => ({ ...node, childIds: node.childIds?.filter((id) => !ignoredAx.has(id)) }))
          .map((node) =>
            valueOf(node.role) === "RootWebArea"
              ? {
                  ...node,
                  properties: (node.properties || []).filter(
                    (property) => property.name !== "focused"
                  ),
                }
              : node
          ),
      })
    )
  );
}

function validateFocusModalityProof(model, axTree, snapshot, proof) {
  if (
    proof &&
    (modalityIdentity(model, axTree, snapshot) !== proof.identity ||
      axProperties(axTree.nodes.find((node) => valueOf(node.role) === "RootWebArea") || {}).get(
        "focused"
      ) !== true)
  )
    throw new Error("focus modality changed page identity, focus, value or semantics");
}

async function verifyNativeFileLabelTree(client, target) {
  const { root } = await client.send("DOM.getDocument", { depth: -1, pierce: true });
  const pending = [{ node: root, label: null }];
  let visited = 0;
  while (pending.length) {
    const { node, label } = pending.pop();
    if (++visited > 50_000) throw new Error("native file label tree exceeds node budget");
    if (node.backendNodeId === target.input.backendNodeId) {
      if (label?.backendNodeId !== target.label.backendNodeId)
        throw new Error("native file label association crosses a native DOM tree boundary");
      return;
    }
    const containingLabel = node.nodeName.toLowerCase() === "label" ? node : label;
    for (const child of node.children || []) pending.push({ node: child, label: containingLabel });
    for (const shadow of node.shadowRoots || []) pending.push({ node: shadow, label: null });
  }
  throw new Error("native file label control is absent from the native DOM tree");
}

async function nativeSample(
  client,
  targetId,
  computedStyles,
  stateAssertion,
  baselineStyles = null,
  caretValueProofs = [],
  focusModalityProof = null,
  fileLabelBaseline = null
) {
  const [frameTree, metrics, snapshot, axTree] = await Promise.all([
    client.send("Page.getFrameTree"),
    client.send("Page.getLayoutMetrics"),
    client.send("DOMSnapshot.captureSnapshot", {
      computedStyles,
      includePaintOrder: false,
      includeDOMRects: true,
      includeBlendedBackgroundColors: false,
      includeTextColorOpacities: false,
    }),
    client.send("Accessibility.getFullAXTree", { depth: -1 }),
  ]);
  const model = snapshotNodeModel(snapshot);
  validateCaretValueProofs(axTree, model, caretValueProofs);
  validateFocusModalityProof(model, axTree, snapshot, focusModalityProof);
  const viewport = nativeViewport(model);
  const identity = pageIdentity(frameTree, metrics, viewport);
  identity.target_id = targetId;
  const styleIndex = new Map(computedStyles.map((name, index) => [name, index]));
  const style = (node, name) => node.layout?.styles?.[styleIndex.get(name)] || "";
  const visibilityEvaluator = createVisibilityEvaluator(model, style, metrics);
  const sizedControls = model.filter(
    (node) => ["button", "textarea"].includes(node.nodeName) && visibilityEvaluator(node)
  );
  await observeIntrinsicButtonHeights(client, sizedControls, frameTree.frameTree?.frame?.id);
  const fileLabelAssertion =
    fileLabelBaseline || (stateAssertion.focus_label ? stateAssertion : null);
  const fileLabelTarget = fileLabelAssertion
    ? nativeFileLabelTarget(
        fileLabelAssertion,
        model,
        axTree,
        style,
        metrics,
        visibilityEvaluator,
        !fileLabelBaseline
      )
    : null;
  if (fileLabelTarget) await verifyNativeFileLabelTree(client, fileLabelTarget);
  // Before Tab, prove the physical visible label and enabled unfocused input.
  // The routed state marker belongs to the complete post-Tab assertion only.
  const hitRequirements = fileLabelBaseline
    ? [
        { label: "state marker", node: fileLabelTarget.label },
        { label: "state assertion clause 1", node: fileLabelTarget.label },
      ]
    : evaluateStateAssertion(
        stateAssertion,
        model,
        axTree,
        computedStyles,
        metrics,
        visibilityEvaluator
      );
  const assertionVisibility = await verifyAssertionHitTargets(
    client,
    hitRequirements,
    model,
    style,
    metrics,
    visibilityEvaluator,
    baselineStyles
  );
  const accessibility = accessibilityEvidence(axTree, model);
  const ownedPopupScopes = new Set(
    accessibility.observations.landmarks.some((item) => item.role === "main")
      ? []
      : accessibility.popupOwnerBackendNodeIds.filter((_, index) => {
          const popup = accessibility.observations.popups[index];
          return popup.contains_focus && popup.background_main_hidden;
        })
  );
  {
    // Preserve native semantics for the already visible, hit-tested nodes. The
    // producer derives these from AX, never from caller-supplied image regions.
    const axByBackend = new Map(
      axTree.nodes.filter((node) => !node.ignored).map((node) => [node.backendDOMNodeId, node])
    );
    for (const check of assertionVisibility.checks) {
      const native = axByBackend.get(check.asserted_backend_node_id);
      check.native_role = String(native?.role?.value || "");
      check.native_name_present = Boolean(String(native?.name?.value || "").trim());
      if (
        check.native_name_present &&
        ["heading", "statictext"].includes(check.native_role.toLowerCase())
      )
        check.native_name_sha256 = digest(Buffer.from(String(native.name.value).trim()));
    }
  }
  const fileLabel = fileLabelTarget?.proof;
  const fileLabelStyles = fileLabelTarget
    ? Object.fromEntries(FOCUS_STYLE_NAMES.map((key) => [key, style(fileLabelTarget.label, key)]))
    : null;
  return {
    identity,
    ...(fileLabel ? { fileLabel, fileLabelStyles } : {}),
    controlSizing: sizedControls.map((node) => [node.backendNodeId, node.intrinsicHeight]),
    assertionVisibility,
    accessibility: accessibility.observations,
    accessibilityControlBackendNodeIds: accessibility.controlBackendNodeIds,
    accessibilityPopupMemberBackendNodeIds: accessibility.popupMemberBackendNodeIds,
    accessibilityPopupOwnerBackendNodeIds: accessibility.popupOwnerBackendNodeIds,
    compositeKeyboardCandidates: compositeKeyboardCandidates(
      axTree,
      model,
      ownedPopupScopes,
      computedStyles
    ),
    compositeFrozenNode: frozenCompositeNodes(axTree, model),
    dom: domObservations(
      model,
      metrics,
      computedStyles,
      visibilityEvaluator,
      viewport,
      accessibility.activeModalBackendNodeId,
      accessibility.focusedBackendNodeIds,
      accessibility.activeModalPopupBackendNodeIds
    ),
  };
}

function canonicalSample(sample) {
  return JSON.stringify(sample);
}

async function main() {
  const config = JSON.parse(fs.readFileSync(0, "utf8"));
  validateCaptureActions(config.stateAssertion?.before_capture);
  const allowedOrigins = normalizeAllowedOrigins(config.allowedOrigins || []);
  const allowedNetworkOrigins = webSocketPolicyOrigins(allowedOrigins);
  const readinessTimeoutMs = config.readinessTimeoutMs;
  const settleMs = config.settleMs;
  const startedAt = new Date().toISOString();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "pm-design-capture-cdp-"));
  const browser = spawn(
    config.browserPath,
    [
      `--user-data-dir=${profileDir}`,
      "--headless=new",
      // Temporary capture profiles must not request the macOS login keychain.
      ...(process.platform === "darwin" ? ["--use-mock-keychain", "--password-store=basic"] : []),
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-default-apps",
      "--disable-extensions",
      "--disable-gpu",
      "--disable-sync",
      "--metrics-recording-only",
      "--no-first-run",
      "--remote-debugging-port=0",
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"], detached: process.platform !== "win32" }
  );
  let launchError = null;
  const launchHints = new Set();
  browser.on("error", (error) => {
    launchError = error.code || "spawn_error";
  });
  // Retain only known launch failure categories. Browser stderr may contain
  // paths or URLs, so never include its arbitrary text in capture receipts.
  browser.stderr.on("data", (bytes) => {
    const text = bytes.toString("utf8");
    for (const [category, pattern] of [
      ["thread_resource", /pthread_create|Resource temporarily unavailable/i],
      ["memory_resource", /out of memory|Cannot allocate memory/i],
      ["sandbox", /No usable sandbox|Failed to move to new namespace/i],
      ["profile_lock", /SingletonLock|ProcessSingleton/i],
    ])
      if (pattern.test(text)) launchHints.add(category);
  });
  const endpointError = (phase) =>
    new Error(
      `Chromium did not expose a debugging endpoint (${phase}; exit=${browser.exitCode ?? "running"}; signal=${browser.signalCode || "none"}; spawn=${launchError || "none"}; hints=${[...launchHints].sort().join(",") || "none"})`
    );
  let client = null;
  let browserClient = null;
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      if (browser.exitCode === null) {
        if (process.platform === "win32") browser.kill("SIGKILL");
        else process.kill(-browser.pid, "SIGKILL");
      }
    } catch {
      // Browser may have exited between observation and cleanup.
    }
    // Keep both protocol policies installed until after the browser has been
    // synchronously signalled for teardown. Closing either socket first would
    // leave a short fail-open execution window.
    if (client) client.close();
    if (browserClient) browserClient.close();
    // Descendants can retain stderr after the main browser exits. Close our
    // owned reader at that boundary so a completed probe does not await them.
    const closeBrowserStderr = () => browser.stderr.destroy();
    if (browser.exitCode !== null || browser.signalCode !== null) closeBrowserStderr();
    else browser.once("exit", closeBrowserStderr);
    try {
      fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
    } catch {
      // The parent also reclaims the profile through the private control channel.
    }
  };
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"])
    process.once(signal, () => {
      cleanup();
      process.exit(128 + (os.constants.signals[signal] || 0));
    });

  try {
    if (config.controlToken)
      fs.writeSync(
        3,
        `${JSON.stringify({
          type: "browser-control",
          token: config.controlToken,
          pid: browser.pid,
          profileDir,
        })}\n`
      );
    const portFile = path.join(profileDir, "DevToolsActivePort");
    const endpointDeadline = Date.now() + 10_000;
    while (!fs.existsSync(portFile)) {
      if (
        launchError ||
        browser.exitCode !== null ||
        browser.signalCode ||
        Date.now() >= endpointDeadline
      )
        throw endpointError("port-file");
      await sleep(25);
    }
    const port = Number(fs.readFileSync(portFile, "utf8").split(/\r?\n/)[0]);
    let browserEndpoint = null;
    while (!browserEndpoint?.webSocketDebuggerUrl && Date.now() < endpointDeadline) {
      browserEndpoint = await requestJson(
        `http://127.0.0.1:${port}/json/version`,
        "GET",
        1_000
      ).catch(() => null);
      if (!browserEndpoint?.webSocketDebuggerUrl) await sleep(25);
    }
    if (!browserEndpoint?.webSocketDebuggerUrl) throw endpointError("version-endpoint");
    let target = null;
    const targetDeadline = Date.now() + 10_000;
    while (!target && Date.now() < targetDeadline) {
      const targets = await requestJson(`http://127.0.0.1:${port}/json/list`).catch(() => []);
      target = targets.find((item) => item.type === "page" && item.webSocketDebuggerUrl);
      if (!target) await sleep(25);
    }
    if (!target) throw new Error("Chromium did not expose a page target");
    browserClient = await connect(
      browserEndpoint.webSocketDebuggerUrl,
      BROWSER_CDP_COMMAND_TIMEOUT_MS
    );
    client = await connect(target.webSocketDebuggerUrl);

    const requests = [];
    const pendingRequests = new Set();
    const requestRecords = new Map();
    let frozenPendingIds = null;
    const requestsReady = () =>
      pendingRequestsReady(config.stateAssertion.state, pendingRequests, requestRecords) &&
      (frozenPendingIds === null ||
        JSON.stringify([...pendingRequests].sort()) === frozenPendingIds);
    const pendingWebSockets = new Set();
    const webSocketOrigins = new Map();
    const violations = [];
    const activeFetchHandlers = new Set();
    const activeTargetHandlers = new Set();
    const activeTargetStages = new Map();
    const attachedTargetSessions = new Set();
    const childWebSocketPolicyModes = new Map();
    const childTargetInfo = new Map();
    const childParentSession = new Map();
    const childBootstrapRequestObserved = new Set();
    let sequence = 0;
    let networkEpoch = 0;
    let networkOverflow = null;
    let handlerError = null;
    let firstViolationAt = null;
    let lastNetworkActivity = Date.now();
    let loadFired = false;
    let criticalWindow = false;
    let criticalDrift = null;
    let webSocketPolicyMode = "unconfigured";
    let mainTargetPolicyReady = false;
    const scopedRequestId = (connectionScope, sessionId, requestId) =>
      `${connectionScope}\0${sessionId || "root"}\0${requestId}`;
    const noteNetworkActivity = () => {
      networkEpoch += 1;
      lastNetworkActivity = Date.now();
      if (criticalWindow) criticalDrift ||= "network";
    };
    const retainRequest = (request) => {
      try {
        appendBoundedEvidence(requests, request, MAX_NETWORK_REQUESTS, "network requests");
      } catch (error) {
        networkOverflow ||= error.message;
      }
    };
    const retainViolation = (request) => {
      if (violations.length > 0) return;
      violations.push(request);
      firstViolationAt = Date.now();
    };
    const assertNetworkHealthy = async () => {
      if (handlerError) throw new Error(`network policy handler failed: ${handlerError}`);
      if (networkOverflow) throw new Error(networkOverflow);
      if (violations.length) {
        // Keep the pre-connect policies installed for the complete observation
        // window. A known violation must finish that check before atomic drift
        // can terminate it; neither condition can produce successful evidence.
        const remaining = NETWORK_POLICY_OBSERVATION_MS - (Date.now() - firstViolationAt);
        if (remaining > 0) await sleep(remaining);
        if (handlerError) throw new Error(`network policy handler failed: ${handlerError}`);
        if (networkOverflow) throw new Error(networkOverflow);
        throw new Error(`network policy violation: ${violations[0].origin}`);
      }
      if (criticalDrift) throw new Error(`page changed during atomic capture: ${criticalDrift}`);
    };
    client.on("Page.loadEventFired", (_event, sessionId) => {
      if (!sessionId) loadFired = true;
    });
    for (const eventName of ["Page.frameNavigated", "Page.navigatedWithinDocument"])
      client.on(eventName, () => {
        if (criticalWindow) criticalDrift ||= "navigation";
      });
    for (const eventName of [
      "DOM.documentUpdated",
      "DOM.attributeModified",
      "DOM.attributeRemoved",
      "DOM.characterDataModified",
      "DOM.childNodeInserted",
      "DOM.childNodeRemoved",
      "DOM.shadowRootPushed",
      "DOM.shadowRootPopped",
      "CSS.styleSheetChanged",
    ])
      client.on(eventName, () => {
        if (criticalWindow) criticalDrift ||= "document";
      });
    const registerNetworkListeners = (eventClient, connectionScope) => {
      eventClient.on("Fetch.requestPaused", (event, sessionId) => {
        noteNetworkActivity();
        const handler = Promise.resolve()
          .then(async () => {
            if (!requestAllowed(event.request?.url, allowedNetworkOrigins)) {
              retainViolation(
                sanitizeRequest({ ...event.request, resourceType: event.resourceType }, ++sequence)
              );
              await eventClient.send(
                "Fetch.failRequest",
                {
                  requestId: event.requestId,
                  errorReason: "BlockedByClient",
                },
                sessionId
              );
              return;
            }
            await eventClient.send(
              "Fetch.continueRequest",
              { requestId: event.requestId },
              sessionId
            );
          })
          .catch((error) => {
            handlerError ||= error.message;
          })
          .finally(() => activeFetchHandlers.delete(handler));
        activeFetchHandlers.add(handler);
      });
      eventClient.on("Network.requestWillBeSent", (event, sessionId) => {
        noteNetworkActivity();
        try {
          const record = sanitizeRequest(
            { ...event.request, resourceType: event.type },
            ++sequence
          );
          retainRequest(record);
          requestRecords.set(scopedRequestId(connectionScope, sessionId, event.requestId), record);
          const policyMode =
            connectionScope === "browser"
              ? childWebSocketPolicyModes.get(sessionId)
              : webSocketPolicyMode;
          if (
            (policyMode === "block-all-fallback" &&
              /^(?:http|https|ws|wss):\/\//.test(record.origin)) ||
            !requestAllowed(event.request?.url, allowedNetworkOrigins)
          )
            retainViolation(record);
        } catch (error) {
          handlerError ||= error.message;
        }

        // Chromium can replay the already-completed bootstrap request when
        // Network is enabled on a paused worker. That replay has no matching
        // loadingFinished event and must not masquerade as live network work.
        // Ignore only the first exact target-URL request for worker targets;
        // all fetches started by worker code remain tracked normally.
        const targetInfo = sessionId ? childTargetInfo.get(sessionId) : null;
        const isWorkerBootstrap =
          connectionScope === "browser" &&
          sessionId &&
          targetInfo &&
          WORKER_TARGET_TYPES.has(targetInfo.type) &&
          !childBootstrapRequestObserved.has(sessionId) &&
          event.request?.url === targetInfo.url;
        if (isWorkerBootstrap) {
          childBootstrapRequestObserved.add(sessionId);
          pendingRequests.delete(scopedRequestId("page", null, event.requestId));
          const parentSessionId = childParentSession.get(sessionId);
          if (parentSessionId)
            pendingRequests.delete(scopedRequestId("browser", parentSessionId, event.requestId));
        } else if (requiresNetworkCompletion(event.request?.url)) {
          // Blob/data script observations are local bytes, not live transfers.
          // Their origin policy is still checked above; child HTTP work is tracked.
          pendingRequests.add(scopedRequestId(connectionScope, sessionId, event.requestId));
        }
      });
      const completeRequest = (event, sessionId) => {
        noteNetworkActivity();
        pendingRequests.delete(scopedRequestId(connectionScope, sessionId, event.requestId));
        // An out-of-process iframe navigation can start in the parent session
        // and finish in the child. Clear that same native ID in both ledgers.
        if (
          connectionScope === "browser" &&
          sessionId &&
          (WORKER_TARGET_TYPES.has(childTargetInfo.get(sessionId)?.type) ||
            childTargetInfo.get(sessionId)?.type === "iframe")
        ) {
          pendingRequests.delete(scopedRequestId("page", null, event.requestId));
          const parentSessionId = childParentSession.get(sessionId);
          if (parentSessionId)
            pendingRequests.delete(scopedRequestId("browser", parentSessionId, event.requestId));
        }
      };
      eventClient.on("Network.loadingFinished", completeRequest);
      eventClient.on("Network.loadingFailed", completeRequest);
      eventClient.on("Network.webSocketCreated", (event, sessionId) => {
        noteNetworkActivity();
        try {
          const requestId = scopedRequestId(connectionScope, sessionId, event.requestId);
          const record = sanitizeRequest(
            { url: event.url, method: "GET", resourceType: "WebSocket" },
            ++sequence
          );
          retainRequest(record);
          const policyMode =
            connectionScope === "browser"
              ? childWebSocketPolicyModes.get(sessionId)
              : webSocketPolicyMode;
          const allowed =
            policyMode !== "block-all-fallback" && requestAllowed(event.url, allowedNetworkOrigins);
          webSocketOrigins.set(requestId, record.origin);
          if (!allowed) retainViolation(record);
          else pendingWebSockets.add(requestId);
        } catch (error) {
          handlerError ||= error.message;
        }
      });
      eventClient.on("Network.webSocketWillSendHandshakeRequest", (event, sessionId) => {
        noteNetworkActivity();
        const requestId = scopedRequestId(connectionScope, sessionId, event.requestId);
        if (webSocketOrigins.has(requestId)) pendingWebSockets.add(requestId);
      });
      eventClient.on("Network.webSocketHandshakeResponseReceived", (event, sessionId) => {
        noteNetworkActivity();
        pendingWebSockets.delete(scopedRequestId(connectionScope, sessionId, event.requestId));
      });
      for (const eventName of ["Network.webSocketFrameSent", "Network.webSocketFrameReceived"])
        eventClient.on(eventName, () => noteNetworkActivity());
      eventClient.on("Network.webSocketFrameError", (event, sessionId) => {
        noteNetworkActivity();
        pendingWebSockets.delete(scopedRequestId(connectionScope, sessionId, event.requestId));
      });
      eventClient.on("Network.webSocketClosed", (event, sessionId) => {
        noteNetworkActivity();
        const requestId = scopedRequestId(connectionScope, sessionId, event.requestId);
        pendingWebSockets.delete(requestId);
        webSocketOrigins.delete(requestId);
      });
    };
    registerNetworkListeners(client, "page");
    registerNetworkListeners(browserClient, "browser");

    browserClient.on("Target.attachedToTarget", (event, parentSessionId) => {
      const sessionId = event.sessionId;
      const targetType = event.targetInfo?.type;
      if (
        typeof sessionId !== "string" ||
        !sessionId ||
        !NETWORK_CHILD_TARGET_TYPES.has(targetType)
      ) {
        handlerError ||= `unsupported paused browser target: ${targetType || "unknown"}`;
        return;
      }
      if (
        event.targetInfo.targetId !== target.id &&
        browserInternalTarget(event.targetInfo.url || "")
      ) {
        activeTargetStages.set(sessionId, `${targetType}:resume-internal`);
        const handler = browserClient
          .send("Runtime.runIfWaitingForDebugger", {}, sessionId)
          .catch((error) => {
            handlerError ||= `browser-internal target resume failed: ${error.message}`;
          })
          .finally(() => {
            activeTargetStages.delete(sessionId);
            activeTargetHandlers.delete(handler);
          });
        activeTargetHandlers.add(handler);
        return;
      }
      noteNetworkActivity();
      childTargetInfo.set(sessionId, event.targetInfo);
      childParentSession.set(sessionId, parentSessionId);
      activeTargetStages.set(sessionId, `${targetType}:auto-attach`);
      const handler = Promise.resolve()
        .then(async () => {
          // The Network domain does not become usable while a ServiceWorker is
          // paused at startup. The main page already bypasses service workers,
          // so terminate this background target before any of its code runs.
          if (targetType === "service_worker") {
            activeTargetStages.set(sessionId, `${targetType}:terminate`);
            await browserClient.send("Target.closeTarget", {
              targetId: event.targetInfo.targetId,
            });
            return;
          }
          await browserClient.send(
            "Target.setAutoAttach",
            {
              autoAttach: true,
              waitForDebuggerOnStart: true,
              flatten: true,
              filter: NETWORK_TARGET_FILTER,
            },
            sessionId
          );
          // The main page is controlled through its dedicated endpoint. Its
          // browser-level session exists only to install recursive auto-attach
          // before any page script can create a child target.
          if (event.targetInfo.targetId === target.id) {
            activeTargetStages.set(sessionId, `${targetType}:resume-main`);
            await browserClient.send("Runtime.runIfWaitingForDebugger", {}, sessionId);
            mainTargetPolicyReady = true;
            return;
          }
          attachedTargetSessions.add(sessionId);
          activeTargetStages.set(sessionId, `${targetType}:network-enable`);
          await browserClient.send(
            "Network.enable",
            { maxTotalBufferSize: 1024 * 1024 },
            sessionId
          );
          activeTargetStages.set(sessionId, `${targetType}:network-policy`);
          const mode = await installTargetNetworkIsolation(
            browserClient,
            allowedOrigins,
            sessionId
          );
          childWebSocketPolicyModes.set(sessionId, mode);
          if (targetType === "page" || targetType === "iframe") {
            activeTargetStages.set(sessionId, `${targetType}:fetch-enable`);
            await browserClient.send(
              "Fetch.enable",
              { patterns: [{ urlPattern: "*", requestStage: "Request" }] },
              sessionId
            );
          }
          activeTargetStages.set(sessionId, `${targetType}:resume`);
          await browserClient.send("Runtime.runIfWaitingForDebugger", {}, sessionId);
        })
        .catch((error) => {
          handlerError ||= `child target policy failed: ${error.message}`;
        })
        .finally(() => {
          activeTargetStages.delete(sessionId);
          activeTargetHandlers.delete(handler);
        });
      activeTargetHandlers.add(handler);
    });
    browserClient.on("Target.detachedFromTarget", (event) => {
      noteNetworkActivity();
      const detachedTarget = childTargetInfo.get(event.sessionId);
      const prefix = `browser\0${event.sessionId}\0`;
      for (const requestId of pendingRequests)
        if (requestId.startsWith(prefix)) pendingRequests.delete(requestId);
      for (const requestId of pendingWebSockets)
        if (requestId.startsWith(prefix)) pendingWebSockets.delete(requestId);
      for (const requestId of webSocketOrigins.keys())
        if (requestId.startsWith(prefix)) webSocketOrigins.delete(requestId);
      if (WORKER_TARGET_TYPES.has(detachedTarget?.type)) {
        pendingRequests.delete(scopedRequestId("page", null, detachedTarget.targetId));
        const parentSessionId = childParentSession.get(event.sessionId);
        if (parentSessionId)
          pendingRequests.delete(
            scopedRequestId("browser", parentSessionId, detachedTarget.targetId)
          );
      }
      attachedTargetSessions.delete(event.sessionId);
      childWebSocketPolicyModes.delete(event.sessionId);
      childTargetInfo.delete(event.sessionId);
      childParentSession.delete(event.sessionId);
      childBootstrapRequestObserved.delete(event.sessionId);
    });

    await browserClient.send("Target.setAutoAttach", {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
      filter: NETWORK_TARGET_FILTER,
    });
    // Round-trip on the same CDP connection before waiting for the policy
    // handlers it dispatched. Their protocol commands already have deadlines.
    await browserClient.send("Target.getTargetInfo", { targetId: target.id });
    while (activeTargetHandlers.size > 0) {
      await Promise.all(activeTargetHandlers);
      await assertNetworkHealthy();
    }
    await assertNetworkHealthy();
    if (!mainTargetPolicyReady)
      throw new Error("browser target auto-attach policy did not become ready");

    await client.send("Page.enable");
    await client.send("DOM.enable");
    await client.send("CSS.enable");
    await client.send("Accessibility.enable");
    await client.send("Network.enable", { maxTotalBufferSize: 1024 * 1024 });
    await client.send("Network.setCacheDisabled", { cacheDisabled: true });
    await client.send("Network.setBypassServiceWorker", { bypass: true });
    webSocketPolicyMode = await installTargetNetworkIsolation(client, allowedOrigins);
    await client.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
    const crossTargetBarrier = async () => {
      await client.send("Page.getFrameTree");
      for (const sessionId of [...attachedTargetSessions])
        await browserClient.send(
          "Runtime.evaluate",
          { expression: "void 0", returnByValue: true },
          sessionId
        );
    };
    await client.send("Emulation.setDeviceMetricsOverride", {
      width: config.viewport.width,
      height: config.viewport.height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await client.send("Emulation.setEmulatedMedia", {
      media: "screen",
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });

    loadFired = false;
    const navigation = await client.send("Page.navigate", { url: config.url });
    if (navigation.errorText) throw new Error(`navigation failed: ${navigation.errorText}`);
    const readyDeadline = Date.now() + readinessTimeoutMs;
    let readyAt = null;
    while (Date.now() < readyDeadline) {
      await assertNetworkHealthy();
      if (
        loadFired &&
        violations.length === 0 &&
        requestsReady() &&
        pendingWebSockets.size === 0 &&
        activeFetchHandlers.size === 0 &&
        activeTargetHandlers.size === 0 &&
        Date.now() - lastNetworkActivity >= settleMs
      ) {
        readyAt = new Date().toISOString();
        break;
      }
      await sleep(25);
    }
    if (!readyAt) {
      throw new Error(
        "page did not reach complete, network-idle readiness " +
          `(requests=${pendingRequests.size}, sockets=${pendingWebSockets.size}, ` +
          `fetch=${activeFetchHandlers.size}, targets=${activeTargetHandlers.size}, ` +
          `target_stages=${[...activeTargetStages.values()].join(",") || "none"}, ` +
          `request_scopes=${
            [...pendingRequests].map((requestId) => requestId.split("\0", 2).join(":")).join(",") ||
            "none"
          })`
      );
    }

    const computedStyles = [
      "display",
      "direction",
      "visibility",
      "opacity",
      "font-size",
      "font-weight",
      "line-height",
      "color",
      "letter-spacing",
      "text-transform",
      "text-decoration-line",
      "height",
      "min-height",
      "max-height",
      "padding-top",
      "padding-right",
      "padding-bottom",
      "padding-left",
      "border-radius",
      "border-top-width",
      "border-right-width",
      "border-bottom-width",
      "border-left-width",
      "border-top-style",
      "border-top-color",
      "outline-style",
      "outline-width",
      "outline-offset",
      "outline-color",
      "box-shadow",
      "background-color",
      "gap",
      "overflow",
      "overflow-x",
      "overflow-y",
      "content-visibility",
      "clip-path",
      "filter",
      "mask-image",
      "mask-mode",
      "mask-size",
      "mask-position",
      "mask-repeat",
      "mask-origin",
      "mask-clip",
      "mask-composite",
      "-webkit-mask-image",
      "position",
      "margin-bottom",
      "-webkit-mask-box-image-source",
    ];
    let baselineStyles = null;
    let focusBaseline = null;
    // Private native field values certify caret preparation through settlement
    // and frozen samples; they are never emitted in raw evidence or logs.
    const caretValueProofs = [];
    let focusModalityProof = null;
    if (config.stateAssertion.before_capture) {
      const baseline = snapshotNodeModel(
        await client.send("DOMSnapshot.captureSnapshot", {
          computedStyles: FOCUS_STYLE_NAMES,
          includeDOMRects: true,
        })
      );
      baselineStyles = new Map(
        baseline.map((node) => [
          node.backendNodeId,
          Object.fromEntries(
            FOCUS_STYLE_NAMES.map((key, index) => [key, node.layout?.styles?.[index] || ""])
          ),
        ])
      );
      // Only native navigation is allowed; the assertion file hash binds these actions.
      // Never click, submit, execute caller code, or manufacture a state marker.
      const actions = config.stateAssertion.before_capture || [];
      const lastTab = actions.findLastIndex((action) => action.kind === "tab");
      for (const [actionIndex, action] of actions.entries()) {
        await assertNetworkHealthy();
        if (config.stateAssertion.focus_label && actionIndex === lastTab) {
          // Earlier native preparation can trigger loading or animation. The
          // unfocused reference gets the same settled event/identity barrier as
          // the focused acquisition, ending before intentional keyboard input.
          const baselineReadyDeadline = Date.now() + readinessTimeoutMs;
          const baselinePrepareStartedAt = Date.now();
          while (Date.now() < baselineReadyDeadline) {
            await assertNetworkHealthy();
            if (
              requestsReady() &&
              pendingWebSockets.size === 0 &&
              activeFetchHandlers.size === 0 &&
              activeTargetHandlers.size === 0 &&
              Date.now() - lastNetworkActivity >= settleMs &&
              Date.now() - baselinePrepareStartedAt >= settleMs
            )
              break;
            await sleep(25);
          }
          if (Date.now() >= baselineReadyDeadline)
            throw new Error("native file label baseline did not reach settled readiness");
          // DOM events cover only frontend-requested nodes. Subscribe to the
          // full author tree before the final readiness barrier and monitoring.
          await client.send("DOM.getDocument", { depth: -1, pierce: true });
          const baselineReadyEpoch = networkEpoch;
          await crossTargetBarrier();
          await assertNetworkHealthy();
          if (
            networkEpoch !== baselineReadyEpoch ||
            !requestsReady() ||
            pendingWebSockets.size > 0 ||
            activeFetchHandlers.size > 0 ||
            activeTargetHandlers.size > 0 ||
            Date.now() - lastNetworkActivity < settleMs
          )
            throw new Error("network activity crossed native file label baseline readiness");
          frozenPendingIds = JSON.stringify([...pendingRequests].sort());
          criticalWindow = true;
          const baselineAssertion = {
            ...config.stateAssertion,
            all: [
              { locator: config.stateAssertion.focus_label.label, expect: { kind: "visible" } },
            ],
          };
          delete baselineAssertion.focus_label;
          const before = await nativeSample(
            client,
            target.id,
            computedStyles,
            baselineAssertion,
            null,
            [],
            null,
            config.stateAssertion
          );
          const image = await client.send("Page.captureScreenshot", {
            format: "png",
            fromSurface: true,
            captureBeyondViewport: false,
          });
          if (!image.data) throw new Error("native file label baseline screenshot is missing");
          const screenshot = writeExclusiveFile(
            config.focusBaselinePath,
            image.data,
            "focus baseline screenshot"
          );
          const middle = await nativeSample(
            client,
            target.id,
            computedStyles,
            baselineAssertion,
            null,
            [],
            null,
            config.stateAssertion
          );
          const verification = await client.send("Page.captureScreenshot", {
            format: "png",
            fromSurface: true,
            captureBeyondViewport: false,
          });
          if (!verification.data)
            throw new Error("native file label baseline verification screenshot is missing");
          const verificationScreenshot = writeExclusiveFile(
            config.focusBaselineVerificationPath,
            verification.data,
            "focus baseline verification screenshot"
          );
          const after = await nativeSample(
            client,
            target.id,
            computedStyles,
            baselineAssertion,
            null,
            [],
            null,
            config.stateAssertion
          );
          if (
            canonicalSample(before) !== canonicalSample(middle) ||
            canonicalSample(middle) !== canonicalSample(after)
          )
            throw new Error("native file label baseline changed during atomic capture");
          const firstPixels = inspectPngVisualBytes(Buffer.from(image.data, "base64"));
          const secondPixels = inspectPngVisualBytes(Buffer.from(verification.data, "base64"));
          if (
            !firstPixels.pixelSha256 ||
            firstPixels.pixelSha256 !== secondPixels.pixelSha256 ||
            firstPixels.width !== config.viewport.width ||
            firstPixels.height !== config.viewport.height ||
            secondPixels.width !== config.viewport.width ||
            secondPixels.height !== config.viewport.height
          )
            throw new Error(
              "native file label baseline decoded pixels changed during atomic capture"
            );
          // Browser-internal targets can attach while screenshots are acquired.
          // Drain their asynchronous resume handlers and repeat the barrier,
          // retaining the critical window so real network/document drift fails.
          const baselineSettleDeadline = Date.now() + Math.max(1_000, settleMs * 4);
          while (true) {
            await assertNetworkHealthy();
            const baselineBarrierEpoch = networkEpoch;
            await crossTargetBarrier();
            await assertNetworkHealthy();
            if (networkEpoch !== baselineBarrierEpoch)
              throw new Error("network activity crossed native file label baseline atomic capture");
            if (
              requestsReady() &&
              pendingWebSockets.size === 0 &&
              activeFetchHandlers.size === 0 &&
              activeTargetHandlers.size === 0
            )
              break;
            if (Date.now() >= baselineSettleDeadline)
              throw new Error(
                "native file label baseline handlers did not settle after atomic capture"
              );
            await sleep(25);
          }
          criticalWindow = false;
          frozenPendingIds = null;
          focusBaseline = {
            screenshot,
            verification_screenshot: verificationScreenshot,
            stability: { samples: 2, decoded_pixels_sha256: firstPixels.pixelSha256 },
            page: { ...before.identity, final_url: redactedUrlIdentity(before.identity.final_url) },
            target: before.fileLabel,
            visibility: before.assertionVisibility,
            captured_at: new Date().toISOString(),
          };
          // Bands must change relative to this exact pre-Tab sample, even when
          // earlier native preparation scrolled the control into view.
          baselineStyles = new Map([
            [before.fileLabel.label_backend_node_id, before.fileLabelStyles],
          ]);
        }
        if (action.kind === "tab") {
          for (const proof of caretValueProofs) proof.retainsFocus = false;
          const budget = { remaining: action.count };
          while (budget.remaining > 0)
            await dispatchKeyboardKey(client, "Tab", budget, action.reverse ? 8 : 0);
        } else if (action.kind === "focus-modality") {
          const snapshot = await client.send("DOMSnapshot.captureSnapshot", { computedStyles: [] });
          const model = snapshotNodeModel(snapshot);
          const attribute = action.locator.by === "id" ? "id" : "data-testid";
          const matches = model.filter(
            (node) => node.attributes[attribute] === action.locator.value
          );
          const target = matches.length === 1 ? matches[0] : null;
          const ax = await client.send("Accessibility.getFullAXTree", { depth: -1 });
          const focused = ax.nodes.find(
            (node) =>
              node.backendDOMNodeId === target?.backendNodeId &&
              axProperties(node).get("focused") === true
          );
          let editable = false;
          for (let node = target; node; node = model[node.parentIndex]) {
            if (Object.hasOwn(node.attributes, "contenteditable")) {
              editable = node.attributes.contenteditable.toLowerCase() !== "false";
              break;
            }
          }
          if (
            !target ||
            ["input", "textarea", "select"].includes(target.nodeName) ||
            target.attributes.tabindex !== "-1" ||
            editable ||
            !focused ||
            focused.ignored === true ||
            !["region", "heading"].includes(valueOf(focused.role)) ||
            !String(valueOf(focused.name) || "").trim() ||
            axProperties(focused).get("disabled") === true
          )
            throw new Error(
              "focus modality requires one already-focused named noneditable tabindex=-1 region or heading"
            );
          focusModalityProof = { identity: modalityIdentity(model, ax, snapshot) };
          if (!(await dispatchKeyboardKey(client, "Shift", { remaining: 1 }, 8)))
            throw new Error("focus modality native Shift dispatch failed");
          const nextSnapshot = await client.send("DOMSnapshot.captureSnapshot", {
            computedStyles: [],
          });
          const nextModel = snapshotNodeModel(nextSnapshot);
          const nextAx = await client.send("Accessibility.getFullAXTree", { depth: -1 });
          validateFocusModalityProof(nextModel, nextAx, nextSnapshot, focusModalityProof);
        } else if (action.kind === "caret-left") {
          const snapshot = await client.send("DOMSnapshot.captureSnapshot", { computedStyles: [] });
          const attribute = action.locator.by === "id" ? "id" : "data-testid";
          const matches = snapshotNodeModel(snapshot).filter(
            (node) => node.attributes[attribute] === action.locator.value
          );
          const target = matches.length === 1 ? matches[0] : null;
          const ax = await client.send("Accessibility.getFullAXTree");
          const focused = ax.nodes.find(
            (node) =>
              node.backendDOMNodeId === target?.backendNodeId &&
              axProperties(node).get("focused") === true
          );
          if (
            !target ||
            target.nodeName !== "input" ||
            !["text", "search"].includes(target.attributes.type || "text") ||
            Object.hasOwn(target.attributes, "disabled") ||
            Object.hasOwn(target.attributes, "readonly") ||
            !focused ||
            !["textbox", "searchbox"].includes(valueOf(focused.role)) ||
            axProperties(focused).get("disabled") === true ||
            axProperties(focused).get("readonly") === true ||
            typeof valueOf(focused.value) !== "string"
          )
            throw new Error("caret preparation requires one focused editable native text input");
          const valueBefore = valueOf(focused.value);
          if (!(await dispatchKeyboardKey(client, "ArrowLeft", { remaining: 1 })))
            throw new Error("caret preparation native key dispatch failed");
          const after = await client.send("Accessibility.getFullAXTree");
          const retained = after.nodes.find(
            (node) => node.backendDOMNodeId === target.backendNodeId
          );
          const nextSnapshot = await client.send("DOMSnapshot.captureSnapshot", {
            computedStyles: [],
          });
          const nextMatches = snapshotNodeModel(nextSnapshot).filter(
            (node) => node.attributes[attribute] === action.locator.value
          );
          const next = nextMatches.length === 1 ? nextMatches[0] : null;
          if (
            !next ||
            next.backendNodeId !== target.backendNodeId ||
            next.nodeName !== "input" ||
            (next.attributes.type || "text") !== (target.attributes.type || "text") ||
            Object.hasOwn(next.attributes, "disabled") ||
            Object.hasOwn(next.attributes, "readonly") ||
            !retained ||
            retained.ignored === true ||
            axIdentity(retained) !== axIdentity(focused) ||
            axProperties(retained).get("disabled") === true ||
            axProperties(retained).get("readonly") === true ||
            axProperties(retained).get("focused") !== true ||
            valueOf(retained.value) !== valueBefore
          )
            throw new Error(
              "caret preparation requires unchanged field value, identity, editability and focused input"
            );
          for (const proof of caretValueProofs) proof.retainsFocus = false;
          caretValueProofs.push({
            attribute,
            locator: action.locator.value,
            backendNodeId: target.backendNodeId,
            inputType: target.attributes.type || "text",
            identity: axIdentity(focused),
            value: valueBefore,
            retainsFocus: true,
          });
        } else {
          const snapshot = await client.send("DOMSnapshot.captureSnapshot", { computedStyles: [] });
          const attribute = action.locator.by === "id" ? "id" : "data-testid";
          const matches = snapshotNodeModel(snapshot).filter(
            (node) => node.attributes[attribute] === action.locator.value
          );
          if (matches.length !== 1)
            throw new Error("scroll target must resolve to exactly one node");
          await client.send("DOM.scrollIntoViewIfNeeded", {
            backendNodeId: matches[0].backendNodeId,
          });
        }
      }
      // Input can initiate lazy loading or focus animations: reacquire settled readiness.
      const actionDeadline = Date.now() + readinessTimeoutMs;
      const actionsFinishedAt = Date.now();
      while (Date.now() < actionDeadline) {
        await assertNetworkHealthy();
        if (
          requestsReady() &&
          pendingWebSockets.size === 0 &&
          activeFetchHandlers.size === 0 &&
          activeTargetHandlers.size === 0 &&
          Date.now() - lastNetworkActivity >= settleMs &&
          Date.now() - actionsFinishedAt >= settleMs
        )
          break;
        await sleep(25);
      }
      if (Date.now() >= actionDeadline) throw new Error("capture actions did not settle");
      readyAt = new Date().toISOString();
    }
    frozenPendingIds = JSON.stringify([...pendingRequests].sort());
    const pendingAtCapture = [
      ...new Set([...pendingRequests].map((id) => requestRecords.get(id).sequence)),
    ].sort((a, b) => a - b);
    criticalWindow = true;
    const before = await nativeSample(
      client,
      target.id,
      computedStyles,
      config.stateAssertion,
      baselineStyles,
      caretValueProofs,
      focusModalityProof
    );
    const first = await client.send("Page.captureScreenshot", {
      format: "png",
      fromSurface: true,
      captureBeyondViewport: false,
    });
    if (!first.data) throw new Error("browser did not return screenshot bytes");
    const firstAttestation = writeExclusiveFile(config.outputPath, first.data, "screenshot");
    const capturedAt = new Date().toISOString();
    const middle = await nativeSample(
      client,
      target.id,
      computedStyles,
      config.stateAssertion,
      baselineStyles,
      caretValueProofs,
      focusModalityProof
    );
    const second = await client.send("Page.captureScreenshot", {
      format: "png",
      fromSurface: true,
      captureBeyondViewport: false,
    });
    if (!second.data) throw new Error("browser did not return verification screenshot bytes");
    const secondAttestation = writeExclusiveFile(
      config.verificationPath,
      second.data,
      "verification screenshot"
    );
    const after = await nativeSample(
      client,
      target.id,
      computedStyles,
      config.stateAssertion,
      baselineStyles,
      caretValueProofs,
      focusModalityProof
    );
    if (
      canonicalSample(before) !== canonicalSample(middle) ||
      canonicalSample(middle) !== canonicalSample(after)
    )
      throw new Error("page observations changed during atomic capture");
    await assertNetworkHealthy();

    const finalSettleStartedAt = Date.now();
    const finalSettleDeadline = finalSettleStartedAt + Math.max(1_000, settleMs * 4);
    while (Date.now() < finalSettleDeadline) {
      await assertNetworkHealthy();
      if (
        violations.length === 0 &&
        requestsReady() &&
        pendingWebSockets.size === 0 &&
        activeFetchHandlers.size === 0 &&
        activeTargetHandlers.size === 0 &&
        Date.now() - finalSettleStartedAt >= settleMs &&
        Date.now() - lastNetworkActivity >= settleMs
      )
        break;
      await sleep(25);
    }
    await assertNetworkHealthy();
    if (
      !requestsReady() ||
      pendingWebSockets.size > 0 ||
      activeFetchHandlers.size > 0 ||
      activeTargetHandlers.size > 0
    )
      throw new Error("network did not settle after atomic capture");

    const barrierEpoch = networkEpoch;
    await crossTargetBarrier();
    await assertNetworkHealthy();
    if (networkEpoch !== barrierEpoch)
      throw new Error("network activity crossed the final protocol barrier");

    const observedFinalUrl = redactedUrlIdentity(middle.identity.final_url);
    const expectedFinalUrl = redactedUrlIdentity(config.expectedUrl || config.url);
    if (JSON.stringify(observedFinalUrl) !== JSON.stringify(expectedFinalUrl))
      throw new Error("navigation drift: observed final URL does not match expected URL identity");
    const publicPageIdentity = { ...middle.identity, final_url: observedFinalUrl };
    if (config.stateAssertion.focus_label) {
      if (
        !focusBaseline ||
        canonicalSample(focusBaseline.page) !== canonicalSample(publicPageIdentity) ||
        canonicalSample({ ...focusBaseline.target, control_focused: true }) !==
          canonicalSample(middle.fileLabel)
      )
        throw new Error("native file label baseline target, page or geometry drifted");
      focusBaseline.focused_target = middle.fileLabel;
    }
    criticalWindow = false;

    // Exercise widget handlers only after the retained screenshot and DOM/AX samples are frozen.
    const ownedPopups = new Map();
    const compositeBackendNodeIds = await probeCompositeKeyboardAccess(
      client,
      middle.compositeKeyboardCandidates,
      middle.compositeFrozenNode,
      ownedPopups
    );
    for (const [index, backendNodeId] of middle.accessibilityControlBackendNodeIds.entries()) {
      const control = middle.accessibility.controls[index];
      if (compositeBackendNodeIds.has(backendNodeId) && control?.tab_index < 0) {
        control.focus_context = "composite";
      }
    }
    for (const [index, members] of middle.accessibilityPopupMemberBackendNodeIds.entries()) {
      middle.accessibility.popups[index].keyboard_navigation_verified =
        ownedPopups.has(middle.accessibilityPopupOwnerBackendNodeIds[index]) &&
        members.length > 0 &&
        members.every((id) => compositeBackendNodeIds.has(id));
      const popup = middle.accessibility.popups[index];
      if (popup.role === "listbox" && popup.keyboard_navigation_verified)
        popup.owner = ownedPopups.get(middle.accessibilityPopupOwnerBackendNodeIds[index]);
    }
    const probeSettleStartedAt = Date.now();
    const probeSettleDeadline = probeSettleStartedAt + Math.max(1_000, settleMs * 4);
    while (Date.now() < probeSettleDeadline) {
      await assertNetworkHealthy();
      if (
        violations.length === 0 &&
        requestsReady() &&
        pendingWebSockets.size === 0 &&
        activeFetchHandlers.size === 0 &&
        activeTargetHandlers.size === 0 &&
        Date.now() - lastNetworkActivity >= settleMs
      )
        break;
      await sleep(25);
    }
    await assertNetworkHealthy();
    if (
      !requestsReady() ||
      pendingWebSockets.size > 0 ||
      activeFetchHandlers.size > 0 ||
      activeTargetHandlers.size > 0
    )
      throw new Error("network did not settle after composite keyboard probing");
    const probeBarrierEpoch = networkEpoch;
    await crossTargetBarrier();
    await assertNetworkHealthy();
    if (networkEpoch !== probeBarrierEpoch)
      throw new Error("network activity crossed the composite keyboard protocol barrier");
    const postProbeFrameTree = await client.send("Page.getFrameTree");
    const postProbeUrl = postProbeFrameTree.frameTree?.frame?.url;
    if (
      typeof postProbeUrl !== "string" ||
      JSON.stringify(redactedUrlIdentity(postProbeUrl)) !== JSON.stringify(expectedFinalUrl)
    )
      throw new Error("navigation drift during composite keyboard probing");

    const observedOrigins = [...new Set(requests.map((item) => item.origin))].sort();
    const result = {
      schema_version: 2,
      page: publicPageIdentity,
      assertion_visibility: middle.assertionVisibility,
      assertion_passed: true,
      accessibility_observations: middle.accessibility,
      dom_observations: middle.dom,
      screenshot: firstAttestation,
      verification_screenshot: secondAttestation,
      ...(focusBaseline ? { focus_baseline: focusBaseline } : {}),
      network: {
        policy: "explicit-origin-allowlist",
        allowed_origins: [...allowedOrigins].sort(),
        observed_origins: observedOrigins,
        requests,
        pending_at_capture: pendingAtCapture,
        violations: [],
      },
      timestamps: {
        started_at: startedAt,
        page_ready_at: readyAt,
        captured_at: capturedAt,
        completed_at: new Date().toISOString(),
      },
    };
    const encoded = `${JSON.stringify(result)}\n`;
    if (Buffer.byteLength(encoded) > MAX_RESULT_BYTES)
      throw new Error(`capture result exceeds the ${MAX_RESULT_BYTES}-byte budget`);
    process.stdout.write(encoded);
  } finally {
    cleanup();
  }
}

if (require.main === module)
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });

module.exports = {
  connect,
  observeIntrinsicButtonHeights,
  focusIndicatorRegions,
  appendBoundedEvidence,
  accessibilityObservations,
  createVisibilityEvaluator,
  domObservations,
  evaluateStateAssertion,
  nativeLiveRegionTextMatches,
  nodeVisibleInViewport,
  originForPolicy,
  redactedUrlIdentity,
  requestAllowed,
  requiresNetworkCompletion,
  sanitizeRequest,
  snapshotNodeModel,
  verifyAssertionHitTargets,
  visibleIntersection,
  installWebSocketPolicy,
  normalizeAllowedOrigins,
  webSocketBlockPatterns,
  webSocketPolicyOrigins,
};
