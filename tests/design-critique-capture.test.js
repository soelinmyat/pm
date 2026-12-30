"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {
  MAX_VIEWPORT_PIXELS,
  browserIdentity,
  captureProductUi,
  manifestShape,
  prepareCapturePlan,
  redactedUrlIdentity,
  resolveBrowser,
  runCaptureProbe,
  validateProbeResult,
  validateMeaningfulVisual,
  validateStateAssertion,
  validateSurfacePattern,
  validateViewport,
  urlMatchesSurface,
  validateRoute,
} = require("../scripts/design-critique-capture");
const { MAX_COVERAGE_REASON_LENGTH } = require("../scripts/lib/design-critique-coverage-reason");
const {
  accessibilityObservations,
  appendBoundedEvidence,
  connect,
  createVisibilityEvaluator,
  domObservations,
  focusIndicatorRegions,
  installWebSocketPolicy,
  nodeVisibleInViewport,
  nativeLiveRegionTextMatches,
  normalizeAllowedOrigins,
  verifyAssertionHitTargets,
  webSocketBlockPatterns,
  webSocketPolicyOrigins,
} = require("../scripts/design-critique-capture-probe");
const { normalizeRawAudit } = require("../scripts/design-critique-audit-normalize");
const { hasBoundNativeModalTitle } = require("../scripts/design-critique-check");

const EMPTY_DIFF_SHA256 = crypto.createHash("sha256").update(Buffer.alloc(0)).digest("hex");
let installedBrowser = null;
try {
  installedBrowser = resolveBrowser();
} catch {
  // Browser-backed cases carry an explicit skip below.
}
const browserSkip =
  (process.env.PM_SKIP_BROWSER_TESTS && "browser tests explicitly disabled") ||
  (!installedBrowser && "Chromium is not installed");

test("a stalled CDP policy command rejects on its own deadline", async (t) => {
  const socket = new EventTarget();
  socket.send = () => {};
  socket.close = () => socket.dispatchEvent(new Event("close"));
  const original = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
  Object.defineProperty(globalThis, "WebSocket", {
    configurable: true,
    value: function MockWebSocket() {
      queueMicrotask(() => socket.dispatchEvent(new Event("open")));
      return socket;
    },
  });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "WebSocket", original);
    else delete globalThis.WebSocket;
  });
  const client = await connect("ws://localhost", 5);
  t.after(() => client.close());
  let guard;
  try {
    await assert.rejects(
      Promise.race([
        client.send("Target.setAutoAttach"),
        new Promise((resolve) => {
          guard = setTimeout(resolve, 30);
        }),
      ]),
      /Target\.setAutoAttach.*timed out/
    );
  } finally {
    clearTimeout(guard);
  }
  const pending = client.send("Target.getTargetInfo");
  client.close();
  await assert.rejects(pending, /Target\.getTargetInfo.*closed/);
});

function route(commit = "a".repeat(40)) {
  return {
    schema_version: 2,
    run_id: "dc_test_capture",
    created_at: "2026-09-04T00:00:00.000Z",
    mode: "product-ui",
    source: {
      commit,
      base_ref: "origin/main",
      base_commit: commit,
      diff_sha256: EMPTY_DIFF_SHA256,
    },
    subjects: [
      {
        id: "account-detail",
        title: "Account detail",
        surface: "/accounts/:id",
        platform: "web",
      },
    ],
    coverage: [
      {
        id: "account-primary-desktop",
        subject_id: "account-detail",
        state: "primary",
        viewport: "desktop",
        required: true,
        reason: "Changed primary route",
      },
    ],
  };
}

function assertion(value = "primary") {
  return {
    schema_version: 2,
    subject_id: "account-detail",
    coverage_id: "account-primary-desktop",
    state: value,
    state_marker: {
      locator: { by: "test-id", value: "account-state" },
      attribute: "data-pm-state",
      value,
    },
    all: [
      {
        locator: { by: "role-name", value: "button:Save changes" },
        expect: { kind: "visible" },
      },
    ],
  };
}

function planOptions(extra = {}) {
  return {
    subjectId: "account-detail",
    coverageId: "account-primary-desktop",
    captureId: "capture-account-primary-desktop-r1",
    url: "http://127.0.0.1:4173/accounts/1",
    expectedUrl: "http://127.0.0.1:4173/accounts/1",
    width: 1024,
    height: 600,
    assertion: assertion(),
    assertionPath:
      ".pm/dev-sessions/test/design-critique/state-assertions/account-primary-desktop.json",
    assertionSha256: "b".repeat(64),
    allowedOrigins: [],
    outputDir: ".pm/dev-sessions/test/design-critique/round-1/capture-account-primary-desktop-r1",
    ...extra,
  };
}

test("capture assertion accepts bounded native preparation and rejects executable actions", () => {
  const value = assertion();
  value.before_capture = [
    { kind: "tab", count: 2, reverse: false },
    { kind: "scroll-into-view", locator: { by: "id", value: "save" } },
  ];
  assert.doesNotThrow(() => validateStateAssertion(value));
  for (const action of [
    { kind: "evaluate", expression: "document.body.remove()" },
    { kind: "tab", count: 101, reverse: false },
    { kind: "tab", count: 1.5, reverse: false },
    { kind: "tab", count: 1, reverse: "false" },
    { kind: "scroll-into-view", locator: { by: "css", value: "button" } },
  ]) {
    assert.throws(() => validateStateAssertion({ ...value, before_capture: [action] }));
  }
  assert.throws(() => validateStateAssertion({ ...value, before_capture: [] }));
  assert.throws(() =>
    validateStateAssertion({
      ...value,
      before_capture: Array(2).fill({ kind: "tab", count: 60, reverse: false }),
    })
  );
});

test("named scenarios distinguish locale coverage without changing page ownership", () => {
  const value = route();
  value.scenarios = [
    {
      id: "spanish",
      subject_id: "account-detail",
      description: "Spanish account settings with saved fixture data",
    },
  ];
  value.coverage[0].scenario_id = "spanish";
  assert.doesNotThrow(() => validateRoute(value));
  const plan = prepareCapturePlan(
    value,
    ".pm/dev-sessions/test/design-critique/route.json",
    planOptions()
  );
  assert.equal(plan.coverage.scenario_id, "spanish");
});

test("named scenario registry rejects dangling, duplicate and foreign scope", () => {
  for (const variant of ["dangling", "duplicate", "foreign", "unknown", "empty"]) {
    const value = route();
    value.scenarios = [
      {
        id: "spanish",
        subject_id: "account-detail",
        description: "Spanish account settings with saved fixture data",
      },
    ];
    value.coverage[0].scenario_id = "spanish";
    if (variant === "dangling") value.coverage[0].scenario_id = "missing";
    if (variant === "duplicate") value.scenarios.push({ ...value.scenarios[0] });
    if (variant === "foreign") value.scenarios[0].subject_id = "another-page";
    if (variant === "unknown") value.scenarios[0].skip_pixels = true;
    if (variant === "empty") value.scenarios = [];
    assert.throws(() => validateRoute(value), undefined, variant);
  }
});

test("capture plan derives state and viewport from the frozen coverage row", () => {
  const plan = prepareCapturePlan(
    route(),
    ".pm/dev-sessions/test/design-critique/route.json",
    planOptions()
  );
  assert.deepEqual(
    {
      subject: plan.subject.id,
      coverage: plan.coverage.id,
      state: plan.coverage.state,
      viewport: plan.coverage.viewport,
      width: plan.viewport.width,
      allowedOrigins: plan.allowedOrigins,
    },
    {
      subject: "account-detail",
      coverage: "account-primary-desktop",
      state: "primary",
      viewport: "desktop",
      width: 1024,
      allowedOrigins: ["http://127.0.0.1:4173"],
    }
  );
});

test("capture planning rejects date-only route timestamps", () => {
  const frozen = route();
  frozen.created_at = "2026-09-04";

  assert.throws(
    () =>
      prepareCapturePlan(frozen, ".pm/dev-sessions/test/design-critique/route.json", planOptions()),
    /route\.created_at must be RFC 3339/
  );
});

test("certifying state assertions are closed declarative data, not JavaScript", () => {
  assert.throws(
    () => validateStateAssertion({ schema_version: 1, expression: "window.ready === true" }),
    /expression is an unknown field/
  );
  assert.throws(
    () =>
      validateStateAssertion({
        ...assertion(),
        all: [
          {
            locator: { by: "selector", value: "body" },
            expect: { kind: "visible" },
          },
        ],
      }),
    /locator.by is invalid/
  );
  assert.throws(
    () =>
      validateStateAssertion(
        { ...assertion(), coverage_id: "account-error-desktop" },
        {
          subject_id: "account-detail",
          coverage_id: "account-primary-desktop",
          state: "primary",
        }
      ),
    /identity must match/
  );
  assert.throws(
    () =>
      validateStateAssertion({
        ...assertion(),
        state_marker: {
          locator: { by: "test-id", value: "account-state" },
          attribute: "data-state",
          value: "primary",
        },
      }),
    /must require data-pm-state/
  );
  assert.doesNotThrow(() => validateStateAssertion(assertion()));
});

test("semantic UI states require a state-specific declarative guard", () => {
  assert.throws(
    () => validateStateAssertion({ ...assertion(), all: [] }),
    /must contain 1 through 20 guard clauses/
  );
  const guards = {
    error: [
      {
        locator: { by: "role-name", value: "alert:Payment failed" },
        expect: { kind: "visible" },
      },
    ],
    loading: [
      {
        locator: { by: "role-name", value: "progressbar:Loading account" },
        expect: { kind: "visible" },
      },
    ],
    focus: [
      { locator: { by: "id", value: "account-name" }, expect: { kind: "focused" } },
      { locator: { by: "id", value: "account-name" }, expect: { kind: "visible" } },
    ],
    disabled: [
      {
        locator: { by: "id", value: "save" },
        expect: { kind: "attribute-equals", name: "aria-disabled", value: "true" },
      },
      { locator: { by: "id", value: "save" }, expect: { kind: "visible" } },
    ],
    keyboard: [
      { locator: { by: "id", value: "account-name" }, expect: { kind: "focused" } },
      { locator: { by: "id", value: "account-name" }, expect: { kind: "visible" } },
    ],
    modal: [
      {
        locator: { by: "role-name", value: "dialog:Confirm changes" },
        expect: { kind: "visible" },
      },
    ],
  };
  for (const [state, guard] of Object.entries(guards)) {
    const candidate = {
      ...assertion(state),
      all: [
        {
          locator: { by: "test-id", value: "unrelated-content" },
          expect: { kind: "visible" },
        },
      ],
    };
    assert.throws(
      () => validateStateAssertion(candidate),
      new RegExp(`state assertion for ${state} requires`)
    );
    assert.doesNotThrow(() => validateStateAssertion({ ...candidate, all: guard }));
  }
});

test("web route patterns bind only safe exact path segments", () => {
  assert.doesNotThrow(() => validateSurfacePattern("/accounts/:id"));
  for (const unsafe of [
    "accounts/:id",
    "/accounts/*",
    "/accounts/",
    "/accounts/../admin",
    "/accounts?id=1",
  ])
    assert.throws(() => validateSurfacePattern(unsafe), /subject surface/);
  assert.equal(
    urlMatchesSurface("https://app.test/accounts/acct-1?token=secret", "/accounts/:id"),
    true
  );
  assert.equal(urlMatchesSurface("https://app.test/admin/acct-1", "/accounts/:id"), false);
  assert.throws(
    () => urlMatchesSurface("https://app.test/accounts/%2Fadmin", "/accounts/:id"),
    /safe route alphabet/
  );
});

test("URL identities redact query and fragment values while binding the full URL", () => {
  const secret = "do-not-persist-this-secret";
  const first = redactedUrlIdentity(
    `https://app.test/accounts/acct-1?token=${secret}#${secret}`,
    "URL"
  );
  const second = redactedUrlIdentity(
    "https://app.test/accounts/acct-1?token=another#another",
    "URL"
  );
  const serialized = JSON.stringify(first.public);
  assert.equal(serialized.includes(secret), false);
  assert.deepEqual(
    {
      origin: first.public.origin,
      pathname: first.public.pathname,
      has_query: first.public.has_query,
      has_fragment: first.public.has_fragment,
    },
    {
      origin: "https://app.test",
      pathname: "/accounts/acct-1",
      has_query: true,
      has_fragment: true,
    }
  );
  assert.notEqual(first.public.full_url_sha256, second.public.full_url_sha256);
});

test("routed viewport labels enforce plausible dimensions", () => {
  assert.deepEqual(validateViewport("narrow", 320, 480), { width: 320, height: 480 });
  assert.deepEqual(validateViewport("desktop", 4096, 4096), { width: 4096, height: 4096 });
  assert.deepEqual(validateViewport("desktop", 8192, 600), { width: 8192, height: 600 });
  assert.deepEqual(validateViewport("narrow", 320, 8192), { width: 320, height: 8192 });
  assert.throws(() => validateViewport("narrow", 319, 480), /outside its accepted range/);
  assert.throws(() => validateViewport("tablet", 768, 599), /at least 600/);
  assert.throws(() => validateViewport("desktop", 1023, 800), /outside its accepted range/);
  assert.throws(
    () => validateViewport("desktop", Number.MAX_SAFE_INTEGER, 600),
    /outside its accepted range/
  );
  assert.throws(
    () => validateViewport("desktop", 1024, Number.MAX_SAFE_INTEGER),
    /must be at most 8192/
  );
  assert.throws(
    () => validateViewport("desktop", 8192, 8192),
    new RegExp(`exceeds the ${MAX_VIEWPORT_PIXELS}-pixel budget`)
  );
  assert.throws(
    () =>
      prepareCapturePlan(
        route(),
        ".pm/dev-sessions/test/design-critique/route.json",
        planOptions({ width: 8192, height: 8192 })
      ),
    /exceeds the 16777216-pixel budget/
  );
});

test("composite controls require a browser-observed document focus entry point", () => {
  const model = [
    { index: 0, backendNodeId: 1, parentIndex: -1, nodeName: "main", attributes: {} },
    {
      index: 1,
      backendNodeId: 2,
      parentIndex: 0,
      nodeName: "div",
      attributes: { role: "tablist" },
    },
    {
      index: 2,
      backendNodeId: 3,
      parentIndex: 1,
      nodeName: "button",
      attributes: { id: "summary-tab", role: "tab", tabindex: "-1" },
    },
    {
      index: 3,
      backendNodeId: 4,
      parentIndex: 1,
      nodeName: "button",
      attributes: { id: "history-tab", role: "tab", tabindex: "-1" },
    },
  ];
  const axTree = {
    nodes: [
      {
        nodeId: "main",
        backendDOMNodeId: 1,
        role: { value: "main" },
        name: { value: "" },
        properties: [],
      },
      {
        nodeId: "views",
        parentId: "main",
        backendDOMNodeId: 2,
        role: { value: "tablist" },
        name: { value: "Views" },
        properties: [],
      },
      {
        nodeId: "summary",
        parentId: "views",
        backendDOMNodeId: 3,
        role: { value: "tab" },
        name: { value: "Summary" },
        properties: [],
      },
      {
        nodeId: "history",
        parentId: "views",
        backendDOMNodeId: 4,
        role: { value: "tab" },
        name: { value: "History" },
        properties: [],
      },
    ],
  };
  const observations = accessibilityObservations(axTree, model);
  assert.ok(observations.controls.every((item) => item.focus_context === "document"));
  const audit = normalizeRawAudit(
    {
      schema_version: 1,
      kind: "accessibility-tree",
      subject_id: "broken-tabs",
      commit: "a".repeat(40),
      capture_ids: ["capture-broken-tabs-primary-desktop-r1"],
      observations,
    },
    { path: ".pm/test/raw-a11y.json", sha256: "b".repeat(64) }
  );
  assert.equal(audit.checks.focus_order, false);
  assert.equal(audit.findings.filter((item) => item.code === "not-keyboard-reachable").length, 2);
});

test("capture plan refuses noncanonical assertion and output locations", () => {
  const frozen = route();
  assert.throws(
    () =>
      prepareCapturePlan(
        frozen,
        ".pm/dev-sessions/test/design-critique/route.json",
        planOptions({ assertionPath: ".pm/dev-sessions/test/assertion.json" })
      ),
    /canonical path/
  );
  assert.throws(
    () =>
      prepareCapturePlan(
        frozen,
        ".pm/dev-sessions/test/design-critique/route.json",
        planOptions({ outputDir: ".pm/dev-sessions/test/design-critique/round-1/other" })
      ),
    /output directory must be/
  );
  assert.throws(
    () =>
      prepareCapturePlan(
        frozen,
        ".pm/dev-sessions/test/design-critique/route.json",
        planOptions({ url: "http://127.0.0.1:4173/admin/1" })
      ),
    /capture URL path does not match/
  );
  assert.throws(
    () =>
      prepareCapturePlan(
        frozen,
        ".pm/dev-sessions/test/design-critique/route.json",
        planOptions({ expectedUrl: "http://127.0.0.1:4173/admin/1" })
      ),
    /expected final URL path does not match/
  );
  assert.throws(
    () =>
      prepareCapturePlan(
        frozen,
        ".pm/dev-sessions/test/design-critique/route.json",
        planOptions({
          expectedUrl: "https://lookalike.test/accounts/1",
          allowedOrigins: ["https://lookalike.test"],
        })
      ),
    /expected final URL origin must match the requested page origin/
  );
});

test("probe validation fails closed on URL, viewport, network, or timestamp drift", () => {
  const plan = prepareCapturePlan(
    route(),
    ".pm/dev-sessions/test/design-critique/route.json",
    planOptions()
  );
  const attestation = {
    dev: "1",
    ino: "2",
    size: "1024",
    mtime_ns: "3",
    ctime_ns: "4",
    sha256: "c".repeat(64),
  };
  const result = {
    schema_version: 2,
    page: {
      target_id: "target",
      main_frame_id: "frame",
      loader_id: "loader",
      final_url: plan.expectedUrlIdentity,
      css_viewport: {
        inner_width: 1024,
        inner_height: 600,
        client_width: 1024,
        client_height: 600,
        scroll_width: 1024,
        scroll_height: 600,
        device_scale_factor: 1,
        scroll_x: 0,
        scroll_y: 0,
        visual_scale: 1,
        page_zoom: 1,
      },
    },
    assertion_visibility: {
      method: "cdp-dom-get-node-for-location-v1",
      effective_opacity_floor: 0.01,
      verified_nodes: 2,
      checks: [
        {
          label: "state marker",
          asserted_backend_node_id: 1,
          hit_backend_node_id: 1,
          x: 10,
          y: 10,
        },
        {
          label: "state assertion clause 1",
          asserted_backend_node_id: 3,
          hit_backend_node_id: 3,
          x: 20,
          y: 20,
        },
      ],
    },
    assertion_passed: true,
    accessibility_observations: { landmarks: [], controls: [] },
    dom_observations: {
      viewport: { inner_width: 1024, client_width: 1024, scroll_width: 1024 },
      hierarchy: [],
      edge_alignment: [],
      consistency: [],
      asymmetry: [],
    },
    screenshot: attestation,
    verification_screenshot: attestation,
    network: {
      policy: "explicit-origin-allowlist",
      allowed_origins: plan.allowedOrigins,
      observed_origins: plan.allowedOrigins,
      requests: [],
      violations: [],
    },
    timestamps: {
      started_at: "2026-09-04T00:00:00.000Z",
      page_ready_at: "2026-09-04T00:00:01.000Z",
      captured_at: "2026-09-04T00:00:02.000Z",
      completed_at: "2026-09-04T00:00:03.000Z",
    },
  };
  assert.doesNotThrow(() => validateProbeResult(result, plan));
  const geometry = structuredClone(result);
  geometry.assertion_visibility.checks[1].visual_bounds = { x: 5, y: 5, width: 40, height: 40 };
  assert.doesNotThrow(() => validateProbeResult(geometry, plan));
  for (const bounds of [
    { x: 5, y: 5, width: 0, height: 40 },
    { x: 5, y: 5, width: 40.5, height: 40 },
    { x: 30, y: 5, width: 40, height: 40 },
    { x: 5, y: 5, width: 40, height: 40, extra: true },
  ]) {
    geometry.assertion_visibility.checks[1].visual_bounds = bounds;
    assert.throws(() => validateProbeResult(geometry, plan), /visual_bounds/);
  }
  // Stable scrollbar gutters reduce layout dimensions, while the
  // native document viewport and screenshot retain the routed dimensions.
  const gutter = structuredClone(result);
  gutter.page.css_viewport.client_width = 1013;
  gutter.page.css_viewport.client_height = 589;
  assert.doesNotThrow(() => validateProbeResult(gutter, plan));
  for (const [field, value] of [
    ["client_width", 1025],
    ["client_height", 601],
    ["client_width", 0],
    ["client_height", 0],
  ]) {
    const invalid = structuredClone(result);
    invalid.page.css_viewport[field] = value;
    assert.throws(() => validateProbeResult(invalid, plan), /viewport/);
  }
  const scrolled = structuredClone(result);
  scrolled.page.css_viewport.scroll_height = 2000;
  scrolled.page.css_viewport.scroll_y = 1400;
  assert.doesNotThrow(() => validateProbeResult(scrolled, plan));
  for (const offset of [-1, 1401, 1.5, null, "1"]) {
    scrolled.page.css_viewport.scroll_y = offset;
    assert.throws(() => validateProbeResult(scrolled, plan), /viewport/);
  }
  assert.doesNotThrow(() =>
    validateProbeResult(
      {
        ...result,
        timestamps: {
          started_at: "2026-09-04T00:00:00.000000001Z",
          page_ready_at: "2026-09-04T08:00:00.000000002+08:00",
          captured_at: "2026-09-04T00:00:00.000000003Z",
          completed_at: "2026-09-04T00:00:01Z",
        },
      },
      plan
    )
  );
  for (const invalidTimestamp of ["2026-09-04", "Thu, 04 Sep 2026 00:00:00 GMT"]) {
    assert.ok(Number.isFinite(Date.parse(invalidTimestamp)));
    assert.throws(
      () =>
        validateProbeResult(
          {
            ...result,
            timestamps: { ...result.timestamps, page_ready_at: invalidTimestamp },
          },
          plan
        ),
      /timestamps must be ordered RFC 3339/
    );
  }
  assert.throws(
    () =>
      validateProbeResult(
        {
          ...result,
          timestamps: {
            ...result.timestamps,
            page_ready_at: "2026-09-04T00:00:01.000000002Z",
            captured_at: "2026-09-04T00:00:01.000000001Z",
          },
        },
        plan
      ),
    /timestamps must be ordered RFC 3339/
  );
  assert.throws(
    () =>
      validateProbeResult(
        {
          ...result,
          page: {
            ...result.page,
            final_url: redactedUrlIdentity(`${plan.expectedUrl}?drift=1`, "URL").public,
          },
        },
        plan
      ),
    /navigation drift/
  );
  assert.throws(
    () =>
      validateProbeResult(
        {
          ...result,
          page: {
            ...result.page,
            css_viewport: { ...result.page.css_viewport, inner_width: 1000 },
          },
        },
        plan
      ),
    /CSS viewport/
  );
  assert.throws(
    () =>
      validateProbeResult(
        {
          ...result,
          network: { ...result.network, violations: [{ origin: "https://evil.test" }] },
        },
        plan
      ),
    /network policy violation/
  );
});

test("capture manifest rejects unknown fields at nested boundaries", () => {
  const publicUrl = redactedUrlIdentity("http://127.0.0.1/accounts/1", "URL").public;
  const fixture = {
    schema_version: 2,
    kind: "product-ui-capture",
    run_id: "dc_test",
    mode: "product-ui",
    commit: "a".repeat(40),
    route: { path: ".pm/dev-sessions/test/design-critique/route.json", sha256: "b".repeat(64) },
    subject_id: "account-detail",
    coverage: { id: "account-primary-desktop", state: "primary", viewport: "desktop" },
    capture: {
      id: "capture-account-primary-desktop-r1",
      path: ".pm/example/capture.png",
      sha256: "c".repeat(64),
      pixel_sha256: "d".repeat(64),
      visual_metrics: {
        meaningful_pixel_ratio: 0.4,
        meaningful_tile_ratio: 0.8,
        color_bucket_count: 12,
        luminance_range: 180,
        perceptual_grid: Buffer.alloc(192, 64).toString("base64"),
      },
      width: 1024,
      height: 600,
      full_page: false,
      round: 1,
      captured_at: "2026-09-04T00:00:00.000Z",
    },
    raw_evidence: {
      accessibility_tree: { path: ".pm/example/a11y.json", sha256: "e".repeat(64) },
      dom_audit: { path: ".pm/example/dom.json", sha256: "f".repeat(64) },
      network_ledger: { path: ".pm/example/network.json", sha256: "0".repeat(64) },
    },
    page: {
      route_surface: "/accounts/:id",
      requested_url: publicUrl,
      expected_url: publicUrl,
      final_url: publicUrl,
      target_id: "target",
      main_frame_id: "frame",
      loader_id: "loader",
      css_viewport: {
        inner_width: 1024,
        inner_height: 600,
        client_width: 1024,
        client_height: 600,
        scroll_width: 1024,
        scroll_height: 600,
        device_scale_factor: 1,
        scroll_x: 0,
        scroll_y: 0,
        visual_scale: 1,
        page_zoom: 1,
      },
      state_assertion: {
        path: ".pm/example/assertion.json",
        sha256: "1".repeat(64),
        passed: true,
        visibility: {
          method: "cdp-dom-get-node-for-location-v1",
          effective_opacity_floor: 0.01,
          verified_nodes: 2,
          checks: [
            {
              label: "state marker",
              asserted_backend_node_id: 1,
              hit_backend_node_id: 2,
              x: 10,
              y: 10,
            },
            {
              label: "state assertion clause 1",
              asserted_backend_node_id: 3,
              hit_backend_node_id: 3,
              x: 20,
              y: 20,
            },
          ],
        },
      },
    },
    observation: {
      assurance_level: "workflow-attested-non-cryptographic",
      producer: { name: "pm:design-critique-capture", version: "1.0.0" },
      browser: {
        engine: "chromium",
        before: { path: "/browser", bytes: 1, sha256: "2".repeat(64), version: "Chrome 1" },
        after: { path: "/browser", bytes: 1, sha256: "2".repeat(64), version: "Chrome 1" },
      },
      source: {
        before: { head: "a", tree: "b", tracked_status_sha256: "3".repeat(64), clean: true },
        after: { head: "a", tree: "b", tracked_status_sha256: "3".repeat(64), clean: true },
        guard: "clean-tracked-tree-before-and-after",
      },
      network: {
        policy: "explicit-origin-allowlist",
        allowed_origins: [],
        observed_origins: [],
        request_count: 0,
        ledger_sha256: "4".repeat(64),
        violations: 0,
      },
      configuration: {
        readiness_timeout_ms: 15_000,
        settle_ms: 250,
        browser_args_profile: "pm-product-ui-capture-v2",
        acquisition: "native-cdp-dom-ax-plus-two-pixel-stability-samples-and-network-barrier",
      },
      invocation_configuration_sha256: "5".repeat(64),
      stability: {
        samples: 2,
        native_observations_sha256: "6".repeat(64),
        decoded_pixels_sha256: "d".repeat(64),
      },
    },
    timestamps: {
      started_at: "2026-09-04T00:00:00.000Z",
      page_ready_at: "2026-09-04T00:00:00.000Z",
      captured_at: "2026-09-04T00:00:00.000Z",
      completed_at: "2026-09-04T00:00:00.000Z",
    },
  };
  assert.doesNotThrow(() => manifestShape(fixture));
  assert.throws(
    () => manifestShape({ ...fixture, capture: { ...fixture.capture, trusted: true } }),
    /trusted is an unknown field/
  );
});

test("visible assertions account for ancestors, clipping, and viewport intersection", () => {
  const metrics = {
    cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 100, clientHeight: 100 },
  };
  const createNode = (index, parentIndex, bounds, styles = {}, attributes = {}) => ({
    index,
    parentIndex,
    attributes,
    layout: { bounds },
    styles,
  });
  const style = (node, name) => node.styles[name] || "";
  const standardMask = (image, overrides = {}) => ({
    "mask-image": image,
    "mask-mode": "alpha",
    "mask-size": "auto",
    "mask-position": "0% 0%",
    "mask-repeat": "repeat",
    "mask-origin": "border-box",
    "mask-clip": "border-box",
    "mask-composite": "add",
    ...overrides,
  });

  const root = createNode(0, -1, [0, 0, 100, 100]);
  const partial = createNode(1, 0, [95, 95, 20, 20]);
  assert.equal(nodeVisibleInViewport(partial, [root, partial], style, metrics), true);

  const transparentRoot = createNode(0, -1, [0, 0, 100, 100], { opacity: "0" });
  const child = createNode(1, 0, [10, 10, 20, 20]);
  assert.equal(nodeVisibleInViewport(child, [transparentRoot, child], style, metrics), false);
  const nearTransparentRoot = createNode(0, -1, [0, 0, 100, 100], { opacity: "0.009" });
  assert.equal(nodeVisibleInViewport(child, [nearTransparentRoot, child], style, metrics), false);

  const visibilityHiddenRoot = createNode(0, -1, [0, 0, 100, 100], {
    visibility: "hidden",
  });
  const inheritedHiddenChild = createNode(1, 0, [10, 10, 20, 20], {
    visibility: "hidden",
  });
  assert.equal(
    nodeVisibleInViewport(
      inheritedHiddenChild,
      [visibilityHiddenRoot, inheritedHiddenChild],
      style,
      metrics
    ),
    false
  );
  const visibilityOverrideChild = createNode(1, 0, [10, 10, 20, 20], {
    visibility: "visible",
  });
  assert.equal(
    nodeVisibleInViewport(
      visibilityOverrideChild,
      [visibilityHiddenRoot, visibilityOverrideChild],
      style,
      metrics
    ),
    true
  );

  const cssShownHiddenRoot = createNode(
    0,
    -1,
    [0, 0, 100, 100],
    { display: "block" },
    { hidden: "" }
  );
  assert.equal(
    nodeVisibleInViewport(child, [cssShownHiddenRoot, child], style, metrics),
    true,
    "computed display must remain authoritative when author CSS overrides [hidden]"
  );

  for (const blockingStyles of [{ display: "none" }, { "content-visibility": "hidden" }]) {
    const blockingRoot = createNode(0, -1, [0, 0, 100, 100], blockingStyles);
    assert.equal(nodeVisibleInViewport(child, [blockingRoot, child], style, metrics), false);
  }

  const clippedRoot = createNode(0, -1, [0, 0, 50, 50], {
    "overflow-x": "hidden",
    "overflow-y": "hidden",
  });
  const clippedChild = createNode(1, 0, [60, 60, 20, 20]);
  assert.equal(
    nodeVisibleInViewport(clippedChild, [clippedRoot, clippedChild], style, metrics),
    false
  );

  for (const paintStyles of [
    { "clip-path": "inset(50%)" },
    { "clip-path": "circle(0% at 50% 50%)" },
    { filter: "blur(2px) opacity(0%)" },
    { "mask-image": "linear-gradient(transparent, transparent)" },
    { "mask-image": "radial-gradient(circle at center, transparent, transparent)" },
    {
      "mask-image":
        "repeating-radial-gradient(circle at center, transparent 0 10px, transparent 10px 20px)",
    },
    { "mask-image": "conic-gradient(transparent, transparent)" },
    { "mask-image": "linear-gradient(black 0 0, transparent 0 100%)" },
    { "mask-image": "linear-gradient(black, 0%, transparent)" },
    { "mask-image": "radial-gradient(circle 0px, black, transparent)" },
    { "mask-image": "url(data:image/svg+xml;base64,PHN2Zy8+)" },
    { "mask-image": "linear-gradient(black, black)" },
    standardMask("linear-gradient(black, black)", { "mask-mode": "luminance" }),
    {
      "mask-image": "linear-gradient(black, black), linear-gradient(black, black)",
      "mask-mode": "alpha, luminance",
    },
    standardMask("none, linear-gradient(black, black)", {
      "mask-mode": "alpha, luminance",
    }),
    standardMask("none, linear-gradient(black, black)", {
      "mask-mode": "luminance, alpha",
    }),
    standardMask("none, none, linear-gradient(black, black)"),
    standardMask("linear-gradient(black, black), linear-gradient(black, black)", {
      "mask-composite": "subtract",
    }),
    standardMask("none, linear-gradient(black, black)", {
      "mask-composite": "subtract, add",
    }),
    standardMask("linear-gradient(black, black)", {
      "mask-size": "0px 0px",
      "mask-repeat": "no-repeat",
    }),
    standardMask("linear-gradient(rgba(0, 0, 0, 0.005), rgba(0, 0, 0, 0.005))"),
    standardMask("radial-gradient(circle at center, transparent, black)", {
      "mask-mode": "match-source",
    }),
    standardMask("radial-gradient(circle closest-side at 200% 200%, black, transparent)"),
    standardMask("conic-gradient(transparent, black)", { "mask-mode": "match-source" }),
    standardMask(
      "conic-gradient(from 180deg at 1000% 1000%, black, transparent, transparent, black)"
    ),
    { "-webkit-mask-image": "linear-gradient(rgba(0, 0, 0, 0), transparent)" },
    { "-webkit-mask-image": "linear-gradient(black, black)" },
    { "-webkit-mask-box-image-source": "linear-gradient(transparent, transparent)" },
  ]) {
    const paintClippedRoot = createNode(0, -1, [0, 0, 100, 100], paintStyles);
    assert.equal(nodeVisibleInViewport(child, [paintClippedRoot, child], style, metrics), false);
  }

  for (const partialPaintStyles of [
    { "clip-path": "inset(10%)" },
    { "clip-path": "circle(40% at 50% 50%)" },
    { filter: "opacity(50%)" },
    standardMask("linear-gradient(transparent, black)"),
    standardMask("linear-gradient(black, black)"),
    standardMask("linear-gradient(black, black)", { "mask-mode": "alpha, luminance" }),
  ]) {
    const partiallyPaintedRoot = createNode(0, -1, [0, 0, 100, 100], partialPaintStyles);
    assert.equal(nodeVisibleInViewport(child, [partiallyPaintedRoot, child], style, metrics), true);
  }

  const offscreen = createNode(1, 0, [101, 10, 20, 20]);
  assert.equal(nodeVisibleInViewport(offscreen, [root, offscreen], style, metrics), false);
});

test("visibility evaluation is iterative and linear at the maximum DOM depth", () => {
  const count = 50_000;
  const model = Array.from({ length: count }, (_, index) => ({
    index,
    parentIndex: index - 1,
    attributes: {},
    layout: { bounds: [0, 0, 10, 10] },
    styles: {
      display: "block",
      visibility: "visible",
      opacity: "1",
      "overflow-x": "visible",
      "overflow-y": "visible",
      "content-visibility": "visible",
      "clip-path": "none",
      filter: "none",
      "mask-image": "none",
      "-webkit-mask-image": "none",
    },
  }));
  const metrics = {
    cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 100, clientHeight: 100 },
  };
  let styleReads = 0;
  const style = (node, name) => {
    styleReads += 1;
    return node.styles[name] || "";
  };

  const evaluate = createVisibilityEvaluator(model, style, metrics);
  for (const node of model) assert.notEqual(evaluate(node), null);

  assert.ok(styleReads <= count * 12, `expected linear style reads, observed ${styleReads}`);
});

test("DOM observations exclude ancestor-hidden, clipped, and offscreen descendants", () => {
  const computedStyles = [
    "display",
    "visibility",
    "opacity",
    "font-size",
    "font-weight",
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
  ];
  const styleValues = (overrides = {}) =>
    computedStyles.map(
      (name) =>
        overrides[name] ??
        {
          display: "block",
          visibility: "visible",
          opacity: "1",
          "font-size": "16px",
          "font-weight": "400",
          overflow: "visible",
          "overflow-x": "visible",
          "overflow-y": "visible",
          "content-visibility": "visible",
          "clip-path": "none",
          filter: "none",
          "mask-image": "none",
          "mask-mode": "match-source",
          "mask-size": "auto",
          "mask-position": "0% 0%",
          "mask-repeat": "repeat",
          "mask-origin": "border-box",
          "mask-clip": "border-box",
          "mask-composite": "add",
          "-webkit-mask-image": "none",
          position: "static",
        }[name]
    );
  const node = (index, parentIndex, nodeName, bounds, overrides = {}) => ({
    index,
    backendNodeId: index + 1,
    parentIndex,
    nodeName,
    attributes: { id: `node-${index}` },
    layout: { bounds, styles: styleValues(overrides) },
  });
  const metrics = {
    cssLayoutViewport: { clientWidth: 400, clientHeight: 300 },
    cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 400, clientHeight: 300 },
    cssContentSize: { width: 500, height: 300 },
  };
  const visiblePair = [
    node(1, 0, "h1", [10, 10, 180, 30], { "font-size": "24px" }),
    node(2, 0, "h2", [10, 50, 180, 24], { "font-size": "16px" }),
  ];
  const scenarios = [
    [
      node(3, 0, "div", [10, 100, 180, 80], { opacity: "0" }),
      node(4, 3, "h1", [10, 100, 180, 24], { "font-size": "12px" }),
      node(5, 3, "h2", [10, 130, 180, 30], { "font-size": "30px" }),
    ],
    [
      node(3, 0, "div", [10, 100, 40, 40], {
        overflow: "hidden",
        "overflow-x": "hidden",
        "overflow-y": "hidden",
      }),
      node(4, 3, "h1", [100, 100, 180, 24], { "font-size": "12px" }),
      node(5, 3, "h2", [100, 130, 180, 30], { "font-size": "30px" }),
    ],
    [
      node(3, 0, "div", [450, 100, 180, 80]),
      node(4, 3, "h1", [450, 100, 180, 24], { "font-size": "12px" }),
      node(5, 3, "h2", [450, 130, 180, 30], { "font-size": "30px" }),
    ],
    [
      node(3, 0, "div", [10, 100, 180, 80], { "clip-path": "inset(50%)" }),
      node(4, 3, "h1", [10, 100, 180, 24], { "font-size": "12px" }),
      node(5, 3, "h2", [10, 130, 180, 30], { "font-size": "30px" }),
    ],
    [
      node(3, 0, "div", [10, 100, 180, 80], { filter: "opacity(0)" }),
      node(4, 3, "h1", [10, 100, 180, 24], { "font-size": "12px" }),
      node(5, 3, "h2", [10, 130, 180, 30], { "font-size": "30px" }),
    ],
    [
      node(3, 0, "div", [10, 100, 180, 80], {
        "mask-image": "linear-gradient(transparent, transparent)",
      }),
      node(4, 3, "h1", [10, 100, 180, 24], { "font-size": "12px" }),
      node(5, 3, "h2", [10, 130, 180, 30], { "font-size": "30px" }),
    ],
  ];

  for (const hiddenSubtree of scenarios) {
    const model = [node(0, -1, "main", [0, 0, 400, 300]), ...visiblePair, ...hiddenSubtree];
    assert.deepEqual(domObservations(model, metrics, computedStyles).hierarchy, []);
  }

  const clippedAlignmentModel = [
    node(0, -1, "main", [0, 0, 400, 300]),
    node(1, 0, "section", [0, 100, 100, 100], {
      overflow: "hidden",
      "overflow-x": "hidden",
      "overflow-y": "hidden",
    }),
    node(2, 1, "div", [0, 100, 100, 20]),
    node(3, 1, "div", [0, 130, 100, 20]),
    node(4, 1, "div", [0, 160, 150, 20]),
  ];
  assert.deepEqual(
    domObservations(clippedAlignmentModel, metrics, computedStyles).edge_alignment,
    [],
    "alignment must use the rendered intersection rather than clipped-away bounds"
  );
});

test("DOM consistency separates declared and native variants within component groups", () => {
  const computedStyles = [
    "display",
    "visibility",
    "opacity",
    "background-color",
    "overflow",
    "overflow-x",
    "overflow-y",
    "content-visibility",
  ];
  const styleValues = (background) =>
    computedStyles.map(
      (name) =>
        ({
          display: "block",
          visibility: "visible",
          opacity: "1",
          "background-color": background,
          overflow: "visible",
          "overflow-x": "visible",
          "overflow-y": "visible",
          "content-visibility": "visible",
        })[name]
    );
  const button = (index, classes, background, attributes = {}) => ({
    index,
    backendNodeId: index + 1,
    parentIndex: 0,
    nodeName: "button",
    attributes: { id: `button-${index}`, class: classes, ...attributes },
    layout: { bounds: [10, 10 + index * 30, 120, 24], styles: styleValues(background) },
  });
  const root = {
    index: 0,
    backendNodeId: 1,
    parentIndex: -1,
    nodeName: "main",
    attributes: {},
    layout: { bounds: [0, 0, 400, 300], styles: styleValues("transparent") },
  };
  const metrics = {
    cssLayoutViewport: { clientWidth: 400, clientHeight: 300 },
    cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 400, clientHeight: 300 },
    cssContentSize: { width: 400, height: 300 },
  };
  const primaryOne = button(1, "button primary", "rgb(0, 80, 200)", {
    "aria-label": "Save account",
  });
  const primaryTwo = button(2, "primary button", "rgb(0, 80, 200)", {
    "aria-label": "Invite member",
  });
  const secondary = button(3, "button secondary", "rgb(255, 255, 255)", {
    "aria-label": "Cancel",
  });

  assert.deepEqual(
    domObservations([root, primaryOne, primaryTwo, secondary], metrics, computedStyles).consistency,
    []
  );

  const divergentPrimary = button(2, "primary button", "rgb(200, 0, 0)", {
    "aria-label": "Arbitrary replacement label",
  });
  const findings = domObservations(
    [root, primaryOne, divergentPrimary, secondary],
    metrics,
    computedStyles
  ).consistency;
  assert.equal(findings.length, 1);
  assert.equal(findings[0].code, "visual-variance");
  assert.match(findings[0].detail, /^button background-color:/);
  assert.doesNotMatch(findings[0].detail, /Arbitrary replacement label/);

  const explicitPrimaryOne = button(1, "button primary is-idle", "rgb(0, 80, 200)", {
    "data-component": "action",
    "data-variant": "primary",
  });
  const explicitPrimaryTwo = button(2, "button primary analytics-hook", "rgb(200, 0, 0)", {
    "data-component": "action",
    "data-variant": "primary",
  });
  const explicitSecondary = button(3, "button secondary", "rgb(255, 255, 255)", {
    "data-component": "action",
    "data-variant": "secondary",
  });
  const explicitFindings = domObservations(
    [root, explicitPrimaryOne, explicitPrimaryTwo, explicitSecondary],
    metrics,
    computedStyles
  ).consistency;
  assert.equal(explicitFindings.length, 1);
  assert.equal(explicitFindings[0].code, "visual-variance");
  assert.match(explicitFindings[0].detail, /^button background-color:/);

  const componentOnlyPrimaryOne = button(1, "action primary", "rgb(0, 80, 200)", {
    "data-component": "action",
  });
  const componentOnlyPrimaryTwo = button(2, "primary action", "rgb(200, 0, 0)", {
    "data-component": "action",
  });
  const componentOnlySecondary = button(3, "action secondary", "rgb(255, 255, 255)", {
    "data-component": "action",
  });
  const componentOnlyFindings = domObservations(
    [root, componentOnlyPrimaryOne, componentOnlyPrimaryTwo, componentOnlySecondary],
    metrics,
    computedStyles
  ).consistency;
  assert.equal(componentOnlyFindings.length, 1);
  assert.equal(componentOnlyFindings[0].code, "visual-variance");

  const disabledPrimary = button(2, "primary button", "rgb(180, 180, 180)", {
    disabled: "",
  });
  assert.deepEqual(
    domObservations([root, primaryOne, disabledPrimary], metrics, computedStyles).consistency,
    [],
    "enabled and disabled controls are intentional native states"
  );

  const focusedPrimary = button(3, "primary button", "rgb(200, 0, 0)");
  assert.deepEqual(
    domObservations(
      [root, primaryOne, primaryTwo, focusedPrimary],
      metrics,
      computedStyles,
      null,
      metrics.cssLayoutViewport,
      null,
      new Set([focusedPrimary.backendNodeId])
    ).consistency,
    [],
    "a native focused control must not be compared against unfocused controls"
  );
  assert.equal(
    domObservations(
      [root, primaryOne, divergentPrimary, focusedPrimary],
      metrics,
      computedStyles,
      null,
      metrics.cssLayoutViewport,
      null,
      new Set([focusedPrimary.backendNodeId])
    ).consistency.length,
    1,
    "native focus elsewhere must not conceal a same-state visual defect"
  );

  const input = (index, type, background) => ({
    index,
    backendNodeId: index + 1,
    parentIndex: 0,
    nodeName: "input",
    attributes: { id: `input-${index}`, type },
    layout: { bounds: [10, 10 + index * 30, 120, 24], styles: styleValues(background) },
  });
  const textInput = input(1, "text", "rgb(255, 255, 255)");
  const checkboxInput = input(2, "checkbox", "rgb(0, 80, 200)");
  assert.deepEqual(
    domObservations([root, textInput, checkboxInput], metrics, computedStyles).consistency,
    [],
    "different native input types must not be compared as one visual variant"
  );

  const divergentTextInput = input(2, "text", "rgb(200, 0, 0)");
  const textInputFindings = domObservations(
    [root, textInput, divergentTextInput],
    metrics,
    computedStyles
  ).consistency;
  assert.equal(textInputFindings.length, 1);
  assert.equal(textInputFindings[0].code, "visual-variance");
});

test("DOM asymmetry requires a repeated component baseline and reports only outliers", () => {
  const computedStyles = [
    "display",
    "visibility",
    "opacity",
    "padding-top",
    "padding-right",
    "padding-bottom",
    "padding-left",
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
  ];
  const styleValues = (padding) => {
    const [top, right, bottom, left] = padding;
    return computedStyles.map(
      (name) =>
        ({
          display: "block",
          visibility: "visible",
          opacity: "1",
          "padding-top": `${top}px`,
          "padding-right": `${right}px`,
          "padding-bottom": `${bottom}px`,
          "padding-left": `${left}px`,
          overflow: "visible",
          "overflow-x": "visible",
          "overflow-y": "visible",
          "content-visibility": "visible",
          "clip-path": "none",
          filter: "none",
          "mask-image": "none",
          "mask-mode": "match-source",
          "mask-size": "auto",
          "mask-position": "0% 0%",
          "mask-repeat": "repeat",
          "mask-origin": "border-box",
          "mask-clip": "border-box",
          "mask-composite": "add",
          "-webkit-mask-image": "none",
        })[name]
    );
  };
  const container = (index, classes, padding, attributes = {}) => ({
    index,
    backendNodeId: index + 1,
    parentIndex: 0,
    nodeName: "section",
    attributes: { id: `container-${index}`, class: classes, ...attributes },
    layout: { bounds: [10, 10 + index * 50, 200, 40], styles: styleValues(padding) },
  });
  const root = {
    index: 0,
    backendNodeId: 1,
    parentIndex: -1,
    nodeName: "main",
    attributes: {},
    layout: { bounds: [0, 0, 400, 300], styles: styleValues([0, 0, 0, 0]) },
  };
  const metrics = {
    cssLayoutViewport: { clientWidth: 400, clientHeight: 300 },
    cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 400, clientHeight: 300 },
    cssContentSize: { width: 400, height: 300 },
  };

  const intentionalHero = container(1, "hero", [24, 16, 8, 16]);
  assert.deepEqual(
    domObservations([root, intentionalHero], metrics, computedStyles).asymmetry,
    [],
    "one-off asymmetric composition has no repeated-component baseline"
  );

  const cardOne = container(1, "card", [16, 16, 16, 16]);
  const cardTwo = container(2, "card", [16, 16, 16, 16]);
  const cardOutlier = container(3, "card", [28, 16, 8, 16]);
  const outliers = domObservations(
    [root, cardOne, cardTwo, cardOutlier],
    metrics,
    computedStyles
  ).asymmetry;
  assert.equal(outliers.length, 1);
  assert.equal(outliers[0].code, "asymmetric-padding");
  assert.match(outliers[0].detail, /repeated component baseline 16px\/16px/);

  const intentionalOne = container(1, "timeline-row", [24, 16, 8, 16]);
  const intentionalTwo = container(2, "timeline-row", [24, 16, 8, 16]);
  const intentionalThree = container(3, "timeline-row", [24, 16, 8, 16]);
  assert.deepEqual(
    domObservations(
      [root, intentionalOne, intentionalTwo, intentionalThree],
      metrics,
      computedStyles
    ).asymmetry,
    [],
    "repeated intentional asymmetry is a component pattern rather than an outlier"
  );

  const splitOne = container(1, "split-card", [16, 16, 16, 16]);
  const splitTwo = container(2, "split-card", [16, 16, 16, 16]);
  const splitThree = container(3, "split-card", [28, 16, 8, 16]);
  const splitFour = container(4, "split-card", [28, 16, 8, 16]);
  assert.deepEqual(
    domObservations([root, splitOne, splitTwo, splitThree, splitFour], metrics, computedStyles)
      .asymmetry,
    [],
    "an even style split does not establish a repeated-component baseline"
  );
});

test("focus indicator geometry includes changed outer shadows but excludes the control interior", () => {
  const node = { backendNodeId: 1, layout: { bounds: [20, 20, 40, 40] } };
  const before = {
    "outline-style": "none",
    "outline-width": "0px",
    "outline-offset": "0px",
    "outline-color": "rgb(0, 0, 0)",
    "box-shadow": "none",
  };
  const after = { ...before, "box-shadow": "rgb(0, 0, 255) 0px 0px 0px 3px" };
  const metrics = {
    cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 100, clientHeight: 100 },
  };
  const regions = focusIndicatorRegions(node, (n, key) => after[key], before, metrics);
  assert.equal(regions.length, 4);
  const decoration = "rgb(0, 0, 0) 0px 10px 15px -3px";
  assert.deepEqual(
    focusIndicatorRegions(
      node,
      (n, key) => (key === "box-shadow" ? `${decoration}, ${after[key]}` : after[key]),
      { ...before, "box-shadow": decoration },
      metrics
    ),
    regions,
    "unchanged decorative shadow must not enlarge a newly added focus ring"
  );
  assert.ok(
    regions.every((r) => !(r.x < 60 && r.x + r.width > 20 && r.y < 60 && r.y + r.height > 20))
  );
  assert.deepEqual(
    focusIndicatorRegions(node, (n, key) => before[key], before, metrics),
    []
  );
  assert.deepEqual(
    focusIndicatorRegions(node, (n, key) => after[key], null, metrics),
    []
  );
});

test("native hit testing distinguishes legitimate nested content from occluding overlays", async () => {
  const metrics = {
    cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 100, clientHeight: 100 },
  };
  const target = {
    index: 0,
    backendNodeId: 1,
    parentIndex: -1,
    attributes: {},
    layout: { bounds: [10, 10, 40, 40] },
    styles: {},
  };
  const descendant = {
    index: 1,
    backendNodeId: 2,
    parentIndex: 0,
    attributes: {},
    layout: { bounds: [15, 15, 10, 10] },
    styles: {},
  };
  const overlay = {
    index: 2,
    backendNodeId: 3,
    parentIndex: -1,
    attributes: {},
    layout: { bounds: [0, 0, 100, 100] },
    styles: {},
  };
  const model = [target, descendant, overlay];
  const style = (node, name) => node.styles[name] || "";
  await assert.rejects(
    () =>
      verifyAssertionHitTargets(
        { send: async () => ({ backendNodeId: overlay.backendNodeId }) },
        [{ label: "state marker", node: target }],
        model,
        style,
        metrics
      ),
    /fully occluded/
  );
  const passed = await verifyAssertionHitTargets(
    { send: async () => ({ backendNodeId: descendant.backendNodeId }) },
    [{ label: "state marker", node: target }],
    model,
    style,
    metrics
  );
  assert.equal(passed.verified_nodes, 1);
  assert.deepEqual(passed.checks[0].visual_bounds, { x: 10, y: 10, width: 40, height: 40 });
  target.styles = { "outline-style": "solid", "outline-width": "2px", "outline-offset": "2px" };
  const outlined = await verifyAssertionHitTargets(
    { send: async () => ({ backendNodeId: descendant.backendNodeId }) },
    [{ label: "state marker", node: target }],
    model,
    style,
    metrics
  );
  assert.deepEqual(outlined.checks[0].visual_bounds, { x: 5, y: 5, width: 50, height: 50 });
  target.styles = {};

  const nestedWrapper = {
    index: 2,
    backendNodeId: 3,
    parentIndex: target.index,
    attributes: {},
    layout: { bounds: [10, 10, 40, 40] },
    styles: {},
  };
  const nestedOverlay = {
    index: 3,
    backendNodeId: 4,
    parentIndex: nestedWrapper.index,
    attributes: {},
    layout: { bounds: [0, 0, 100, 100] },
    styles: { position: "fixed" },
  };
  await assert.rejects(
    () =>
      verifyAssertionHitTargets(
        { send: async () => ({ backendNodeId: nestedOverlay.backendNodeId }) },
        [{ label: "state marker", node: target }],
        [target, descendant, nestedWrapper, nestedOverlay],
        style,
        metrics
      ),
    /covered by a positioned descendant/
  );
});

test("observation limits fail loudly instead of truncating evidence", () => {
  const landmarkModel = Array.from({ length: 101 }, (_, index) => ({
    index,
    backendNodeId: index + 1,
    parentIndex: -1,
    nodeName: "nav",
    attributes: { id: `nav-${index}` },
    layout: { bounds: [0, 0, 10, 10], styles: [] },
  }));
  const landmarkTree = {
    nodes: landmarkModel.map((node) => ({
      ignored: false,
      backendDOMNodeId: node.backendNodeId,
      role: { value: "navigation" },
      name: { value: `Navigation ${node.index}` },
      properties: [],
    })),
  };
  assert.throws(
    () => accessibilityObservations(landmarkTree, landmarkModel),
    /accessibility landmarks exceed/
  );

  const values = [];
  appendBoundedEvidence(values, "first", 1, "network requests");
  assert.throws(
    () => appendBoundedEvidence(values, "second", 1, "network requests"),
    /network requests exceed/
  );
  assert.deepEqual(values, ["first"]);
});

test("WebSocket policy requires explicit socket origins and orders allow rules before denies", () => {
  assert.deepEqual(
    [...webSocketPolicyOrigins(new Set(["http://example.test:8080", "ws://example.test:8080"]))],
    ["http://example.test:8080", "ws://example.test:8080"]
  );
  assert.deepEqual(
    webSocketBlockPatterns(new Set(["http://example.test:8080", "ws://example.test:8080"])),
    [
      { urlPattern: "ws://example.test:8080/*", block: false },
      { urlPattern: "ws://*:*/*", block: true },
      { urlPattern: "wss://*:*/*", block: true },
    ]
  );
  assert.deepEqual(
    [...normalizeAllowedOrigins(["https://example.test", "wss://socket.example.test"])],
    ["https://example.test", "wss://socket.example.test"]
  );
  assert.throws(() => normalizeAllowedOrigins(["wss://*.example.test"]), /wildcard-free/);
  assert.throws(
    () =>
      prepareCapturePlan(
        route(),
        ".pm/dev-sessions/test/design-critique/route.json",
        planOptions({ allowedOrigins: ["wss://*.example.test"] })
      ),
    /cannot contain wildcards/
  );
});

test("WebSocket policy falls back to block-all and fails closed if neither mode installs", async () => {
  const fallbackCalls = [];
  const fallbackClient = {
    async send(method, params) {
      fallbackCalls.push([method, params]);
      if (params.urlPatterns) throw new Error("modern patterns unavailable");
      return {};
    },
  };
  assert.equal(
    await installWebSocketPolicy(fallbackClient, new Set(["wss://socket.example.test"])),
    "block-all-fallback"
  );
  assert.deepEqual(fallbackCalls, [
    [
      "Network.setBlockedURLs",
      {
        urlPatterns: [
          { urlPattern: "wss://socket.example.test/*", block: false },
          { urlPattern: "ws://*:*/*", block: true },
          { urlPattern: "wss://*:*/*", block: true },
        ],
      },
    ],
    ["Network.setBlockedURLs", { urls: ["ws://*", "wss://*"] }],
  ]);

  const unavailableClient = {
    async send(_method, params) {
      throw new Error(params.urlPatterns ? "modern unavailable" : "legacy unavailable");
    },
  };
  await assert.rejects(
    installWebSocketPolicy(unavailableClient, new Set()),
    /cannot install the pre-connect WebSocket policy: legacy unavailable/
  );
});

function waitForChildLine(child, timeoutMs = 5_000) {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(
      () => reject(new Error("child did not report readiness")),
      timeoutMs
    );
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      const newline = stdout.indexOf("\n");
      if (newline === -1) return;
      clearTimeout(timeout);
      resolve(stdout.slice(0, newline));
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk) => {
      stderr += chunk;
    });
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("exit", (code) => {
      if (stdout.includes("\n")) return;
      clearTimeout(timeout);
      reject(new Error(`child exited ${code} before readiness: ${stderr.trim()}`));
    });
  });
}

function waitForChildResult(child, timeoutMs = 90_000) {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("child command timed out"));
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timeout);
      resolve({ code, stdout, stderr });
    });
  });
}

function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
    }, 1_000);
    child.once("exit", () => {
      clearTimeout(timeout);
      resolve();
    });
    child.kill("SIGTERM");
  });
}

async function startLoopbackWebSocketServer(root) {
  const statsPath = path.join(root, "stats.json");
  const requestsPath = `${statsPath}.requests.json`;
  const serverSource = String.raw`
    const crypto = require("node:crypto");
    const fs = require("node:fs");
    const http = require("node:http");
    const statsPath = process.argv[1];
    const stats = { handshakes: 0, frames: 0 };
    const requests = [];
    const save = () => fs.writeFileSync(statsPath, JSON.stringify(stats));
    const countApplicationFrame = (chunk) => {
      if (chunk.length > 0 && (chunk[0] & 0x0f) <= 2) stats.frames += 1;
    };
    save();
    const server = http.createServer((request, response) => {
      const requested = new URL(request.url, "http://" + request.headers.host);
      requests.push(requested.pathname);
      fs.writeFileSync(statsPath + ".requests.json", JSON.stringify(requests));
      if (requested.pathname === "/service-worker.js") {
        const socketUrl = "ws://" + request.headers.host + "/socket";
        response.writeHead(200, {
          "content-type": "text/javascript; charset=utf-8",
          "service-worker-allowed": "/"
        });
        response.end("new WebSocket(" + JSON.stringify(socketUrl) + ");");
        return;
      }
      if (requested.pathname !== "/capture") {
        response.writeHead(404);
        response.end();
        return;
      }
      const frameDelay = Number(requested.searchParams.get("frameDelay") || 0);
      const directSocket = requested.searchParams.get("directSocket") !== "0";
      const workerSocket = requested.searchParams.get("workerSocket") === "1";
      const nestedWorkerSocket = requested.searchParams.get("nestedWorkerSocket") === "1";
      const sharedWorker = requested.searchParams.get("sharedWorker") === "1";
      const serviceWorker = requested.searchParams.get("serviceWorker") === "1";
      const socketUrl = "ws://" + request.headers.host + "/socket";
      const directSocketScript = directSocket
        ? '<script>const socket=new WebSocket(' + JSON.stringify(socketUrl) + ');' +
          'socket.addEventListener("open",()=>setTimeout(()=>socket.send("capture-frame"),' +
          JSON.stringify(frameDelay) + '));</script>'
        : '';
      const workerSocketScript = workerSocket
        ? '<script>globalThis.__pmWorker=new Worker("data:text/javascript;charset=utf-8,"+' +
          'encodeURIComponent(' + JSON.stringify('new WebSocket(' + JSON.stringify(socketUrl) + ');') + '));</script>'
        : '';
      const nestedWorkerSocketScript = nestedWorkerSocket
        ? '<script>globalThis.__pmOuterWorker=new Worker("data:text/javascript;charset=utf-8,"+' +
          'encodeURIComponent(' + JSON.stringify(
            'globalThis.__pmNestedWorker=new Worker("data:text/javascript;charset=utf-8,"+' +
            'encodeURIComponent(' + JSON.stringify('new WebSocket(' + JSON.stringify(socketUrl) + ');') + '));'
          ) + '));</script>'
        : '';
      const sharedWorkerScript = sharedWorker
        ? '<script>{const source=' + JSON.stringify('new WebSocket(' + JSON.stringify(socketUrl) + ');') +
          ';const workerUrl=URL.createObjectURL(new Blob([source],{type:"text/javascript"}));' +
          'new SharedWorker(workerUrl);}</script>'
        : '';
      const serviceWorkerScript = serviceWorker
        ? '<script>setTimeout(() => navigator.serviceWorker.register("/service-worker.js"), 350);</script>'
        : '';
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(
        '<!doctype html><html><head><meta charset="utf-8"><link rel="icon" href="data:,"><style>' +
        'body{margin:0;background:#eef2ff;color:#172033;font:16px system-ui}' +
        'main{max-width:800px;margin:40px auto;padding:32px;background:white;border-radius:16px}' +
        'button{padding:12px 20px;background:#3157d5;color:white;border:0;border-radius:8px}' +
        '</style></head><body><main data-testid="account-state" data-pm-state="primary">' +
        '<h1>Account overview</h1><p>Stable product evidence.</p><button>Save changes</button>' +
        directSocketScript + workerSocketScript + nestedWorkerSocketScript +
        sharedWorkerScript + serviceWorkerScript + '</main></body></html>'
      );
    });
    server.on("upgrade", (request, socket, head) => {
      stats.handshakes += 1;
      countApplicationFrame(head);
      save();
      const accept = crypto
        .createHash("sha1")
        .update(request.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
        .digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        "Sec-WebSocket-Accept: " + accept + "\r\n\r\n"
      );
      socket.on("data", (chunk) => {
        countApplicationFrame(chunk);
        save();
      });
    });
    server.listen(0, "127.0.0.1", () => {
      process.stdout.write(JSON.stringify({ port: server.address().port }) + "\n");
    });
    process.on("SIGTERM", () => server.close(() => process.exit(0)));
  `;
  const server = spawn(process.execPath, ["-e", serverSource, statsPath], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const { port } = JSON.parse(await waitForChildLine(server));
  return { server, statsPath, requestsPath, port };
}

// A mode radiogroup whose "Existing" selection discloses a sensors radiogroup.
const DISCLOSURE_VARIANTS = {
  disclosure: { placement: "afterend" },
  "trailing-disclosure": { placement: "beforebegin" },
  "pseudo-disclosure": { placement: "beforebegin", pseudo: true },
  "member-disclosure": { placement: "beforebegin", keepOwner: true },
  "relabel-disclosure": { placement: "beforebegin", relabel: true },
};

function disclosureControls({ placement, pseudo = false, keepOwner = false, relabel = false }) {
  const radio = (id, label, checked) =>
    `<button id="${id}" role="radio" aria-checked="${checked}" tabindex="${checked || (relabel && id === "mode-existing") ? 0 : -1}">${label}</button>`;
  const sensorButtons = (a, b) =>
    radio(`sensor-${a}`, `Sensor ${a.toUpperCase()}`, true) +
    radio(`sensor-${b}`, `Sensor ${b.toUpperCase()}`, false);
  const style = pseudo
    ? `<style>section::before,#mode::before,#mode::after{content:"";}</style>`
    : "";
  const modeRadios =
    radio("mode-existing", "Existing", !relabel) +
    radio("mode-new", "New", false) +
    radio("mode-none", "None", false);
  const onSelect = relabel
    ? `id=>{document.querySelector("#sensors").remove();renderSensors(id==="mode-existing"?${JSON.stringify(sensorButtons("a", "b"))}:${JSON.stringify(sensorButtons("c", "d"))})}`
    : keepOwner
      ? `id=>{if(id==="mode-existing")renderSensors();else document.querySelector("#sensors").replaceChildren()}`
      : `id=>{if(id==="mode-existing")renderSensors();else document.querySelector("#sensors")?.remove()}`;
  return `${style}<section aria-label="Disclosure example"><div id="mode" role="radiogroup" aria-label="Mode">${modeRadios}</div></section><script>{const select=(group,radio,onSelect)=>{const radios=[...group.querySelectorAll("[role=radio]")];radios.forEach(item=>{item.tabIndex=item===radio?0:-1;item.setAttribute("aria-checked",String(item===radio))});radio.focus();onSelect?.(radio.id)};const roving=(group,onSelect)=>{if(group.dataset.roving)return;group.dataset.roving="1";group.addEventListener("click",event=>{const radio=event.target.closest("[role=radio]");if(radio)select(group,radio,onSelect)});group.addEventListener("keydown",event=>{const direction=event.key==="ArrowDown"?1:event.key==="ArrowUp"?-1:0;if(!direction)return;event.preventDefault();const radios=[...group.querySelectorAll("[role=radio]")];const next=radios.indexOf(document.activeElement)+direction;if(next>=0&&next<radios.length)select(group,radios[next],onSelect)})};const mode=document.querySelector("#mode");const renderSensors=(buttons=${JSON.stringify(sensorButtons("a", "b"))})=>{let sensors=document.querySelector("#sensors");if(!sensors){mode.insertAdjacentHTML("${placement}",'<div id="sensors" role="radiogroup" aria-label="Sensors"></div>');sensors=document.querySelector("#sensors")}if(!sensors.children.length)sensors.innerHTML=buttons;roving(sensors)};renderSensors();roving(mode,${onSelect})}</script>`;
}

// An intact sensors group whose previous tab stop is remounted by a later mode group.
function remountedTabStopControls() {
  const radio = (id, label, checked) =>
    `<button id="${id}" role="radio" aria-checked="${checked}" tabindex="${checked ? 0 : -1}">${label}</button>`;
  return `<section aria-label="Tab stop example"><button id="refresh">Refresh</button><div id="sensors" role="radiogroup" aria-label="Sensors">${radio("sensor-a", "Sensor A", true)}${radio("sensor-b", "Sensor B", false)}</div><div id="mode" role="radiogroup" aria-label="Mode">${radio("mode-existing", "Existing", true)}${radio("mode-new", "New", false)}</div></section><script>{const roving=(group,onSelect)=>{const radios=[...group.querySelectorAll("[role=radio]")];const select=radio=>{radios.forEach(item=>{item.tabIndex=item===radio?0:-1;item.setAttribute("aria-checked",String(item===radio))});radio.focus();onSelect?.()};group.addEventListener("click",event=>{const radio=event.target.closest("[role=radio]");if(radio)select(radio)});group.addEventListener("keydown",event=>{const direction=event.key==="ArrowDown"?1:event.key==="ArrowUp"?-1:0;if(!direction)return;event.preventDefault();const next=radios.indexOf(document.activeElement)+direction;if(next>=0&&next<radios.length)select(radios[next])})};roving(document.querySelector("#sensors"));roving(document.querySelector("#mode"),()=>{const refresh=document.querySelector("#refresh");refresh.replaceWith(refresh.cloneNode(true))})}</script>`;
}

// Three groups where a selection change in one re-renders the other two.
function rerenderedGroupsControls() {
  return `<section id="groups" aria-label="Rerender example"></section><script>{const state={g1:"a",g2:"a",g3:"a"};const markup=group=>\`<div id="\${group}" role="radiogroup" aria-label="Group \${group}">\${["a","b"].map(item=>\`<button id="\${group}-\${item}" role="radio" aria-checked="\${state[group]===item}" tabindex="\${state[group]===item?0:-1}">Option \${item}</button>\`).join("")}</div>\`;const render=active=>Object.keys(state).filter(group=>group!==active).forEach(group=>{const template=document.createElement("template");template.innerHTML=markup(group);document.getElementById(group).replaceWith(template.content)});document.querySelector("#groups").innerHTML=Object.keys(state).map(markup).join("");document.querySelector("#groups").addEventListener("keydown",event=>{const radio=event.target.closest("[role=radio]");const direction=event.key==="ArrowDown"?1:event.key==="ArrowUp"?-1:0;if(!radio||!direction)return;event.preventDefault();const radios=[...radio.parentElement.children];const next=radios[radios.indexOf(radio)+direction];if(!next)return;radios.forEach(item=>{item.tabIndex=item===next?0:-1;item.setAttribute("aria-checked",String(item===next))});next.focus();state[radio.parentElement.id]=next.id.slice(-1);render(radio.parentElement.id)})}</script>`;
}

// Button tabs that select on arrows and on click only, disclosing a sibling group.
// `form` puts the tabs in a form as default submit buttons; `deferred` re-renders
// the restored sensors group from a timer.
function clickActivatedTabsControls({ form = false, deferred = false } = {}) {
  const radio = (id, label, checked) =>
    `<button id="${id}" role="radio" aria-checked="${checked}" tabindex="${checked ? 0 : -1}">${label}</button>`;
  const sensors = `<div id="sensors" role="radiogroup" aria-label="Sensors">${radio("sensor-a", "Sensor A", true)}${radio("sensor-b", "Sensor B", false)}</div>`;
  return `<section aria-label="Tabs example"><div id="panel">${sensors}</div><${form ? "form onsubmit=\"event.preventDefault();fetch('https://example.invalid/submitted')\"" : "div"}><div id="views" role="tablist" aria-label="Views"><button id="tab-a" role="tab" aria-selected="true" tabindex="0">Sensors</button><button id="tab-b" role="tab" aria-selected="false" tabindex="-1">History</button></div></${form ? "form" : "div"}></section><script>{const tabs=[...document.querySelectorAll("[role=tab]")];const roving=group=>{group.addEventListener("keydown",event=>{const direction=event.key==="ArrowDown"?1:event.key==="ArrowUp"?-1:0;if(!direction)return;event.preventDefault();const radios=[...group.querySelectorAll("[role=radio]")];const next=radios[radios.indexOf(document.activeElement)+direction];if(!next)return;radios.forEach(item=>{item.tabIndex=item===next?0:-1;item.setAttribute("aria-checked",String(item===next))});next.focus()})};const select=tab=>{tabs.forEach(item=>{item.tabIndex=item===tab?0:-1;item.setAttribute("aria-selected",String(item===tab))});tab.focus();const panel=document.querySelector("#panel");const show=()=>{panel.innerHTML=${JSON.stringify(sensors)};roving(panel.firstChild)};if(tab.id!=="tab-a")panel.innerHTML="";else ${deferred ? "setTimeout(show,100)" : "show()"}};roving(document.querySelector("#sensors"));tabs.forEach(tab=>tab.addEventListener("click",()=>select(tab)));document.querySelector("#views").addEventListener("keydown",event=>{const direction=event.key==="ArrowRight"?1:event.key==="ArrowLeft"?-1:0;if(!direction)return;event.preventDefault();const next=tabs[tabs.indexOf(document.activeElement)+direction];if(next)select(next)})}</script>`;
}

// Button tabs that re-render themselves on every selection, disclosing a sibling group.
function selfRemountingTabsControls() {
  const radio = (id, label, checked) =>
    `<button id="${id}" role="radio" aria-checked="${checked}" tabindex="${checked ? 0 : -1}">${label}</button>`;
  const sensors = `<div id="sensors" role="radiogroup" aria-label="Sensors">${radio("sensor-a", "Sensor A", true)}${radio("sensor-b", "Sensor B", false)}</div>`;
  return `<section aria-label="Remounting tabs example"><div id="panel">${sensors}</div><div><div id="views" role="tablist" aria-label="Views"></div></div></section><script>{const views=document.querySelector("#views");const panel=document.querySelector("#panel");const ids=["tab-a","tab-b"];const labels={"tab-a":"Sensors","tab-b":"History"};const roving=group=>{group.addEventListener("keydown",event=>{const direction=event.key==="ArrowDown"?1:event.key==="ArrowUp"?-1:0;if(!direction)return;event.preventDefault();const radios=[...group.querySelectorAll("[role=radio]")];const next=radios[radios.indexOf(document.activeElement)+direction];if(!next)return;radios.forEach(item=>{item.tabIndex=item===next?0:-1;item.setAttribute("aria-checked",String(item===next))});next.focus()})};const render=selected=>{views.innerHTML=ids.map(id=>\`<button id="\${id}" role="tab" aria-selected="\${id===selected}" tabindex="\${id===selected?0:-1}">\${labels[id]}</button>\`).join("")};const select=id=>{render(id);document.getElementById(id).focus();panel.innerHTML=id==="tab-a"?${JSON.stringify(sensors)}:"";if(panel.firstChild)roving(panel.firstChild)};render("tab-a");roving(document.querySelector("#sensors"));views.addEventListener("click",event=>{const tab=event.target.closest("[role=tab]");if(tab)select(tab.id)});views.addEventListener("keydown",event=>{const direction=event.key==="ArrowRight"?1:event.key==="ArrowLeft"?-1:0;if(!direction)return;event.preventDefault();const next=ids[ids.indexOf(document.activeElement.id)+direction];if(next)select(next)})}</script>`;
}

// Frameworks can move native roving focus before committing selection and URL
// state. Restoration must observe that commit instead of reading the old tab.
function asynchronousUrlTabsControls({ restoreUrl = true } = {}) {
  return `<section aria-label="Period example"><div id="periods" role="tablist" aria-label="Period"><button id="period-day" type="button" role="tab" aria-selected="true" tabindex="0">Day</button><button id="period-month" type="button" role="tab" aria-selected="false" tabindex="-1">Month</button></div></section><script>{const group=document.querySelector('#periods');const tabs=[...group.querySelectorAll('[role=tab]')];let timer;const select=tab=>{if(tab.getAttribute('aria-selected')==='true')return;clearTimeout(timer);timer=setTimeout(()=>{tabs.forEach(item=>{item.tabIndex=item===tab?0:-1;item.setAttribute('aria-selected',String(item===tab))});if(tab!==tabs[0]||${JSON.stringify(restoreUrl)})history.replaceState(null,'',tab===tabs[0]?'?period=day':'?period=month')},80)};tabs.forEach(tab=>tab.addEventListener('click',()=>select(tab)));group.addEventListener('keydown',event=>{const delta=event.key==='ArrowRight'?1:event.key==='ArrowLeft'?-1:0;if(!delta)return;event.preventDefault();const next=tabs[(tabs.indexOf(document.activeElement)+delta+tabs.length)%tabs.length];next.focus();select(next)})}</script>`;
}

async function serveUrlTabsFixture(fixture) {
  const htmlPath = path.join(fixture.root, "tabs.html");
  const html = decodeURIComponent(fixture.url.slice("data:text/html;charset=utf-8,".length));
  fixture.eventsPath = path.join(fixture.root, "events.jsonl");
  const trace = `<script>{const group=document.querySelector('#periods');const note=(kind,trusted)=>fetch('/event?state='+encodeURIComponent(JSON.stringify({kind,trusted,focus:document.activeElement?.id,selected:group.querySelector('[aria-selected="true"]')?.id,url:location.search})));group.addEventListener('keydown',event=>note(event.key,event.isTrusted));group.addEventListener('click',event=>note('click',event.isTrusted));new MutationObserver(()=>note('mutation')).observe(group,{subtree:true,attributes:true});}</script>`;
  fs.writeFileSync(
    htmlPath,
    html.replace("</head>", '<link rel="icon" href="data:,"></head>') + trace
  );
  const source = `const fs=require('node:fs'),http=require('node:http');
    const html=fs.readFileSync(process.argv[1]);const events=process.argv[2];
    const server=http.createServer((request,response)=>{
      const url=new URL(request.url,'http://127.0.0.1');if(url.pathname==='/event'){fs.appendFileSync(events,url.searchParams.get('state')+'\\n');response.writeHead(204);response.end();return;}
      response.writeHead(200,{'content-type':'text/html; charset=utf-8'});response.end(html);
    });
    server.listen(0,'127.0.0.1',()=>process.stdout.write(JSON.stringify({port:server.address().port})+'\\n'));`;
  const server = spawn(process.execPath, ["-e", source, htmlPath, fixture.eventsPath], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    const { port } = JSON.parse(await waitForChildLine(server));
    fixture.url = `http://127.0.0.1:${port}/capture?period=day`;
    return server;
  } catch (error) {
    server.kill("SIGTERM");
    throw error;
  }
}

// A tablist whose host re-renders it once, as a lazily hydrated widget would:
// on the first focus (so its probe loses the focused tab) or, with `afterSelect`,
// on its second selection change (so its probe loses only the tab it had not reached).
function remountingHostTabsControls({ afterSelect = false } = {}) {
  const ids = afterSelect ? ["view-a", "view-b", "view-c"] : ["view-a", "view-b"];
  const labels = { "view-a": "Summary", "view-b": "History", "view-c": "Alerts" };
  const tabs = (selected) =>
    `<div id="views" role="tablist" aria-label="Views">${ids.map((id) => `<button id="${id}" role="tab" aria-selected="${id === selected}" tabindex="${id === selected ? 0 : -1}">${labels[id]}</button>`).join("")}</div>`;
  const tabMarkup = Object.fromEntries(ids.map((id) => [id, tabs(id)]));
  const hydrate = `const hydrate=selected=>{if(host.dataset.hydrated)return false;host.dataset.hydrated="1";host.innerHTML=markup[selected];return true};`;
  const onFocus = afterSelect
    ? ""
    : `host.addEventListener("focusin",()=>hydrate("view-a"),{capture:true});`;
  const afterMove = afterSelect
    ? `host.dataset.moves=Number(host.dataset.moves||0)+1;if(host.dataset.moves==="2"&&hydrate(next.id))host.querySelector("#"+next.id).focus();`
    : "";
  return `<section aria-label="Hydrating tabs example"><div id="views-host">${tabs("view-a")}</div></section><script>{const host=document.querySelector("#views-host");const markup=${JSON.stringify(tabMarkup)};${hydrate}${onFocus}host.addEventListener("keydown",event=>{const direction=event.key==="ArrowRight"?1:event.key==="ArrowLeft"?-1:0;if(!direction)return;const tabs=[...host.querySelectorAll("[role=tab]")];const next=tabs[tabs.indexOf(document.activeElement)+direction];if(!next)return;event.preventDefault();tabs.forEach(tab=>{tab.tabIndex=tab===next?0:-1;tab.setAttribute("aria-selected",String(tab===next))});next.focus();${afterMove}})}</script>`;
}

// An owner-focused radiogroup whose radios cannot take focus themselves.
function activeDescendantRadiogroupControls() {
  return '<section aria-label="Active descendant radios"><div id="sizes" role="radiogroup" aria-label="Sizes" aria-activedescendant="size-m" tabindex="0"><div id="size-s" role="radio" aria-checked="false">Small</div><div id="size-m" role="radio" aria-checked="true">Medium</div><div id="size-l" role="radio" aria-checked="false">Large</div></div></section><script>{const group=document.querySelector("#sizes");const radios=[...group.querySelectorAll("[role=radio]")];group.addEventListener("keydown",event=>{const direction=event.key==="ArrowDown"?1:event.key==="ArrowUp"?-1:0;if(!direction)return;event.preventDefault();const current=radios.findIndex(radio=>radio.id===group.getAttribute("aria-activedescendant"));const next=radios[current+direction];if(!next)return;group.setAttribute("aria-activedescendant",next.id);radios.forEach(radio=>radio.setAttribute("aria-checked",String(radio===next)))})}</script>';
}

// A listbox that moves its active descendant on arrow keys.
function activeDescendantListboxControls() {
  return '<section aria-label="Active descendant example"><div id="plans" role="listbox" aria-label="Plans" aria-activedescendant="plan-free" tabindex="0"><div id="plan-free" role="option" tabindex="-1">Free</div><div id="plan-pro" role="option" tabindex="-1">Pro</div><div id="plan-team" role="option" tabindex="-1">Team</div></div></section><script>{const listbox=document.querySelector("#plans");const options=[...listbox.querySelectorAll("[role=option]")];listbox.addEventListener("keydown",event=>{const direction=event.key==="ArrowDown"?1:event.key==="ArrowUp"?-1:0;if(!direction)return;event.preventDefault();const current=options.findIndex(option=>option.id===listbox.getAttribute("aria-activedescendant"));const next=(current+direction+options.length)%options.length;listbox.setAttribute("aria-activedescendant",options[next].id)})}</script>';
}

// Links, a select, and a tablist; `working` gives the tablist arrow-key roving.
function focusExamplesControls(working) {
  return (
    '<section aria-label="Focus examples"><a id="no-destination" role="link">No destination</a><a id="destination" href="#account">Destination</a><label for="plan-select">Plan</label><select id="plan-select"><option>Free</option><option>Pro</option></select><div id="views" role="tablist" aria-label="Views"><button id="summary-tab" role="tab" tabindex="0">Summary tab</button><button id="history-tab" role="tab" tabindex="-1">History tab</button><button id="nameless-tab" role="tab" tabindex="-1"></button></div></section>' +
    (working
      ? '<script>{const tabs=[...document.querySelectorAll("#views>[role=tab]")];document.querySelector("#views").addEventListener("keydown",event=>{const direction=event.key==="ArrowRight"?1:event.key==="ArrowLeft"?-1:0;if(!direction)return;event.preventDefault();const current=tabs.indexOf(document.activeElement);const next=(current+direction+tabs.length)%tabs.length;tabs.forEach((tab,index)=>{tab.tabIndex=index===next?0:-1});tabs[next].focus()})}</script>'
      : "")
  );
}

// A text input owns a separate listbox, as an editable combobox popup does.
function controlledComboboxControls(variant) {
  const count = ["single", "static-single", "already-active-single", "inert-single"].includes(
    variant
  )
    ? 1
    : 3;
  const controls = variant === "missing-controls" ? "" : 'aria-controls="unit-options"';
  const disabled = variant === "disabled" ? "disabled" : "";
  const tabIndex = variant === "untabbable" ? 'tabindex="-1"' : "";
  const active = ["static-single", "already-active-single", "static-multiple"].includes(variant)
    ? 'aria-activedescendant="unit-0"'
    : "";
  const ambiguous =
    variant === "ambiguous-controls"
      ? '<label for="other-unit">Other unit</label><input id="other-unit" role="combobox" aria-expanded="true" aria-controls="unit-options">'
      : "";
  const options = Array.from(
    { length: count },
    (_, index) =>
      `<button id="unit-${index}" type="button" role="option" tabindex="-1">Unit ${index}</button>`
  ).join("");
  const broken = ["broken", "static-single", "static-multiple", "inert-single"].includes(variant);
  const handler = broken
    ? ""
    : `<script>{const input=document.querySelector("#unit-input");const options=[...document.querySelectorAll("#unit-options>[role=option]")];input.addEventListener("keydown",event=>{const direction=event.key==="ArrowDown"?1:event.key==="ArrowUp"?-1:0;if(!direction)return;event.preventDefault();const current=options.findIndex(option=>option.id===input.getAttribute("aria-activedescendant"));const next=(current+direction+options.length)%options.length;input.setAttribute("aria-activedescendant",options[next].id)})}</script>`;
  return `<section aria-label="Unit selector"><label for="unit-input">Unit</label><input id="unit-input" role="combobox" aria-expanded="true" ${controls} ${disabled} ${tabIndex} ${active}><div id="unit-options" role="listbox" aria-label="Unit">${options}</div>${ambiguous}</section>${handler}`;
}

function transientPopupKeyboardControls(variant) {
  const single = variant === "single" || variant === "unlinked";
  const count = single ? 1 : 3;
  const before = variant === "predecessor";
  const footer = '<button id="popup-footer">Create supplier</button>';
  const options = Array.from(
    { length: count },
    (_, i) => `<div role="option" id="popup-option-${i}" tabindex="-1">Supplier ${i}</div>`
  ).join("");
  return `<button id="popup-opener" aria-haspopup="dialog" aria-controls="picker" aria-expanded="true">Supplier picker</button><div id="picker" role="dialog" aria-label="Supplier choices">${before ? footer : ""}<label for="popup-query">Search suppliers</label><input id="popup-query" role="combobox" aria-controls="popup-options" aria-expanded="true"${variant === "unlinked" ? "" : ' aria-activedescendant="popup-option-0"'}><div id="popup-options" role="listbox" aria-label="Suppliers">${options}</div>${before ? "" : footer}</div><button id="after-popup">Continue</button><script>{const popup=document.getElementById('picker'),input=document.getElementById('popup-query'),opener=document.getElementById('popup-opener');document.addEventListener('focusin',event=>{if(popup.isConnected&&!popup.contains(event.target)){popup.remove();opener.setAttribute('aria-expanded','false')}});input.addEventListener('keydown',event=>{${variant === "unreachable" ? "if(event.key==='Tab'){event.preventDefault();return;}" : ""}${["broken", "unlinked"].includes(variant) ? "" : "const direction=event.key==='ArrowDown'?1:event.key==='ArrowUp'?-1:0;if(!direction)return;event.preventDefault();const options=[...popup.querySelectorAll('[role=option]')];const current=options.findIndex(option=>option.id===input.getAttribute('aria-activedescendant'));input.setAttribute('aria-activedescendant',options[(current+direction+options.length)%options.length].id);"}});input.focus();}</script>`;
}

function nativeInputControls(occluded) {
  return `<section><label for="unit-input">Unit</label><div style="position:relative;width:200px"><input id="unit-input" style="width:200px">${occluded ? '<div style="position:absolute;inset:0;background:white">Cover</div>' : ""}</div></section>`;
}

// A dialog redirects attempted predecessor focus, and blur closes/remounts
// the popup. This pins the native entry/re-entry behavior of real popovers.
function remountingComboboxControls(variant) {
  const markup = (changed) =>
    `<div id="unit-options" role="listbox" aria-label="Unit">${[0, 1, 2].map((index) => `<button id="unit-${index}" type="button" role="option" tabindex="-1">${changed ? "Changed" : "Unit"} ${index}</button>`).join("")}</div>`;
  return `<section id="combobox-shell" role="dialog" aria-label="Unit editor" tabindex="-1"><label for="prior-input">Name</label><input id="prior-input"><label for="unit-input">Unit</label><input id="unit-input" role="combobox" aria-expanded="true" aria-controls="unit-options"><div id="popup-host">${markup(false)}</div><button type="button">Done</button></section><script>{const input=document.querySelector("#unit-input");const host=document.querySelector("#popup-host");document.querySelector("#prior-input").addEventListener("focus",()=>document.querySelector("#combobox-shell").focus());input.addEventListener("blur",()=>{host.innerHTML="";input.removeAttribute("aria-activedescendant");input.setAttribute("aria-expanded","false")});input.addEventListener("focus",()=>{if(!host.firstChild)host.innerHTML=${JSON.stringify(markup(variant === "changed"))};input.setAttribute("aria-expanded","true")});${variant === "broken" ? "" : `input.addEventListener("keydown",event=>{const direction=event.key==="ArrowDown"?1:event.key==="ArrowUp"?-1:0;if(!direction)return;event.preventDefault();const options=[...host.querySelectorAll("[role=option]")];const current=options.findIndex(option=>option.id===input.getAttribute("aria-activedescendant"));const next=(current+direction+options.length)%options.length;input.setAttribute("aria-activedescendant",options[next].id)})`};input.focus();}</script>`;
}

// A deeper, later tablist remounts the combobox before its retry probe.
// Re-entering the input then remounts only its popup a second time.
function replacedRemountingComboboxControls(variant) {
  const fixture = remountingComboboxControls(variant);
  const at = fixture.indexOf("<script>{");
  const markup = fixture.slice(0, at);
  const handlers = fixture
    .slice(at + "<script>{".length, -"}</script>".length)
    .replace("input.focus();", "");
  return `<section aria-label="Replacement example"><div id="unit-panel">${markup}</div><div><div><div><div id="replacement-tabs" role="tablist" aria-label="Views"><button id="replace-a" type="button" role="tab" aria-selected="true" tabindex="0">View A</button><button id="replace-b" type="button" role="tab" aria-selected="false" tabindex="-1">View B</button></div></div></div></div></section><script>{const panel=document.querySelector("#unit-panel");const mount=()=>{panel.innerHTML=${JSON.stringify(markup)};{${handlers}}};const tabs=[...document.querySelectorAll("#replacement-tabs>[role=tab]")];const select=tab=>{tabs.forEach(item=>{item.tabIndex=item===tab?0:-1;item.setAttribute("aria-selected",String(item===tab))});tab.focus();mount()};mount();document.querySelector("#unit-input").focus();tabs.forEach(tab=>tab.addEventListener("click",()=>select(tab)));document.querySelector("#replacement-tabs").addEventListener("keydown",event=>{const direction=event.key==="ArrowRight"?1:event.key==="ArrowLeft"?-1:0;if(!direction)return;event.preventDefault();const next=tabs[tabs.indexOf(document.activeElement)+direction];if(next)select(next)})}</script>`;
}

// Protocol-cost regression only. Native browser fixtures above/below certify reachability.
// Execute the actual traversal and node-call code in isolated VM worlds with a
// deterministic protocol transport so larger widgets have a measurable cost bound.
test("transient tab observation has linear protocol work across a traversal", async () => {
  const vm = require("node:vm");
  const { createRequire } = require("node:module");
  const script = require.resolve("../scripts/design-critique-capture-probe");
  const mod = { exports: {} };
  vm.runInNewContext(
    fs.readFileSync(script, "utf8") + "\nmodule.exports.probeCandidate = probeCompositeCandidate;",
    {
      require: createRequire(script),
      module: mod,
      process,
      Buffer,
      URL,
      setTimeout,
      clearTimeout,
    }
  );
  for (const count of [4, 12]) {
    const nodes = new Map();
    const document = { activeElement: null };
    const world = vm.createContext({ document });
    const owner = count + 1,
      after = count + 2,
      before = count + 3;
    let calls = 0;
    for (let id = 1; id <= before; id += 1) {
      const listeners = new Set();
      nodes.set(id, {
        id,
        isConnected: true,
        disabled: false,
        textContent: `Tab ${id}`,
        getAttribute(name) {
          return name === "role" ? (id <= count ? "tab" : "tablist") : null;
        },
        hasAttribute() {
          return false;
        },
        querySelector() {
          return null;
        },
        closest() {
          return null;
        },
        addEventListener(type, fn) {
          if (type === "focus") listeners.add(fn);
        },
        removeEventListener(type, fn) {
          if (type === "focus") listeners.delete(fn);
        },
        focus() {
          document.activeElement = this;
          for (const fn of listeners) fn({ isTrusted: true, target: this });
        },
      });
    }
    const ax = (id) => ({
      backendDOMNodeId: id,
      role: { value: id <= count ? "tab" : "tablist" },
      name: { value: `Tab ${id}` },
      properties: [],
    });
    const client = {
      async send(method, params = {}) {
        if (method === "DOM.focus") {
          nodes.get(params.backendNodeId === owner ? 1 : params.backendNodeId).focus();
          return {};
        }
        if (method === "Input.dispatchKeyEvent") {
          if (params.type === "keyUp") return {};
          const id = document.activeElement.id;
          if (params.key === "Tab") nodes.get(params.modifiers === 8 ? 1 : after).focus();
          else if (params.key === "ArrowRight" && id < count) nodes.get(id + 1).focus();
          else if (params.key === "ArrowLeft" && id > 1 && id <= count) nodes.get(id - 1).focus();
          return {};
        }
        if (method === "Accessibility.getPartialAXTree")
          return { nodes: [ax(params.backendNodeId)] };
        if (method === "Runtime.evaluate") {
          const value = vm.runInContext(params.expression, world);
          return { result: params.returnByValue ? { value } : { objectId: `node:${value.id}` } };
        }
        if (method === "DOM.describeNode")
          return { node: { backendNodeId: Number(params.objectId.split(":")[1]) } };
        if (method === "DOM.resolveNode")
          return { object: { objectId: `node:${params.backendNodeId}` } };
        if (method === "Runtime.callFunctionOn") {
          calls += 1;
          const fn = vm.runInContext(`(${params.functionDeclaration})`, world);
          return {
            result: {
              value: fn.apply(
                nodes.get(Number(params.objectId.split(":")[1])),
                (params.arguments ?? []).map((arg) => arg.value)
              ),
            },
          };
        }
        if (method === "Runtime.releaseObject") return {};
        throw Error(`Unexpected protocol method ${method}`);
      },
    };
    const observed = new Set();
    const candidate = {
      owner_role: "tablist",
      owner_backend_node_id: owner,
      member_backend_node_ids: [...Array(count)].map((_, i) => i + 1),
      entry_backend_node_ids: [owner],
      entry_probes: { [owner]: { from_backend_node_id: before, modifiers: 0 } },
    };
    await mod.exports.probeCandidate(client, 1, candidate, { remaining: 1000 }, observed, (id) => ({
      identity: JSON.stringify([id <= count ? "tab" : "tablist", `Tab ${id}`]),
    }));
    assert.equal(observed.size, count);
    assert.ok(
      calls <= 8 * count + 20,
      `N=${count}: ${calls} node-call round trips exceed the linear budget`
    );
  }
});

// Named focusability fixtures other than the disclosure variants.
// A tablist can own the document tab stop and delegate native entry to its
// selected tab. Manual activation keeps that selection while arrows move focus.
function ownerEntryTabsControls(variant = "working") {
  const middle =
    variant === "disabled"
      ? '<button id="owner-tab-disabled" type="button" role="tab" aria-selected="false" tabindex="-1" disabled>Unavailable</button>'
      : "";
  return `<section aria-label="Owner tab entry"><button id="owner-before" type="button">Before tabs</button><div id="owner-tabs" role="tablist" aria-label="Views" tabindex="0"><button id="owner-tab-a" type="button" role="tab" aria-selected="true" tabindex="-1">Details</button>${middle}<button id="owner-tab-b" type="button" role="tab" aria-selected="false" tabindex="-1">${variant === "transient-descendant" ? "<span>Locations</span>" : "Locations"}</button></div><button id="owner-after" type="button">After tabs</button></section><script>{const variant=${JSON.stringify(variant)};let nativeTabAttempt=false;document.addEventListener("keydown",event=>{if(event.key==="Tab")nativeTabAttempt=true},true);const owner=document.querySelector("#owner-tabs");const tabs=[...owner.querySelectorAll("[role=tab]")];const focus=tab=>{tabs.forEach(n=>n.tabIndex=n===tab?0:-1);tab.focus()};owner.addEventListener("focus",event=>{if(event.target===owner){const selected=tabs.find(n=>n.getAttribute("aria-selected")==="true");focus(selected)}});tabs[0].addEventListener("focus",()=>{if(nativeTabAttempt&&variant==="entry-renamed")tabs[0].textContent="Changed entry";if(nativeTabAttempt&&variant==="entry-role")tabs[0].setAttribute("role","button")});owner.addEventListener("keydown",event=>{if(event.key==="Tab"&&["trap","redirected"].includes(variant)){event.preventDefault();return}const direction=event.key==="ArrowRight"?1:event.key==="ArrowLeft"?-1:0;if(!direction)return;event.preventDefault();if(variant==="broken"||variant.startsWith("entry-"))return;const enabled=tabs.filter(n=>!n.disabled);const next=enabled[enabled.indexOf(document.activeElement)+direction];if(next){if(variant==="transient-descendant")next.querySelector("span").setAttribute("aria-label","Changed destination");if(variant==="transient-synthetic")next.dispatchEvent(new FocusEvent("focus"));else focus(next);if(variant.startsWith("transient")){if(variant==="transient-removed")next.remove();if(variant==="transient-renamed")next.textContent="Changed destination";if(variant==="transient-role")next.setAttribute("role","button");document.querySelector("#owner-after").focus()}}});if(variant==="trap")document.addEventListener("keydown",event=>{if(event.key!=="Tab"||!["owner-before","owner-after"].includes(event.target.id))return;event.preventDefault();document.getElementById(event.target.id==="owner-before"?"owner-after":"owner-before").focus()});if(variant==="redirected")document.querySelector("#owner-before").addEventListener("focus",()=>document.querySelector("#owner-after").focus())}</script>`;
}

function wrappedDependentControls(broken = false) {
  const radio = (id, name, entry = false) =>
    `<button id="${id}" type="button" role="radio" aria-checked="false" tabindex="${entry ? 0 : -1}">${name}</button>`;
  return `<section aria-label="Dependent choices">
    <div><div><div role="radiogroup" aria-label="Source kind" id="source-kind">
      ${radio("source-a", "Source A", true)}${radio("source-b", "Source B")}
    </div></div></div>
    <div role="radiogroup" aria-label="Target kind" id="target-kind">
      ${radio("target-a", "Target A", true)}${radio("target-b", "Target B")}${radio("target-c", "Target C")}
    </div>
  </section><script>{
    const source=document.getElementById("source-kind");
    const target=document.getElementById("target-kind");
    for(const group of [source,target]){
      group.addEventListener("keydown",event=>{
        const direction=event.key==="ArrowDown"?1:event.key==="ArrowUp"?-1:0;
        if(!direction||(${broken}&&group===target))return;
        event.preventDefault();
        const enabled=[...group.querySelectorAll("[role=radio]")].filter(node=>!node.disabled);
        const next=enabled[enabled.indexOf(document.activeElement)+direction];
        if(!next)return;
        enabled.forEach(node=>{node.tabIndex=node===next?0:-1;node.setAttribute("aria-checked",String(node===next))});
        next.focus();
        if(group===source){
          for(const node of [document.getElementById("target-b"),document.getElementById("target-c")]){
            node.disabled=true;node.tabIndex=-1;node.setAttribute("aria-checked","false");
          }
        }
      });
    }
  }</script>`;
}

const FOCUSABILITY_VARIANTS = {
  "wrapped-dependent": wrappedDependentControls,
  "wrapped-dependent-broken": () => wrappedDependentControls(true),
  "owner-entry-tabs": ownerEntryTabsControls,
  "owner-entry-renamed": () => ownerEntryTabsControls("entry-renamed"),
  "owner-entry-role": () => ownerEntryTabsControls("entry-role"),
  "owner-entry-transient-synthetic": () => ownerEntryTabsControls("transient-synthetic"),
  "owner-entry-transient-descendant": () => ownerEntryTabsControls("transient-descendant"),
  "owner-entry-transient": () => ownerEntryTabsControls("transient"),
  "owner-entry-transient-removed": () => ownerEntryTabsControls("transient-removed"),
  "owner-entry-transient-renamed": () => ownerEntryTabsControls("transient-renamed"),
  "owner-entry-transient-role": () => ownerEntryTabsControls("transient-role"),
  "owner-entry-broken": () => ownerEntryTabsControls("broken"),
  "owner-entry-trap": () => ownerEntryTabsControls("trap"),
  "owner-entry-redirected": () => ownerEntryTabsControls("redirected"),
  "owner-entry-disabled": () => ownerEntryTabsControls("disabled"),
  "remounted-tab-stop": remountedTabStopControls,
  "rerendered-groups": rerenderedGroupsControls,
  "click-activated-tabs": () => clickActivatedTabsControls(),
  "form-tabs": () => clickActivatedTabsControls({ form: true }),
  "deferred-tabs": () => clickActivatedTabsControls({ deferred: true }),
  "self-remounting-tabs": selfRemountingTabsControls,
  "asynchronous-url-tabs": () => asynchronousUrlTabsControls(),
  "asynchronous-url-drift-tabs": () => asynchronousUrlTabsControls({ restoreUrl: false }),
  "remount-on-focus-tabs": () => remountingHostTabsControls(),
  "remount-after-select-tabs": () => remountingHostTabsControls({ afterSelect: true }),
  "active-descendant-radiogroup": activeDescendantRadiogroupControls,
  "active-descendant": activeDescendantListboxControls,
};

// Markup for a named focusability fixture; any other truthy name gets the
// generic focus examples.
function focusabilityControlsMarkup(name) {
  if (!name) return "";
  if (name.startsWith("replaced-combobox-"))
    return replacedRemountingComboboxControls(name.slice("replaced-combobox-".length));
  if (name.startsWith("remounting-combobox-"))
    return remountingComboboxControls(name.slice("remounting-combobox-".length));
  if (name.startsWith("transient-popup-"))
    return transientPopupKeyboardControls(name.slice("transient-popup-".length));
  if (name.startsWith("controlled-combobox-"))
    return controlledComboboxControls(name.slice("controlled-combobox-".length));
  if (name === "native-input" || name === "native-input-occluded")
    return nativeInputControls(name === "native-input-occluded");
  if (DISCLOSURE_VARIANTS[name]) return disclosureControls(DISCLOSURE_VARIANTS[name]);
  if (FOCUSABILITY_VARIANTS[name]) return FOCUSABILITY_VARIANTS[name]();
  return focusExamplesControls(name === "working");
}

function createBrowserFixture({
  externalRequest = false,
  occluded = false,
  descendantOccluded = false,
  lateRequest = false,
  webSocketUrl = null,
  webSocketFrameDelayMs = 0,
  persistentWorker = false,
  focusabilityControls = false,
  stateMarkerStyle = "",
  belowFold = false,
  stableGutter = false,
  shadowFocus = false,
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-trusted-capture-"));
  const external = externalRequest ? '<img src="https://example.invalid/tracker.png" alt="">' : "";
  const overlay = occluded
    ? '<div style="position:fixed;inset:0;background:#111;z-index:9999">Overlay</div>'
    : "";
  const descendantOverlay = descendantOccluded
    ? '<div class="overlay-wrapper"><div style="position:fixed;inset:0;background:#111;z-index:9999">Nested overlay</div></div>'
    : "";
  const late = lateRequest
    ? '<script>setTimeout(()=>fetch("https://example.invalid/late"),300)</script>'
    : "";
  const webSocket = webSocketUrl
    ? `<script>{const socket=new WebSocket(${JSON.stringify(
        webSocketUrl
      )});socket.addEventListener("open",()=>setTimeout(()=>socket.send("capture-frame"),${JSON.stringify(
        webSocketFrameDelayMs
      )}));}</script>`
    : "";
  const persistentWorkerScript = persistentWorker
    ? '<script>new Worker("data:text/javascript;charset=utf-8,"+encodeURIComponent("setInterval(()=>{},10000)"));</script>'
    : "";
  const focusabilityMarkup = focusabilityControlsMarkup(focusabilityControls);
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
*{box-sizing:border-box}body{margin:0;background:#eef2ff;color:#172033;font:16px system-ui}header{background:#18264a;color:white;padding:18px 28px}nav a{color:white;margin-right:16px}main{max-width:900px;margin:30px auto;padding:24px;background:white;border-radius:16px}h1{font-size:32px}h2{font-size:22px}.cards{display:grid;grid-template-columns:1fr 1fr;gap:16px}.card{padding:18px;border:1px solid #ccd3e1;border-radius:12px}button{padding:10px 18px;background:#3157d5;color:white;border:0;border-radius:8px}
${stableGutter ? "html{scrollbar-gutter:stable}::-webkit-scrollbar{width:11px}" : ""}
${stateMarkerStyle ? `#account{${stateMarkerStyle}}` : ""}
${belowFold ? "#account{margin-top:1400px}button:focus-visible{outline:4px solid orange}" : ""}
${shadowFocus ? "button{outline:none}button:focus-visible{outline:none;box-shadow:0 0 0 3px blue}" : ""}
</style></head><body><header><nav aria-label="Primary"><a href="#account">Accounts</a></nav></header><main id="account" data-testid="account-state" data-pm-state="primary"><header><h1>Account overview</h1></header><section aria-labelledby="summary"><h2 id="summary">Summary</h2><div class="cards"><article class="card"><h2>Usage</h2><p>Stable product evidence.</p></article><article class="card"><h2>Plan</h2><p>Professional tier.</p></article></div><button>Save changes</button>${focusabilityMarkup}</section>${descendantOverlay}</main>${external}${overlay}${late}${webSocket}${persistentWorkerScript}</body></html>`;
  return {
    root,
    url: `data:text/html;charset=utf-8,${encodeURIComponent(html)}`,
    outputPath: path.join(root, "capture.png"),
    verificationPath: path.join(root, "verification.png"),
    stateAssertion: assertion(),
  };
}

for (const variant of ["english", "spanish", "outside-dialog", "foreign-title"]) {
  test(
    `native modal title binding uses actual Chromium observations: ${variant}`,
    { skip: browserSkip },
    () => {
      const fixture = createBrowserFixture();
      const dialogName = variant === "spanish" ? "Firma registrada" : "Recorded signature";
      const captionName = variant === "foreign-title" ? "Other capture details" : dialogName;
      const outside = variant === "outside-dialog";
      let html = decodeURIComponent(fixture.url.split(",").slice(1).join(","));
      const title = `<h2 style="margin:0">${outside ? "Inspection preview" : dialogName}</h2>`;
      const foreign = variant === "foreign-title" ? `<h3>${captionName}</h3>` : "";
      const dialog = `<div role="dialog" aria-label="${dialogName}" style="position:fixed;left:220px;top:150px;width:580px;height:300px;padding:32px;background:white;border:1px solid #172033">${title}${foreign}<p>Inspect the recorded mark and its capture context.</p><button id="modal-close">Close preview</button></div>`;
      const outsideTitle = outside
        ? `<h2 style="position:fixed;left:40px;top:500px;margin:0">${captionName}</h2>`
        : "";
      html = html.replace(
        /(<main[^>]*>)[\s\S]*?<\/main>/,
        `$1<h1>Inspection record</h1>${dialog}${outsideTitle}</main><script>document.getElementById('modal-close').focus()</script>`
      );
      html = html.replace('data-pm-state="primary"', 'data-pm-state="modal"');
      fixture.url = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
      fixture.stateAssertion = assertion("modal");
      fixture.stateAssertion.all = ["dialog:" + dialogName, "heading:" + captionName].map(
        (value) => ({ locator: { by: "role-name", value }, expect: { kind: "visible" } })
      );
      try {
        const result = runBrowserCapture(fixture);
        const check = result.assertion_visibility.checks.find(
          (row) => row.label === "state assertion clause 2"
        );
        assert.equal(check.native_role.toLowerCase(), "heading");
        assert.equal(
          check.native_name_sha256,
          crypto.createHash("sha256").update(captionName).digest("hex")
        );
        const caption = { role: "heading", literal: captionName, region: check.visual_bounds };
        const observation = {
          assertion: fixture.stateAssertion,
          manifest: { page: { state_assertion: { visibility: result.assertion_visibility } } },
        };
        assert.equal(
          hasBoundNativeModalTitle(observation, caption),
          !outside && variant !== "foreign-title"
        );
      } finally {
        fs.rmSync(fixture.root, { recursive: true, force: true });
      }
    }
  );
}

function runBrowserCapture(fixture, allowedOrigins = [], runtime) {
  return runCaptureProbe(
    {
      browserPath: installedBrowser,
      url: fixture.url,
      expectedUrl: fixture.url,
      viewport: { width: 1024, height: 600 },
      stateAssertion: fixture.stateAssertion,
      allowedOrigins,
      readinessTimeoutMs: 15_000,
      settleMs: 200,
      outputPath: fixture.outputPath,
      verificationPath: fixture.verificationPath,
    },
    runtime
  );
}

for (const retryFirstLaunch of [false, true]) {
  test(
    `browser helper completes after browser exit when a descendant retains stderr${retryFirstLaunch ? " across a launch retry" : ""}`,
    { skip: browserSkip || (process.platform === "win32" && "POSIX browser launcher fixture") },
    () => {
      const fixture = createBrowserFixture();
      const holderPidPath = path.join(fixture.root, "stderr-holder.pid");
      const launcherPath = path.join(fixture.root, "browser-launcher.cjs");
      fs.writeFileSync(
        launcherPath,
        `#!${process.execPath}
const { spawn } = require("node:child_process");
const fs = require("node:fs");
// Model a browser descendant retaining the inherited stderr writer after the
// main browser has exited. This process belongs to the fixture, not the probe.
const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
  detached: true,
  stdio: ["ignore", "ignore", 2],
});
fs.appendFileSync(${JSON.stringify(holderPidPath)}, String(holder.pid) + "\\n");
holder.unref();
if (${retryFirstLaunch} && fs.readFileSync(${JSON.stringify(holderPidPath)}, "utf8").trim().split("\\n").length === 1)
  process.exit(1);
const browser = spawn(${JSON.stringify(installedBrowser)}, process.argv.slice(2), {
  stdio: ["ignore", "ignore", 2],
});
browser.once("exit", (code) => process.exit(code ?? 1));
`,
        { mode: 0o700 }
      );
      try {
        const result = runCaptureProbe(
          {
            browserPath: launcherPath,
            url: fixture.url,
            expectedUrl: fixture.url,
            viewport: { width: 1024, height: 600 },
            stateAssertion: fixture.stateAssertion,
            allowedOrigins: [],
            readinessTimeoutMs: 5_000,
            settleMs: 200,
            outputPath: fixture.outputPath,
            verificationPath: fixture.verificationPath,
          },
          { timeoutMs: 15_000 }
        );
        assert.equal(result.assertion_passed, true);
        assert.ok(fs.statSync(fixture.outputPath).size > 0);
        assert.ok(fs.statSync(fixture.verificationPath).size > 0);
        // The writer is still alive: completion came from closing the probe's
        // owned reader, rather than waiting for the descendant's timer to expire.
        const holderPids = fs.readFileSync(holderPidPath, "utf8").trim().split("\n");
        assert.ok(holderPids.length >= (retryFirstLaunch ? 2 : 1));
        assert.ok(holderPids.length <= 3);
        for (const pid of holderPids) process.kill(Number(pid), 0);
      } finally {
        if (fs.existsSync(holderPidPath)) {
          for (const pid of fs.readFileSync(holderPidPath, "utf8").trim().split("\n")) {
            try {
              process.kill(Number(pid), "SIGKILL");
            } catch (error) {
              assert.equal(error.code, "ESRCH");
            }
          }
        }
        fs.rmSync(fixture.root, { recursive: true, force: true });
      }
    }
  );
}

for (const { key, count, reverse } of [
  { key: "Tab", count: 2, reverse: false },
  { key: "Shift+Tab", count: 1, reverse: true },
]) {
  test(
    `browser capture reaches below-fold controls with native ${key} and retains scroll evidence`,
    { skip: browserSkip },
    () => {
      const fixture = createBrowserFixture({ belowFold: true });
      fixture.stateAssertion.before_capture = [{ kind: "tab", count, reverse }];
      fixture.stateAssertion.all.push({
        locator: { by: "role-name", value: "button:Save changes" },
        expect: { kind: "focused" },
      });
      try {
        const result = runBrowserCapture(fixture);
        assert.ok(result.page.css_viewport.scroll_y > 1000);
        assert.equal(result.assertion_passed, true);
        assert.ok(
          result.assertion_visibility.checks.some(
            (check) => check.focus_indicator_regions.length >= 2
          )
        );
      } finally {
        fs.rmSync(fixture.root, { recursive: true, force: true });
      }
    }
  );
}

test(
  "browser capture measures a shadow-only focus ring after native Tab",
  { skip: browserSkip },
  () => {
    const fixture = createBrowserFixture({ shadowFocus: true });
    fixture.stateAssertion.before_capture = [{ kind: "tab", count: 2, reverse: false }];
    fixture.stateAssertion.all.push({
      locator: { by: "role-name", value: "button:Save changes" },
      expect: { kind: "focused" },
    });
    try {
      const result = runBrowserCapture(fixture);
      assert.ok(
        result.assertion_visibility.checks.some(
          (check) => check.focus_indicator_regions.length === 4
        )
      );
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }
);

test(
  "browser capture scrolls an exact native target into view without focusing it",
  { skip: browserSkip },
  () => {
    const fixture = createBrowserFixture({ belowFold: true });
    fixture.stateAssertion.before_capture = [
      { kind: "scroll-into-view", locator: { by: "id", value: "account" } },
    ];
    try {
      const result = runBrowserCapture(fixture);
      assert.ok(result.page.css_viewport.scroll_y > 1000);
      assert.equal(result.assertion_passed, true);
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }
);

test(
  "scrolled captures still reject occluded state markers and missing action targets",
  { skip: browserSkip },
  () => {
    for (const occluded of [true, false]) {
      const fixture = createBrowserFixture({ belowFold: true, occluded });
      fixture.stateAssertion.before_capture = [
        {
          kind: "scroll-into-view",
          locator: { by: "id", value: occluded ? "account" : "missing" },
        },
      ];
      try {
        assert.throws(() => runBrowserCapture(fixture), occluded ? /occluded/ : /exactly one node/);
        assert.equal(fs.existsSync(fixture.outputPath), false);
      } finally {
        fs.rmSync(fixture.root, { recursive: true, force: true });
      }
    }
  }
);

test(
  "browser probe acquires one same-page screenshot, AX tree, and DOM snapshot",
  { skip: browserSkip },
  () => {
    const fixture = createBrowserFixture();
    try {
      const result = runBrowserCapture(fixture);
      assert.equal(result.schema_version, 2);
      assert.equal(result.page.final_url.origin, "data:");
      assert.equal(result.page.final_url.pathname, "");
      assert.equal(
        result.page.final_url.full_url_sha256,
        crypto.createHash("sha256").update(new URL(fixture.url).href).digest("hex")
      );
      assert.equal(JSON.stringify(result).includes("<!doctype html>"), false);
      assert.ok(result.page.target_id);
      assert.ok(result.page.main_frame_id);
      assert.ok(result.page.loader_id);
      assert.equal(result.dom_observations.viewport.inner_width, 1024);
      assert.equal(
        result.accessibility_observations.landmarks.filter((item) => item.role === "banner").length,
        1
      );
      assert.equal(
        result.accessibility_observations.landmarks.filter((item) => item.role === "main").length,
        1
      );
      assert.ok(
        result.accessibility_observations.controls.some(
          (item) => item.role === "button" && item.name === "Save changes"
        )
      );
      assert.ok(fs.statSync(fixture.outputPath).size > 1024);
      assert.ok(fs.statSync(fixture.verificationPath).size > 1024);
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }
);

test(
  "browser focus evidence rejects a statically tabbable composite without arrow navigation",
  { skip: browserSkip },
  () => {
    const fixture = createBrowserFixture({ focusabilityControls: "broken" });
    try {
      const result = runBrowserCapture(fixture);
      const controls = result.accessibility_observations.controls;
      const byLocator = new Map(controls.map((item) => [item.locator, item]));
      assert.equal(byLocator.get("button#summary-tab").focus_context, "document");
      assert.equal(byLocator.get("button#history-tab").focus_context, "document");
      assert.equal(byLocator.get("button#nameless-tab").focus_context, "document");
      const audit = normalizeRawAudit(
        {
          schema_version: 1,
          kind: "accessibility-tree",
          subject_id: "account-detail",
          commit: "a".repeat(40),
          capture_ids: ["capture-account-primary-desktop-r1"],
          observations: result.accessibility_observations,
        },
        { path: ".pm/test/raw-a11y.json", sha256: "b".repeat(64) }
      );
      assert.equal(audit.checks.focus_order, false);
      assert.ok(
        audit.findings.some(
          (item) => item.code === "not-keyboard-reachable" && item.locator === "button#history-tab"
        )
      );
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }
);

for (const broken of [false, true]) {
  test(
    `browser focus evidence ${broken ? "rejects broken arrows in" : "certifies"} a later dependent group before a deeper earlier group changes it`,
    { skip: browserSkip },
    () => {
      const fixture = createBrowserFixture({
        focusabilityControls: broken ? "wrapped-dependent-broken" : "wrapped-dependent",
      });
      try {
        const result = runBrowserCapture(fixture);
        const controls = result.accessibility_observations.controls;
        for (const id of ["target-b", "target-c"]) {
          const control = controls.find((item) => item.locator === `button#${id}`);
          assert.equal(control.disabled, false, "the frozen target starts enabled");
          assert.equal(control.tab_index, -1);
          assert.equal(control.focus_context, broken ? "document" : "composite");
        }
        const audit = normalizeRawAudit(
          {
            schema_version: 1,
            kind: "accessibility-tree",
            subject_id: "account-detail",
            commit: "a".repeat(40),
            capture_ids: ["capture-account-primary-desktop-r1"],
            observations: result.accessibility_observations,
          },
          { path: ".pm/test/raw-a11y.json", sha256: "b".repeat(64) }
        );
        assert.equal(audit.checks.focus_order, !broken);
      } finally {
        fs.rmSync(fixture.root, { recursive: true, force: true });
      }
    }
  );
}

for (const [focusabilityControls, description] of [
  ["disclosure", "a later sibling"],
  ["trailing-disclosure", "an earlier sibling"],
  ["pseudo-disclosure", "a sibling under generated content"],
  ["member-disclosure", "a persistent group's remounted members"],
]) {
  test(
    `browser focus evidence certifies ${description} that a composite selection replaces`,
    { skip: browserSkip },
    () => {
      const fixture = createBrowserFixture({ focusabilityControls });
      try {
        const result = runBrowserCapture(fixture);
        const byLocator = new Map(
          result.accessibility_observations.controls.map((item) => [item.locator, item])
        );
        assert.equal(byLocator.get("button#mode-new").focus_context, "composite");
        assert.equal(byLocator.get("button#mode-none").focus_context, "composite");
        assert.equal(byLocator.get("button#sensor-b").tab_index, -1);
        assert.equal(byLocator.get("button#sensor-b").focus_context, "composite");
      } finally {
        fs.rmSync(fixture.root, { recursive: true, force: true });
      }
    }
  );
}

test(
  "browser focus evidence certifies an intact group whose previous tab stop was remounted",
  { skip: browserSkip },
  () => {
    const fixture = createBrowserFixture({ focusabilityControls: "remounted-tab-stop" });
    try {
      const result = runBrowserCapture(fixture);
      const byLocator = new Map(
        result.accessibility_observations.controls.map((item) => [item.locator, item])
      );
      assert.equal(byLocator.get("button#mode-new").focus_context, "composite");
      assert.equal(byLocator.get("button#sensor-b").tab_index, -1);
      assert.equal(byLocator.get("button#sensor-b").focus_context, "composite");
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }
);

test(
  "browser focus evidence retries a group that an earlier retry probe remounts again",
  { skip: browserSkip },
  () => {
    const fixture = createBrowserFixture({ focusabilityControls: "rerendered-groups" });
    try {
      const result = runBrowserCapture(fixture);
      const byLocator = new Map(
        result.accessibility_observations.controls.map((item) => [item.locator, item])
      );
      assert.equal(byLocator.get("button#g1-b").tab_index, -1);
      assert.equal(byLocator.get("button#g1-b").focus_context, "composite");
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }
);

test(
  "browser focus evidence restores click-activated button tabs before probing disclosed groups",
  { skip: browserSkip },
  () => {
    const fixture = createBrowserFixture({ focusabilityControls: "click-activated-tabs" });
    try {
      const result = runBrowserCapture(fixture);
      const byLocator = new Map(
        result.accessibility_observations.controls.map((item) => [item.locator, item])
      );
      assert.equal(byLocator.get("button#tab-b").focus_context, "composite");
      assert.equal(byLocator.get("button#sensor-b").tab_index, -1);
      assert.equal(byLocator.get("button#sensor-b").focus_context, "composite");
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }
);

test(
  "browser focus evidence leaves a selected tab alone when restoring it would submit a form",
  { skip: browserSkip },
  () => {
    const fixture = createBrowserFixture({ focusabilityControls: "form-tabs" });
    try {
      const result = runBrowserCapture(fixture);
      const byLocator = new Map(
        result.accessibility_observations.controls.map((item) => [item.locator, item])
      );
      assert.equal(byLocator.get("button#tab-b").focus_context, "composite");
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }
);

test(
  "browser focus evidence waits for a restore to re-render the groups it controls",
  { skip: browserSkip },
  () => {
    const fixture = createBrowserFixture({ focusabilityControls: "deferred-tabs" });
    try {
      const result = runBrowserCapture(fixture);
      const byLocator = new Map(
        result.accessibility_observations.controls.map((item) => [item.locator, item])
      );
      assert.equal(byLocator.get("button#sensor-b").tab_index, -1);
      assert.equal(byLocator.get("button#sensor-b").focus_context, "composite");
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }
);

test(
  "browser focus evidence retries a group that detaches during its own probe",
  { skip: browserSkip },
  () => {
    const fixture = createBrowserFixture({ focusabilityControls: "remount-on-focus-tabs" });
    try {
      const result = runBrowserCapture(fixture);
      const byLocator = new Map(
        result.accessibility_observations.controls.map((item) => [item.locator, item])
      );
      assert.equal(byLocator.get("button#view-b").tab_index, -1);
      assert.equal(byLocator.get("button#view-b").focus_context, "composite");
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }
);

test(
  "browser focus evidence retries a group that detaches partway through its own probe",
  { skip: browserSkip },
  () => {
    const fixture = createBrowserFixture({ focusabilityControls: "remount-after-select-tabs" });
    try {
      const result = runBrowserCapture(fixture);
      const byLocator = new Map(
        result.accessibility_observations.controls.map((item) => [item.locator, item])
      );
      assert.equal(byLocator.get("button#view-c").tab_index, -1);
      assert.equal(byLocator.get("button#view-c").focus_context, "composite");
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }
);

test(
  "browser focus evidence does not certify a replaced group through a different widget",
  { skip: browserSkip },
  () => {
    const fixture = createBrowserFixture({ focusabilityControls: "relabel-disclosure" });
    try {
      const result = runBrowserCapture(fixture);
      const byLocator = new Map(
        result.accessibility_observations.controls.map((item) => [item.locator, item])
      );
      assert.equal(byLocator.get("button#mode-new").focus_context, "composite");
      assert.equal(byLocator.get("button#sensor-b").tab_index, -1);
      assert.notEqual(byLocator.get("button#sensor-b").focus_context, "composite");
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }
);

test(
  "browser keyboard evidence keeps the native entry tab for an owner-mediated tablist",
  { skip: browserSkip },
  () => {
    const fixture = createBrowserFixture({ focusabilityControls: "owner-entry-tabs" });
    try {
      const result = runBrowserCapture(fixture);
      const byLocator = new Map(
        result.accessibility_observations.controls.map((item) => [item.locator, item])
      );
      for (const id of ["owner-tab-a", "owner-tab-b"]) {
        assert.equal(byLocator.get(`button#${id}`).tab_index, -1);
        assert.equal(byLocator.get(`button#${id}`).focus_context, "composite");
      }
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }
);

for (const variant of [
  "transient",
  "transient-removed",
  "transient-renamed",
  "transient-role",
  "transient-synthetic",
  "transient-descendant",
]) {
  test(
    `browser arrow focus evidence retains only unchanged connected ${variant} tabs`,
    { skip: browserSkip },
    () => {
      const fixture = createBrowserFixture({ focusabilityControls: `owner-entry-${variant}` });
      try {
        const result = runBrowserCapture(fixture);
        const member = result.accessibility_observations.controls.find(
          (item) => item.locator === "button#owner-tab-b"
        );
        assert.equal(member.tab_index, -1);
        assert.equal(member.focus_context === "composite", variant === "transient");
      } finally {
        fs.rmSync(fixture.root, { recursive: true, force: true });
      }
    }
  );
}

for (const variant of ["renamed", "role"]) {
  test(
    `browser native entry rejects in-place ${variant} identity changes`,
    { skip: browserSkip },
    () => {
      const fixture = createBrowserFixture({ focusabilityControls: `owner-entry-${variant}` });
      try {
        const result = runBrowserCapture(fixture);
        const entry = result.accessibility_observations.controls.find(
          (item) => item.locator === "button#owner-tab-a"
        );
        assert.notEqual(entry.focus_context, "composite");
      } finally {
        fs.rmSync(fixture.root, { recursive: true, force: true });
      }
    }
  );
}

for (const [variant, reachable] of [
  ["broken", ["owner-tab-a"]],
  ["trap", []],
  ["redirected", []],
  ["disabled", ["owner-tab-a", "owner-tab-b"]],
]) {
  test(
    `browser owner-mediated entry retains native reach limits for ${variant} tabs`,
    { skip: browserSkip },
    () => {
      const fixture = createBrowserFixture({ focusabilityControls: `owner-entry-${variant}` });
      try {
        const result = runBrowserCapture(fixture);
        const byLocator = new Map(
          result.accessibility_observations.controls.map((item) => [item.locator, item])
        );
        for (const id of ["owner-tab-a", "owner-tab-b"]) {
          assert.equal(
            byLocator.get(`button#${id}`).focus_context === "composite",
            reachable.includes(id)
          );
        }
        if (variant === "disabled") {
          assert.equal(byLocator.get("button#owner-tab-disabled").disabled, true);
          assert.notEqual(byLocator.get("button#owner-tab-disabled").focus_context, "composite");
        }
      } finally {
        fs.rmSync(fixture.root, { recursive: true, force: true });
      }
    }
  );
}

test(
  "browser focus evidence follows native tab stops and observed roving keyboard ownership",
  { skip: browserSkip },
  () => {
    const fixture = createBrowserFixture({ focusabilityControls: "working" });
    try {
      const result = runBrowserCapture(fixture);
      const controls = result.accessibility_observations.controls;
      const byLocator = new Map(controls.map((item) => [item.locator, item]));
      assert.equal(byLocator.get("a#no-destination").tab_index, -1);
      assert.equal(byLocator.get("a#no-destination").focus_context, "document");
      assert.equal(byLocator.get("a#destination").tab_index, 0);
      assert.equal(byLocator.get("a#destination").focus_context, "document");
      assert.equal(byLocator.get("select#plan-select").tab_index, 0);
      assert.equal(byLocator.get("select#plan-select").focus_context, "document");
      assert.equal(byLocator.get("button#summary-tab").tab_index, 0);
      assert.equal(byLocator.get("button#summary-tab").focus_context, "document");
      assert.equal(byLocator.get("button#history-tab").tab_index, -1);
      assert.equal(byLocator.get("button#history-tab").focus_context, "composite");
      assert.equal(byLocator.get("button#nameless-tab").name, "");
      assert.equal(byLocator.get("button#nameless-tab").focus_context, "composite");
      const options = controls.filter((item) => item.role === "option");
      assert.ok(options.length >= 1);
      assert.ok(options.every((item) => item.focus_context === "composite"));

      const normalize = (observations) =>
        normalizeRawAudit(
          {
            schema_version: 1,
            kind: "accessibility-tree",
            subject_id: "account-detail",
            commit: "a".repeat(40),
            capture_ids: ["capture-account-primary-desktop-r1"],
            observations,
          },
          { path: ".pm/test/raw-a11y.json", sha256: "b".repeat(64) }
        );
      const completeAudit = normalize(result.accessibility_observations);
      assert.equal(completeAudit.checks.focus_order, false);
      assert.equal(completeAudit.checks.names, false);
      assert.ok(
        completeAudit.findings.some(
          (item) =>
            item.code === "missing-accessible-name" && item.locator === "button#nameless-tab"
        )
      );
      const reachableAudit = normalize({
        ...result.accessibility_observations,
        controls: controls.filter((item) => item.locator !== "a#no-destination"),
      });
      assert.equal(reachableAudit.checks.focus_order, true);
      assert.equal(reachableAudit.checks.names, false);
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }
);

test(
  "browser focus evidence restores the live selection of a tablist that re-renders itself",
  { skip: browserSkip },
  () => {
    const fixture = createBrowserFixture({ focusabilityControls: "self-remounting-tabs" });
    try {
      const result = runBrowserCapture(fixture);
      const byLocator = new Map(
        result.accessibility_observations.controls.map((item) => [item.locator, item])
      );
      assert.equal(byLocator.get("button#sensor-b").tab_index, -1);
      assert.equal(byLocator.get("button#sensor-b").focus_context, "composite");
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }
);

test(
  "browser focus evidence waits for asynchronous tab selection before restoring the URL",
  { skip: browserSkip },
  async () => {
    const fixture = createBrowserFixture({ focusabilityControls: "asynchronous-url-tabs" });
    const server = await serveUrlTabsFixture(fixture);
    try {
      const result = runBrowserCapture(fixture, [new URL(fixture.url).origin]);
      const controls = new Map(
        result.accessibility_observations.controls.map((item) => [item.locator, item])
      );
      assert.equal(controls.get("button#period-day").tab_index, 0);
      assert.equal(controls.get("button#period-month").tab_index, -1);
      assert.equal(controls.get("button#period-month").focus_context, "composite");
      const events = fs.readFileSync(fixture.eventsPath, "utf8").trim().split("\n").map(JSON.parse);
      assert.ok(events.some((event) => event.kind === "ArrowRight" && event.trusted));
      assert.ok(events.some((event) => event.kind === "Enter" && event.trusted));
      const changes = events.filter((event) => event.kind === "mutation");
      assert.ok(
        changes.some((event) => event.selected === "period-month" && event.url === "?period=month")
      );
      assert.equal(changes.at(-1).selected, "period-day");
      assert.equal(changes.at(-1).url, "?period=day");
    } finally {
      const exited = new Promise((resolve) => server.once("exit", resolve));
      server.kill("SIGTERM");
      await exited;
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }
);

test(
  "browser focus evidence rejects asynchronous tab restoration that leaves URL drift",
  { skip: browserSkip },
  async () => {
    const fixture = createBrowserFixture({ focusabilityControls: "asynchronous-url-drift-tabs" });
    const server = await serveUrlTabsFixture(fixture);
    try {
      assert.throws(
        () => runBrowserCapture(fixture, [new URL(fixture.url).origin]),
        /navigation drift during composite keyboard probing/
      );
      const events = fs.readFileSync(fixture.eventsPath, "utf8").trim().split("\n").map(JSON.parse);
      assert.ok(events.some((event) => event.kind === "ArrowRight" && event.trusted));
      assert.equal(events.filter((event) => event.kind === "mutation").at(-1).url, "?period=month");
    } finally {
      const exited = new Promise((resolve) => server.once("exit", resolve));
      server.kill("SIGTERM");
      await exited;
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }
);

test(
  "browser focus evidence skips restoring a selection whose radio cannot take focus",
  { skip: browserSkip },
  () => {
    const fixture = createBrowserFixture({ focusabilityControls: "active-descendant-radiogroup" });
    try {
      const result = runBrowserCapture(fixture);
      const byLocator = new Map(
        result.accessibility_observations.controls.map((item) => [item.locator, item])
      );
      assert.equal(byLocator.get("div#size-l").focus_context, "composite");
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }
);

test(
  "browser focus evidence accepts observed aria-activedescendant navigation",
  { skip: browserSkip },
  () => {
    const fixture = createBrowserFixture({ focusabilityControls: "active-descendant" });
    try {
      const result = runBrowserCapture(fixture);
      const controls = result.accessibility_observations.controls;
      const byLocator = new Map(controls.map((item) => [item.locator, item]));
      for (const locator of ["div#plan-free", "div#plan-pro", "div#plan-team"]) {
        assert.equal(byLocator.get(locator).tab_index, -1);
        assert.equal(byLocator.get(locator).focus_context, "composite");
      }
      const audit = normalizeRawAudit(
        {
          schema_version: 1,
          kind: "accessibility-tree",
          subject_id: "account-detail",
          commit: "a".repeat(40),
          capture_ids: ["capture-account-primary-desktop-r1"],
          observations: result.accessibility_observations,
        },
        { path: ".pm/test/raw-a11y.json", sha256: "b".repeat(64) }
      );
      assert.equal(audit.checks.focus_order, true);
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }
);

for (const attempt of [false, true])
  test(
    `capture CLI publishes a closed trusted evidence bundle${attempt ? " in interrupted attempt-4" : ""} after keyboard probing`,
    { skip: browserSkip },
    async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-capture-cli-"));
      const { server, requestsPath, port } = await startLoopbackWebSocketServer(root);
      try {
        execFileSync("git", ["init", "-q"], { cwd: root });
        execFileSync("git", ["config", "user.name", "PM Test"], { cwd: root });
        execFileSync("git", ["config", "user.email", "pm-test@example.invalid"], { cwd: root });
        fs.writeFileSync(path.join(root, "source.txt"), "trusted capture source\n");
        execFileSync("git", ["add", "source.txt"], { cwd: root });
        execFileSync("git", ["commit", "-q", "-m", "fixture"], { cwd: root });
        const commit = execFileSync("git", ["rev-parse", "HEAD"], {
          cwd: root,
          encoding: "utf8",
        }).trim();
        const directory = `.pm/dev-sessions/cli-test/design-critique${attempt ? "/runs/dc_test_capture/round-1/attempt-4" : ""}`;
        const routePath = `${directory}/route.json`;
        const assertionPath = `${directory}/state-assertions/account-primary-desktop.json`;
        const outputDir = `${directory}/round-1/capture-account-primary-desktop-r1`;
        const routeValue = route(commit);
        routeValue.source.base_commit = commit;
        routeValue.subjects[0].surface = "/capture";
        fs.mkdirSync(path.join(root, path.dirname(assertionPath)), { recursive: true });
        fs.writeFileSync(path.join(root, routePath), `${JSON.stringify(routeValue, null, 2)}\n`);
        fs.writeFileSync(
          path.join(root, assertionPath),
          `${JSON.stringify(assertion(), null, 2)}\n`
        );
        const url = `http://127.0.0.1:${port}/capture?directSocket=0`;
        const child = spawn(
          process.execPath,
          [
            path.join(__dirname, "../scripts/design-critique-capture.js"),
            "--root",
            root,
            "--route",
            routePath,
            "--subject",
            "account-detail",
            "--coverage",
            "account-primary-desktop",
            "--capture",
            "capture-account-primary-desktop-r1",
            "--url",
            url,
            "--expect-url",
            url,
            "--state-assertion",
            assertionPath,
            "--width",
            "1024",
            "--height",
            "600",
            "--out-dir",
            outputDir,
            "--browser",
            installedBrowser,
            "--settle-ms",
            "100",
            "--json",
          ],
          { cwd: root, stdio: ["ignore", "pipe", "pipe"] }
        );
        const executed = await waitForChildResult(child);
        assert.equal(executed.code, 0, executed.stderr);
        assert.deepEqual(JSON.parse(fs.readFileSync(requestsPath, "utf8")), ["/capture"]);
        const result = JSON.parse(executed.stdout);
        assert.equal(result.ok, true);
        assert.equal(result.manifest.path, `${outputDir}/capture.json`);
        const raw = JSON.parse(
          fs.readFileSync(path.join(root, outputDir, "accessibility-tree-raw.json"), "utf8")
        );
        assert.ok(raw.observations.controls.every((control) => control.focus_context));
      } finally {
        await stopChild(server);
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  );

test(
  "browser helper fails closed when the declarative state assertion is false",
  { skip: browserSkip },
  () => {
    const fixture = createBrowserFixture();
    try {
      fixture.stateAssertion = assertion("error");
      assert.throws(
        () => runBrowserCapture(fixture),
        /state marker does not establish the routed state/
      );
      assert.equal(fs.existsSync(fixture.outputPath), false);
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }
);

test(
  "browser helper rejects state markers hidden by unproved mask geometry or mask-box images",
  { skip: browserSkip },
  () => {
    const maskCases = [
      [
        "off-box radial gradient",
        "mask-image:radial-gradient(circle closest-side at 200% 200%,black,transparent)",
      ],
      [
        "off-box conic gradient",
        "mask-image:conic-gradient(from 180deg at 1000% 1000%,black,transparent,transparent,black)",
      ],
      [
        "transparent mask-box image",
        "-webkit-mask-box-image-source:linear-gradient(transparent,transparent);-webkit-mask-box-image-slice:0 fill",
      ],
    ];
    for (const [description, stateMarkerStyle] of maskCases) {
      const fixture = createBrowserFixture({ stateMarkerStyle });
      try {
        assert.throws(
          () => runBrowserCapture(fixture),
          /state marker must be visibly rendered in the viewport/,
          description
        );
        assert.equal(fs.existsSync(fixture.outputPath), false, description);
      } finally {
        fs.rmSync(fixture.root, { recursive: true, force: true });
      }
    }
  }
);

test(
  "browser helper blocks unexpected network origins without publishing evidence",
  { skip: browserSkip },
  () => {
    const fixture = createBrowserFixture({ externalRequest: true });
    try {
      assert.throws(() => runBrowserCapture(fixture), /network policy violation/);
      assert.equal(fs.existsSync(fixture.outputPath), false);
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }
);

test(
  "browser helper blocks a disallowed WebSocket before its loopback handshake",
  { skip: browserSkip },
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-websocket-policy-"));
    const { server, statsPath, port } = await startLoopbackWebSocketServer(root);
    t.after(async () => {
      await stopChild(server);
      fs.rmSync(root, { recursive: true, force: true });
    });
    const pageOrigin = `http://127.0.0.1:${port}`;
    const fixture = createBrowserFixture();
    fixture.url = `${pageOrigin}/capture`;
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));

    assert.throws(() => runBrowserCapture(fixture, [pageOrigin]), /network policy violation/);
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.deepEqual(JSON.parse(fs.readFileSync(statsPath, "utf8")), {
      handshakes: 0,
      frames: 0,
    });
    assert.equal(fs.existsSync(fixture.outputPath), false);
  }
);

test(
  "browser helper blocks a Worker-created WebSocket before its loopback handshake",
  { skip: browserSkip },
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-worker-websocket-policy-"));
    const { server, statsPath, port } = await startLoopbackWebSocketServer(root);
    t.after(async () => {
      await stopChild(server);
      fs.rmSync(root, { recursive: true, force: true });
    });
    const fixture = createBrowserFixture();
    const pageOrigin = `http://127.0.0.1:${port}`;
    fixture.url = `${pageOrigin}/capture?directSocket=0&workerSocket=1`;
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));

    assert.throws(() => runBrowserCapture(fixture, [pageOrigin]), /network policy violation/);
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.deepEqual(JSON.parse(fs.readFileSync(statsPath, "utf8")), {
      handshakes: 0,
      frames: 0,
    });
    assert.equal(fs.existsSync(fixture.outputPath), false);
  }
);

test(
  "browser helper permits an explicitly allowed Worker-created WebSocket",
  { skip: browserSkip },
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-worker-websocket-allowed-"));
    const { server, statsPath, port } = await startLoopbackWebSocketServer(root);
    t.after(async () => {
      await stopChild(server);
      fs.rmSync(root, { recursive: true, force: true });
    });
    const pageOrigin = `http://127.0.0.1:${port}`;
    const socketOrigin = `ws://127.0.0.1:${port}`;
    const fixture = createBrowserFixture();
    fixture.url = `${pageOrigin}/capture?directSocket=0&workerSocket=1`;
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));

    const result = runBrowserCapture(fixture, [pageOrigin, socketOrigin]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(JSON.parse(fs.readFileSync(statsPath, "utf8")), {
      handshakes: 1,
      frames: 0,
    });
    assert.ok(result.network.observed_origins.includes(socketOrigin));
  }
);

test(
  "browser helper recursively blocks a nested Worker WebSocket before its loopback handshake",
  { skip: browserSkip },
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-nested-worker-websocket-policy-"));
    const { server, statsPath, port } = await startLoopbackWebSocketServer(root);
    t.after(async () => {
      await stopChild(server);
      fs.rmSync(root, { recursive: true, force: true });
    });
    const fixture = createBrowserFixture();
    const pageOrigin = `http://127.0.0.1:${port}`;
    fixture.url = `${pageOrigin}/capture?directSocket=0&nestedWorkerSocket=1`;
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));

    assert.throws(() => runBrowserCapture(fixture, [pageOrigin]), /network policy violation/);
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.deepEqual(JSON.parse(fs.readFileSync(statsPath, "utf8")), {
      handshakes: 0,
      frames: 0,
    });
    assert.equal(fs.existsSync(fixture.outputPath), false);
  }
);

test(
  "browser helper permits an explicitly allowed nested Worker WebSocket",
  { skip: browserSkip },
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-nested-worker-websocket-allowed-"));
    const { server, statsPath, port } = await startLoopbackWebSocketServer(root);
    t.after(async () => {
      await stopChild(server);
      fs.rmSync(root, { recursive: true, force: true });
    });
    const pageOrigin = `http://127.0.0.1:${port}`;
    const socketOrigin = `ws://127.0.0.1:${port}`;
    const fixture = createBrowserFixture();
    fixture.url = `${pageOrigin}/capture?directSocket=0&nestedWorkerSocket=1`;
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));

    const result = runBrowserCapture(fixture, [pageOrigin, socketOrigin]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(JSON.parse(fs.readFileSync(statsPath, "utf8")), {
      handshakes: 1,
      frames: 0,
    });
    assert.ok(result.network.observed_origins.includes(socketOrigin));
  }
);

test(
  "browser helper reaches readiness with a benign persistent Worker",
  { skip: browserSkip },
  () => {
    const fixture = createBrowserFixture({ persistentWorker: true });
    try {
      const result = runBrowserCapture(fixture);
      assert.equal(result.assertion_passed, true);
      assert.equal(fs.existsSync(fixture.outputPath), true);
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }
);

test(
  "browser helper blocks a SharedWorker-created WebSocket before its loopback handshake",
  { skip: browserSkip },
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-shared-worker-websocket-policy-"));
    const { server, statsPath, port } = await startLoopbackWebSocketServer(root);
    t.after(async () => {
      await stopChild(server);
      fs.rmSync(root, { recursive: true, force: true });
    });
    const pageOrigin = `http://127.0.0.1:${port}`;
    const fixture = createBrowserFixture();
    fixture.url = `${pageOrigin}/capture?directSocket=0&sharedWorker=1`;
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));

    assert.throws(() => runBrowserCapture(fixture, [pageOrigin]), /network policy violation/);
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.deepEqual(JSON.parse(fs.readFileSync(statsPath, "utf8")), {
      handshakes: 0,
      frames: 0,
    });
    assert.equal(fs.existsSync(fixture.outputPath), false);
  }
);

test(
  "browser helper permits an explicitly allowed SharedWorker WebSocket",
  { skip: browserSkip },
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-shared-worker-websocket-allowed-"));
    const { server, statsPath, port } = await startLoopbackWebSocketServer(root);
    t.after(async () => {
      await stopChild(server);
      fs.rmSync(root, { recursive: true, force: true });
    });
    const pageOrigin = `http://127.0.0.1:${port}`;
    const socketOrigin = `ws://127.0.0.1:${port}`;
    const fixture = createBrowserFixture();
    fixture.url = `${pageOrigin}/capture?directSocket=0&sharedWorker=1`;
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));

    const result = runBrowserCapture(fixture, [pageOrigin, socketOrigin]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(JSON.parse(fs.readFileSync(statsPath, "utf8")), {
      handshakes: 1,
      frames: 0,
    });
    assert.ok(result.network.observed_origins.includes(socketOrigin));
  }
);

function instrumentedCaptureProbe(root, name, source) {
  const original = require.resolve("../scripts/design-critique-capture-probe");
  const entry = "if (require.main === module)\n  main()";
  assert.equal(source.split(entry).length, 2);
  const probePath = path.join(root, name);
  fs.writeFileSync(
    probePath,
    `const Module=require("node:module");const m=new Module(${JSON.stringify(original)},module);` +
      `m.filename=${JSON.stringify(original)};m.paths=Module._nodeModulePaths(require("node:path").dirname(m.filename));` +
      `m._compile(${JSON.stringify(source.replace(entry, "if (true)\n  main()"))},m.filename);`,
    { mode: 0o600 }
  );
  return probePath;
}

for (const disableIsolation of [false, true]) {
  test(
    `late SharedWorker policy observation measures actual isolation${disableIsolation ? " with a deliberately ineffective policy" : ""}`,
    { skip: browserSkip },
    async (t) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-late-worker-policy-"));
      const { server, statsPath, requestsPath, port } = await startLoopbackWebSocketServer(root);
      t.after(async () => {
        await stopChild(server);
        fs.rmSync(root, { recursive: true, force: true });
      });
      const fixture = createBrowserFixture();
      t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
      const pageOrigin = `http://127.0.0.1:${port}`;
      fixture.url = `${pageOrigin}/capture?directSocket=0`;

      // Test-only scheduling: start a real worker exactly inside the capture
      // window. Do not add a runtime option or alter the production policies.
      const original = require.resolve("../scripts/design-critique-capture-probe");
      let source = fs.readFileSync(original, "utf8");
      const marker = "criticalWindow = true;\n    const before = await nativeSample(";
      assert.equal(source.split(marker).length, 2);
      const workerSource =
        `new WebSocket(${JSON.stringify(`ws://127.0.0.1:${port}/socket`)});` +
        `setTimeout(()=>fetch(${JSON.stringify(`${pageOrigin}/policy-observation`)}),250);`;
      const expression =
        "globalThis.__pmLatePolicyWorker=new SharedWorker(URL.createObjectURL(" +
        `new Blob([${JSON.stringify(workerSource)}],{type:"text/javascript"})));`;
      source = source.replace(
        marker,
        "criticalWindow = true;\n" +
          `    await client.send("Runtime.evaluate",{expression:${JSON.stringify(expression)},returnByValue:true});\n` +
          "    const before = await nativeSample("
      );
      if (disableIsolation) {
        // Counterfactual: the observer still reports a policy violation, but
        // without either pre-connect policy the server must see a handshake.
        // This proves a matching error alone cannot satisfy the safety test.
        const policy =
          "async function installTargetNetworkIsolation(client, allowedOrigins, sessionId) {";
        assert.equal(source.split(policy).length, 2);
        source = source.replace(policy, `${policy}\n  return "ordered-patterns";`);
      }
      const probePath = instrumentedCaptureProbe(root, "late-worker-probe.cjs", source);

      assert.throws(
        () =>
          runCaptureProbe(
            {
              browserPath: installedBrowser,
              url: fixture.url,
              expectedUrl: fixture.url,
              viewport: { width: 1024, height: 600 },
              stateAssertion: fixture.stateAssertion,
              allowedOrigins: [pageOrigin],
              readinessTimeoutMs: 15_000,
              settleMs: 200,
              outputPath: fixture.outputPath,
              verificationPath: fixture.verificationPath,
            },
            { probePath }
          ),
        /network policy violation/
      );
      const stats = JSON.parse(fs.readFileSync(statsPath, "utf8"));
      if (disableIsolation) assert.ok(stats.handshakes > 0, JSON.stringify(stats));
      else assert.deepEqual(stats, { handshakes: 0, frames: 0 });
      assert.ok(JSON.parse(fs.readFileSync(requestsPath, "utf8")).includes("/policy-observation"));
      assert.equal(fs.existsSync(fixture.outputPath), false);
      assert.equal(fs.existsSync(fixture.verificationPath), false);
    }
  );
}

test(
  "browser helper terminates a ServiceWorker before its loopback WebSocket handshake",
  { skip: browserSkip },
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-service-worker-websocket-policy-"));
    const { server, statsPath, port } = await startLoopbackWebSocketServer(root);
    t.after(async () => {
      await stopChild(server);
      fs.rmSync(root, { recursive: true, force: true });
    });
    const pageOrigin = `http://127.0.0.1:${port}`;
    const fixture = createBrowserFixture();
    fixture.url = `${pageOrigin}/capture?directSocket=0&serviceWorker=1`;
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));

    // Wait for the deliberately late ServiceWorker's real CDP close
    // acknowledgement. The page's registration promise can remain pending
    // after termination, so it cannot serve as the readiness signal.
    const original = require.resolve("../scripts/design-critique-capture-probe");
    let source = fs.readFileSync(original, "utf8");
    const state = "    let loadFired = false;";
    const ready = "        loadFired &&\n        violations.length === 0 &&";
    const close = `            await browserClient.send("Target.closeTarget", {
              targetId: event.targetInfo.targetId,
            });`;
    for (const marker of [state, ready, close]) assert.equal(source.split(marker).length, 2);
    source = source
      .replace(state, state + "\n    let serviceWorkerClosed = false;")
      .replace(ready, "        serviceWorkerClosed &&\n" + ready)
      .replace(
        close,
        close.replace("await", "const response = await") +
          "\n            serviceWorkerClosed ||= response.success === true;"
      );
    const probePath = instrumentedCaptureProbe(root, "service-worker-probe.cjs", source);

    const result = runBrowserCapture(fixture, [pageOrigin], { probePath });
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.deepEqual(JSON.parse(fs.readFileSync(statsPath, "utf8")), {
      handshakes: 0,
      frames: 0,
    });
    assert.equal(result.assertion_passed, true);
    assert.equal(fs.existsSync(fixture.outputPath), true);
  }
);

test(
  "browser helper permits an explicitly allowed WebSocket and records its schemeful origin",
  { skip: browserSkip },
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-websocket-allowed-"));
    const { server, statsPath, port } = await startLoopbackWebSocketServer(root);
    t.after(async () => {
      await stopChild(server);
      fs.rmSync(root, { recursive: true, force: true });
    });
    const pageOrigin = `http://127.0.0.1:${port}`;
    const socketOrigin = `ws://127.0.0.1:${port}`;
    const fixture = createBrowserFixture();
    fixture.url = `${pageOrigin}/capture?frameDelay=0`;
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));

    const result = runBrowserCapture(fixture, [pageOrigin, socketOrigin]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const stats = JSON.parse(fs.readFileSync(statsPath, "utf8"));
    assert.equal(stats.handshakes, 1);
    assert.ok(stats.frames >= 1);
    assert.deepEqual(result.network.allowed_origins, [pageOrigin, socketOrigin]);
    assert.ok(result.network.observed_origins.includes(socketOrigin));
  }
);

test(
  "browser helper treats a late allowed WebSocket frame as atomic-capture drift",
  { skip: browserSkip },
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-websocket-late-frame-"));
    const { server, statsPath, port } = await startLoopbackWebSocketServer(root);
    t.after(async () => {
      await stopChild(server);
      fs.rmSync(root, { recursive: true, force: true });
    });
    const pageOrigin = `http://127.0.0.1:${port}`;
    const socketOrigin = `ws://127.0.0.1:${port}`;
    const fixture = createBrowserFixture();
    fixture.url = `${pageOrigin}/capture?frameDelay=350`;
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));

    assert.throws(() => runBrowserCapture(fixture, [pageOrigin, socketOrigin]), /atomic capture/);
    const stats = JSON.parse(fs.readFileSync(statsPath, "utf8"));
    assert.equal(stats.handshakes, 1);
    assert.ok(stats.frames >= 1);
    assert.equal(fs.existsSync(fixture.outputPath), false);
  }
);

test(
  "browser helper rejects a state marker hidden beneath a full-page overlay",
  { skip: browserSkip },
  () => {
    const fixture = createBrowserFixture({ occluded: true });
    try {
      assert.throws(() => runBrowserCapture(fixture), /fully occluded/);
      assert.equal(fs.existsSync(fixture.outputPath), false);
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }
);

test(
  "browser helper rejects a state marker covered by its own descendant overlay",
  { skip: browserSkip },
  () => {
    const fixture = createBrowserFixture({ descendantOccluded: true });
    try {
      assert.throws(() => runBrowserCapture(fixture), /covered by a positioned descendant/);
      assert.equal(fs.existsSync(fixture.outputPath), false);
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }
);

test(
  "browser helper catches a network request in the final settle window",
  { skip: browserSkip },
  () => {
    const fixture = createBrowserFixture({ lateRequest: true });
    try {
      assert.throws(() => runBrowserCapture(fixture), /network policy violation|atomic capture/);
      assert.equal(fs.existsSync(fixture.outputPath), false);
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }
);

for (const belowFold of [false, true]) {
  test(
    `browser capture preserves full viewport with a stable scrollbar gutter (overflow: ${belowFold})`,
    { skip: browserSkip },
    () => {
      const fixture = createBrowserFixture({ stableGutter: true, belowFold });
      if (belowFold) {
        fixture.stateAssertion.before_capture = [
          { kind: "scroll-into-view", locator: { by: "id", value: "account" } },
        ];
      }
      try {
        const result = runBrowserCapture(fixture);
        assert.equal(result.page.css_viewport.inner_width, 1024);
        // Chromium may report the full layout width when no vertical overflow exists.
        // The screenshot must still retain all 1024 pixels in either gutter mode.
        assert.ok(
          (belowFold ? [1013] : [1013, 1024]).includes(result.page.css_viewport.client_width)
        );
        assert.equal(result.page.css_viewport.inner_height, 600);
        assert.equal(result.dom_observations.viewport.inner_width, 1024);
        assert.equal(
          result.dom_observations.viewport.client_width,
          result.page.css_viewport.client_width
        );
      } finally {
        fs.rmSync(fixture.root, { recursive: true, force: true });
      }
    }
  );
}

test("native AX retains modal role, name and descendant focus without trusting DOM aria alone", () => {
  const model = [
    {
      index: 0,
      backendNodeId: 1,
      parentIndex: -1,
      nodeName: "div",
      attributes: { id: "settings", "aria-modal": "true" },
    },
    { index: 1, backendNodeId: 2, parentIndex: 0, nodeName: "button", attributes: { id: "save" } },
  ];
  const tree = {
    nodes: [
      {
        nodeId: "a",
        backendDOMNodeId: 1,
        role: { value: "dialog" },
        name: { value: "Settings" },
        properties: [{ name: "modal", value: { value: true } }],
      },
      {
        nodeId: "b",
        parentId: "a",
        backendDOMNodeId: 2,
        role: { value: "button" },
        name: { value: "Save" },
        properties: [{ name: "focused", value: { value: true } }],
      },
    ],
  };
  const observed = accessibilityObservations(tree, model);
  assert.deepEqual(observed.dialogs, [
    {
      role: "dialog",
      name: "Settings",
      locator: "div#settings",
      modal: true,
      contains_focus: true,
    },
  ]);
  tree.nodes[0].properties = [];
  assert.equal(accessibilityObservations(tree, model).dialogs[0].modal, false);
  tree.nodes[0].ignored = true;
  assert.deepEqual(accessibilityObservations(tree, model).dialogs, []);
});
test("typography hierarchy is scoped to semantic regions while same-region defects remain", () => {
  const styles = ["display", "visibility", "opacity", "font-size", "font-weight"];
  const node = (index, parentIndex, nodeName, size, attributes = {}) => ({
    index,
    parentIndex,
    backendNodeId: index + 1,
    nodeName,
    attributes: { id: `node-${index}`, ...attributes },
    layout: {
      bounds: [0, index * 20, 100, 20],
      styles: ["block", "visible", "1", `${size}px`, "400"],
    },
  });
  const model = [
    node(0, -1, "html", 16),
    node(1, 0, "nav", 16),
    node(2, 1, "h2", 12),
    node(3, 0, "main", 16),
    node(4, 3, "p", 16),
  ];
  const metrics = {
    cssLayoutViewport: { clientWidth: 400, clientHeight: 300 },
    cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 400, clientHeight: 300 },
    cssContentSize: { width: 400, height: 300 },
  };
  assert.deepEqual(domObservations(model, metrics, styles).hierarchy, []);
  for (const searchAttributes of [null, { role: "search" }]) {
    model[1].nodeName = searchAttributes ? "div" : "search";
    model[1].attributes = { id: "search-region", ...searchAttributes };
    model[1].parentIndex = 3;
    assert.deepEqual(domObservations(model, metrics, styles).hierarchy, []);
    model[4].parentIndex = 1;
    assert.ok(
      domObservations(model, metrics, styles).hierarchy.some(
        (x) => x.code === "body-exceeds-heading"
      )
    );
    model[4].parentIndex = 3;
  }
  model[1].parentIndex = 0;
  model[1].nodeName = "div";
  model[1].attributes.role = " NAVIGATION ";
  model[3].nodeName = "div";
  model[3].attributes.role = "unknown main";
  assert.deepEqual(domObservations(model, metrics, styles).hierarchy, []);
  model[1].attributes.role = "button navigation";
  model[3].attributes.role = "button main";
  assert.ok(
    domObservations(model, metrics, styles).hierarchy.some((x) => x.code === "body-exceeds-heading")
  );
  model[1].nodeName = "nav";
  model[1].attributes.role = "";
  model[3].nodeName = "main";
  model[3].attributes.role = "";
  model[4].parentIndex = 1;
  assert.ok(
    domObservations(model, metrics, styles).hierarchy.some((x) => x.code === "body-exceeds-heading")
  );
  model[2].layout.styles[3] = "16px";
  model[2].layout.styles[4] = "600";
  assert.deepEqual(domObservations(model, metrics, styles).hierarchy, []);
  model[2].layout.styles[4] = "400";
  assert.ok(
    domObservations(model, metrics, styles).hierarchy.some((x) => x.code === "body-exceeds-heading")
  );
  model[4].parentIndex = 3;
  model.push(node(7, 3, "header", 16), node(8, 7, "h2", 12));
  assert.ok(
    domObservations(model, metrics, styles).hierarchy.some((x) => x.code === "body-exceeds-heading")
  );
  model.splice(-2);
  model.push(node(5, 3, "h1", 12), node(6, 3, "h2", 24));
  assert.ok(
    domObservations(model, metrics, styles).hierarchy.some(
      (x) => x.code === "inverted-heading-size"
    )
  );
});

test("paragraph typography follows its governing heading rather than a later subheading", () => {
  const styles = ["display", "visibility", "opacity", "font-size", "font-weight"];
  const node = (index, nodeName, size, weight = 400) => ({
    index,
    parentIndex: index === 0 ? -1 : 0,
    backendNodeId: index + 1,
    nodeName,
    attributes: {},
    layout: {
      bounds: [0, index * 25, 200, 20],
      styles: ["block", "visible", "1", `${size}px`, String(weight)],
    },
  });
  const model = [
    node(0, "main", 16),
    node(1, "h2", 24, 600),
    node(2, "p", 15, 500),
    node(3, "h3", 13, 600),
  ];
  const metrics = {
    cssLayoutViewport: { clientWidth: 400, clientHeight: 300 },
    cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 400, clientHeight: 300 },
    cssContentSize: { width: 400, height: 300 },
  };
  const observed = () => domObservations(model, metrics, styles).hierarchy;
  assert.deepEqual(observed(), [], "introductory paragraph belongs to h2");
  model.push(node(4, "p", 12));
  model[4].layout.styles[3] = "14px";
  assert.ok(observed().some((x) => x.code === "body-exceeds-heading" && x.locator === "h3"));
  model[4].layout.styles[3] = "13px";
  assert.deepEqual(observed(), [], "equal-size lighter body remains subordinate");
  model[4].layout.styles[4] = "600";
  assert.ok(observed().some((x) => x.code === "body-exceeds-heading"));
  model[4].layout.styles[3] = "12px";
  model[4].layout.styles[4] = "400";
  // An introductory paragraph before all headings still has a conservative
  // region-level owner, including when the region heading is header-wrapped.
  model.splice(1, 2, node(5, "p", 15, 500), node(6, "h2", 24, 600));
  assert.deepEqual(observed(), []);
  model[1].layout.styles[3] = "25px";
  assert.ok(observed().some((x) => x.code === "body-exceeds-heading" && x.locator === "h2"));
});

test("paragraph typography retains defects in individual sibling heading bodies", () => {
  const styles = ["display", "visibility", "opacity", "font-size", "font-weight"];
  const model = [
    ["main", 16, 400],
    ["h2", 24, 600],
    ["p", 15, 400],
    ["h3", 13, 600],
    ["p", 12, 400],
    ["h3", 13, 400],
    ["p", 13, 400],
  ].map(([nodeName, size, weight], index) => ({
    index,
    parentIndex: index === 0 ? -1 : 0,
    backendNodeId: index + 1,
    nodeName,
    attributes: {},
    layout: {
      bounds: [0, index * 25, 200, 20],
      styles: ["block", "visible", "1", `${size}px`, String(weight)],
    },
  }));
  const metrics = {
    cssLayoutViewport: { clientWidth: 400, clientHeight: 300 },
    cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 400, clientHeight: 300 },
    cssContentSize: { width: 400, height: 300 },
  };
  assert.ok(
    domObservations(model, metrics, styles).hierarchy.some(
      (x) => x.code === "body-exceeds-heading" && x.locator === "h3"
    )
  );
});

test(
  "native paragraph typography separates introductory text from later metric bodies",
  { skip: browserSkip },
  () => {
    const fixture = createBrowserFixture();
    const html = decodeURIComponent(fixture.url.split(",").slice(1).join(","));
    const intro =
      '<h2>Attendance</h2><p style="font-size:15px;font-weight:500">Did scheduled people show up?</p><h3 style="font-size:13px;font-weight:600">Check-in rate</h3>';
    try {
      for (const oversized of [false, true]) {
        const content = oversized
          ? `${intro}<p style="font-size:16px">Attendance summary</p>`
          : intro;
        fixture.url = `data:text/html;charset=utf-8,${encodeURIComponent(
          html.replace('<h2 id="summary">Summary</h2>', content)
        )}`;
        const result = runBrowserCapture(fixture);
        const bodyIssues = result.dom_observations.hierarchy.filter(
          (x) => x.code === "body-exceeds-heading"
        );
        assert.equal(bodyIssues.length, oversized ? 1 : 0, JSON.stringify(bodyIssues));
        if (oversized) assert.equal(bodyIssues[0].locator, "h3");
      }
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }
);

test(
  "native modal captures retain accessible context and scoped typography",
  { skip: browserSkip },
  () => {
    const fixture = createBrowserFixture();
    let html = decodeURIComponent(fixture.url.split(",").slice(1).join(","));
    html = html.replace(
      '<main id="account"',
      '<main aria-hidden="true"><h3 style="font-size:13px">KPIs</h3><p style="font-size:36px">64.4%</p></main><dialog aria-label="Administration" id="account"'
    );
    const lastMain = html.lastIndexOf("</main>");
    html =
      html.slice(0, lastMain) +
      '</dialog><script>document.querySelector("#account").showModal()</script>' +
      html.slice(lastMain + 7);
    fixture.url = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
    try {
      const result = runBrowserCapture(fixture);
      assert.equal(
        result.accessibility_observations.landmarks.some((x) => x.role === "main"),
        false
      );
      assert.deepEqual(result.accessibility_observations.dialogs, [
        {
          role: "dialog",
          name: "Administration",
          locator: "dialog#account",
          modal: true,
          contains_focus: true,
        },
      ]);
      assert.deepEqual(result.dom_observations.hierarchy, []);
      const raw = {
        schema_version: 1,
        kind: "accessibility-tree",
        subject_id: "account-detail",
        commit: "a".repeat(40),
        capture_ids: ["modal"],
        observations: result.accessibility_observations,
      };
      const normalized = normalizeRawAudit(raw, { path: "raw.json", sha256: "a".repeat(64) });
      assert.equal(normalized.checks.landmarks, true, JSON.stringify(normalized));
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }
);

test("semantic region resolution stays linear at maximum DOM depth", () => {
  const count = 25000;
  let parentReads = 0;
  const makeNode = (index, parent, nodeName) => ({
    index,
    backendNodeId: index + 1,
    nodeName,
    attributes: {},
    get parentIndex() {
      if (++parentReads > count * 20) throw new Error("nonlinear ancestor work");
      return parent;
    },
    layout: { bounds: [0, 0, 10, 10], styles: ["block", "visible", "1", "16px", "400"] },
  });
  const model = [];
  for (let i = 0; i < count; i++) {
    model.push(makeNode(i * 2, i === 0 ? -1 : (i - 1) * 2, "div"));
    model.push(makeNode(i * 2 + 1, i * 2, "p"));
  }
  const metrics = {
    cssLayoutViewport: { clientWidth: 100, clientHeight: 100 },
    cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 100, clientHeight: 100 },
    cssContentSize: { width: 100, height: 100 },
  };
  assert.deepEqual(
    domObservations(model, metrics, [
      "display",
      "visibility",
      "opacity",
      "font-size",
      "font-weight",
    ]).hierarchy,
    []
  );
  assert.ok(parentReads <= count * 20);
});

test("header wrappers retain their owning main typography hierarchy", () => {
  const styles = ["display", "visibility", "opacity", "font-size", "font-weight"];
  const n = (index, parentIndex, nodeName, size) => ({
    index,
    parentIndex,
    backendNodeId: index + 1,
    nodeName,
    attributes: {},
    layout: {
      bounds: [0, index * 20, 100, 20],
      styles: ["block", "visible", "1", `${size}px`, "400"],
    },
  });
  const model = [n(0, -1, "main", 16), n(1, 0, "header", 16), n(2, 1, "h2", 12), n(3, 0, "p", 16)];
  const metrics = {
    cssLayoutViewport: { clientWidth: 400, clientHeight: 300 },
    cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 400, clientHeight: 300 },
    cssContentSize: { width: 400, height: 300 },
  };
  assert.ok(
    domObservations(model, metrics, styles).hierarchy.some((x) => x.code === "body-exceeds-heading")
  );
});

test("heading consistency separates navigation from content but catches drift within one region", () => {
  const styles = ["display", "visibility", "opacity", "font-size", "font-weight"];
  const node = (index, parentIndex, nodeName, size) => ({
    index,
    parentIndex,
    backendNodeId: index + 1,
    nodeName,
    attributes: {},
    layout: {
      bounds: [0, index * 25, 100, 20],
      styles: ["block", "visible", "1", `${size}px`, "600"],
    },
  });
  const model = [
    node(0, -1, "html", 16),
    node(1, 0, "nav", 16),
    node(2, 1, "h3", 11),
    node(3, 0, "main", 16),
    node(4, 3, "h3", 15),
  ];
  const metrics = {
    cssLayoutViewport: { clientWidth: 400, clientHeight: 300 },
    cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 400, clientHeight: 300 },
    cssContentSize: { width: 400, height: 300 },
  };
  assert.deepEqual(domObservations(model, metrics, styles).consistency, []);
  model[2].parentIndex = 3;
  assert.ok(
    domObservations(model, metrics, styles).consistency.some((x) => x.code === "visual-variance")
  );
  model[2].attributes.class = "section-title";
  model[4].attributes.class = "page-title";
  assert.deepEqual(domObservations(model, metrics, styles).consistency, []);
});

test("textless checkbox typography ignores inheritance while rendered text and glyph geometry remain checked", () => {
  const styles = ["display", "visibility", "opacity", "font-size", "font-weight"];
  const node = (index, parentIndex, nodeName, bounds, font, attributes = {}) => ({
    index,
    parentIndex,
    backendNodeId: index + 1,
    nodeName,
    attributes,
    layout: { bounds, styles: ["block", "visible", "1", `${font}px`, "400"] },
  });
  const model = [
    node(0, -1, "main", [0, 0, 400, 300], 16),
    node(1, 0, "button", [10, 10, 16, 16], 13, {
      role: "checkbox",
      "aria-checked": "false",
      class: "checkbox",
    }),
    node(2, 0, "button", [40, 10, 16, 16], 15, {
      role: "checkbox",
      "aria-checked": "false",
      class: "checkbox",
    }),
  ];
  const metrics = {
    cssLayoutViewport: { clientWidth: 400, clientHeight: 300 },
    cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 400, clientHeight: 300 },
    cssContentSize: { width: 400, height: 300 },
  };
  const inspect = () => domObservations(model, metrics, styles).consistency;
  assert.deepEqual(inspect(), [], "empty fixed-size checkboxes do not render their inherited font");
  model.push(node(3, 1, "svg", [10, 10, 16, 16], 13), node(4, 2, "svg", [40, 10, 16, 16], 15));
  assert.deepEqual(inspect(), [], "equal fixed SVG glyphs do not render inherited font");
  model[4].layout.bounds[2] = 18;
  assert.ok(
    inspect().some((x) => /geometry/.test(x.detail)),
    "different glyph width remains observable"
  );
  model[4].layout.bounds[2] = 16;
  model[2].layout.bounds[2] = 18;
  assert.ok(
    inspect().some((x) => /geometry/.test(x.detail)),
    "different root width remains observable"
  );
  model[2].layout.bounds[2] = 16;
  model.push(node(5, 1, "#text", [10, 10, 8, 13], 13), node(6, 2, "#text", [40, 10, 8, 15], 15));
  assert.ok(
    inspect().some((x) => /font-size/.test(x.detail)),
    "checkbox text retains typography comparison"
  );
  model[1].attributes.role = "button";
  model[2].attributes.role = "button";
  assert.ok(
    inspect().some((x) => /font-size/.test(x.detail)),
    "ordinary text buttons retain typography comparison"
  );
});

for (const missingLayout of [false, true]) {
  test(`checkbox descendants remain observable through nonpainting wrappers: ${missingLayout}`, () => {
    const styles = ["display", "visibility", "opacity", "font-size", "font-weight"];
    const node = (index, parentIndex, nodeName, bounds, font, attributes = {}) => ({
      index,
      parentIndex,
      backendNodeId: index + 1,
      nodeName,
      attributes,
      layout: { bounds, styles: ["block", "visible", "1", `${font}px`, "400"] },
    });
    const model = [
      node(0, -1, "main", [0, 0, 400, 300], 16),
      node(1, 0, "button", [10, 10, 30, 30], 13, { role: "checkbox", class: "checkbox" }),
      node(2, 0, "button", [60, 10, 30, 30], 18, { role: "checkbox", class: "checkbox" }),
      node(3, 1, "span", [0, 0, 0, 0], 13),
      node(4, 2, "span", [0, 0, 0, 0], 18),
      node(5, 3, "#text", [10, 10, 15, 13], 13),
      node(6, 4, "#text", [60, 10, 20, 18], 18),
    ];
    for (const wrapper of [model[3], model[4]]) {
      if (missingLayout) wrapper.layout = null;
      else wrapper.layout.styles[0] = "contents";
    }
    const metrics = {
      cssLayoutViewport: { clientWidth: 400, clientHeight: 300 },
      cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 400, clientHeight: 300 },
      cssContentSize: { width: 400, height: 300 },
    };
    const inspect = () => domObservations(model, metrics, styles).consistency;
    assert.ok(
      inspect().some((x) => /font-size/.test(x.detail)),
      "rendered nested text must retain typography checks"
    );
    model[5].nodeName = model[6].nodeName = "svg";
    assert.ok(
      inspect().some((x) => /geometry/.test(x.detail)),
      "rendered nested glyph geometry must remain checked"
    );
    model[5].layout.bounds = [10, 10, 16, 16];
    model[6].layout.bounds = [60, 10, 16, 16];
    assert.deepEqual(
      inspect(),
      [],
      "matching nested glyphs safely ignore unused inherited typography"
    );
  });
}

function switchViewportAuditFixture() {
  const styles = [
    "display",
    "visibility",
    "opacity",
    "font-size",
    "font-weight",
    "height",
    "clip-path",
    "overflow",
  ];
  const model = [
    {
      index: 0,
      parentIndex: -1,
      backendNodeId: 1,
      nodeName: "main",
      attributes: {},
      layout: {
        bounds: [0, 0, 375, 1100],
        styles: ["block", "visible", "1", "16px", "400", "auto"],
      },
    },
  ];
  for (const [offset, y] of [224, 753, 805].entries()) {
    const index = model.length;
    model.push(
      {
        index,
        parentIndex: 0,
        backendNodeId: index + 1,
        nodeName: "button",
        attributes: {
          role: "switch",
          class: "switch",
          "aria-checked": "true",
          id: `switch-${offset}`,
        },
        layout: {
          bounds: [315, y, 44, 44],
          styles: ["block", "visible", "1", "13px", "400", "44px"],
        },
      },
      {
        index: index + 1,
        parentIndex: index,
        backendNodeId: index + 2,
        nodeName: "span",
        attributes: {},
        layout: {
          bounds: [319, y + 12, 36, 20],
          styles: ["block", "visible", "1", "13px", "400", "20px"],
        },
      },
      {
        index: index + 2,
        parentIndex: index + 1,
        backendNodeId: index + 3,
        nodeName: "span",
        attributes: {},
        layout: {
          bounds: [337, y + 14, 16, 16],
          styles: ["block", "visible", "1", "13px", "400", "16px"],
        },
      }
    );
  }
  const metrics = {
    cssLayoutViewport: { clientWidth: 375, clientHeight: 812 },
    cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 375, clientHeight: 812 },
    cssContentSize: { width: 375, height: 1100 },
  };
  const inspect = () => domObservations(model, metrics, styles).consistency;
  return { model, metrics, inspect };
}

test("viewport-clipped switches do not invent glyph variance from offscreen descendants", () => {
  const { model, metrics, inspect } = switchViewportAuditFixture();
  assert.deepEqual(
    inspect(),
    [],
    "the seven visible root pixels do not establish a different glyph"
  );
  model[7].layout.styles[5] = "45px";
  assert.ok(
    inspect().some((row) => /height: 45px/.test(row.detail)),
    "clipped controls retain measured style comparison"
  );
  model[7].layout.styles[5] = "44px";
  metrics.cssVisualViewport.pageY = 100;
  assert.deepEqual(
    inspect(),
    [],
    "the same complete glyph remains consistent when scrolled into view"
  );
  model[9].layout.bounds[2] = 18;
  assert.ok(
    inspect().some((row) => /glyph geometry/.test(row.detail)),
    "visible differing thumb dimensions still fail"
  );
});

test("visible switch glyphs retain variance checks when only touch padding is clipped", () => {
  const { model, inspect } = switchViewportAuditFixture();
  for (const node of model.slice(7, 10)) node.layout.bounds[1] -= 25;
  model[9].layout.bounds[2] = 18;
  assert.ok(
    inspect().some((row) => /glyph geometry/.test(row.detail) && row.locator === "button#switch-2")
  );
});

test("clipped switch roots retain measured width comparisons", () => {
  const { model, inspect } = switchViewportAuditFixture();
  model[7].layout.bounds[2] = 50;
  assert.ok(
    inspect().some((row) => /geometry/.test(row.detail) && row.locator === "button#switch-2")
  );
});

function switchScrollportAuditFixture() {
  const fixture = switchViewportAuditFixture();
  fixture.model[0].layout.bounds = [0, 64, 375, 748];
  fixture.model[0].layout.clientRect = [0, 0, 375, 748];
  fixture.model[0].layout.scrollRect = [0, 709, 375, 1457];
  fixture.model[0].layout.styles[7] = "auto";
  for (const node of fixture.model.slice(7, 10)) node.layout.bounds[1] -= 781;
  return fixture;
}

test("measured scrollport cropping does not invent switch glyph variance", () => {
  const { inspect } = switchScrollportAuditFixture();
  assert.deepEqual(inspect(), [], "only four padding pixels intersect the scrolled MAIN");
});

test("measured scrollport retains root dimensions and fully observed glyph differences", () => {
  const { model, inspect } = switchScrollportAuditFixture();
  model[7].layout.bounds[2] = 50;
  assert.ok(inspect().some((row) => /root geometry/.test(row.detail)));
  model[7].layout.bounds[2] = 44;
  // Move the glyph below the scrollport top, leaving only touch padding clipped.
  for (const node of model.slice(7, 10)) node.layout.bounds[1] += 30;
  model[9].layout.bounds[2] = 18;
  assert.ok(inspect().some((row) => /glyph geometry/.test(row.detail)));
});

test("measured horizontal scrollport cropping excludes only incomplete glyphs", () => {
  const { model, inspect } = switchScrollportAuditFixture();
  model[0].layout.bounds = [64, 0, 311, 812];
  model[0].layout.clientRect = [0, 0, 311, 812];
  model[0].layout.scrollRect = [709, 0, 1457, 812];
  for (const node of model.slice(7, 10)) {
    node.layout.bounds[0] -= 291;
    node.layout.bounds[1] += 376;
  }
  assert.deepEqual(inspect(), []);
});

test("local CSS clipping within a measured scrollport remains a glyph difference", () => {
  const { model, inspect } = switchScrollportAuditFixture();
  model[4].layout.styles[6] = "inset(0px 0px 40px 0px)";
  assert.ok(inspect().some((row) => /glyph geometry/.test(row.detail)));
});

for (const evidence of [
  "hidden",
  "clip",
  "missing",
  "non-scrolling",
  "invalid",
  "scaled",
  "bordered",
]) {
  test(`scrollport exemption requires native scrolling evidence: ${evidence}`, () => {
    const { model, inspect } = switchScrollportAuditFixture();
    if (["hidden", "clip"].includes(evidence)) model[0].layout.styles[7] = evidence;
    if (evidence === "missing") delete model[0].layout.scrollRect;
    if (evidence === "non-scrolling") model[0].layout.scrollRect = [0, 0, 375, 748];
    if (evidence === "invalid") model[0].layout.clientRect = [0, 0, 375, NaN];
    if (evidence === "scaled") model[0].layout.clientRect = [0, 0, 187.5, 374];
    if (evidence === "bordered") model[0].layout.clientRect = [1, 1, 373, 746];
    assert.ok(inspect().some((row) => /glyph geometry/.test(row.detail)));
  });
}

for (const clip of ["self", "ancestor"]) {
  test(`in-viewport ${clip} clipping retains switch glyph differences`, () => {
    const { model, inspect } = switchViewportAuditFixture();
    for (const node of model.slice(7, 10)) node.layout.bounds[1] -= 405;
    if (clip === "self") model[7].layout.styles[6] = "inset(0px 0px 40px 0px)";
    else {
      model[7].parentIndex = 10;
      model.push({
        index: 10,
        parentIndex: 0,
        backendNodeId: 11,
        nodeName: "div",
        attributes: {},
        layout: {
          bounds: [300, 395, 60, 15],
          styles: ["block", "visible", "1", "13px", "400", "auto", "none", "hidden"],
        },
      });
    }
    assert.ok(
      inspect().some(
        (row) => /glyph geometry/.test(row.detail) && row.locator === "button#switch-2"
      )
    );
  });
}

for (const hiding of ["display", "opacity", "ancestor-opacity"]) {
  test(`hidden offscreen descendants do not exempt visible glyphs: ${hiding}`, () => {
    const { model, inspect } = switchViewportAuditFixture();
    model[3].layout.bounds[2] = 18;
    if (hiding === "ancestor-opacity") model[0].layout.styles[2] = "0.02";
    model.push(
      {
        index: 10,
        parentIndex: 1,
        backendNodeId: 11,
        nodeName: "span",
        attributes: {},
        layout: {
          bounds: [0, 0, 0, 0],
          styles: [
            hiding === "display" ? "none" : "contents",
            "visible",
            hiding === "ancestor-opacity" ? "0.4" : "0",
            "13px",
            "400",
            "auto",
          ],
        },
      },
      {
        index: 11,
        parentIndex: 10,
        backendNodeId: 12,
        nodeName: "span",
        attributes: {},
        layout: {
          bounds: [319, 900, 16, 16],
          styles: ["block", "visible", "1", "13px", "400", "16px"],
        },
      }
    );
    assert.ok(
      inspect().some(
        (row) => /glyph geometry/.test(row.detail) && row.locator === "button#switch-0"
      )
    );
  });
}

test("browser identity ignores inode metadata-only changes but not content changes", () => {
  // macOS updates the ctime of a signed app binary on launch; its bytes, mtime and path stay fixed.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pm-browser-identity-"));
  const executable = path.join(dir, "chromium");
  fs.writeFileSync(executable, "#!/bin/sh\necho Chromium 140.0.0.0\n");
  fs.chmodSync(executable, 0o755);
  const before = browserIdentity(executable);
  const ctimeBefore = fs.statSync(executable, { bigint: true }).ctimeNs;
  fs.chmodSync(executable, 0o700);
  fs.chmodSync(executable, 0o755);
  assert.notEqual(fs.statSync(executable, { bigint: true }).ctimeNs, ctimeBefore);
  assert.deepEqual(browserIdentity(executable), before);
  fs.writeFileSync(executable, "#!/bin/sh\necho Chromium 141.0.0.0\n");
  assert.notDeepEqual(browserIdentity(executable), before);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("trusted web capture accepts mixed routes whose mobile rows declare native controls", () => {
  const mixed = route();
  mixed.subjects.push({
    id: "scan-sheet",
    title: "Scan sheet",
    surface: "Scan sheet",
    platform: "mobile",
  });
  mixed.coverage.push(
    {
      id: "scan-primary-device",
      subject_id: "scan-sheet",
      state: "primary",
      viewport: "device",
      required: true,
      reason: "Changed native scan sheet",
      native_controls: [{ by: "id", value: "scan-another" }],
    },
    {
      id: "scan-empty-device",
      subject_id: "scan-sheet",
      state: "empty",
      viewport: "device",
      required: true,
      reason: "Changed native empty copy",
      native_controls: [],
      native_scope: {
        kind: "noninteractive-change",
        reason: "Only the static empty-state copy changed on this native screen.",
      },
    }
  );
  assert.equal(validateRoute(mixed), mixed);
  const web = route();
  web.coverage[0].native_controls = [{ by: "id", value: "category" }];
  assert.throws(() => validateRoute(web), /requires a mobile subject/);
  mixed.coverage[2].native_controls = [{ by: "id", value: "category" }];
  assert.throws(() => validateRoute(mixed), /empty controls/);
});

test("validateRoute applies the coverage reason rule the checker shares", () => {
  const atLimit = route();
  atLimit.coverage[0].reason = "x".repeat(MAX_COVERAGE_REASON_LENGTH);
  assert.equal(validateRoute(atLimit), atLimit);
  for (const reason of [
    "x".repeat(MAX_COVERAGE_REASON_LENGTH + 1),
    "Body scrolled to its end\n- injected | coverage primary",
    "Tabbed\tstate",
    "Body scrolled\u2028- injected | coverage primary",
    "Body scrolled\u2029end",
    "Body scrolled\u0085end",
    "Body scrolled\u009bend",
    "   ",
    42,
  ]) {
    const invalid = route();
    invalid.coverage[0].reason = reason;
    assert.throws(() => validateRoute(invalid), /route\.coverage\[0\]\.reason/);
  }
});

test("typography active-modal scope excludes background but retains foreground defects", () => {
  const styles = ["display", "visibility", "opacity", "font-size", "font-weight"];
  const node = (index, parentIndex, nodeName, size, attributes = {}) => ({
    index,
    parentIndex,
    backendNodeId: index + 1,
    nodeName,
    attributes,
    layout: {
      bounds: [0, index * 20, 100, 20],
      styles: ["block", "visible", "1", `${size}px`, "400"],
    },
  });
  const model = [
    node(0, -1, "html", 16),
    node(1, 0, "main", 16, { "aria-hidden": "true" }),
    node(2, 1, "h3", 13),
    node(3, 1, "p", 36),
    node(4, 0, "dialog", 16),
    node(5, 4, "h2", 24),
    node(6, 4, "p", 16),
  ];
  const metrics = {
    cssLayoutViewport: { clientWidth: 400, clientHeight: 300 },
    cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 400, clientHeight: 300 },
    cssContentSize: { width: 400, height: 300 },
  };
  const inspect = (modal) =>
    domObservations(model, metrics, styles, null, metrics.cssLayoutViewport, modal).hierarchy;
  assert.ok(inspect(null).some((item) => item.code === "body-exceeds-heading"));
  assert.deepEqual(inspect(5), []);
  model[6].layout.styles[3] = "32px";
  assert.ok(inspect(5).some((item) => item.code === "body-exceeds-heading"));
  assert.ok(inspect(999).some((item) => item.code === "body-exceeds-heading"));
});

test("active modal scopes typography consistency while retaining foreground and background geometry defects", () => {
  const styles = ["display", "visibility", "opacity", "font-size", "font-weight", "height"];
  const node = (index, parentIndex, nodeName, size, height = 20) => ({
    index,
    parentIndex,
    backendNodeId: index + 1,
    nodeName,
    attributes: {},
    layout: {
      bounds: [0, index * 20, 100, 20],
      styles: ["block", "visible", "1", `${size}px`, "400", `${height}px`],
    },
  });
  const model = [
    node(0, -1, "html", 16),
    node(1, 0, "main", 16),
    node(2, 1, "h3", 13),
    node(3, 1, "h3", 36),
    node(4, 0, "dialog", 16),
    node(5, 4, "h2", 24),
    node(6, 4, "h2", 24),
    node(7, 1, "button", 12, 20),
    node(8, 1, "button", 18, 30),
  ];
  const metrics = {
    cssLayoutViewport: { clientWidth: 400, clientHeight: 300 },
    cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 400, clientHeight: 300 },
    cssContentSize: { width: 400, height: 300 },
  };
  const inspect = (modal) =>
    domObservations(model, metrics, styles, null, metrics.cssLayoutViewport, modal).consistency;
  const typography = (rows) => rows.filter((row) => row.detail.includes("font-size"));
  assert.ok(typography(inspect(null)).length > 0);
  assert.deepEqual(typography(inspect(5)), []);
  assert.ok(inspect(5).some((row) => row.detail.includes("button height")));
  model[6].layout.styles[3] = "32px";
  assert.ok(typography(inspect(5)).some((row) => row.detail.startsWith("h2")));
  assert.ok(typography(inspect(999)).some((row) => row.detail.startsWith("h3")));
});

test(
  "native focus styling is distinct while unfocused visual defects remain visible",
  { skip: browserSkip },
  () => {
    for (const divergent of [false, true]) {
      const fixture = createBrowserFixture();
      let html = decodeURIComponent(fixture.url.split(",").slice(1).join(","));
      html = html.replace(
        "</style>",
        ".action{border:2px solid gray}.action:focus{border-color:green}</style>"
      );
      html = html.replace(
        "<button>Save changes</button>",
        `<button class="action">Save changes</button><button class="action"${divergent ? ' style="border-color:red"' : ""}>Invite member</button><button class="action" id="focused">Focused control</button>`
      );
      fixture.url = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
      fixture.stateAssertion.before_capture = [{ kind: "tab", count: 4, reverse: false }];
      fixture.stateAssertion.all.push(
        { locator: { by: "id", value: "focused" }, expect: { kind: "visible" } },
        { locator: { by: "id", value: "focused" }, expect: { kind: "focused" } }
      );
      try {
        const result = runBrowserCapture(fixture);
        const issues = result.dom_observations.consistency;
        assert.equal(issues.length, divergent ? 1 : 0, JSON.stringify(issues));
        if (divergent) assert.match(issues[0].detail, /border-top-color/);
      } finally {
        fs.rmSync(fixture.root, { recursive: true, force: true });
      }
    }
  }
);

for (const occluded of [false, true]) {
  test(
    `browser native input guard ${occluded ? "rejects an actual cover" : "accepts a visible text field"}`,
    { skip: browserSkip },
    () => {
      const fixture = createBrowserFixture({
        focusabilityControls: occluded ? "native-input-occluded" : "native-input",
      });
      fixture.stateAssertion.all.push({
        locator: { by: "role-name", value: "textbox:Unit" },
        expect: { kind: "visible" },
      });
      try {
        if (occluded) assert.throws(() => runBrowserCapture(fixture), /fully occluded/);
        else assert.equal(runBrowserCapture(fixture).assertion_passed, true);
      } finally {
        fs.rmSync(fixture.root, { recursive: true, force: true });
      }
    }
  );
}

for (const cover of ["none", "sibling", "nested"]) {
  test(`browser native StaticText guard: ${cover}`, { skip: browserSkip }, () => {
    const fixture = createBrowserFixture();
    let html = decodeURIComponent(fixture.url.split(",").slice(1).join(","));
    const overlay =
      '<span style="position:absolute;inset:0;background:black;z-index:2">Actual cover</span>';
    const text = `<p style="position:relative">No unassigned assets${cover === "nested" ? overlay : ""}</p>`;
    html = html.replace(
      "<p>Stable product evidence.</p>",
      cover === "sibling" ? `<div style="position:relative">${text}${overlay}</div>` : text
    );
    fixture.url = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
    fixture.stateAssertion.all.push({
      locator: { by: "role-name", value: "statictext:No unassigned assets" },
      expect: { kind: "visible" },
    });
    try {
      if (cover === "none") assert.equal(runBrowserCapture(fixture).assertion_passed, true);
      else assert.throws(() => runBrowserCapture(fixture), /fully occluded/);
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  });
}

for (const variant of [
  "single",
  "multiple",
  "broken",
  "static-single",
  "already-active-single",
  "inert-single",
  "static-multiple",
  "missing-controls",
  "ambiguous-controls",
  "disabled",
  "untabbable",
]) {
  test(`browser controlled combobox keyboard evidence: ${variant}`, { skip: browserSkip }, () => {
    const fixture = createBrowserFixture({
      focusabilityControls: `controlled-combobox-${variant}`,
    });
    try {
      const result = runBrowserCapture(fixture);
      const options = result.accessibility_observations.controls.filter(
        (item) => item.role === "option"
      );
      assert.equal(
        options.length,
        ["single", "static-single", "already-active-single", "inert-single"].includes(variant)
          ? 1
          : 3
      );
      const working = ["single", "multiple", "static-single", "already-active-single"].includes(
        variant
      );
      for (const option of options) {
        assert.equal(option.tab_index, -1);
        assert.equal(option.focus_context, working ? "composite" : "document");
      }
      const audit = normalizeRawAudit(
        {
          schema_version: 1,
          kind: "accessibility-tree",
          subject_id: "account-detail",
          commit: "a".repeat(40),
          capture_ids: ["capture-account-primary-desktop-r1"],
          observations: result.accessibility_observations,
        },
        { path: ".pm/test/raw-a11y.json", sha256: "b".repeat(64) }
      );
      assert.equal(audit.checks.focus_order, working);
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  });
}

for (const variant of ["single", "multiple", "predecessor", "broken", "unlinked", "unreachable"]) {
  test(`browser transient popup keyboard evidence: ${variant}`, { skip: browserSkip }, () => {
    const fixture = createBrowserFixture({ focusabilityControls: `transient-popup-${variant}` });
    try {
      const result = runBrowserCapture(fixture);
      const options = result.accessibility_observations.controls.filter(
        (item) => item.role === "option"
      );
      assert.equal(options.length, ["single", "unlinked"].includes(variant) ? 1 : 3);
      const working = ["single", "multiple", "predecessor"].includes(variant);
      for (const option of options)
        assert.equal(option.focus_context, working ? "composite" : "document");
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  });
}

for (const variant of ["working", "broken", "changed"]) {
  test(`browser remounting combobox evidence: ${variant}`, { skip: browserSkip }, () => {
    const fixture = createBrowserFixture({
      focusabilityControls: `remounting-combobox-${variant}`,
    });
    try {
      const result = runBrowserCapture(fixture);
      const options = result.accessibility_observations.controls.filter(
        (item) => item.role === "option"
      );
      assert.equal(options.length, 3);
      for (const option of options)
        assert.equal(option.focus_context, variant === "working" ? "composite" : "document");
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  });
}

for (const variant of ["working", "broken", "changed"]) {
  test(`browser twice remounted combobox evidence: ${variant}`, { skip: browserSkip }, () => {
    const fixture = createBrowserFixture({ focusabilityControls: `replaced-combobox-${variant}` });
    try {
      const result = runBrowserCapture(fixture);
      const options = result.accessibility_observations.controls.filter(
        (item) => item.role === "option"
      );
      assert.equal(options.length, 3);
      for (const option of options)
        assert.equal(option.focus_context, variant === "working" ? "composite" : "document");
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  });
}

for (const variant of [
  "controlled",
  "nested",
  "foreground-defect",
  "parallel-foreground-defect",
  "button-owner",
  "menuitem-owner",
  "modal-popup",
  "unowned",
  "ambiguous",
  "collapsed",
  "wrong-type",
  "outside-owner",
  "cycle",
  "cycle-in-modal",
]) {
  test(`browser native modal popup ownership: ${variant}`, { skip: browserSkip }, () => {
    const fixture = createBrowserFixture();
    let html = decodeURIComponent(fixture.url.split(",").slice(1).join(","));
    const controller = (id, target, label = "Assets") =>
      `<button id="${id}" aria-label="${label}" role="${variant === "button-owner" ? "button" : variant === "menuitem-owner" ? "menuitem" : "combobox"}" aria-haspopup="${variant === "wrong-type" ? "listbox" : "dialog"}" aria-expanded="${variant === "collapsed" ? "false" : "true"}"${target ? ` aria-controls="${target}"` : ""}>${label}</button>`;
    const target =
      variant === "nested"
        ? "middle-popup"
        : variant === "unowned" || variant === "cycle" || variant === "cycle-in-modal"
          ? null
          : "assets-popup";
    const owner = controller("assets-owner", target);
    html = html.replace(
      '<main id="account"',
      '<main aria-hidden="true"><p>Background</p></main><div role="dialog" aria-modal="true" aria-label="Assign assets" style="max-width:900px;margin:30px auto;padding:24px;background:white;border-radius:16px" id="account"'
    );
    html = html.replace(
      "<button>Save changes</button>",
      `<button>Save changes</button>${variant === "outside-owner" ? "" : owner}${variant === "ambiguous" ? controller("other-owner", "assets-popup", "Other assets") : ""}${variant === "parallel-foreground-defect" ? controller("parallel-owner", "parallel-popup", "Other assets") : ""}`
    );
    const ending = html.lastIndexOf("</main>");
    const middle =
      variant === "nested" || variant === "cycle" || variant === "cycle-in-modal"
        ? `<div role="dialog" aria-label="Picker details" id="middle-popup">${controller("middle-owner", "assets-popup", "Choose assets")}</div>`
        : "";
    const popup = `<div role="dialog" aria-label="Assets" id="assets-popup"${variant === "modal-popup" ? ' aria-modal="true"' : ""} style="position:fixed;left:650px;top:400px;width:300px;padding:12px;background:white;z-index:3"><label>Search unassigned assets<input id="popup-search"></label><p>No unassigned assets</p>${variant === "foreground-defect" ? '<h3 id="popup-warning" style="font-size:13px">Warning</h3><p style="font-size:36px">64.4%</p>' : ""}${variant === "cycle" || variant === "cycle-in-modal" ? controller("cycle-owner", "middle-popup", "Picker details") : ""}</div>`;
    html =
      html.slice(0, ending) +
      `${variant === "cycle-in-modal" ? middle : ""}</div>${variant === "outside-owner" ? owner : ""}${variant === "cycle-in-modal" ? "" : middle}${popup}${variant === "parallel-foreground-defect" ? '<div id="parallel-popup" role="dialog" aria-label="Other assets" style="position:fixed;left:650px;top:100px;width:300px;background:white"><h3 style="font-size:13px">Warning</h3><p style="font-size:36px">64.4%</p></div>' : ""}<script>document.getElementById("popup-search").focus()</script>` +
      html.slice(ending + 7);
    html = html.replace("<header><h1>", "<div><h1>").replace("</h1></header>", "</h1></div>");
    fixture.url = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
    if (variant === "modal-popup")
      fixture.stateAssertion.all = [
        {
          locator: { by: "role-name", value: "textbox:Search unassigned assets" },
          expect: { kind: "visible" },
        },
      ];
    try {
      const result = runBrowserCapture(fixture);
      const observed = result.accessibility_observations;
      const modal = observed.dialogs.find((item) => item.name === "Assign assets");
      if (variant === "modal-popup") {
        const foreground = observed.dialogs.find((item) => item.name === "Assets");
        assert.equal(foreground?.modal, true);
        assert.equal(foreground?.contains_focus, true);
        if (modal) assert.equal(modal.modal, true);
      } else assert.equal(modal.modal, true);
      const owned = [
        "controlled",
        "nested",
        "button-owner",
        "menuitem-owner",
        "foreground-defect",
        "parallel-foreground-defect",
      ].includes(variant);
      if (modal || variant !== "modal-popup")
        assert.equal(modal.contains_focus, owned, JSON.stringify(observed.dialogs));
      if (variant === "foreground-defect" || variant === "parallel-foreground-defect")
        assert(
          result.dom_observations.hierarchy.some(
            (item) => item.code === "body-exceeds-heading" && item.locator === "h3"
          ),
          JSON.stringify(result.dom_observations.hierarchy)
        );
      const audit = normalizeRawAudit(
        {
          schema_version: 1,
          kind: "accessibility-tree",
          subject_id: "account-detail",
          commit: "a".repeat(40),
          capture_ids: ["modal-popup"],
          observations: observed,
        },
        { path: "raw.json", sha256: "a".repeat(64) }
      );
      assert.equal(
        audit.checks.landmarks,
        owned || variant === "modal-popup",
        JSON.stringify(audit)
      );
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  });
}

for (const variant of ["unowned-wrapper-cycle", "modal-ancestor-cycle", "nested-modal-boundary"]) {
  test(`browser native popup ownership boundary: ${variant}`, { skip: browserSkip }, () => {
    const fixture = createBrowserFixture();
    let html = decodeURIComponent(fixture.url.split(",").slice(1).join(","));
    const controller = (id, target) =>
      `<button id="${id}" aria-label="Choose assets" role="combobox" aria-haspopup="dialog" aria-expanded="true" aria-controls="${target}">Choose assets</button>`;
    html = html.replace(
      '<main id="account"',
      '<main aria-hidden="true"><p>Background</p></main><div role="dialog" aria-modal="true" aria-label="Assign assets" id="account"'
    );
    html = html.replace("<header><h1>", "<div><h1>").replace("</h1></header>", "</h1></div>");
    html = html.replace(
      "<button>Save changes</button>",
      `<button>Save changes</button>${variant === "nested-modal-boundary" ? controller("assets-owner", "assets-popup") : variant === "unowned-wrapper-cycle" ? `<div role="dialog" aria-label="Picker details" id="middle-popup">${controller("middle-owner", "assets-popup")}</div>` : ""}`
    );
    const popupContents =
      variant === "unowned-wrapper-cycle"
        ? `<input aria-label="Search assets" id="popup-search"><div role="dialog" aria-label="Unowned wrapper">${controller("cycle-owner", "middle-popup")}</div>`
        : variant === "modal-ancestor-cycle"
          ? `<input aria-label="Search assets" id="popup-search"><div role="dialog" aria-modal="true" aria-label="Separate modal">${controller("cycle-owner", "assets-popup")}</div>`
          : `<h3 style="font-size:13px">Outside warning</h3><p style="font-size:36px">64.4%</p><div role="dialog" aria-modal="true" aria-label="Separate modal"><h2>Confirm assets</h2><input aria-label="Confirmation" id="popup-search"></div>`;
    const ending = html.lastIndexOf("</main>");
    html =
      html.slice(0, ending) +
      `</div><div role="dialog" aria-label="Assets" id="assets-popup" style="position:fixed;left:650px;top:300px;width:300px;padding:12px;background:white;z-index:3">${popupContents}</div><script>document.getElementById("popup-search").focus()</script>` +
      html.slice(ending + 7);
    fixture.url = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
    if (variant === "nested-modal-boundary")
      fixture.stateAssertion.all = [
        {
          locator: { by: "role-name", value: "textbox:Confirmation" },
          expect: { kind: "visible" },
        },
      ];
    try {
      const result = runBrowserCapture(fixture);
      const observed = result.accessibility_observations;
      const active = observed.dialogs
        .filter((item) => item.modal && item.contains_focus)
        .map((item) => item.name);
      assert.deepEqual(
        active,
        variant === "nested-modal-boundary" ? ["Separate modal"] : [],
        JSON.stringify(observed.dialogs)
      );
      const audit = normalizeRawAudit(
        {
          schema_version: 1,
          kind: "accessibility-tree",
          subject_id: "account-detail",
          commit: "a".repeat(40),
          capture_ids: ["popup-boundary"],
          observations: observed,
        },
        { path: "raw.json", sha256: "a".repeat(64) }
      );
      assert.equal(
        audit.checks.landmarks,
        variant === "nested-modal-boundary",
        JSON.stringify(audit)
      );
      if (variant === "nested-modal-boundary")
        assert.equal(
          result.dom_observations.hierarchy.some(
            (item) => item.code === "body-exceeds-heading" && item.locator === "h3"
          ),
          false,
          JSON.stringify(result.dom_observations.hierarchy)
        );
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  });
}

for (const role of ["status", "alert"]) {
  test(`live-region content locator contract: ${role}`, () => {
    const a = assertion(role === "status" ? "loading" : "error");
    a.all = [
      {
        locator: { by: "role-text", value: `${role}:Loading locations...` },
        expect: { kind: "visible" },
      },
      {
        locator: { by: "role-name", value: "statictext:Loading locations..." },
        expect: { kind: "visible" },
      },
    ];
    assert.equal(validateStateAssertion(a), a);
  });
}
for (const invalid of [
  "wrong-role",
  "missing-text-pair",
  "different-text-pair",
  "nonvisible-text-pair",
  "empty-content",
]) {
  test(`live-region content locator rejects invalid contract: ${invalid}`, () => {
    const a = assertion("loading");
    a.all = [
      {
        locator: {
          by: "role-text",
          value:
            invalid === "wrong-role"
              ? "button:Loading locations..."
              : invalid === "empty-content"
                ? "status:"
                : "status:Loading locations...",
        },
        expect: { kind: "visible" },
      },
    ];
    if (invalid !== "missing-text-pair")
      a.all.push({
        locator: {
          by: "role-name",
          value: `statictext:${invalid === "different-text-pair" ? "Other message" : "Loading locations..."}`,
        },
        expect: { kind: invalid === "nonvisible-text-pair" ? "exists" : "visible" },
      });
    assert.throws(() => validateStateAssertion(a));
  });
}
for (const variant of [
  "status",
  "named-status",
  "alert",
  "wrong-role",
  "hidden",
  "hidden-text",
  "covered-text",
  "unrelated-text",
  "owned-foreign-text",
  "ambiguous",
]) {
  test(`browser native live-region content guard: ${variant}`, { skip: browserSkip }, () => {
    const fixture = createBrowserFixture();
    let html = decodeURIComponent(fixture.url.split(",").slice(1).join(","));
    const role = variant === "alert" ? "alert" : "status";
    const message = "Loading locations...";
    const region = (suffix = "") =>
      `<div role="${variant === "wrong-role" ? "note" : role}"${variant === "named-status" ? ' aria-label="Progress update"' : ""}${variant === "owned-foreign-text" ? ' aria-owns="foreign-loading"' : ""}${variant === "hidden" ? ' style="display:none"' : ' style="position:relative;padding:20px"'} id="loading-region${suffix}">${variant === "unrelated-text" ? "Other progress" : variant === "owned-foreign-text" ? "" : `<span style="position:relative;${variant === "hidden-text" ? "visibility:hidden" : ""}">${message}${variant === "covered-text" ? '<span style="position:absolute;inset:0;background:black;z-index:2">Actual cover</span>' : ""}</span>`}</div>`;
    html = html.replace(
      "<p>Stable product evidence.</p>",
      region() +
        (variant === "ambiguous" ? region("-other") : "") +
        (["unrelated-text", "owned-foreign-text"].includes(variant)
          ? `<p id="foreign-loading">${message}</p>`
          : "")
    );
    fixture.url = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
    const a = assertion(role === "status" ? "loading" : "error");
    html = html.replace('data-pm-state="primary"', `data-pm-state="${a.state}"`);
    fixture.url = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
    a.all = [
      { locator: { by: "role-text", value: `${role}:${message}` }, expect: { kind: "visible" } },
      { locator: { by: "role-name", value: `statictext:${message}` }, expect: { kind: "visible" } },
    ];
    fixture.stateAssertion = a;
    try {
      const working = ["status", "named-status", "alert"].includes(variant);
      if (working) assert.equal(runBrowserCapture(fixture).assertion_passed, true);
      else
        assert.throws(
          () => runBrowserCapture(fixture),
          /expected exactly one match|expected a visible|fully occluded/
        );
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  });
}

for (const variant of ["valid", "cyclic", "missing", "foreign"]) {
  test(`native live-region content ancestry preserves raw names: ${variant}`, () => {
    const model = [
      { index: 0, backendNodeId: 10, parentIndex: -1 },
      { index: 1, backendNodeId: 11, parentIndex: 0 },
      { index: 2, backendNodeId: 12, parentIndex: 1 },
      { index: 3, backendNodeId: 13, parentIndex: 0 },
    ];
    const root = {
      nodeId: "region",
      backendDOMNodeId: 11,
      role: { value: "status" },
      name: { value: "Author supplied name" },
      childIds: ["text"],
    };
    const text = {
      nodeId: "text",
      parentId: "region",
      backendDOMNodeId: variant === "foreign" ? 13 : 12,
      role: { value: "StaticText" },
      name: { value: "Loading locations..." },
      childIds: variant === "cyclic" ? ["region"] : [],
    };
    const nodes = variant === "missing" ? [root] : [root, text];
    const before = JSON.stringify(nodes);
    assert.equal(
      nativeLiveRegionTextMatches(
        root,
        "Loading locations...",
        new Map(nodes.map((n) => [n.nodeId, n])),
        new Map(model.map((n) => [n.backendNodeId, n])),
        model
      ),
      variant === "valid"
    );
    assert.equal(JSON.stringify(nodes), before);
  });
}

for (const round of [1, 2, 50]) {
  test(`immutable route planning binds run and round ${round}`, () => {
    const base = `.pm/dev-sessions/test/design-critique/runs/dc_test_capture/round-${round}`;
    const options = planOptions({
      captureId: `capture-account-primary-desktop-r${round}`,
      assertionPath: `${base}/state-assertions/account-primary-desktop.json`,
      outputDir: `${base}/round-${round}/capture-account-primary-desktop-r${round}`,
    });
    assert.equal(prepareCapturePlan(route(), `${base}/route.json`, options).round, round);
  });
}
function dateGridFixture(variant = "working", todayBorder = false, now = new Date()) {
  const fixture = createBrowserFixture();
  const start = Date.UTC(now.getFullYear(), now.getMonth(), 1);
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const disabled = variant === "disabled" ? [7, 24] : [];
  const cells = Array.from({ length: 35 }, (_, index) => {
    // Duplicate Today itself; replacing a fixed date can remove Today and
    // accidentally turn the negative styling case into uniform valid controls.
    const dateIndex = variant === "duplicate-date" && index === now.getDate() ? index - 1 : index;
    const date = new Date(start + dateIndex * 86400000).toISOString().slice(0, 10);
    return `<td role="${variant === "missing-cell" ? "group" : "gridcell"}" data-day="${date}"${date === today ? ' data-today="true"' : ""} style="padding:0"><button id="date-${index}" class="date-button" tabindex="${variant !== "no-entry" && index === 15 ? 0 : -1}" aria-label="Choose ${date}"${disabled.includes(index) ? " disabled" : ""} style="padding:0;width:28px;height:28px;${todayBorder && date === today ? "border:1px solid gray;" : ""}">${Number(date.slice(-2))}</button></td>`;
  });
  const rows = Array.from(
    { length: 5 },
    (_, index) => `<tr role="row">${cells.slice(index * 7, index * 7 + 7).join("")}</tr>`
  ).join("");
  const script = `<script>{const grid=document.querySelector('#date-grid');const buttons=[...grid.querySelectorAll('button')];let moved=false;grid.addEventListener('keydown',event=>{if(event.key==='Tab'&&(${JSON.stringify(variant === "trap")}||(${JSON.stringify(["trap-after-arrow", "active-descendant-trap"].includes(variant))}&&moved))){event.preventDefault();return;}if(${JSON.stringify(variant === "static")})return;const horizontal=${JSON.stringify(variant === "rtl" ? -1 : 1)};const delta=({ArrowRight:horizontal,ArrowLeft:-horizontal,ArrowDown:7,ArrowUp:-7})[event.key];if(!delta)return;event.preventDefault();let next=buttons.indexOf(document.activeElement)+delta;while(buttons[next]?.disabled)next+=delta;if(next<0||next>=buttons.length){if(${JSON.stringify(variant === "month-boundary")})grid.outerHTML='<p>Next month replaces the visible dates</p>';return;}if(${JSON.stringify(variant === "unreachable")}&&[5,29].includes(next))return;buttons.forEach((button,index)=>button.tabIndex=index===next?0:-1);buttons[next].focus();moved=true;});}</script>`;
  const content = `<h1>Account overview</h1><button>Before calendar</button><table id="date-grid" role="grid" aria-label="Choose a date" dir="${variant === "rtl" ? "rtl" : "ltr"}" style="border-collapse:collapse;margin:16px 0"><tbody role="rowgroup">${rows}</tbody></table><button>Save changes</button>${script}`;
  let html = decodeURIComponent(fixture.url.split(",").slice(1).join(","));
  html = html.replace(/(<main[^>]*>)[\s\S]*?<\/main>/, `$1${content}</main>`);
  if (["active-descendant", "active-descendant-trap"].includes(variant)) {
    html = html.replaceAll('tabindex="0"', 'tabindex="-1"');
    html = html.replace(
      'id="date-grid" role="grid"',
      'id="date-grid" role="grid" tabindex="0" aria-activedescendant="date-15"'
    );
    html = html.replace(
      "buttons.indexOf(document.activeElement)",
      'buttons.findIndex(button=>button.id===grid.getAttribute("aria-activedescendant"))'
    );
    html = html.replace(
      "buttons.forEach((button,index)=>button.tabIndex=index===next?0:-1);buttons[next].focus();",
      'grid.setAttribute("aria-activedescendant",buttons[next].id);'
    );
  }
  if (["body-portal", "complementary-portal"].includes(variant)) {
    const portal = content.replace("<h1>Account overview</h1>", "");
    const outside =
      variant === "complementary-portal"
        ? `<aside aria-label="Date filter">${portal}</aside>`
        : portal;
    html = html.replace(
      /(<main[^>]*>)[\s\S]*?<\/main>/,
      `$1<h1>Account overview</h1></main>${outside}`
    );
  }
  fixture.url = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
  return fixture;
}

for (const day of [1, 17, 18, 31]) {
  test(`duplicate calendar date fixture retains two Today cells: ${day}`, () => {
    const now = new Date(2026, 9, day, 12);
    const fixture = dateGridFixture("duplicate-date", true, now);
    try {
      const html = decodeURIComponent(fixture.url.split(",").slice(1).join(","));
      const expected = `2026-10-${String(day).padStart(2, "0")}`;
      const dates = [...html.matchAll(/data-day="([^"]+)"/g)].map((match) => match[1]);
      assert.equal(dates.length, 35);
      assert.equal(dates.filter((date) => date === expected).length, 2);
      assert.equal(new Set(dates).size, 34);
      assert.equal((html.match(/data-today="true"/g) || []).length, 2);
      assert.equal((html.match(/border:1px solid gray;/g) || []).length, 2);
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  });
}

for (const variant of [
  "working",
  "rtl",
  "disabled",
  "month-boundary",
  "static",
  "no-entry",
  "trap",
  "trap-after-arrow",
  "active-descendant",
  "active-descendant-trap",
  "unreachable",
  "missing-cell",
  "duplicate-date",
  "body-portal",
  "complementary-portal",
]) {
  test(
    `native date grid proves document entry and arrow reach: ${variant}`,
    { skip: browserSkip },
    () => {
      const fixture = dateGridFixture(variant);
      try {
        const result = runBrowserCapture(fixture);
        const audit = normalizeRawAudit(
          {
            schema_version: 1,
            kind: "accessibility-tree",
            subject_id: "account-detail",
            commit: "a".repeat(40),
            capture_ids: ["capture-account-primary-desktop-r1"],
            observations: result.accessibility_observations,
          },
          { path: ".pm/test/date-grid-a11y.json", sha256: "b".repeat(64) }
        );
        assert.equal(
          audit.checks.focus_order,
          [
            "working",
            "rtl",
            "disabled",
            "month-boundary",
            "body-portal",
            "complementary-portal",
            "active-descendant",
          ].includes(variant),
          JSON.stringify(audit.findings)
        );
        assert.equal(
          result.accessibility_observations.controls.filter((node) =>
            node.locator.startsWith("button#date-")
          ).length,
          35
        );
      } finally {
        fs.rmSync(fixture.root, { recursive: true, force: true });
      }
    }
  );
}

function remountingDateGridFixture(variant) {
  const fixture = dateGridFixture(
    variant.startsWith("active-descendant-remount")
      ? "active-descendant"
      : ["body-portal", "complementary-portal"].includes(variant)
        ? variant
        : "working"
  );
  const install = function (mode, document) {
    const ownerFocused = mode.startsWith("active-descendant-remount");
    const initial = document.querySelector("#date-grid");
    initial.dir = [
      "rtl",
      "persistent-grid-rtl",
      "cycle-after-remount",
      "active-descendant-remount-rtl",
    ].includes(mode)
      ? "rtl"
      : "ltr";
    initial.dataset.month = initial.querySelector("[data-day]").dataset.day.slice(0, 7);
    const frozenLastDate = [...initial.querySelectorAll("[data-day]")].at(-1).dataset.day;
    document.addEventListener("keydown", (event) => {
      const eventGrid = event.target.closest?.("#date-grid");
      const button =
        ownerFocused && eventGrid
          ? [...eventGrid.querySelectorAll("button")].find(
              (day) => day.id === eventGrid.getAttribute("aria-activedescendant")
            )
          : event.target.closest?.("#date-grid button");
      if (!button) return;
      let grid = button.closest("[role=grid]");
      if (event.key === "Tab" && mode === "cycle-after-remount" && grid.dataset.remounted) {
        event.preventDefault();
        const outsideDate = new Date(Date.parse(frozenLastDate + "T00:00:00.000Z") + 86400000)
          .toISOString()
          .slice(0, 10);
        const date =
          button.closest("[data-day]").dataset.day === frozenLastDate
            ? outsideDate
            : frozenLastDate;
        grid.querySelector(`[data-day="${date}"] button`)?.focus();
        return;
      }
      if (
        event.key === "Tab" &&
        ["trap-after-remount", "active-descendant-remount-trap"].includes(mode) &&
        grid.dataset.remounted
      ) {
        event.preventDefault();
        return;
      }
      const horizontal = grid.dir === "rtl" ? -1 : 1;
      const delta = { ArrowRight: horizontal, ArrowLeft: -horizontal, ArrowDown: 7, ArrowUp: -7 }[
        event.key
      ];
      if (!delta) return;
      event.preventDefault();
      const current = Date.parse(button.closest("[data-day]").dataset.day + "T00:00:00.000Z");
      const target = new Date(current + delta * 86400000).toISOString().slice(0, 10);
      if (target.slice(0, 7) !== grid.dataset.month) {
        const next = grid.cloneNode(false);
        next.dataset.month = target.slice(0, 7);
        next.dataset.remounted = "true";
        next.setAttribute("aria-label", "Choose a date " + target.slice(0, 7));
        const first = Date.parse(target.slice(0, 7) + "-01T00:00:00.000Z");
        const body = document.createElement("tbody");
        body.setAttribute("role", "rowgroup");
        for (let row = 0; row < 5; row++) {
          const tr = document.createElement("tr");
          tr.setAttribute("role", "row");
          for (let column = 0; column < 7; column++) {
            const index = row * 7 + column;
            const date = new Date(first + index * 86400000).toISOString().slice(0, 10);
            const td = document.createElement("td");
            td.setAttribute("role", "gridcell");
            td.dataset.day =
              mode === "duplicate" && index === 1 ? target.slice(0, 7) + "-01" : date;
            td.style.padding = "0";
            const day = document.createElement("button");
            day.id = "date-" + index;
            day.className = "date-button";
            day.tabIndex = -1;
            day.setAttribute("aria-label", (mode === "renamed" ? "Unrelated " : "Choose ") + date);
            day.textContent = String(Number(date.slice(-2)));
            day.style.cssText = "padding:0;width:28px;height:28px";
            td.append(day);
            tr.append(td);
          }
          body.append(tr);
        }
        next.append(body);
        if (mode === "hidden") next.style.opacity = "0";
        if (mode === "covered") {
          const cover = document.createElement("div");
          cover.style.cssText = "position:fixed;inset:0;background:black;z-index:999999";
          document.body.append(cover);
        }
        if (mode === "foreign-scope")
          document.querySelector("main").setAttribute("aria-label", "Another calendar owner");
        if (mode === "foreign-slot") grid.before(document.createElement("div"));
        if (ownerFocused || ["persistent-grid", "persistent-grid-rtl"].includes(mode)) {
          grid.replaceChildren(...next.childNodes);
          grid.dataset.month = next.dataset.month;
          grid.dataset.remounted = next.dataset.remounted;
          grid.setAttribute("aria-label", next.getAttribute("aria-label"));
        } else {
          grid.replaceWith(next);
          grid = next;
        }
      }
      const selected = grid.querySelector(`[data-day="${target}"] button`);
      if (!selected) return;
      if (ownerFocused) {
        grid.querySelectorAll("button").forEach((day) => (day.tabIndex = -1));
        grid.setAttribute(
          "aria-activedescendant",
          mode === "active-descendant-remount-invalid" && grid.dataset.remounted
            ? "missing-date"
            : selected.id
        );
        grid.focus();
        return;
      }
      grid.querySelectorAll("button").forEach((day) => (day.tabIndex = day === selected ? 0 : -1));
      selected.focus();
    });
  };
  let html = decodeURIComponent(fixture.url.split(",").slice(1).join(","));
  html = html.replace('<main id="account"', '<main aria-label="Calendar owner" id="account"');
  html = html.replace(
    /<script>[\s\S]*?<\/script>/,
    `<script>(${install.toString()})(${JSON.stringify(variant)},document)</script>`
  );
  fixture.url = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
  return fixture;
}

for (const variant of [
  "working",
  "rtl",
  "persistent-grid",
  "persistent-grid-rtl",
  "active-descendant-remount",
  "active-descendant-remount-rtl",
  "active-descendant-remount-trap",
  "active-descendant-remount-invalid",
  "body-portal",
  "complementary-portal",
  "renamed",
  "foreign-scope",
  "duplicate",
  "foreign-slot",
  "trap-after-remount",
  "cycle-after-remount",
  "hidden",
  "covered",
]) {
  test(
    `native date grid follows verified month replacements: ${variant}`,
    { skip: browserSkip },
    () => {
      const fixture = remountingDateGridFixture(variant);
      try {
        const result = runBrowserCapture(fixture);
        const audit = normalizeRawAudit(
          {
            schema_version: 1,
            kind: "accessibility-tree",
            subject_id: "account-detail",
            commit: "a".repeat(40),
            capture_ids: ["capture-account-primary-desktop-r1"],
            observations: result.accessibility_observations,
          },
          { path: ".pm/test/date-remount-raw.json", sha256: "b".repeat(64) }
        );
        assert.equal(
          audit.checks.focus_order,
          [
            "working",
            "rtl",
            "persistent-grid",
            "persistent-grid-rtl",
            "active-descendant-remount",
            "active-descendant-remount-rtl",
            "body-portal",
            "complementary-portal",
          ].includes(variant),
          JSON.stringify(audit.findings)
        );
      } finally {
        fs.rmSync(fixture.root, { recursive: true, force: true });
      }
    }
  );
}

for (const variant of [
  "today",
  "no-grid",
  "missing-row",
  "duplicate-date",
  "data-only",
  "wrong-date",
  "ordinary-drift",
]) {
  test(
    `native calendar Today styling requires dated semantic ownership: ${variant}`,
    { skip: browserSkip },
    () => {
      const fixture = dateGridFixture(
        variant === "duplicate-date" ? variant : "working",
        !["data-only", "wrong-date"].includes(variant)
      );
      let html = decodeURIComponent(fixture.url.split(",").slice(1).join(","));
      if (["no-grid", "data-only"].includes(variant))
        html = html.replace('role="grid"', 'role="group"');
      if (variant === "missing-row") html = html.replaceAll('role="row"', 'role="group"');
      if (["data-only", "wrong-date", "ordinary-drift"].includes(variant)) {
        const index = new Date().getDate() === 1 ? 1 : 0;
        html = html.replace(
          new RegExp(`(<button id="date-${index}"[^>]*style=")`),
          "$1border:2px solid red;"
        );
        if (variant === "data-only")
          html = html.replace(`id="date-${index}"`, `id="date-${index}" data-today="true"`);
        if (variant === "wrong-date")
          html = html.replace(
            new RegExp(`(<td[^>]*)(><button id="date-${index}")`),
            '$1 data-today="true"$2'
          );
      }
      fixture.url = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
      try {
        const result = runBrowserCapture(fixture);
        const audit = normalizeRawAudit(
          {
            schema_version: 1,
            kind: "dom-audit",
            subject_id: "account-detail",
            commit: "a".repeat(40),
            capture_ids: ["capture-account-primary-desktop-r1"],
            observations: result.dom_observations,
          },
          { path: ".pm/test/date-grid-dom.json", sha256: "b".repeat(64) }
        );
        assert.equal(audit.checks.consistency, variant === "today", JSON.stringify(audit.findings));
      } finally {
        fs.rmSync(fixture.root, { recursive: true, force: true });
      }
    }
  );
}

for (const position of ["absolute", "fixed", "static", "relative", "sticky", ""]) {
  test(
    `native stacked flow keeps ${position || "implicit static"} controls in their CSS flow`,
    { skip: browserSkip },
    () => {
      const fixture = createBrowserFixture();
      let html = decodeURIComponent(fixture.url.split(",").slice(1).join(","));
      const sheet = `<h1>Account overview</h1><div class="sheet-panel" style="position:relative;width:360px;padding:16px"><button class="sheet-close" style="${position ? `position:${position};` : ""}right:16px;top:16px;width:44px;height:44px;padding:0">Close</button><div style="height:60px">Header</div><div style="height:60px">Body</div><div style="height:60px"><button>Save changes</button></div></div>`;
      html = html.replace(/(<main[^>]*>)[\s\S]*?<\/main>/, `$1${sheet}</main>`);
      fixture.url = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
      try {
        const result = runBrowserCapture(fixture);
        const closeIssues = result.dom_observations.edge_alignment.filter(
          (item) => item.code === "stacked-sibling-edge" && item.locator.includes("sheet-close")
        );
        assert.equal(
          closeIssues.length > 0,
          !["absolute", "fixed"].includes(position),
          JSON.stringify(closeIssues)
        );
      } finally {
        fs.rmSync(fixture.root, { recursive: true, force: true });
      }
    }
  );
}

test(
  "native stacked flow retains actual row drift beside an absolute close control",
  { skip: browserSkip },
  () => {
    const fixture = createBrowserFixture();
    let html = decodeURIComponent(fixture.url.split(",").slice(1).join(","));
    const sheet =
      '<h1>Account overview</h1><div class="sheet-panel" style="position:relative;width:360px;padding:16px"><button class="sheet-close" style="position:absolute;right:16px;top:16px;width:44px;height:44px;padding:0">Close</button><div id="misaligned-row" style="width:280px;height:60px">Header</div><div style="height:60px">Body</div><div style="height:60px"><button>Save changes</button></div></div>';
    html = html.replace(/(<main[^>]*>)[\s\S]*?<\/main>/, `$1${sheet}</main>`);
    fixture.url = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
    try {
      const result = runBrowserCapture(fixture);
      assert.ok(
        result.dom_observations.edge_alignment.some(
          (item) => item.code === "stacked-sibling-edge" && item.locator === "div#misaligned-row"
        )
      );
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }
);

test("immutable route planning rejects run drift, round drift and budget escape", () => {
  const base = ".pm/dev-sessions/test/design-critique/runs/dc_test_capture/round-1";
  const options = planOptions({
    assertionPath: `${base}/state-assertions/account-primary-desktop.json`,
    outputDir: `${base}/round-1/capture-account-primary-desktop-r1`,
  });
  for (const changed of [
    base.replace("dc_test_capture", "dc_other"),
    base.replace("round-1", "round-51"),
    base.replace("round-1", "round-01"),
    base.replace("/runs/", "/foreign/"),
  ])
    assert.throws(() => prepareCapturePlan(route(), `${changed}/route.json`, options));
  assert.throws(() =>
    prepareCapturePlan(route(), `${base}/route.json`, {
      ...options,
      captureId: "capture-account-primary-desktop-r2",
      outputDir: `${base}/round-2/capture-account-primary-desktop-r2`,
    })
  );
  assert.throws(() =>
    prepareCapturePlan(route(), `${base}/route.json`, {
      ...options,
      assertionPath:
        ".pm/dev-sessions/foreign/design-critique/state-assertions/account-primary-desktop.json",
    })
  );
});

test(
  "native sparse empty capture retains full viewport and measured heading/caption pixels",
  { skip: browserSkip },
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-sparse-native-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const html =
      '<!doctype html><html lang="en"><head><title>Checkpoint</title><style>body{margin:0;background:white;color:#222;font:16px system-ui}main{padding:110px 240px}h1{margin:0 0 74px;font-size:28px}p{margin:0;width:420px}</style></head><body><main><h1 id="title" data-pm-state="empty">Checkpoint review</h1><p>No public actions are available for this checkpoint.</p></main></body></html>';
    const url = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
    const stateAssertion = {
      schema_version: 2,
      subject_id: "checkpoint",
      coverage_id: "empty-desktop",
      state: "empty",
      state_marker: {
        locator: { by: "id", value: "title" },
        attribute: "data-pm-state",
        value: "empty",
      },
      all: [
        "heading:Checkpoint review",
        "StaticText:No public actions are available for this checkpoint.",
      ].map((value) => ({
        locator: { by: "role-name", value },
        expect: { kind: "visible" },
      })),
    };
    const outputPath = path.join(root, "capture.png");
    const verificationPath = path.join(root, "verification.png");
    const probe = runCaptureProbe({
      browserPath: installedBrowser,
      url,
      expectedUrl: url,
      viewport: { width: 1440, height: 900 },
      stateAssertion,
      allowedOrigins: [],
      readinessTimeoutMs: 15000,
      settleMs: 250,
      outputPath,
      verificationPath,
    });
    const bytes = fs.readFileSync(outputPath);
    const { inspectPngVisualBytes } = require("../scripts/lib/media-inspect");
    const decoded = inspectPngVisualBytes(bytes);
    assert.equal(
      decoded.pixelSha256,
      inspectPngVisualBytes(fs.readFileSync(verificationPath)).pixelSha256
    );
    assert.equal(decoded.width, 1440);
    assert.equal(decoded.height, 900);
    assert.ok(decoded.meaningfulPixelRatio < 0.01);
    const metrics = validateMeaningfulVisual(decoded, {
      state: "empty",
      assertion: stateAssertion,
      visibility: probe.assertion_visibility,
      bytes,
    });
    assert.equal(metrics.sparse_content.policy, "native-heading-and-caption-v1");
    assert.equal(metrics.sparse_content.nodes.length, 2);
    assert.ok(metrics.sparse_content.nodes.every((node) => node.contrast_pixel_support >= 32));
  }
);

test("interrupted capture planning rejects foreign runs, rounds, assertions and attempts", () => {
  const base = ".pm/dev-sessions/test/design-critique/runs/dc_test_capture/round-1/attempt-4";
  const options = planOptions({
    assertionPath: `${base}/state-assertions/account-primary-desktop.json`,
    outputDir: `${base}/round-1/capture-account-primary-desktop-r1`,
  });
  assert.equal(prepareCapturePlan(route(), `${base}/route.json`, options).round, 1);
  const aliasedRoute = `${base}/route.json`.replaceAll("/", "\\");
  assert.throws(() => prepareCapturePlan(route(), aliasedRoute, options), /canonical/);
  assert.throws(() => captureProductUi({ routePath: aliasedRoute }), /canonical/);

  for (const foreign of [
    base.replace("dc_test_capture", "dc_foreign"),
    base.replace("round-1", "round-2"),
    base.replace("round-1", "round-51"),
    base.replace("attempt-4", "attempt-0"),
    base.replace("attempt-4", "attempt-1000000"),
    `${base}/../attempt-5`,
  ])
    assert.throws(() => prepareCapturePlan(route(), `${foreign}/route.json`, options));
  for (const foreign of ["attempt-3", "attempt-5", "../attempt-4"]) {
    assert.throws(() =>
      prepareCapturePlan(route(), `${base}/route.json`, {
        ...options,
        assertionPath: options.assertionPath.replace("attempt-4", foreign),
      })
    );
    assert.throws(() =>
      prepareCapturePlan(route(), `${base}/route.json`, {
        ...options,
        outputDir: options.outputDir.replace("attempt-4", foreign),
      })
    );
  }
});

test("interrupted attempts reject a coherent later review round", () => {
  const base = ".pm/dev-sessions/test/design-critique/runs/dc_test_capture/round-2/attempt-4";
  assert.throws(
    () =>
      prepareCapturePlan(
        route(),
        `${base}/route.json`,
        planOptions({
          captureId: "capture-account-primary-desktop-r2",
          assertionPath: `${base}/state-assertions/account-primary-desktop.json`,
          outputDir: `${base}/round-2/capture-account-primary-desktop-r2`,
        })
      ),
    /round 1/
  );
});
