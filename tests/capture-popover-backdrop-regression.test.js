"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { capture, skip } = require("./fixtures/native-capture-fixture");

function html(backdrop = "", extra = "") {
  return `<!doctype html><html lang="en"><head><style>
  body{font:16px Arial}dialog{border:0;padding:0;background:transparent;pointer-events:none}
  dialog::backdrop{background:transparent;pointer-events:none}
  #fixture{width:400px;height:180px;background:white;border:2px solid black;pointer-events:auto}
  #toast{position:fixed;inset:0;margin:0;width:0;height:0;border:0;padding:0;overflow:visible;background:transparent;pointer-events:none}
  #toast::backdrop{background:transparent;pointer-events:none;${backdrop}}
  </style></head><body><dialog id="owner"><main id="fixture" data-pm-state="primary"><h1>Discard unsaved changes?</h1><p>Synthetic modal evidence</p><button>Cancel</button></main></dialog><span id="toast" popover="manual"></span>
  <script>owner.showModal();toast.showPopover();${extra}</script></body></html>`;
}
const guards = [{ locator: { by: "id", value: "fixture" }, expect: { kind: "visible" } }];

test(
  "native transparent pointer-events:none popover backdrop permits exact ordinary target hit",
  { skip },
  (t) => {
    assert.equal(capture(t, html(), guards).assertion_passed, true);
  }
);
for (const [name, backdrop, extra] of [
  ["opaque", "background:black"],
  ["translucent", "background:rgba(0,0,0,.1)"],
  ["image", "background-image:linear-gradient(black,black)"],
  ["mask", "mask-image:linear-gradient(black,black)"],
  ["filter", "backdrop-filter:blur(2px)"],
  ["border", "border:100px solid black"],
  ["shadow", "box-shadow:inset 0 0 0 1000px black"],

  [
    "opaque pointer-events:none overlay beneath backdrop",
    "",
    `const cover=document.createElement('div');cover.style='position:fixed;inset:0;background:black;pointer-events:none';owner.append(cover);`,
  ],
  [
    "opaque native backdrop beneath transparent backdrop",
    "",
    `toast.hidePopover();const cover=document.createElement('span');cover.popover='manual';cover.id='other';cover.style='width:0;height:0;padding:0;border:0;pointer-events:none';document.body.append(cover);const sheet=document.createElement('style');sheet.textContent='#other::backdrop{background:black;pointer-events:none}';document.head.append(sheet);cover.showPopover();toast.showPopover();`,
  ],
  [
    "unrelated pointer-events:none overlay without popover",
    "",
    `toast.hidePopover();const cover=document.createElement('div');cover.style='position:fixed;inset:0;background:black;pointer-events:none';owner.append(cover);`,
  ],
  [
    "ordinary target mismatch",
    "",
    `const cover=document.createElement('div');cover.style='position:fixed;inset:0;background:black;pointer-events:auto';toast.append(cover);`,
  ],
]) {
  test(`native popover backdrop rejects ${name}`, { skip }, (t) => {
    assert.throws(() => capture(t, html(backdrop, extra), guards), /occluded/);
  });
}

const { verifyAssertionHitTargets } = require("../scripts/design-critique-capture-probe");
// Native response contract faults are injected here; Chromium rendering is
// exercised above. In particular, an unknown/missing style must never authorize
// an ordinary hit, even if that hit would reach the exact target.
function protocolFixture(change = () => {}) {
  const target = {
    index: 0,
    backendNodeId: 1,
    parentIndex: -1,
    attributes: {},
    layout: { bounds: [10, 10, 40, 40] },
  };
  const pseudo = { nodeId: 3, backendNodeId: 3, pseudoType: "backdrop", nodeName: "::backdrop" };
  const state = {
    pseudo,
    root: { nodeId: 10, children: [{ nodeId: 2, backendNodeId: 2, pseudoElements: [pseudo] }] },
    open: [2],
    css: {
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
      "-webkit-mask-box-image-source": "none",
      "mix-blend-mode": "normal",
      content: "normal",
      "border-top-width": "0px",
      "border-right-width": "0px",
      "border-bottom-width": "0px",
      "border-left-width": "0px",
    },
    ordinary: 1,
    calls: [],
    snapshot: {
      strings: ["auto"],
      documents: [
        {
          nodes: { backendNodeId: [1], parentIndex: [-1] },
          layout: { nodeIndex: [0], paintOrders: [1], styles: [[0]], bounds: [[10, 10, 40, 40]] },
        },
      ],
    },
  };
  change(state);
  const client = {
    send: async (method, params) => {
      state.calls.push([method, params]);
      if (method === "DOM.getNodeForLocation")
        return { backendNodeId: params.ignorePointerEventsNone ? 3 : state.ordinary };
      if (method === "DOM.describeNode") return { node: state.pseudo };
      if (method === "DOM.getDocument") return { root: state.root };
      if (method === "DOM.querySelectorAll") return { nodeIds: state.open };
      if (method === "CSS.getComputedStyleForNode")
        return {
          computedStyle: Object.entries(state.css).map(([name, value]) => ({ name, value })),
        };
      if (method === "DOMSnapshot.captureSnapshot") return state.snapshot;
      throw new Error(`Unexpected method ${method}`);
    },
  };
  return {
    state,
    verify: () =>
      verifyAssertionHitTargets(
        client,
        [{ label: "state marker", node: target }],
        [target],
        () => "",
        { cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 100, clientHeight: 100 } }
      ),
  };
}
for (const [name, change] of [
  [
    "ordinary element",
    (s) => {
      delete s.pseudo.pseudoType;
    },
  ],
  [
    "wrong pseudo type",
    (s) => {
      s.pseudo.pseudoType = "before";
    },
  ],
  [
    "unbound pseudo owner",
    (s) => {
      s.root.children = [];
    },
  ],
  [
    "non-popover owner",
    (s) => {
      s.open = [];
    },
  ],
  [
    "interactive backdrop",
    (s) => {
      s.css["pointer-events"] = "auto";
    },
  ],
  [
    "unknown color",
    (s) => {
      s.css["background-color"] = "transparent";
    },
  ],
  [
    "missing mask proof",
    (s) => {
      delete s.css["mask-image"];
    },
  ],
  [
    "missing native styles",
    (s) => {
      s.css = null;
    },
  ],
  [
    "ordinary target mismatch",
    (s) => {
      s.ordinary = 99;
    },
  ],
  [
    "missing paint order",
    (s) => {
      delete s.snapshot.documents[0].layout.paintOrders;
    },
  ],
]) {
  test(`popover fallback fails closed on ${name}`, async () => {
    await assert.rejects(protocolFixture(change).verify, /fully occluded/);
  });
}
test("popover fallback corroborates all five points with exact native target hits", async () => {
  const { state, verify } = protocolFixture();
  assert.equal((await verify()).verified_nodes, 1);
  const hits = state.calls
    .filter(([method]) => method === "DOM.getNodeForLocation")
    .map(([, params]) => params);
  assert.equal(hits.length, 10);
  for (let i = 0; i < hits.length; i += 2) {
    assert.equal(hits[i].ignorePointerEventsNone, true);
    assert.deepEqual(hits[i + 1], { ...hits[i], ignorePointerEventsNone: false });
  }
});
