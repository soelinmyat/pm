# QA — Assertion-Driven Testing Gate

Report-only QA gate for the dev lifecycle. Tests the running app using DOM assertions as primary evidence and screenshots as supporting evidence. Never modifies source code.

**Core shift:** Use executed assertions for measurable behavior. When visual layers are enabled, inspect screenshots for composition and readability; do not present visual judgment as deterministic proof.

**Separation of concerns:** QA finds problems. The dev flow fixes them. QA re-verifies.

## Two Modes

| Mode | How invoked | Lifecycle |
|------|-------------|-----------|
| **Persistent worker** (preferred) | Dev dispatches a persistent QA worker `qa-{slug}` | Stays alive across fix-and-retest iterations when the runtime supports it. Phase 0-2 run once. Re-verify via resume message. |
| **Manual reference run** | A user or agent explicitly asks to run QA and reads this reference file | One-shot. Full Phase 0-6 each time. |

**Persistent worker mode** is the default when called from `/dev`. The dev orchestrator dispatches a worker that reads this reference through the runtime adapter in `${CLAUDE_PLUGIN_ROOT}/skills/dev/references/agent-runtime.md`. On re-verify, the orchestrator resumes the same worker — the worker skips environment setup and re-runs only the relevant assertions.

**Manual reference mode** is for ad-hoc QA outside a dev session. This repository does not install a standalone `pm:qa` command or skill; read and follow `${CLAUDE_PLUGIN_ROOT}/skills/dev/references/qa.md` directly when QA is requested outside `/dev`.

### Detecting mode

```
Spawned as persistent worker with feature/AC context in prompt  →  Persistent
Asked to run QA by reading this reference file            →  Manual reference
```

In persistent mode, all context (feature, ACs, routes, platform, tier) comes from the spawn prompt. In manual reference mode, context comes from the user's request and the session file.

## Telemetry (opt-in)

If analytics are enabled, read `${CLAUDE_PLUGIN_ROOT}/references/telemetry.md`.

Read `${CLAUDE_PLUGIN_ROOT}/skills/dev/references/agent-runtime.md` for runtime-specific worker dispatch.
Read `${CLAUDE_PLUGIN_ROOT}/references/capability-gates.md` for shared capability classification.

Minimum coverage for this QA reference:
- run start / run end
- one step span for `environment-readiness`
- one step span for `orient`
- one step span for `charter`
- one step span for `execute`
- one step span for `score-and-report`
- one step span for each `re-verify` iteration (persistent mode)

## Tiers

| Tier | Dev Size | What | Duration |
|------|----------|------|----------|
| **Quick** | XS | Smoke — readiness gate, console errors, render check via DOM | ~1 min |
| **Focused** | S | Diff-aware — assertions for changed components + affected routes | ~2-3 min |
| **Full** | M/L/XL | Spec-driven — AC assertions + interaction testing + 3 viewports | ~5-8 min |

## Invocation

**From /dev (persistent worker — preferred):**

The Dev root dispatches this as a persistent QA worker from `skills/dev/steps/07-qa.md`. The worker receives the bounded QA context in its prompt and stays resumable for re-verify iterations.

**Manual reference run:**

```
Read ${CLAUDE_PLUGIN_ROOT}/skills/dev/references/qa.md and run QA for /dashboard.
Read ${CLAUDE_PLUGIN_ROOT}/skills/dev/references/qa.md and run QA for "user onboarding flow".
Read ${CLAUDE_PLUGIN_ROOT}/skills/dev/references/qa.md and run diff-aware QA.
```

**Arguments:**

| Arg | Effect | Mode |
|-----|--------|------|
| `--quick` | Force Quick only for a manual run outside a Dev gate; it cannot weaken a routed Dev tier | Manual reference |
| `--page <route>` | Test a specific route | Manual reference |
| `--feature <desc>` | Test by feature description | Manual reference |
| `--diff` | Build charter from `git diff {DEFAULT_BRANCH}...HEAD` | Manual reference |
| `--mobile` | Force mobile platform (Maestro MCP) | Both |
| `--visual` | Include visual layers (L2: token/style fidelity, L5: layout judgment) | Both |

---

## Reference Files

| File | Purpose | When to Read |
|------|---------|--------------|
| `${CLAUDE_PLUGIN_ROOT}/skills/dev/references/qa-issue-taxonomy.md` | Severity levels + 7 category definitions | Phase 4 (scoring) |
| `${CLAUDE_PLUGIN_ROOT}/skills/dev/references/qa-dom-assertions.md` | Playwright MCP patterns for DOM assertions | Phase 2-3 (charter + execution) |
| `${CLAUDE_PLUGIN_ROOT}/skills/dev/references/design-critique-seed-conventions.md` | Seed data conventions | Phase 0 (when seed data needed) |

**Read on-demand, not upfront.** Each reference is needed in exactly one phase.

---

## Default Branch

Read `{DEFAULT_BRANCH}` from `.pm/dev-sessions/{slug}/session.json` if available. Otherwise detect:

```bash
DEFAULT_BRANCH=$(git symbolic-ref refs/remotes/origin/HEAD 2>/dev/null | sed 's@^refs/remotes/origin/@@')
[ -z "$DEFAULT_BRANCH" ] && DEFAULT_BRANCH=$(git remote show origin 2>/dev/null | grep 'HEAD branch' | awk '{print $NF}')
[ -z "$DEFAULT_BRANCH" ] && DEFAULT_BRANCH="main"  # fallback only
```

All git commands below use `{DEFAULT_BRANCH}` — never hardcode `main`.

---

## Phase 0: Environment Readiness Gate

Read `${CLAUDE_PLUGIN_ROOT}/references/browser-evidence-preflight.md` before any browser/server setup or capture. Preflight available documented tools, permitted methods and the required claims; use the bounded intake method context when unchanged and refresh it on runtime/policy/target changes. Plan a supported collector or honest fallback before executing the charter. Unavailable required evidence is blocked; supplemental CUA observations do not certify the product-UI route-schema-v2 native CDP bundle. This QA receipt contract remains separate from Design Critique capture certification and Review presentation.

Before any testing, verify the agent can actually reach and interact with the app. Every failed QA run that dies on server startup or auth is wasted time.

### 0a. Design System Discovery (only with `--visual`)

**Skip this step unless `--visual` is set.** Design token discovery is only needed for Layer 2 (Visual Fidelity) assertions, which don't run by default.

Search the project for design tokens. This lookup table drives Layer 2 assertions. Source files declare token values; confirm their semantic applicability against current approved design guidance. Tokens, component usage and docs can disagree. Cite the expectation and report a material conflict rather than certifying the implementation against its own constants.

**Search order** (collect from all found, don't stop at first hit):

1. `tailwind.config.*` — read `theme` and `theme.extend` for fontSize, spacing, colors, borderRadius. This is the most common and most structured source.
2. CSS variables files — glob for `tokens.css`, `variables.css`, `theme.css`, or any file defining `:root { --* }` custom properties
3. Component library constants — grep for `FONT_SIZES`, `SPACING`, `COLORS` exports in shared/ui packages
4. `DESIGN.md` at project root — look for token tables (font sizes, spacing, colors)

**Extract into a token lookup:**

```
DESIGN_TOKENS = {
  fontSize: { heading-lg: "24px", heading-md: "18px", body: "14px", sm: "12px" },
  spacing: { xs: "4px", sm: "8px", md: "16px", lg: "24px", xl: "32px" },
  colors: { primary: "#2563eb", text: "#111827", muted: "#6b7280" },
  borderRadius: { sm: "4px", md: "8px", lg: "12px" }
}
```

**Storybook as bonus check:** If `.storybook/` exists, note it for Layer 2. Storybook is NOT a source of truth (it can drift), but comparing Storybook vs app renders of the same component is a useful second-order finding. Storybook drift means either the app or Storybook is wrong — report the difference, let the dev decide which to fix.

**If no design system found:** note it in the readiness report. Layer 2 falls back to comparisons of equivalent semantic roles and states across strong existing screens. Differences are investigation cues; intentional hierarchy and platform behavior need not match.

### 0b. Start servers

Read the project's CLAUDE.md, README, or dev setup scripts for the specific commands. The skill defines the **sequence**, not the stack-specific commands.

1. **Check if already running** — probe expected ports before starting anything
2. **Start what's needed:**
   - Web: API server + dev server (detect from package.json, Gemfile, etc.)
   - Mobile: API server + simulator (boot one if none running) + build/install app
3. **Health check** — wait up to 30s for each server to respond
4. **Record PIDs** for cleanup

<HARD-RULE>
If servers won't start after 2 attempts: verdict = Blocked. Report the specific error. Do not proceed.
</HARD-RULE>

### 0c. Auth verification

1. `browser_navigate` to the login page
2. `browser_type` email + password (check CLAUDE.md or seed conventions for credentials)
3. `browser_click` submit
4. `browser_navigate` to an authenticated route — verify it loads (not redirected to login)

If login fails:
- Check for different auth patterns (OAuth redirect, magic link, SSO)
- Check if seed user exists (run seed task if not)
- If still fails: verdict = **Blocked** with specific auth error

### 0d. Seed data verification

For Focused/Full tiers or data-dependent flows:

1. Run seed task if project has one (check `${CLAUDE_PLUGIN_ROOT}/skills/dev/references/design-critique-seed-conventions.md`)
2. Verify data exists on page:

```
browser_evaluate: "document.querySelectorAll('table tbody tr').length"
→ If 0 and data expected: seed failed, report and retry once
```

### 0e. Route reachability

For each route in the test charter:

```
browser_navigate to route
browser_evaluate: "document.title"  → verify not error page
```

If any route returns 500/404: note it as a finding, skip that route in testing.

### Print readiness

```
QA Readiness
  Design tokens: ✓ tailwind.config.ts (18 tokens extracted)
  Storybook: ✓ .storybook/ found (will compare app vs stories)
  Server: ✓ localhost:5173 (Vite) + localhost:3000 (Rails)
  Auth: ✓ logged in as test@example.com
  Seed: ✓ 12 records loaded
  Routes: ✓ 4/4 reachable
```

<HARD-RULE>
If server or auth fails: Blocked. If seed or routes partially fail: note findings but continue testing reachable routes.
</HARD-RULE>

---

## Phase 1: Orient

For product UI, follow `${CLAUDE_PLUGIN_ROOT}/skills/dev/references/product-ui-judgment.md`. Before reading the implementer's click path or rationale, attempt the affected user task from normal navigation with only the persona and goal. Observe discovery, destination clarity and return context. Keep the actual journey in the existing QA report and bind its assertions/screenshots there. Deep links can isolate later checks; they cannot replace this first attempt. A coached or unavailable attempt remains an explicit limitation, not a discoverability pass.


### Read context

**Persistent agent mode:** All context (feature, ACs, routes, platform, tier) was provided in the spawn prompt. Read `.pm/dev-sessions/{slug}/session.json` only for supplementary context (e.g., key files, design decisions). Skip to "Print orientation."

**Manual reference mode:** If `.pm/dev-sessions/{slug}/session.json` exists (derive slug from `git branch --show-current` using the normalization rules in `${CLAUDE_PLUGIN_ROOT}/skills/dev/references/state-schema.md`):

- Extract: feature description, platform, affected routes, **acceptance criteria**, dev size

If no session file and no `--page`/`--feature` arg: ask user what to test.

### Detect platform

```
{APP_PATH}/app.config.ts or app.json exists  ->  "mobile" (Maestro MCP)
package.json contains "expo" or "react-native" ->  "mobile"
--mobile flag present                          ->  "mobile"
Otherwise                                      ->  "web" (Playwright MCP)
```

### Detect tier

```
Dev session size XS   ->  Quick
Dev session size S    ->  Focused
Dev session size M+   ->  Full
--quick (no Dev session) -> Quick
--diff flag (no size) ->  Focused
--page flag (no size) ->  Quick
--feature (no size)   ->  Focused
```

### Print orientation

```
QA Orient
  Feature: {feature}
  Platform: {web/mobile}
  Tier: {Quick/Focused/Full}
  Routes: {list}
  Acceptance Criteria: {count} ACs found
  Re-verify: {yes/no}
```

---

## Phase 2: Spec-Driven Test Charter

Build the charter based on tier. The charter drives Phase 3 execution.

Read `${CLAUDE_PLUGIN_ROOT}/skills/dev/references/qa-dom-assertions.md` for Playwright MCP patterns.

### Quick

Charter is a smoke check with DOM verification. For combined low-risk UI review, also include the mandatory desktop/narrow visual and native-keyboard checks from Step 07; Quick does not remove them:

```markdown
## Test Charter (Quick)

### Smoke Checks
- Navigate {routes}, verify render via DOM (not just screenshot)
- browser_console_messages → filter noise, flag errors
- browser_evaluate → verify key elements exist and have content
```

### Focused

1. Run `git diff {DEFAULT_BRANCH}...HEAD --name-only` to get changed files
2. Map changed files to routes/screens
3. For each affected route, generate **DOM assertions** from the diff:

```markdown
## Test Charter (Focused)

### Affected Routes
- /route-1 — changed: ComponentA.tsx, useHook.ts
- /route-2 — changed: api/endpoint.ts (upstream)

### Assertions per Route

**Route: /route-1**
- DOM: `.component-a` exists and is visible
- DOM: `.component-a` has expected text content
- Console: no new errors after navigation
- Interaction: changed interactive elements respond correctly

**Route: /route-2**
- Data: API-driven content renders with correct values
- DOM: loading → loaded state transition works
```

### Full

1. Read **acceptance criteria** from session state
2. Run `git diff {DEFAULT_BRANCH}...HEAD --name-only` for changed files
3. For **each AC**, generate three assertion types:

```markdown
## Test Charter (Full)

### Scope
{feature description}

### Acceptance Criteria Assertions

**AC 1: "Users can sort the table by clicking column headers"**
- DOM assertion: click Name header → first row text changes to alphabetical first
- DOM assertion: click Name header again → first row text changes to alphabetical last
- Data integrity: all rows still present after sort (count unchanged)
- Interaction: sort indicator icon appears on active column

**AC 2: "Card titles use the heading-md design token"**
- CSS assertion: `.card-title` font-size = 18px
- CSS assertion: `.card-title` font-weight = 600
- CSS assertion: `.card-title` line-height = 24px
- Consistency: all `.card-title` elements have same computed styles

**AC 3: "Empty state shows when no data exists"**
- Data: navigate with empty dataset → `.empty-state` element exists
- DOM: empty state has illustration + message + CTA
- Interaction: CTA button navigates to correct route

### Additional Checks

**Responsiveness (3 viewports):**
- [ ] Desktop (1440px) — full layout assertions
- [ ] Tablet (768px) — responsive breakpoint assertions
- [ ] Mobile (375px) — mobile layout assertions

**Accessibility:**
- [ ] browser_snapshot → verify ARIA tree completeness
- [ ] Keyboard navigation through interactive elements
- [ ] Focus management after interactions
```

<HARD-RULE>
For Full tier: every measurable acceptance claim MUST have an executed assertion. Each assertion must be capable of failing for a plausible defect in that claim: distinguishable fixtures, independently expected results, real user actions, and observable completion. A node count, toast, or token equality only proves that narrow property; it cannot substitute for persistence, authorization, correct filtering, or successful navigation. Translate vague visual criteria into task-specific observations and supported checks: whether the key facts are easy to scan, the destination is clear, and grouping follows the relevant product rule. Keep composition/readability judgment as an evidence-cited visual assessment alongside measurable checks. Correct tokens do not establish that a screen looks good; never replace the user's visual goal with token compliance or invent a deterministic assertion for subjective quality.
</HARD-RULE>

---

## Phase 3: Layer Execution

For each route in the charter, execute the applicable layers. Each layer uses the right tool for the job.

### Layer selection

QA is **functional by default** — Layers 1, 3, and 4. Visual layers (2 and 5) are opt-in via `--visual`.

```
Default (no --visual flag):
  Run: Layer 1 (Structural) + Layer 3 (Data) + Layer 4 (Interaction)
  Skip: Layer 2 (Visual Fidelity) + Layer 5 (Visual Judgment)

With --visual flag:
  Run: All 5 layers
```

**Rationale:** QA checks functional correctness. When standalone design critique is routed, that stage owns visual composition. For risk-assessed XS/S UI without standalone critique, visual QA is mandatory: use `--visual`, inspect desktop/narrow screenshots, and exercise native keyboard focus/navigation. Manual visual reference runs also use `--visual`.

Log the decision:
```
Layers: functional (L1+L3+L4) | full (L1-L5, --visual)
```

### Layer 1: Structural (deterministic)

Verify the page structure is correct.

```
browser_snapshot                    → ARIA tree, element hierarchy
browser_console_messages            → JS errors, warnings
browser_evaluate: "
  fetch(window.location.href, {method: 'HEAD'})
    .then(r => r.status)
"                                   → HTTP status
```

**What to flag:**
- Missing accessible names on interactive elements (visible text or a valid associated label can supply the name; absence of `aria-label` alone is not a defect)
- Console errors (filter noise: React DevTools, HMR, favicon 404)
- Failed network requests (4xx, 5xx)
- Missing expected elements in ARIA tree

### Layer 2: Visual Fidelity via DOM (deterministic)

Measure exact CSS values and inspect their rendered task effect; token equality alone cannot establish readable composition. This is where font size differences, spacing issues, and color mismatches get caught.

**If design tokens were found in Phase 0a:** compare computed styles against the token lookup.

```
browser_evaluate: "
  const el = document.querySelector('.card-title');
  const cs = getComputedStyle(el);
  JSON.stringify({
    fontSize: cs.fontSize,
    fontWeight: cs.fontWeight,
    lineHeight: cs.lineHeight,
    color: cs.color,
    marginBottom: cs.marginBottom
  })
"
→ {"fontSize":"14px","fontWeight":"400","lineHeight":"20px",...}
→ Approved dialog-heading mapping says heading-md = 18px/600; cite the mapping, not just a token that happens to exist
→ FAIL: .card-title fontSize 14px (expected 18px), fontWeight 400 (expected 600)
```

**If no design tokens (fallback):** compare the same component type across routes.

```
# Collect heading styles from /dashboard
browser_navigate: /dashboard
browser_evaluate: "...collect all h2 styles..."

# Collect heading styles from /settings
browser_navigate: /settings
browser_evaluate: "...collect all h2 styles..."

# Compare equivalent heading roles/states; 18px vs 14px is a defect only if the applicable rule requires equivalence
```

**What to check:**
- Font sizes, weights, line heights on headings, body, labels
- Spacing (margin, padding) on cards, sections, form elements
- Colors on text, backgrounds, borders
- Element dimensions (width, height) for key components
- Z-index for overlapping elements

**Storybook comparison (bonus, if .storybook/ found in Phase 0a):**

```
# Start Storybook if not running
npx storybook dev --port 6006 --no-open

# Render reference component
browser_navigate: http://localhost:6006/iframe.html?id=components-card--default
browser_evaluate: "...extract .card-title computed styles..."
→ Storybook reference: fontSize=18px, fontWeight=600

# Compare against app
browser_navigate: http://localhost:5173/dashboard
browser_evaluate: "...extract .card-title computed styles..."
→ App actual: fontSize=18px, fontWeight=400

# Drift detected → report both values, don't decide which is right
```

**What to flag:**
- CSS values that contradict the approved token mapping for this semantic role/state (cite source and applicability)
- Storybook vs app drift on same component (if Storybook found)
- Unexplained differences across equivalent roles/states; verify intended hierarchy before classifying a defect

<HARD-RULE>
For a measurable visual claim, use `browser_evaluate` to measure the relevant property and cite its expected rule, alongside rendered evidence of the effect. Do not substitute a convenient DOM property for the user-facing claim, and do not dismiss directly visible clipping or composition problems because there is no single numeric oracle.
</HARD-RULE>

### Layer 3: Data Correctness (spec-driven)

Verify the actual rendered data matches what the acceptance criteria specify.

```
browser_evaluate: "
  Array.from(document.querySelectorAll('.user-row .name'))
    .map(el => el.textContent.trim())
"
→ ["Alice", "Bob", "Charlie"]
→ Verify: correct count, correct order, correct values
```

**What to check:**
- Element counts (correct number of rows, cards, items)
- Text content (correct labels, values, messages)
- Sort orders (dates descending, names alphabetical)
- Computed values (totals, percentages, status indicators)
- Empty states (correct content when no data)
- Error states (correct message when operation fails)

**What to flag:**
- Wrong data (shows all users instead of just active)
- Wrong order (sorted ascending instead of descending)
- Wrong count (shows 3 items when 5 expected)
- Missing content (empty where text expected)

### Layer 4: Interaction (behavior-driven)

Perform actions and verify state changes via DOM, not just "it didn't crash."

```
# Before action
browser_evaluate: "document.querySelector('.modal')?.style.display"
→ "none" or null

# Perform action
browser_click: "Delete" button

# After action
browser_evaluate: "document.querySelector('.confirm-dialog')?.textContent"
→ "Are you sure you want to delete this item?"

# Verify DOM changed correctly
browser_evaluate: "document.querySelector('.confirm-dialog .cancel-btn') !== null"
→ true (cancel button exists)
```

**What to test:**
- Form submissions: fill → submit → verify success/error state
- Modals/dialogs: trigger → verify content → dismiss → verify closed
- Navigation: click link → verify URL and page content changed
- State toggles: click → verify element class/attribute changed
- Data mutations: perform action → verify UI reflects the change

**What to flag:**
- Action succeeds but UI doesn't update
- Action succeeds but wrong state displayed
- Action triggers console errors
- Double-submit not prevented
- No loading indicator during async operations

### Layer 5: Visual Judgment (LLM-assisted — for layout ONLY)

This is the **only** layer where screenshots drive findings. Use for things that can't be measured in pixels — layout composition, visual hierarchy, overall appearance.

```
browser_screenshot                  → current state
browser_resize: {width: 768}
browser_screenshot                  → tablet viewport
browser_resize: {width: 375}
browser_screenshot                  → mobile viewport
```

**What to judge (LLM looks at screenshots):**
- Overall layout composition and visual balance
- Content hierarchy and readability
- Responsive layout shifts (does it look right at each breakpoint?)
- Obvious visual regressions (missing images, broken icons)
- Visual states that can't be DOM-queried (gradient rendering, shadow appearance)

**What NOT to judge from screenshots:**
- Font sizes → use Layer 2
- Colors → use Layer 2
- Spacing → use Layer 2
- Data correctness → use Layer 3
- Element presence → use Layer 1

### Screenshot naming

```
/tmp/qa/{feature}/{NN}-{page}-{state}.png
```

Examples:
- `01-dashboard-loaded.png`
- `02-dashboard-empty-state.png`
- `03-dashboard-tablet-768.png`
- `04-settings-after-submit.png`

<HARD-RULE>
Max 15 screenshots per run. Screenshots are evidence, not the primary testing mechanism.
</HARD-RULE>

---

## Phase 4: Analyze & Score

Read `${CLAUDE_PLUGIN_ROOT}/skills/dev/references/qa-issue-taxonomy.md` for full category definitions and severity criteria.

### 7 Categories

| Category | Weight | Primary testing layer |
|----------|--------|-----------------------|
| **Console** | 15% | Layer 1 (Structural) |
| **Links** | 10% | Layer 1 (Structural) |
| **Visual** | 10% | Layer 2 (DOM) + Layer 5 (Screenshots) |
| **Functional** | 25% | Layer 3 (Data) + Layer 4 (Interaction) |
| **UX** | 15% | Layer 4 (Interaction) + Layer 5 (Screenshots) |
| **Performance** | 10% | Layer 1 (Console/Network timing) |
| **Accessibility** | 15% | Layer 1 (ARIA tree) + Layer 2 (contrast via DOM) |

### Severity Levels

Assign severity from the effect on the user's task, data, and recovery, including cumulative friction across the journey. Do not split an unusable core journey into cosmetic findings so a weighted score permits it to pass. Confirmed High/Critical task failures override the numerical index.

| Severity | Definition | Deduction per finding |
|----------|------------|----------------------|
| **Critical** | Crash, data loss, security hole, complete feature failure | -25 |
| **High** | Broken user flow, wrong data displayed, key feature degraded | -15 |
| **Medium** | Degraded UX, confusing behavior, non-blocking issues | -8 |
| **Low** | Cosmetic issues, minor polish, nice-to-have improvements | -3 |

### Health Score Computation

The persisted `health_score` is a **tested-scope finding index**, retained for schema compatibility. It is diagnostic, not a verdict threshold. It summarizes observed finding deductions; it is not a probability of correctness, product certainty, coverage percentage, or evidence that unexamined categories are healthy. State the exercised journey, fixtures, viewports, and unexamined dimensions in the report narrative. No findings means no findings observed in that scope. Required coverage that cannot execute yields `blocked`, not a manufactured passed assertion or a high-confidence 100.

```
Start at 100.
For each category:
  category_score = max(0, 100 - sum(deductions for findings in category))
  weighted_score = category_score * category_weight

health_score = sum(all weighted_scores)
```

Round to nearest integer. Clamp to 0-100.

<HARD-RULE>
NEVER skip the health score. Even with zero findings, compute and report: 100/100.
</HARD-RULE>

### Evidence Types

Every finding has an evidence type describing its observation method. Assess two separate questions: how reliable is the observation, and how well supported is the expected behavior? No method automatically establishes product correctness. Record provenance/limitations in the existing `probe`, `observed`, and `expected` strings and the report narrative; do not invent schema fields.

| Type | Source | What it supports | Limitation |
|------|--------|------------------|------------|
| **ASSERTION** | Executed browser probe | An exact checked property for this fixture/state | A wrong oracle, empty set, wrong selector, or self-consistent calculation can still mislead |
| **STRUCTURAL** | Browser accessibility snapshot | Exposed structure/names in this state | Presence does not prove visibility, keyboard use, or successful task completion |
| **CONSOLE** | Runtime logs | An observed diagnostic | Determine the user consequence and causal link; noise is not automatically a bug |
| **VISUAL** | Rendered capture and task observation | Visible clipping, composition, readability or hierarchy | State viewport, concrete observed effect, applicable expectation and uncertainty; avoid unsupported aesthetic certainty |

Example: `observed: "dialog title is 14px at 375px viewport"`, `expected: "18px per design/tokens.md § dialog-heading; applicability confirmed for this dialog role"`. If the design expectation is uncertain, report the measurement and unresolved expectation separately. A screenshot can decisively show clipped text even though composition preferences need judgment.

### Finding Format

Every finding MUST include evidence:

```json
{
  "id": "qa-stable-local-id",
  "severity": "high",
  "category": "visual",
  "summary": "Heading token is not applied",
  "route": "/path",
  "evidence": {
    "type": "assertion",
    "probe": "computed font size for .card-title",
    "observed": "14px",
    "expected": "18px",
    "screenshot": "/tmp/qa/{feature}/NN-page-state.png"
  },
  "disposition": "open"
}
```

<HARD-RULE>
NEVER report a finding without evidence. Choose the observation method that supports the actual claim. Use exact assertions where meaningful and rendered/task evidence for user effects. State expectation provenance and material uncertainty. A precise measurement does not certify a subjective goal; a visual finding is not automatically less reliable than a misleading assertion.
</HARD-RULE>

---

## Phase 5: Verdict

| Verdict | Criteria | Action |
|---------|----------|--------|
| **Pass** | Required assertions pass and no unresolved Critical or High finding remains | Continue with the current QA evidence. |
| **Pass with concerns** | Required assertions pass; remaining Medium/Low concerns are explicitly assessed | Continue with those concerns and their effect on the tested journey visible. |
| **Fail** | A required assertion fails or a consequential Critical/High task, data or access failure remains | Do not ship. Fix and re-verify. |
| **Blocked** | Servers won't start, can't authenticate, env broken | Cannot test. Fix environment first. |

```
Verdict: {PASS / PASS WITH CONCERNS / FAIL / BLOCKED}
```

---

## Phase 6: Report

Write one standalone machine-readable artifact at
`.pm/dev-sessions/{slug}/qa/report.json` in both persistent and manual-reference
modes. Derive `{slug}` from the canonical Dev session when one exists; otherwise
use the shared session-slug normalization for the current branch or requested
feature. Create only the `qa/` directory needed for this artifact.

For a Dev gate, the report path is a closed trust boundary: use the exact absolute
`.pm/dev-sessions/{slug}/qa/report.json` path, with no symlink or path alias. The
report's `commit` must equal the phase-result commit and current HEAD. Validate it
before recording the result:

```bash
node ${PM_PLUGIN_ROOT}/scripts/qa-report-check.js \
  --session <absolute-session.json> \
  --report <absolute-report.json> \
  --commit <current-HEAD>
```

For a `fail` or `blocked` verdict, validate the same closed report with
`--allow-nonpassing`. That flag certifies only structural integrity; it never
turns the verdict into a passing gate. Return the validated non-passing phase
result immediately so the Dev runner records the attempt before any fix or
re-verification begins.

`session.json` remains lifecycle state. QA may read it for context, but never
inserts prose, headings, findings, or report payloads into it. The Dev runner
records the phase result and gate pointer separately.

The report keeps the latest decision at the top level and immutable summaries of
each attempt in `runs`. Before writing the report, retain every deterministic or
browser assertion result under `.pm/dev-sessions/{slug}/qa/evidence/`. Each
result is a closed JSON object with `schema_version`, assurance
`workflow-attested-non-cryptographic`, `receipt_id`, the owning run's `commit`,
`kind`, the exact non-placeholder `command`, normalized `exit_code`, and one row
per executed assertion (`id`, `status`, `probe`, `observed`, `expected`,
`finding_ids`). `finding_ids` is empty for general coverage or lists the exact
findings that assertion probes. This is an honest local workflow attestation:
the checker detects missing, stale, vacuous, or altered evidence, but it is not a
signed proof against deliberate local fabrication.

Each retained result uses this shape (one assertion row shown):

For native mobile QA, `kind: "browser"` is the UI-automation receipt bucket;
it does not claim a browser DOM was used. Record the actual Maestro or Appium
command and native hierarchy assertions. If a wrapper launches the driver,
retain the wrapper provenance separately and bind the executed child command;
do not add a browser label to an otherwise unidentified command to pass validation.

An adapted harness can supply genuine execution evidence. State its observed scope in the existing `probe`, `observed`, `expected`, command and report narrative fields. Retain the effective child command, executed inputs and relevant transformation differences when a claim depends on unchanged committed flows. Claim the adapted scope when those inputs differ; actual child execution, a successful wrapper or matching receipt hashes alone do not prove original-flow equivalence. Owned harness repairs are permitted; review changes that affect the oracle or exercised behavior. A coordinator grouping/verifier defect is not automatically a product defect.

```json
{
  "schema_version": 1,
  "assurance": "workflow-attested-non-cryptographic",
  "receipt_id": "qa-run-1-browser",
  "commit": "<current HEAD>",
  "kind": "browser",
  "command": "playwright: execute dashboard acceptance assertions",
  "exit_code": 0,
  "assertions": [
    {
      "id": "dashboard-save",
      "status": "passed",
      "probe": "Submit the edited account form",
      "observed": "Success status appeared and the saved name persisted after reload",
      "expected": "The save succeeds and persists after reload",
      "finding_ids": []
    }
  ]
}
```

The report template is:

```json
{
  "schema_version": 2,
  "commit": "<current HEAD>",
  "verdict": "pass | pass-with-concerns | fail | blocked",
  "health_score": 100,
  "tier": "quick | focused | full",
  "platform": "web | mobile",
  "assertions": { "passed": 12, "total": 12 },
  "finding_counts": { "critical": 0, "high": 0, "medium": 0, "low": 0 },
  "findings": [],
  "category_breakdown": [
    { "category": "console", "score": 100 },
    { "category": "links", "score": 100 },
    { "category": "visual", "score": 100 },
    { "category": "functional", "score": 100 },
    { "category": "ux", "score": 100 },
    { "category": "performance", "score": 100 },
    { "category": "accessibility", "score": 100 }
  ],
  "coverage": {
    "acceptance_criteria": [
      {
        "index": 0,
        "target": "<exact session acceptance criterion at index 0>",
        "assertion_ids": ["dashboard-save"]
      }
    ],
    "critical_states": [
      {
        "index": 0,
        "target": "<exact session design critical state at index 0>",
        "assertion_ids": ["dashboard-empty-state"]
      }
    ]
  },
  "receipts": [
    {
      "id": "qa-run-1-browser",
      "run": 1,
      "kind": "browser",
      "commit": "<current HEAD>",
      "command": "playwright: execute dashboard acceptance assertions",
      "exit_code": 0,
      "assertions": { "passed": 12, "total": 12 },
      "output": {
        "path": "<absolute .pm/dev-sessions/{slug}/qa/evidence/run-1-browser.json>",
        "sha256": "<SHA-256 of exact result bytes>",
        "bytes": 4096
      },
      "screenshot_ids": []
    }
  ],
  "screenshots": [],
  "runs": [
    {
      "run": 1,
      "kind": "initial",
      "commit": "<current HEAD>",
      "checked_at": "<RFC3339>",
      "verdict": "pass",
      "health_score": 100,
      "assertions": { "passed": 12, "total": 12 },
      "finding_ids": [],
      "receipt_ids": ["qa-run-1-browser"]
    }
  ]
}
```

The checker treats every object as closed. Every passing run binds one or more
unique receipts, and its assertion totals are recomputed from the structured
results. `qa-report-check.js` rereads each result, checks its hash and byte count,
and matches its receipt, command, exit code, assertion rows, and commit. A report
whose evidence is only manual prose, `qa-report-check.js` itself, a no-op command,
or unstructured “all tests passed” text cannot certify. Deterministic receipts
with no screenshots remain valid for non-UI QA.

For a passing report, `coverage.acceptance_criteria` must reproduce every session
acceptance criterion in exact order, and `coverage.critical_states` must reproduce
the ordered, de-duplicated critical states from the task and work-unit design
contexts. Every row binds at least one passed assertion ID from the latest run's
retained receipts. The report tier is fixed by routed task size: XS is `quick`, S
is `focused`, and M/L/XL are `full`; an invocation flag cannot weaken that Dev
gate. If `task.design_context.ui_impact` is true or `task.risk.ui` is greater than
zero, the latest run must include a successful browser receipt; its critical-state
coverage must use passed assertions from browser receipts.

`finding_counts` counts only findings
whose disposition is `open`; fixed findings stay in `findings` without lowering
the latest category or health score. Every finding uses the exact fields shown in
the Finding Format, a disposition of `open` or `fixed`, and evidence type
`assertion`, `structural`, `console`, or `visual`. Preserve a finding's original
severity, category, summary, route, and evidence across every later run; record
the fix proof separately in `fixed_finding_evidence`. Visual evidence requires
an absolute screenshot path also listed in `screenshots`. Screenshots are
optional unless visual evidence cites one. When present, each screenshot is a closed
`{id, run, commit, path, sha256, bytes, width, height}` PNG binding stored under
the canonical QA evidence directory and referenced by exactly one receipt with
the same run and commit. The 15-screenshot limit applies independently to each
run, so retained screenshots from older runs do not consume the current run's
budget. The seven category rows are mandatory and are recomputed from open
findings. Category weights total 100%
(Console 15, Links 10, Visual 10, Functional 25, UX 15, Performance 10,
Accessibility 15), so the checker also recomputes `health_score`.

Example retained screenshot row:

```json
{
  "id": "dashboard-empty",
  "run": 2,
  "commit": "<owning run commit>",
  "path": "<absolute .pm/dev-sessions/{slug}/qa/evidence/dashboard-empty.png>",
  "sha256": "<SHA-256 of exact PNG bytes>",
  "bytes": 24576,
  "width": 1440,
  "height": 900
}
```

Write atomically. On re-verification, first retain the exact existing report bytes
as `qa/evidence/report-run-{previous-run}.json`, compute its SHA-256 and byte
length, then append the new run and atomically replace `report.json`. Preserve
prior runs, receipts, screenshots, and their original commits; only the latest
run and top-level report commit must equal current HEAD. Every historical commit
must resolve in the session repository, and each later run commit must descend
from its predecessor. Keep fixed findings with an explicit `fixed` disposition
rather than deleting their history. A passing artifact must have zero unresolved
Critical and zero unresolved High findings.

### Print summary to user

Always print, regardless of mode:

```
QA Complete
  Verdict: {verdict}
  Finding index (tested scope): {score}/100
  Scope/limits: {journeys, fixtures and viewports exercised; required blockers and unexamined dimensions}
  Assertions: {passed}/{total} passed
  Issues: {C} critical, {H} high, {M} medium, {L} low
  Top issues:
    1. [SEV] {short description} — {route} ({evidence type})
    2. [SEV] {short description} — {route} ({evidence type})
    3. [SEV] {short description} — {route} ({evidence type})
  Screenshots: /tmp/qa/{feature}/
```

---

## Re-verification (Persistent Worker Mode)

In persistent worker mode, re-verify is triggered by a **resume message from the dev orchestrator**, not a `--re-verify` flag. The worker already has servers running, auth session active, design tokens discovered, test charter built, and previous findings in context.

The Dev orchestrator records every structurally validated `fail` or `blocked`
QA result through the runner before applying a fix or sending a resume message.
The ordered QA attempts, `evidence.qa.qa_run_count`, and
`evidence.qa.qa_run_anchors` in `session.json` are the durable external history
anchors. Every accepted anchor binds its run number, commit, verdict, and exact
report-byte digest. During the QA phase, the report must contain exactly the
recorded attempts plus one candidate run. After QA, validate each
recertification candidate with `qa-report-check.js --qa-candidate`; it permits
exactly the anchored count plus one run. A passing candidate advances the count
and immutable ledger plus gate evidence through `dev-session recertify`. A failing or blocked candidate
must be checked with `--qa-candidate --allow-nonpassing` and recorded with
`dev-session record-qa-nonpassing`; that command advances only the history
anchors, so a later fixed candidate is again exactly one run ahead and the failed
candidate cannot grant or refresh the QA gate. Ordinary report checks and
delivery gates require exact count, identity, and report-byte equality.

After supported `reopen-design`, a genuine failed or blocked candidate may
finish while Design is reopened or QA resumes at a later HEAD. Check its exact
source commit with `qa-report-check.js --qa-candidate --allow-nonpassing`, then
use `dev-session record-qa-nonpassing` with that same commit and check record.
This history-only recovery requires retained immutable anchors, the recorded
Design withdrawal with QA certification still cleared, a source commit reachable
from the session branch, and unchanged acceptance/critical-state coverage.
It preserves report bytes, evidence timestamps, attempts and phase; it never
certifies the ancestor candidate or grants a gate. Continue with a fresh current
QA run only after the historical failure is anchored. Ordinary QA recording and
passing recertification still require current source evidence.

#### Merges from the delivery base

A passing QA report still stands when every first-parent commit between its
commit and HEAD is a merge whose second parent is already on the delivery base
(the authoritative tip when one is known, else the delivery remote's
tracking ref for the default branch). The base brought in code
that passed its own delivery, Review certifies any conflict resolution on its
own (`skills/review/references/delta-supplement.md` § Merges from the delivery
base), and verification reruns the tests at HEAD. Recertify QA with one passing
`qa-report-check.js` record over the same report artifact, checked at the
report's own commit (`--commit <report commit>`), through `dev-session
recertify`. No new run is counted and the history anchors are unchanged. Any
other commit in between, such as a fix or a merge of a non-base branch, still
needs a new QA candidate. The walk looks back at most 200 first-parent commits.

For a schema-v3 session that predates immutable anchors, do not edit
`session.json`. Audit the existing accepted report with
`qa-report-check.js --qa-history-anchor`, record that successful check in a
phase-keyed evidence file, and run `dev-session anchor-qa-history`. The runner
requires the audited report to end at exact HEAD, binds every stored QA gate
commit to a passing run in the complete retained chain, and preserves an
existing run count exactly before writing the missing anchors. It does not
refresh the stale gate commit or verification fields.

### Autonomous recovery after three rounds

Three rounds are a diagnosis checkpoint, not a permission boundary. The Dev root continues already authorized fixes and verification without asking for approval merely because of the count. The QA worker stays read-only for source; the root owns product, fixture, harness and environment repairs within its existing authority.

Before another attempt with unresolved QA beyond three rounds, inspect the retained failures and their owning source, input and environment. Distinguish a product defect from a harness/environment fault or stale/invalid evidence. Explain the observed cause, what will change, and which acceptance assertion or adjacent behavior will test that hypothesis. Repeating the same failing source and unchanged recovery approach with new receipt names is not recovery. If a cause is uncertain, name the hypothesis and the check that will discriminate it; do not present speculation as established fact.

Append the diagnosis as optional `recovery` on the new run in the existing canonical report. The checker requires it only for a new candidate after at least three recorded runs whose latest verdict is `fail` or `blocked`; existing accepted artifacts remain readable. It applies to ordinary QA, post-QA failed candidates and recertification. For example, an owned fixture repair can retain the same source commit:

```json
"recovery": {
  "classification": "harness-environment",
  "observed": "The third-run assertion cannot find the approved seeded staff member",
  "cause": "The fixture seed omitted that member; the application behavior is not yet disproved",
  "change": "Repair the owned seed and inspect its data before repeating the assertion",
  "next_check": "Verify seed readiness, then rerun the original acceptance assertion and adjacent-route smoke",
  "evidence_receipt_ids": ["qa-run-3-browser"],
  "scope_assessment": "within-approved-scope"
}
```

`classification` is `product-defect`, `harness-environment`, `stale-evidence`, `external-dependency`, `product-decision`, or `scope-risk-change`. Bind `evidence_receipt_ids` to retained prior-run receipts. When no prior execution receipts exist and the latest retained run is blocked, use an empty list: the existing immutable `previous_report` binding grounds that pre-execution failure. Preserve its original bytes and anchors; a passing recovery still requires fresh executed assertions. `observed`, `cause`, `change` and `next_check` are specific evidence-supported explanations, not generic retry promises. A stale report or capture repair does not invent a product regression or fresh acceptance passage; rejected evidence remains preserved and the owning current-source/report checks still apply. A source fix requires affected acceptance re-verification; a harness repair needs its setup check and affected acceptance assertions, without pretending source changed. Retest affected claims and retain unaffected evidence at its original source/scope; never count retained assertions as newly executed or relabel their commit. Use the existing canonical recertification/ledger contract, not an invented passing run. An irrelevant report format or ambient-tool change does not by itself invalidate a product claim; recheck the binding and broaden execution when it could affect that claim. If impact is uncertain, use conservative full QA.

Use `scope_assessment: "decision-required"` and a `blocked` verdict for a genuinely unresolved external dependency, product decision or material scope/risk change. A scoped environment recovery may itself remain blocked until its prerequisite is restored. The diagnosis field describes the assessed boundary; it grants neither new scope nor platform, source-write, delivery or other authority. Resolve an actual missing decision through its owner; never request approval simply to continue an already authorized QA round.

### Damaged retained history: restart QA

If `qa-report-check.js` reports that a file an accepted run bound has drifted or vanished (for example a later run overwrote an earlier run's receipt), the exact chain can never validate again. Do not ask the user to recover bytes or to skip QA. Run:

```bash
node "$PM_PLUGIN_ROOT/scripts/dev-session.js" restart-qa \
  --session "$PWD/.pm/dev-sessions/{slug}/session.json" \
  --commit "$(git rev-parse HEAD)" \
  --reason "<which file drifted and how>"
```

This needs no approval because it can only demand more evidence:
- it archives the whole `qa/` directory and the original session under `recovery/restart-qa/<session-digest>/` with a hash manifest and the observed integrity issues;
- it records the archive in `routing.qa_restarts`;
- it clears live QA evidence, attempts and downstream Review/Ship certification, and returns the session to the QA phase;
- it grants nothing: the next QA run is a complete `initial` run 1 at current HEAD, followed by fresh Review and verification. That new report must set top-level `restart_archive_sha256` to the latest `routing.qa_restarts[].archive.sha256`, so no report from before the restart can be reused; QA cannot be skipped on a restarted lineage, and delivery waits while an interrupted restart is unfinished.

It refuses intact history, a history whose latest anchored run failed (a restart must never discard unresolved findings; fix and re-verify instead), and a session with open blockers (a restart never settles another blocker). An interrupted restart resumes from its own archive. It also refuses when the accepted report is missing altogether (no archive holds it), since there is then no accepted history to archive. Delivery and session completion re-verify every restart archive byte for byte. Scope (owner decision, 2026-12-01): like all QA evidence, restart archives are local, workflow-attested evidence. They protect against accidents, crashes, replays and races between PM's own commands, not against a local process that deliberately forges or keeps editing files. Passing tests and a completed review are the quality bar; do not add tamper-proofing.

The runner records every failed/blocked run before recovery, preserves immutable run anchors and advances QA attempts continuously. `dev-session unblock --reason <actual resolution>` resumes the next QA attempt rather than resetting to one, including a legacy counter-blocked session. Do not start another session, change the Dev decision version or edit prior report rows to hide failures. Resource/size guards and Review's separate lineage policy remain intact; changing QA continuation does not disable them. A new worker after context saturation receives the same report, anchors and next attempt number.

A passing result still needs all required current assertions, score/finding criteria and exact evidence bindings. A diagnosis, source commit, repaired screenshot, successful harness command or exhausted counter cannot substitute for that passage. Assess whether the changed approach actually tests the suspected cause; these workflow-attested fields are not cryptographic proof of meaningful judgment.

### What the orchestrator sends

Use the runtime adapter from `agent-runtime.md` to resume the same QA worker with a message like:

```text
Fixed the following issues:
1. {finding-id}: {what was fixed}
2. {finding-id}: {what was fixed}

Re-verify these specific findings. Also smoke-check adjacent routes for regressions.
Do NOT re-run Phase 0 (environment is still ready). Jump to Phase 3 re-verify.
```

### Re-verify flow (persistent worker)

Continue from the recorded run and recovery diagnosis. Repeat setup only where the changed harness/environment requires it.

1. Parse the fix list from the message
2. Match each fix to a previous finding (already in worker context — no state file re-parse needed)
3. Filter to Critical and High findings (skip Medium/Low unless the message explicitly requests them)
4. **Re-run the exact assertions** from those findings (not just re-screenshot)
5. For each finding: mark as **Fixed** or **Still present** with updated evidence
6. Smoke-check adjacent routes for regressions (navigate, check console, verify key elements)
7. Recompute health score with updated findings
8. Update verdict
9. Retain the exact old report as `qa/evidence/report-run-{previous-run}.json`, hash-bind it from the new run, then atomically update `report.json` while preserving prior runs, receipts, screenshots, and commits
10. Return the verdict to the orchestrator

**What the worker skips on re-verify:**
- Phase 0 (servers already running, auth active, tokens discovered)
- Phase 1 (already oriented)
- Phase 2 (charter already built)
- Layers 2+5 (only run if `--visual` was set on initial spawn)

### Re-verify flow (manual reference mode)

For manual reference runs, re-verify from the same standalone artifact:

1. Read previous findings from `.pm/dev-sessions/{slug}/qa/report.json`
2. Re-run Phase 0 (environment readiness — cold start needed)
3. Filter to Critical and High, re-run assertions, update verdict

For navigation or composition fixes, recheck the affected entry-to-detail-to-return journey and the relevant sibling comparison. Preserve independent observations, unresolved findings and accepted tradeoffs; use the existing delta/freshness contracts for unchanged evidence rather than rerunning unrelated screens or copying an earlier verdict.

### Report format (re-verify, both modes)

Before appending a structured `reverify` entry, copy the exact old `report.json`
bytes to the canonical `qa/evidence/report-run-{previous-run}.json` path. Bind
that predecessor with `previous_report: {path, sha256, bytes}`. Do not overwrite
prior entries or rewrite their commits. Record the previous and updated
verdict/health, assertions re-run, fixed finding IDs, still-open finding IDs, and
new finding IDs. The fixed and still-open arrays exactly partition the
predecessor's open findings; the new array is exactly the current findings that
were absent from the predecessor, and all three arrays are disjoint. No prior
finding may disappear. For each fixed finding, add exactly one
`fixed_finding_evidence` row with passed assertion IDs from this re-verification
run, and ensure each referenced assertion's `finding_ids` contains that finding.
Then update the top-level latest-state fields. Never hand-edit re-verification
history into `session.json`; the Dev runner records each phase attempt.

An initial run has exactly the fields in the example above. Every later run uses
`kind: "reverify"` and additionally includes `previous_verdict`,
`previous_health_score`, `fixed_finding_ids`, `still_open_finding_ids`, and
`new_finding_ids`, `fixed_finding_evidence`, and `previous_report`. Every run,
receipt, and screenshot carries its owning commit. Run numbers are contiguous
from 1; the latest commit, verdict, health, assertions, and complete finding-ID
set must equal the top-level state.

```json
{
  "run": 2,
  "kind": "reverify",
  "commit": "<current HEAD>",
  "checked_at": "<RFC3339>",
  "verdict": "pass",
  "health_score": 100,
  "assertions": { "passed": 4, "total": 4 },
  "finding_ids": ["qa-fixed-modal"],
  "receipt_ids": ["qa-run-2-browser"],
  "previous_verdict": "fail",
  "previous_health_score": 96,
  "fixed_finding_ids": ["qa-fixed-modal"],
  "still_open_finding_ids": [],
  "new_finding_ids": [],
  "fixed_finding_evidence": [
    { "finding_id": "qa-fixed-modal", "assertion_ids": ["modal-submit-fixed"] }
  ],
  "previous_report": {
    "path": "<absolute qa/evidence/report-run-1.json>",
    "sha256": "<SHA-256 of exact predecessor report bytes>",
    "bytes": 8192
  }
}
```

---

## Server Lifecycle

### Persistent agent mode

The agent owns its servers for its entire lifetime. Servers start in Phase 0 and stay running across all re-verify iterations. Cleanup happens only when the agent receives a final "done" message or is terminated.

```
Phase 0: start servers, record PIDs/ports
Re-verify 1..N: servers still running (verify with health check, restart if crashed)
Final verdict (Pass/Pass with concerns): kill servers, report done
```

**Server health check on re-verify:** Before re-running assertions, verify servers are still responding. If a server crashed (e.g., dev fix caused a build error), restart it once. If restart fails, report Blocked.

```bash
# Health check
curl -sf http://localhost:3000/health > /dev/null 2>&1 || echo "API down"
curl -sf http://localhost:5173 > /dev/null 2>&1 || echo "Vite down"
```

### Manual reference mode

Same as before — start servers at Phase 0, kill on completion:

```bash
# Cleanup by port (more reliable than PID)
lsof -ti :3000 | xargs kill 2>/dev/null || true   # API
lsof -ti :5173 | xargs kill 2>/dev/null || true   # Vite
lsof -ti :8081 | xargs kill 2>/dev/null || true   # Metro
```

<HARD-RULE>
ALWAYS kill servers you started when QA is fully done (final passing verdict in persistent mode, or completion in manual reference mode). In persistent mode, do NOT kill servers between re-verify iterations.
</HARD-RULE>

---

## State and Report Integration

QA reads lifecycle context from `.pm/dev-sessions/{slug}/session.json` when it
exists and writes evidence only to `.pm/dev-sessions/{slug}/qa/report.json`.

**Reads:**
- Feature description, platform, affected routes, **acceptance criteria** (Phase 1 — manual reference mode only; persistent agent gets these from spawn prompt)
- Dev session size for tier detection (Phase 1)
- Design critique status for layer selection (Phase 3)

**Writes:**
- Latest verdict, health score, assertion results, and findings in `qa/report.json`
- Re-verify summaries appended to that report's `runs` array in both modes

If the report directory does not exist, create
`.pm/dev-sessions/{slug}/qa/` before the atomic write. A legacy
`.dev-state-{slug}.md` may supply read-only context, but all new QA evidence goes
to the standalone JSON report.

---

## Limits

| Limit | Value | On exceed |
|-------|-------|-----------|
| Screenshots per run | 15 | Screenshots are evidence, prioritize by severity |
| Assertions per route | 20 | Focus on AC-driven assertions first |
| Server start attempts | 2 | Verdict = Blocked |
| Routes per Quick run | 3 | Focus on most affected |
| Routes per Focused run | 8 | Prioritize by diff coverage |
| Routes per Full run | 15 | Cover all charter routes |
| Re-verify scope | Previous Critical + High only | Skip Medium/Low unless asked |
| Recovery diagnosis (persistent) | After 3 rounds with unresolved QA | Diagnose and change the scoped approach; continue autonomously without resetting history |
| Context saturation | ~3 iterations of verbose DOM results | Orchestrator respawns fresh QA worker with state file context and previous findings |
| Agent death (API overload, 529, timeout) | No response from worker | Orchestrator respawns fresh QA worker with state file context. Include previous findings so the new worker skips already-verified assertions |

---

## Critical Rules

1. <NEVER>Modify source code. QA is read-only + browser interaction only.</NEVER>
2. <NEVER>Skip the health score. Even zero-finding runs report 100/100.</NEVER>
3. <NEVER>Report findings without evidence. Assertion result, ARIA tree finding, console output, or screenshot required.</NEVER>
4. <NEVER>Leave servers running after QA is fully done. In persistent mode, kill on final verdict. In standalone, kill on completion.</NEVER>
5. <NEVER>Report a visual finding from a screenshot when it can be measured via DOM. Use `browser_evaluate` first.</NEVER>
6. <NEVER>Re-run Phase 0 on re-verify in persistent mode. Reuse only unchanged setup; revalidate affected fixtures, auth, build or services after drift.</NEVER>
7. <NEVER>Run Layers 2+5 unless `--visual` is explicitly passed. QA is functional by default.</NEVER>
8. <MUST>For every passing Dev report: bind each exact session acceptance criterion and design critical state to at least one passed latest-run assertion.</MUST>
9. <MUST>For Full tier: test at minimum 3 viewports (1440px, 768px, 375px).</MUST>
10. <MUST>For UI-scoped Dev reports: include a successful latest-run browser receipt and use browser assertions for critical states.</MUST>
11. <MUST>For re-verify: re-run the exact assertions from previous findings, don't just re-screenshot.</MUST>
12. <MUST>For re-verify: preserve and hash-bind the predecessor report, then append one structured run summary without rewriting old evidence.</MUST>
13. <MUST>Associate every fix assertion with its finding ID, and record every QA verdict through the Dev runner before fixes continue.</MUST>
14. <MUST>Print the summary to orchestrator/user on every run, regardless of mode.</MUST>
15. <MUST>Verify server health before re-running assertions in persistent mode.</MUST>
