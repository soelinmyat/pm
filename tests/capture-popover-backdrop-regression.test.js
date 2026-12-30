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

function secondPopover(extra = "") {
  return `const second=toast.cloneNode();second.id='second';document.body.append(second);
  const sheet=document.createElement('style');
  sheet.textContent='#second{position:fixed;inset:0;margin:0;width:0;height:0;border:0;padding:0;overflow:visible;background:transparent;pointer-events:none}#second::backdrop{background:transparent;pointer-events:none}';
  document.head.append(sheet);second.showPopover();${extra}`;
}

test("native multiple transparent popovers above a modal permit capture", { skip }, (t) => {
  assert.equal(capture(t, html("", secondPopover()), guards).assertion_passed, true);
});

test("native multiple transparent popovers owned by the modal permit capture", { skip }, (t) => {
  const document = html(
    "",
    secondPopover(`toast.hidePopover();second.hidePopover();owner.append(toast,second);
      toast.showPopover();second.showPopover();`)
  );
  assert.equal(capture(t, document, guards).assertion_passed, true);
});

function clippedText(extra = "") {
  return secondPopover(`const description=document.createElement('p');
    description.style='position:absolute;left:0;top:80px;width:1px;height:1px;overflow:hidden;clip:rect(0px,0px,0px,0px);margin:0;font:32px Arial;white-space:nowrap;pointer-events:none';
    description.textContent='Synthetic clipped description extending across the modal';
    owner.append(description);${extra}`);
}

test("native empty clip on direct text parent prevents false overlay rejection", { skip }, (t) => {
  assert.equal(capture(t, html("", clippedText()), guards).assertion_passed, true);
});

for (const [name, extra] of [
  [
    "nonempty clip",
    "description.style.clip='rect(0px,600px,100px,0px)';description.style.overflow='visible'",
  ],
  ["missing clip", "description.style.clip='auto';description.style.overflow='visible'"],
  [
    "boxless clipping parent",
    "const wrapper=document.createElement('div');wrapper.style='position:absolute;left:0;top:80px;width:1px;height:1px;overflow:visible;pointer-events:none;font:32px Arial;white-space:nowrap';owner.append(wrapper);wrapper.append(description);description.style.display='contents'",
  ],
  [
    "painted covering owner",
    "description.style.width='600px';description.style.height='100px';description.style.background='black';description.style.clip='auto'",
  ],
]) {
  test(`native direct-text clip proof rejects ${name}`, { skip }, (t) => {
    assert.throws(() => capture(t, html("", clippedText(extra)), guards), /occluded/);
  });
}

for (const [name, extra] of [
  ["opaque secondary backdrop", `sheet.textContent+='#toast::backdrop{background:black}'`],
  [
    "opaque secondary owner",
    `toast.style='position:fixed;inset:0;width:100vw;height:100vh;background:black;pointer-events:none'`,
  ],
  [
    "transparent secondary owner covering target",
    `toast.style='position:fixed;inset:0;width:100vw;height:100vh;background:transparent;pointer-events:none'`,
  ],
  [
    "opaque descendant of secondary owner",
    `toast.innerHTML='<div style="position:fixed;inset:0;background:black;pointer-events:none"></div>'`,
  ],
]) {
  test(`native multiple popovers reject ${name}`, { skip }, (t) => {
    assert.throws(() => capture(t, html("", secondPopover(extra)), guards), /occluded/);
  });
}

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
    `const cover=document.createElement('div');cover.style='position:fixed;inset:0;background:black;pointer-events:auto';owner.append(cover);`,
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
    root: {
      nodeId: 10,
      backendNodeId: 10,
      children: [{ nodeId: 2, backendNodeId: 20, pseudoElements: [pseudo] }],
    },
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
    model: [target],
    snapshots: 0,
    calls: [],
    snapshot: {
      strings: ["auto", "none", "visible", "0px"],
      documents: [
        {
          nodes: { backendNodeId: [1], parentIndex: [-1] },
          layout: {
            nodeIndex: [0],
            paintOrders: [1],
            styles: [[0, 2, 1, 1, 1, 1, 1, 1, 1, 3, 1, 1, 0]],
            bounds: [[10, 10, 40, 40]],
          },
        },
      ],
    },
  };
  change(state);
  const nodes = state.snapshot.documents[0].nodes;
  if (!nodes.nodeType) nodes.nodeType = nodes.backendNodeId.map(() => 1);
  if (!state.omitOwner) {
    nodes.backendNodeId.push(20);
    nodes.parentIndex.push(-1);
    if (nodes.nodeType) nodes.nodeType.push(1);
  }
  const client = {
    send: async (method, params) => {
      state.calls.push([method, params]);
      if (method === "DOM.getNodeForLocation")
        return {
          backendNodeId: params.ignorePointerEventsNone
            ? (state.strictHits?.shift() ?? 3)
            : state.ordinary,
        };
      if (method === "DOM.describeNode") {
        if (state.failDescribe) throw new Error("native description unavailable");
        return { node: state.describedByBackend?.[params.backendNodeId] ?? state.pseudo };
      }
      if (method === "DOM.getDocument") return { root: state.root };
      if (method === "DOM.querySelectorAll") return { nodeIds: state.open };
      if (method === "CSS.getComputedStyleForNode")
        return {
          computedStyle: [
            ...Object.entries(state.cssByNode?.[params.nodeId] ?? state.css).map(
              ([name, value]) => ({ name, value })
            ),
            ...(state.duplicateStyle
              ? [{ name: "background-color", value: "rgba(0, 0, 0, 0)" }]
              : []),
            ...(state.duplicateClipStyle && params.nodeId === 70
              ? [{ name: "clip", value: "rect(0px, 0px, 0px, 0px)" }]
              : []),
          ],
        };
      if (method === "DOMSnapshot.captureSnapshot") {
        if (++state.snapshots === state.failSnapshot)
          throw new Error("native snapshot unavailable");
        return state.snapshot;
      }
      throw new Error(`Unexpected method ${method}`);
    },
  };
  return {
    state,
    verify: () =>
      verifyAssertionHitTargets(
        client,
        [{ label: "state marker", node: target }],
        state.model,
        (node, name) => node.styles?.[name] || "",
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
      s.snapshot.documents[0].nodes.backendNodeId[0] = 99;
      s.model.push({ ...s.model[0], index: 1, backendNodeId: 99 });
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

for (const effect of [
  "box-shadow:0 0 0 1000px black",
  "outline:1000px solid black",
  "filter:drop-shadow(0 0 1000px black)",
]) {
  test(`native popover fallback rejects ambiguous overflow paint: ${effect}`, { skip }, (t) => {
    assert.throws(
      () =>
        capture(
          t,
          html(
            "",
            `const cover=document.createElement('div');cover.style='position:fixed;left:0;top:0;width:1px;height:1px;background:black;pointer-events:none;${effect}';owner.append(cover);`
          ),
          guards
        ),
      /occluded/
    );
  });
}
for (const visibleChild of [false, true]) {
  test(
    `native popover recovery with hidden overlay and visible child=${visibleChild}`,
    { skip },
    (t) => {
      const markup = html(
        "",
        `const cover=document.createElement('div');cover.style='position:fixed;inset:0;background:black;pointer-events:none;visibility:hidden';${visibleChild ? "cover.innerHTML='<div style=\"position:fixed;inset:0;background:black;visibility:visible\"></div>';" : ""}owner.append(cover);`
      );
      if (visibleChild) assert.throws(() => capture(t, markup, guards), /occluded/);
      else assert.equal(capture(t, markup, guards).assertion_passed, true);
    }
  );
}
for (const opaque of [false, true]) {
  test(`native shadow-root popover backdrop opaque=${opaque}`, { skip }, (t) => {
    const markup = html(
      opaque ? "background:black" : "",
      `const popover=toast;popover.hidePopover();const host=document.createElement('div');document.body.append(host);const shadow=host.attachShadow({mode:'open'});shadow.append(document.querySelector('style').cloneNode(true),popover);popover.showPopover();`
    );
    if (opaque) assert.throws(() => capture(t, markup, guards), /occluded/);
    else assert.equal(capture(t, markup, guards).assertion_passed, true);
  });
}
function addSkippedCandidate(state) {
  const doc = state.snapshot.documents[0];
  state.snapshot.strings = ["auto", "none", "visible", "0px"];
  doc.nodes.backendNodeId.push(2);
  doc.nodes.parentIndex.push(-1);
  doc.layout.nodeIndex.push(1);
  doc.layout.paintOrders.push(2);
  doc.layout.styles.push([1, 2, 1, 1, 1, 1, 1, 1, 1, 3, 1, 1, 0]);
  doc.layout.bounds.push([0, 0, 100, 100]);
  return doc;
}
for (const [name, corrupt] of [
  [
    "missing candidate styles",
    (d) => {
      d.layout.styles[1] = [];
    },
  ],
  [
    "invalid candidate style index",
    (d) => {
      d.layout.styles[1][0] = 999;
    },
  ],
  [
    "truncated candidate bounds",
    (d) => {
      d.layout.bounds[1] = [0];
    },
  ],
]) {
  test(`popover fallback rejects ${name}`, async () => {
    const control = (s) => {
      addSkippedCandidate(s).layout.bounds[1] = [200, 200, 10, 10];
    };
    assert.equal((await protocolFixture(control).verify()).verified_nodes, 1);
    await assert.rejects(
      protocolFixture((s) => {
        control(s);
        corrupt(s.snapshot.documents[0]);
      }).verify,
      /occluded/
    );
  });
}
for (const failSnapshot of [0, 1]) {
  test(`popover fallback rejects a covering descendant with snapshot failure=${failSnapshot}`, async () => {
    const { state, verify } = protocolFixture((s) => {
      s.failSnapshot = failSnapshot;
      s.ordinary = 2;
      s.model.push({
        ...s.model[0],
        index: 1,
        parentIndex: 0,
        backendNodeId: 2,
        styles: { position: "fixed" },
      });
      const doc = s.snapshot.documents[0];
      doc.nodes.backendNodeId.push(2);
      doc.nodes.parentIndex.push(0);
      doc.layout.nodeIndex.push(1);
      doc.layout.paintOrders.push(2);
      doc.layout.styles.push([0, 2, 1, 1, 1, 1, 1, 1, 1, 3, 1, 1, 0]);
      doc.layout.bounds.push([10, 10, 40, 40]);
    });
    await assert.rejects(verify, failSnapshot ? /occluded/ : /covered by a positioned descendant/);
    assert.equal(state.snapshots, failSnapshot ? 1 : 5);
  });
}
for (const parents of [[0], [1, 0], [999], [undefined]]) {
  test(`popover fallback rejects malformed ancestry ${JSON.stringify(parents)}`, async () => {
    await assert.rejects(
      protocolFixture((s) => {
        const nodes = s.snapshot.documents[0].nodes;
        nodes.backendNodeId = parents.map((_, index) => index + 1);
        nodes.parentIndex = parents;
      }).verify,
      /occluded/
    );
  });
}

for (const [name, setup] of [
  [
    "reflection",
    "cover.style='position:fixed;left:0;top:-700px;width:1200px;height:700px;background:black;pointer-events:none;-webkit-box-reflect:below 0px'",
  ],
  [
    "hidden filtered parent with visible child",
    "cover.style='position:fixed;inset:0;visibility:hidden;pointer-events:none;filter:drop-shadow(1100px 0 black)';cover.innerHTML='<div style=\"position:fixed;left:-1100px;top:0;width:1100px;height:700px;visibility:visible;background:black\"></div>'",
  ],
  [
    "inert opaque sibling",
    "cover.inert=true;cover.style='position:fixed;inset:0;pointer-events:auto;background:black'",
  ],
]) {
  test(`native backdrop recovery rejects ${name}`, { skip }, (t) => {
    assert.throws(
      () =>
        capture(
          t,
          html("", `const cover=document.createElement('div');${setup};owner.append(cover);`),
          guards
        ),
      /occluded|incomplete backdrop/
    );
  });
}
test("popover fallback rejects mixed direct hits and entirely failed backdrop proof", async () => {
  await assert.rejects(
    protocolFixture((s) => {
      s.strictHits = [1, 3, 3, 3, 3];
      s.css["background-color"] = "rgb(0, 0, 0)";
    }).verify,
    /incomplete backdrop/
  );
});
for (const order of [-1, Number.MAX_SAFE_INTEGER + 1]) {
  test(`popover fallback rejects invalid candidate paint order ${order}`, async () => {
    await assert.rejects(
      protocolFixture((s) => {
        const doc = addSkippedCandidate(s);
        doc.layout.bounds[1] = [200, 200, 10, 10];
        doc.layout.paintOrders[1] = order;
      }).verify,
      /occluded/
    );
  });
}
test("popover fallback rejects an ancestor without a native backend identity", async () => {
  await assert.rejects(
    protocolFixture((s) => {
      const doc = s.snapshot.documents[0];
      doc.nodes.parentIndex = [1, -1];
      doc.layout.nodeIndex.push(1);
      doc.layout.paintOrders.push(2);
      doc.layout.styles.push([]);
      doc.layout.bounds.push([0, 0, 100, 100]);
    }).verify,
    /occluded/
  );
});
test("popover fallback rejects fresh reparenting of a former target descendant", async () => {
  await assert.rejects(
    protocolFixture((s) => {
      s.ordinary = 2;
      s.model.push({ ...s.model[0], index: 1, parentIndex: 0, backendNodeId: 2 });
      const doc = addSkippedCandidate(s);
      doc.layout.styles[1] = [0, 2, 1, 1, 1, 1, 1, 1, 1, 3, 1, 1, 0];
    }).verify,
    /occluded/
  );
});
test("popover fallback rejects ordinary mismatch before requesting a paint snapshot", async () => {
  const { state, verify } = protocolFixture((s) => {
    s.ordinary = 99;
  });
  await assert.rejects(verify, /occluded/);
  assert.equal(state.snapshots, 0);
});

for (const [name, mutate] of [
  [
    "failed description",
    (s) => {
      s.failDescribe = true;
    },
  ],
  [
    "wrong described identity",
    (s) => {
      s.pseudo.backendNodeId = 99;
    },
  ],
  [
    "missing description",
    (s) => {
      s.pseudo = null;
    },
  ],
  [
    "missing backdrop name",
    (s) => {
      delete s.pseudo.nodeName;
    },
  ],
  [
    "contradictory backdrop type",
    (s) => {
      s.pseudo.pseudoType = "before";
    },
  ],
]) {
  test(`fresh native proof rejects mixed hits with ${name}`, async () => {
    await assert.rejects(
      protocolFixture((s) => {
        s.strictHits = [1, 3, 3, 3, 3];
        mutate(s);
      }).verify,
      /occluded|incomplete backdrop/
    );
  });
}
for (const bounds of [
  [300, 300, 40, 40],
  undefined,
  [10, 10],
  [10, 10, NaN, 40],
  [10, 10, 0, 40],
]) {
  test(`fresh native proof rejects hit bounds ${JSON.stringify(bounds)}`, async () => {
    await assert.rejects(
      protocolFixture((s) => {
        s.snapshot.documents[0].layout.bounds[0] = bounds;
      }).verify,
      /occluded/
    );
  });
}
for (const variant of ["unchanged", "removed", "reparented"]) {
  test(`fresh native proof text-host pair ${variant}`, async () => {
    const { verify } = protocolFixture((s) => {
      const text = s.model[0];
      text.nodeType = 3;
      text.parentIndex = 1;
      s.model.push({ ...text, index: 1, backendNodeId: 2, nodeType: 1, parentIndex: -1 });
      s.ordinary = 2;
      const doc = s.snapshot.documents[0];
      doc.nodes.backendNodeId = variant === "removed" ? [2] : [2, 1];
      doc.nodes.nodeType = variant === "removed" ? [1] : [1, 3];
      doc.nodes.parentIndex =
        variant === "removed" ? [-1] : [-1, variant === "reparented" ? -1 : 0];
      if (variant !== "removed") {
        doc.layout.nodeIndex.push(1);
        doc.layout.paintOrders.push(1);
        doc.layout.bounds.push([10, 10, 40, 40]);
        doc.layout.styles.push([0, 2, 1, 1, 1, 1, 1, 1, 1, 3, 1, 1, 0]);
      }
    });
    if (variant === "unchanged") assert.equal((await verify()).verified_nodes, 1);
    else await assert.rejects(verify, /occluded/);
  });
}
test("fresh native proof stops after first failed backdrop proof", async () => {
  const { state, verify } = protocolFixture((s) => {
    s.ordinary = 99;
  });
  await assert.rejects(verify, /occluded/);
  assert.equal(state.calls.filter(([method]) => method === "DOM.getDocument").length, 1);
});

test("fresh native proof preserves strict partial hits on an identified ordinary element", async () => {
  const { verify } = protocolFixture((s) => {
    s.strictHits = [1, 3, 3, 3, 3];
    s.pseudo = { backendNodeId: 3, nodeName: "DIV", nodeType: 1 };
  });
  assert.equal((await verify()).verified_nodes, 1);
});

for (const [name, mutate] of [
  [
    "selector response string",
    (s) => {
      s.open = "12";
    },
  ],
  [
    "contradictory document pseudo",
    (s) => {
      s.root.children[0].pseudoElements = [{ ...s.pseudo, nodeName: "::before" }];
    },
  ],
  [
    "conflicting mask alias",
    (s) => {
      s.css["mask-border-source"] = "none";
      s.css["-webkit-mask-box-image-source"] = "url(image)";
    },
  ],
  [
    "conflicting image alias",
    (s) => {
      s.css["-webkit-mask-image"] = "url(image)";
    },
  ],
]) {
  test(`sweep native proof rejects ${name}`, async () => {
    await assert.rejects(protocolFixture(mutate).verify, /occluded/);
  });
}
test("sweep native proof rejects a foreground ancestor", async () => {
  const { verify } = protocolFixture((s) => {
    const doc = addSkippedCandidate(s);
    doc.nodes.parentIndex = [1, -1];
    doc.layout.paintOrders = [1, 2];
  });
  await assert.rejects(verify, /occluded/);
});
test("sweep native proof rejects an inserted intermediate ancestor", async () => {
  const { verify } = protocolFixture((s) => {
    s.ordinary = 4;
    s.model.push({ ...s.model[0], index: 1, parentIndex: 0, backendNodeId: 4 });
    const doc = s.snapshot.documents[0];
    doc.nodes.backendNodeId = [1, 4, 5];
    doc.nodes.parentIndex = [-1, 2, 0];
    doc.layout.nodeIndex = [0, 1, 2];
    doc.layout.paintOrders = [1, 1, 1];
    doc.layout.bounds = Array.from({ length: 3 }, () => [10, 10, 40, 40]);
    doc.layout.styles = Array.from({ length: 3 }, () => [0, 2, 1, 1, 1, 1, 1, 1, 1, 3, 1, 1, 0]);
  });
  await assert.rejects(verify, /occluded/);
});
test("sweep native proof rejects text moved inside its unchanged host", async () => {
  const { verify } = protocolFixture((s) => {
    const text = s.model[0];
    text.nodeType = 3;
    text.parentIndex = 1;
    s.model.push({ ...text, index: 1, backendNodeId: 2, nodeType: 1, parentIndex: -1 });
    s.ordinary = 2;
    const doc = s.snapshot.documents[0];
    doc.nodes.backendNodeId = [2, 1];
    doc.nodes.nodeType = [1, 3];
    doc.nodes.parentIndex = [-1, 0];
    doc.layout.nodeIndex = [0, 1];
    doc.layout.paintOrders = [1, 1];
    doc.layout.bounds = [
      [10, 10, 40, 40],
      [75, 75, 10, 10],
    ];
    doc.layout.styles = Array.from({ length: 2 }, () => [0, 2, 1, 1, 1, 1, 1, 1, 1, 3, 1, 1, 0]);
  });
  await assert.rejects(verify, /occluded/);
});
test(
  "sweep native backdrop rejects opaque foreground ancestor over negative target",
  { skip },
  (t) => {
    assert.throws(
      () =>
        capture(
          t,
          html(
            "",
            `const wrapper=document.createElement('div');fixture.before(wrapper);wrapper.append(fixture);wrapper.style='position:relative;background:black;pointer-events:none';fixture.style='position:relative;z-index:-1';`
          ),
          guards
        ),
      /occluded/
    );
  }
);

test("sweep native proof rejects missing selected owner", async () => {
  await assert.rejects(
    protocolFixture((s) => {
      s.omitOwner = true;
    }).verify,
    /occluded/
  );
});
test("sweep native proof accepts an unchanged noncovering descendant", async () => {
  const { verify } = protocolFixture((s) => {
    s.ordinary = 4;
    s.model.push({ ...s.model[0], index: 1, parentIndex: 0, backendNodeId: 4 });
    const doc = s.snapshot.documents[0];
    doc.nodes.backendNodeId.push(4);
    doc.nodes.parentIndex.push(0);
    doc.layout.nodeIndex.push(1);
    doc.layout.paintOrders.push(1);
    doc.layout.bounds.push([10, 10, 40, 40]);
    doc.layout.styles.push([0, 2, 1, 1, 1, 1, 1, 1, 1, 3, 1, 1, 0]);
  });
  assert.equal((await verify()).verified_nodes, 1);
});
for (const setup of [
  "cover.textContent='X';cover.style='position:fixed;left:0;top:0;font-size:20px;-webkit-text-stroke:1000px black;pointer-events:none'",
  "cover.textContent='X';cover.style='position:fixed;left:0;top:0;font-size:20px;text-decoration:underline;text-decoration-thickness:1000px;pointer-events:none'",
]) {
  test(`sweep native proof rejects glyph overflow: ${setup}`, { skip }, (t) => {
    assert.throws(
      () =>
        capture(
          t,
          html("", `const cover=document.createElement('div');${setup};owner.append(cover);`),
          guards
        ),
      /occluded/
    );
  });
}

for (const [name, mutate] of [
  [
    "duplicate computed style",
    (s) => {
      s.duplicateStyle = true;
    },
  ],
  [
    "aliased frontend identity",
    (s) => {
      s.root.children[0].nodeId = 3;
      s.open = [3];
    },
  ],
  [
    "duplicate layout mapping",
    (s) => {
      addSkippedCandidate(s).layout.nodeIndex[1] = 0;
    },
  ],
  [
    "string parent index",
    (s) => {
      s.snapshot.documents[0].nodes.parentIndex[0] = "-1";
    },
  ],
]) {
  test(`sweep native proof rejects ${name}`, async () => {
    await assert.rejects(protocolFixture(mutate).verify, /occluded/);
  });
}
for (const variant of ["standard-only", "legacy-only", "matching-aliases"]) {
  test(`sweep native proof accepts unambiguous mask family ${variant}`, async () => {
    const { verify } = protocolFixture((s) => {
      if (variant !== "legacy-only") s.css["mask-border-source"] = "none";
      if (variant === "standard-only") delete s.css["-webkit-mask-box-image-source"];
      if (variant === "matching-aliases") s.css["-webkit-mask-image"] = "none";
    });
    assert.equal((await verify()).verified_nodes, 1);
  });
}
test("native popover recovery preserves visible static text geometry", { skip }, (t) => {
  assert.equal(
    capture(t, html(), [
      {
        locator: { by: "role-name", value: "statictext:Synthetic modal evidence" },
        expect: { kind: "visible" },
      },
    ]).assertion_passed,
    true
  );
});

for (const [name, mutate] of [
  [
    "extra bounds row",
    (s) => {
      addSkippedCandidate(s).layout.bounds.splice(1, 0, [200, 200, 10, 10]);
    },
  ],
  [
    "unmatched layout columns",
    (s) => {
      const d = addSkippedCandidate(s);
      d.layout.nodeIndex.pop();
      d.layout.paintOrders.pop();
    },
  ],
  [
    "owner disguised as text",
    (s) => {
      const d = addSkippedCandidate(s);
      s.omitOwner = true;
      d.nodes.backendNodeId[1] = 20;
      d.nodes.nodeType = [1, 3];
      d.nodes.parentIndex[1] = 0;
    },
  ],
  [
    "ordinary hit is not an element",
    (s) => {
      s.snapshot.documents[0].nodes.nodeType = [3];
    },
  ],
]) {
  test(`final sweep rejects ${name}`, async () => {
    await assert.rejects(protocolFixture(mutate).verify, /occluded/);
  });
}
test("final sweep rejects static foreground ancestor over negative target", { skip }, (t) => {
  assert.throws(
    () =>
      capture(
        t,
        html(
          "",
          `const wrapper=document.createElement('div');fixture.before(wrapper);wrapper.append(fixture);wrapper.style='background:black;pointer-events:none';fixture.style='position:relative;z-index:-1';`
        ),
        guards
      ),
    /occluded/
  );
});

test("final sweep rejects contradictory secondary backdrop identity", async () => {
  await assert.rejects(
    protocolFixture((s) => {
      s.root.children.push({
        nodeId: 4,
        backendNodeId: 4,
        pseudoElements: [
          { nodeId: 5, backendNodeId: 5, pseudoType: "before", nodeName: "::backdrop" },
        ],
      });
    }).verify,
    /occluded/
  );
});

function addSecondaryBackdrop(s) {
  s.root.children.push({
    nodeId: 4,
    backendNodeId: 4,
    pseudoElements: [
      { nodeId: 5, backendNodeId: 5, pseudoType: "backdrop", nodeName: "::backdrop" },
    ],
  });
  s.open.push(4);
  s.cssByNode = { 5: { ...s.css } };
  const { nodes, layout } = s.snapshot.documents[0];
  nodes.backendNodeId.push(4);
  nodes.parentIndex.push(-1);
  layout.nodeIndex.push(1);
  layout.paintOrders.push(2);
  layout.bounds.push([0, 0, 0, 0]);
  layout.styles.push([...layout.styles[0]]);
}

test("secondary backdrop requires its own native nonpainting proof at every point", async () => {
  const fixture = protocolFixture(addSecondaryBackdrop);
  await fixture.verify();
  assert.equal(
    fixture.state.calls.filter(
      ([method, params]) => method === "CSS.getComputedStyleForNode" && params.nodeId === 5
    ).length,
    5
  );
});

for (const [name, change] of [
  ["closed owner", (s) => s.open.pop()],
  ["missing style", (s) => delete s.cssByNode[5].filter],
  ["opaque style", (s) => (s.cssByNode[5]["background-color"] = "rgb(0, 0, 0)")],
  ["interactive style", (s) => (s.cssByNode[5]["pointer-events"] = "auto")],
  ["unknown paint order", (s) => (s.snapshot.documents[0].layout.paintOrders[1] = null)],
  [
    "non-element owner",
    (s) => {
      s.snapshot.documents[0].nodes.nodeType = [1, 3];
    },
  ],
]) {
  test(`secondary backdrop fails closed on ${name}`, async () => {
    await assert.rejects(
      protocolFixture((s) => {
        addSecondaryBackdrop(s);
        change(s);
      }).verify,
      /occluded/
    );
  });
}

function addClippedText(s) {
  const { nodes, layout } = s.snapshot.documents[0];
  nodes.backendNodeId.push(7, 8);
  nodes.parentIndex.push(-1, 1);
  nodes.nodeType = [1, 1, 3];
  layout.nodeIndex.push(1, 2);
  layout.paintOrders.push(2, 2);
  layout.bounds.push([0, 0, 1, 1], [10, 10, 40, 40]);
  layout.styles.push([...layout.styles[0]], [...layout.styles[0]]);
  s.describedByBackend = {
    7: {
      nodeId: 70,
      backendNodeId: 7,
      nodeType: 1,
      children: [{ backendNodeId: 8, nodeType: 3, nodeName: "#text" }],
    },
  };
  s.cssByNode = {
    70: {
      display: "block",
      position: "absolute",
      clip: "rect(0px, 0px, 0px, 0px)",
      "overflow-x": "hidden",
      "overflow-y": "hidden",
    },
  };
}

test("empty direct-text clip is freshly bound at each native sample", async () => {
  const fixture = protocolFixture(addClippedText);
  await fixture.verify();
  assert.equal(
    fixture.state.calls.filter(
      ([method, params]) =>
        method === "DOM.describeNode" && params.backendNodeId === 7 && params.depth === 1
    ).length,
    5
  );
});

for (const [name, change] of [
  ["static clip owner", (s) => (s.cssByNode[70].position = "static")],
  ["boxless clip owner", (s) => (s.cssByNode[70].display = "contents")],
  ["missing native display", (s) => delete s.cssByNode[70].display],
  ["empty parent box", (s) => (s.snapshot.documents[0].layout.bounds[1] = [0, 0, 0, 0])],
  ["invalid parent box", (s) => (s.snapshot.documents[0].layout.bounds[1] = [0, 0, null, 1])],
  ["covering element", (s) => (s.snapshot.documents[0].nodes.nodeType[2] = 1)],
  ["nonempty clip", (s) => (s.cssByNode[70].clip = "rect(0px, 40px, 40px, 0px)")],
  ["missing clip", (s) => delete s.cssByNode[70].clip],
  ["unknown overflow", (s) => delete s.cssByNode[70]["overflow-y"]],
  ["changed parent", (s) => (s.describedByBackend[7].backendNodeId = 9)],
  ["missing frontend identity", (s) => (s.describedByBackend[7].nodeId = 0)],
  ["non-element parent", (s) => (s.describedByBackend[7].nodeType = 3)],
  ["detached text", (s) => (s.describedByBackend[7].children = [])],
  ["non-text child", (s) => (s.describedByBackend[7].children[0].nodeType = 1)],
  ["contradictory text name", (s) => (s.describedByBackend[7].children[0].nodeName = "SPAN")],
  [
    "duplicate text identity",
    (s) => s.describedByBackend[7].children.push({ ...s.describedByBackend[7].children[0] }),
  ],
  ["duplicate computed style", (s) => (s.duplicateClipStyle = true)],
]) {
  test(`empty direct-text clip fails closed on ${name}`, async () => {
    await assert.rejects(
      protocolFixture((s) => {
        addClippedText(s);
        change(s);
      }).verify,
      /occluded/
    );
  });
}
