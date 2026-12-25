#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");

const cli = parseCli(process.argv.slice(2));
const repoRoot = cli.root ? path.resolve(cli.root) : path.join(__dirname, "..");
const configPath = path.join(repoRoot, "plugin.config.json");
const checkMode = cli.check;

function parseCli(argv) {
  const result = { check: false, root: null };
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--check") {
      result.check = true;
      continue;
    }
    if (argv[index] === "--root") {
      const value = argv[++index];
      if (!value || value.startsWith("--")) throw new Error("--root requires a value");
      result.root = value;
      continue;
    }
    throw new Error(`unknown argument ${argv[index]}`);
  }
  return result;
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function serializeJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, serializeJson(value));
}

function writeText(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, value);
}

function listSkillDirs() {
  const skillsRoot = path.join(repoRoot, "skills");
  return fs
    .readdirSync(skillsRoot, { withFileTypes: true })
    .filter(
      (entry) => entry.isDirectory() && fs.existsSync(path.join(skillsRoot, entry.name, "SKILL.md"))
    )
    .map((entry) => entry.name)
    .sort();
}

function listCommandFiles() {
  const commandsRoot = path.join(repoRoot, "commands");
  if (!fs.existsSync(commandsRoot)) {
    return [];
  }

  return fs
    .readdirSync(commandsRoot)
    .filter((entry) => entry.endsWith(".md"))
    .sort();
}

function assertCanonicalInventory(config, skillDirs, commandFiles) {
  const configuredSkillSet = new Set(
    Object.values(config.codex.fallbackSkillAliases).flatMap((aliases) => aliases)
  );

  const actualSkillSet = new Set(skillDirs);
  const missingSkills = [...configuredSkillSet].filter((name) => !actualSkillSet.has(name));
  const unmappedSkills = skillDirs.filter((name) => !configuredSkillSet.has(name));

  if (missingSkills.length > 0 || unmappedSkills.length > 0) {
    const problems = [];
    if (missingSkills.length > 0) {
      problems.push(`missing skill dirs: ${missingSkills.join(", ")}`);
    }
    if (unmappedSkills.length > 0) {
      problems.push(`unmapped skill dirs: ${unmappedSkills.join(", ")}`);
    }
    throw new Error(
      `plugin.config.json skill aliases are out of sync with skills/: ${problems.join("; ")}`
    );
  }

  const configuredCommandSet = new Set(config.commands.map((name) => `${name}.md`));
  const missingCommands = [...configuredCommandSet].filter((name) => !commandFiles.includes(name));
  const unconfiguredCommands = commandFiles.filter((name) => !configuredCommandSet.has(name));

  if (missingCommands.length > 0 || unconfiguredCommands.length > 0) {
    const problems = [];
    if (missingCommands.length > 0) {
      problems.push(`missing command files: ${missingCommands.join(", ")}`);
    }
    if (unconfiguredCommands.length > 0) {
      problems.push(`unconfigured command files: ${unconfiguredCommands.join(", ")}`);
    }
    throw new Error(
      `plugin.config.json commands are out of sync with commands/: ${problems.join("; ")}`
    );
  }
}

function buildCommonManifest(config) {
  return {
    name: config.name,
    description: config.description,
    version: config.version,
    author: {
      name: config.author.name,
    },
    homepage: config.homepage,
    repository: config.repository,
    license: config.license,
    keywords: config.keywords,
  };
}

function buildClaudePluginManifest(config, commandFiles) {
  const manifest = {
    ...buildCommonManifest(config),
    skills: "./skills/",
  };

  if (commandFiles.length > 0) {
    manifest.commands = "./commands/";
  }

  return manifest;
}

function buildClaudeMarketplaceManifest(config) {
  return {
    $schema: "https://anthropic.com/claude-code/marketplace.schema.json",
    name: config.name,
    owner: {
      name: config.author.name,
    },
    plugins: [
      {
        name: config.name,
        description: config.marketplace.description,
        version: config.version,
        author: {
          name: config.author.name,
        },
        source: "./",
        category: config.marketplace.category,
        homepage: config.homepage,
      },
    ],
  };
}

function buildCodexPluginManifest(config) {
  return {
    ...buildCommonManifest(config),
    skills: "./skills/",
    interface: {
      displayName: config.displayName,
      shortDescription: config.codex.interface.shortDescription,
      longDescription: config.codex.interface.longDescription,
      developerName: config.codex.interface.developerName,
      category: config.codex.interface.category,
      capabilities: config.codex.interface.capabilities,
      websiteURL: config.codex.interface.websiteURL,
      privacyPolicyURL: config.codex.interface.privacyPolicyURL,
      termsOfServiceURL: config.codex.interface.termsOfServiceURL,
      defaultPrompt: config.codex.interface.defaultPrompt,
      brandColor: config.codex.interface.brandColor,
    },
  };
}

function buildCodexInstallDoc(config) {
  const fallbackSkills = [...new Set(Object.values(config.codex.fallbackSkillAliases).flat())];
  const pmLinkLines = fallbackSkills
    .map(
      (skill) =>
        `ln -sfn ~/.agents/vendor/${config.name}/skills/${skill} ~/.agents/skills/pm-${skill}`
    )
    .join("\n");

  return `# PM Plugin: Codex Installation

Opt-in ProductMemory native Dev uses a currently reviewed structured remote bundle and an already authorized host transport, with private local execution mechanics and unchanged canonical quality gates. It does not auto-configure credentials or enroll existing work. See [the native workflow contract](../references/productmemory-native-workflow.md).

PM now ships a native Codex plugin manifest at \`.codex-plugin/plugin.json\`.

Dev uses the same risk-based review in Codex: explicitly assessed low-risk XS/S web UI changes combine visual/accessibility checks into browser QA; mobile, mixed-platform, consequential, or uncertain changes retain standalone design critique. Existing sessions retain their recorded route. Start a successor intake to adopt new routing, preserving previous evidence rather than changing old verdicts.

For native iOS UI, retain the Maestro hierarchy and screenshot from the same state, predeclare changed-control selectors in design-critique coverage, and run the native audit normalizer. This supplies scoped name/state/geometry evidence; it does not certify VoiceOver traversal or fabricate web accessibility fields. Repeated controls use actual hierarchy occurrences. Explicitly declared noninteractive changes produce only screen-geometry evidence and require source-bound scope review.

After installation, PM automatically discovers repository-native delivery
capabilities and selects the safest supported route with zero consumer edits.
The review-first route requires an explicitly authorized machine-readable
candidate-publication policy; without it, including under CleanLog's current
contract, PM uses comprehensive Review → Push → PR → CI ordering and reports
what capability is unavailable. \`PM_DELIVERY_COMPREHENSIVE=1\` is the single
kill switch for forcing that comprehensive behavior. Guidance is read-only;
repository or GitHub setup requires separate explicit authority.

Until your Codex install loads this repository as a plugin directly, the generated skill-symlink flow below remains the compatible fallback. It uses the same canonical plugin metadata and current skill inventory as the other platform manifests.

## Keep one active installation

After a fresh Codex session confirms native PM skills are available, diagnose
the exact loaded root before retiring fallback aliases:

\`\`\`bash
node "$PM_PLUGIN_ROOT/scripts/pm-installations.js" diagnose --native-root "$PM_PLUGIN_ROOT"
node "$PM_PLUGIN_ROOT/scripts/pm-installations.js" migrate --native-root "$PM_PLUGIN_ROOT" --native-discovered --backup-dir "$HOME/.agents/disabled-pm/native-migration"
\`\`\`

Use the native plugin path observed by Codex as \`PM_PLUGIN_ROOT\`. The diagnostic
reports native/fallback versions, duplicate workflows, and entry hashes. File
presence alone does not prove that the host enabled the native plugin; the
\`--native-discovered\` flag records your fresh-session observation.

Migration moves only verified \`pm-*\` symlinks targeting the fallback PM clone.
It preserves unrelated skills and ordinary directories, refuses a missing native
replacement, and writes a private restoration receipt. Use a new backup directory
for each migration. Restart Codex or start a fresh task and verify the native
workflow names. Restore if native discovery does not work:

\`\`\`bash
node "$PM_PLUGIN_ROOT/scripts/pm-installations.js" restore --receipt "$HOME/.agents/disabled-pm/native-migration/receipt.json"
\`\`\`

Restore refuses to replace an occupied alias. Generated host command wrappers
can also appear in the skill picker; they are compatibility entry points into
the native skill. Do not hand-edit their generated cache files. The plugin
manifest publishes the canonical \`skills/\` directory.

## ProductMemory through Codex MCP

ProductMemory shared projects can use the credential-free Codex MCP host for
remote-first Groom/RFC publication and native development. Read
[the host protocol and approval boundaries](../references/productmemory-codex-host.md).
Private runtime state stays local; connecting MCP and writer cutover remain
separate user-coordinated steps.

## Consistent model selection

An interactive Astra task does not automatically change a CLI worker's model.
Use the explicit JSON policy and commands in
[Execution model policy](../references/execution-policy.md) to select Astra or
another supported model across new Dev, Groom, RFC, and Review sessions.
Project settings override user settings; explicit named profiles and persisted
sessions retain their choices. Inline work inherits the current host model.

For [Astra 6+ native formal Review](../references/execution-policy.md#astra-6-and-newer),
select \`codex-astra-floor\` and an exact available model/effort. Legacy
\`codex-astra-63\` remains exact 6.3 Medium. For either native profile,
use a Codex app-server launcher that can complete the requested turn. The desktop
bundle and the CLI on PATH can have different model access.

When Codex loads PM as a native plugin, product skills appear under the plugin namespace, including \`pm:think\`, \`pm:ideate\`, \`pm:strategy\`, \`pm:features\`, \`pm:groom\`, \`pm:research\`, \`pm:ingest\`, and \`pm:refresh\`. Product-reasoning skills keep Markdown as the primary reader while writing small validated JSON companions for stable decisions, ranking, promotion, and feature identity.

The fallback symlink flow below creates explicit \`pm-*\` aliases on disk for every PM workflow, including build and ship flows. Codex discovers user-installed skills from \`~/.agents/skills\` and project-local skills from \`<project>/.agents/skills\`.

\`pm:simplify\` remains only as a compatibility alias and redirects to \`pm:review\`; it is not a separate workflow or delivery gate.

In current Codex builds, fresh sessions still surface the usable PM workflows under skill names such as \`pm:groom\` and \`pm:dev\`. Treat the alias directory names as an installation detail, not the public skill names.

Runtime note: PM skill text may still mention \`\${CLAUDE_PLUGIN_ROOT}\` because the Claude command contract historically used that placeholder. In Codex, treat it as a legacy alias for the PM plugin root. For shell commands that run PM scripts, set \`PM_PLUGIN_ROOT\` to your PM clone or loaded plugin root, for example \`export PM_PLUGIN_ROOT=~/.agents/vendor/pm\`. PM subprocess dispatch exports both \`PM_PLUGIN_ROOT\` and \`CLAUDE_PLUGIN_ROOT\` automatically.

## Loop scheduler release gate

Do not install or resume unattended scheduling until one supervised run of each safety
case passes with the same plugin version, source commit, resolved configuration, and
engine identity:

Set \`CLEANLOG_ROOT\` to the absolute consumer project root. Set \`CANARY_CARD\` to an
eligible approved card that is expected to produce an OPEN PR, then run the exact
commands from the installed PM plugin root:

\`\`\`bash
cd "$PM_PLUGIN_ROOT"
\`\`\`

\`\`\`bash
node scripts/loop-canary.js --project-dir "$CLEANLOG_ROOT" --case preflight-failure
node scripts/loop-canary.js --project-dir "$CLEANLOG_ROOT" --case blocked-result
node scripts/loop-canary.js --project-dir "$CLEANLOG_ROOT" --case verified-pr --card "$CANARY_CARD" --no-merge
\`\`\`

The records live under \`.pm/loop-canary/<run_id>/\`. Missing, stale, mixed-identity, or
failed records keep the scheduler paused or uninstalled. The verified-PR case never
merges and requires \`autonomy.merge_pr: false\`. Broad engine permissions and merge
autonomy produce explicit exposure warnings. PM records \`usage_available: false\` when
an engine has no structured usage and does not support exact token cutoffs in that case.
Generated launchd/cron assets are previews only. \`--install\` owns activation and marks
unattended wakes with \`--scheduled\`; each scheduled wake rechecks the current evidence
identity before claiming work.
Unmarked worker CLI invocations also default to scheduler-safe gating for legacy
scheduler entries; an explicitly supervised one-off worker run uses \`--manual\`.

The instructions below install PM for your user account. If you prefer a repo-local install, replace \`~/.agents\` with \`<project>/.agents\`.

## Prerequisites

- Codex installed and authenticated
- Git
- Node.js and npm for local runtime scripts

Structured subprocess workers require PM's locked Node dependencies, including
AJV for canonical result validation. In a source/vendor checkout, install them
before dispatch with \`npm ci --include=dev --ignore-scripts --no-audit --no-fund\`.
The same install supplies the locked Acorn parser for incomplete native Review recovery.
Missing dependencies stop before worker execution. Codex dispatch retains a
provider-compatible transport schema and the complete canonical schema; local
validation still checks the decoded result, conditional rules, evidence and
owned commit. Schema/HTTP 400 rejection is distinct from a real usage limit.

## Install

### 1. Clone PM into a stable vendor path

\`\`\`bash
mkdir -p ~/.agents/vendor ~/.agents/skills
git clone https://github.com/soelinmyat/pm ~/.agents/vendor/pm
\`\`\`

### 2. Expose the skills to Codex

#### PM skills (${fallbackSkills.length})

\`\`\`bash
${pmLinkLines}
\`\`\`

### 3. Restart Codex

Restart Codex so it reloads the newly installed skills.

## Verification

Start a new Codex session and verify that Codex exposes one PM skill and one dev workflow skill:

\`\`\`text
pm:groom
pm:dev
\`\`\`

If Codex does not find a skill:

1. Check that the fallback alias directories exist, for example \`~/.agents/skills/pm-groom/SKILL.md\` and \`~/.agents/skills/pm-dev/SKILL.md\`.
2. Confirm the symlink points at your PM clone.
3. Restart Codex again.

### Quick check: all ${fallbackSkills.length} skills

\`\`\`bash
ls -d ~/.agents/skills/pm-*
# Should list ${fallbackSkills.length} pm-* directories
\`\`\`

## Updating

Pull the latest changes in the vendor clone, then restart Codex:

\`\`\`bash
git -C ~/.agents/vendor/pm pull --ff-only
\`\`\`

Your \`~/.agents/skills/pm-*\` symlinks do not need to be recreated unless you move the clone.

## Dogfooding Local Source

If you are developing PM from a local checkout and want Codex to use that checkout immediately, sync the local source into the vendor clone, then restart Codex and start a new session:

\`\`\`bash
rsync -a --delete \\
  --exclude '.git/' \\
  --exclude 'node_modules/' \\
  /absolute/path/to/pm_plugin/ \\
  ~/.agents/vendor/pm/
\`\`\`

Notes:

1. Codex reads PM from \`~/.agents/vendor/pm\` in a fresh session. Existing sessions do not hot-reload skills.
2. If you added or renamed skills, rerun the symlink commands from step 2 so \`~/.agents/skills\` stays in sync.

After installing a release with first-QA recovery, resume a blocked comprehensive Ship session through \`dev-session require-qa\`, following [the state contract](../skills/dev/references/state-schema.md#requiring-first-qa-before-delivery). This includes an already published PR with settled historical publication and an untouched current transaction generation. No session or gate files should be edited by hand. The command adds actual QA and fresh downstream certification while retaining predecessor evidence and the same PR identity.

Ship accepts an existing explicit task or standing user authorization covering PR title and description updates without asking again. Missing or unclear scope still needs clarification, and all repository and execution safeguards remain in force. PM workflow authorization cannot override a tool, platform or approval reviewer denial; follow the host's supported resolution path.

## Windows Notes

If you are installing on Windows, enable Developer Mode or use PowerShell as Administrator so the skill symlinks and immutable design-capture bundle pointers can be created successfully.
`;
}

function checkOrWriteFile(filePath, content, format) {
  if (checkMode) {
    if (!fs.existsSync(filePath)) {
      throw new Error(`Generated file is missing: ${path.relative(repoRoot, filePath)}`);
    }

    const current = fs.readFileSync(filePath, "utf8");
    const expected = format === "json" ? serializeJson(content) : content;
    if (current !== expected) {
      throw new Error(`Generated file is out of date: ${path.relative(repoRoot, filePath)}`);
    }
    return;
  }

  if (format === "json") {
    writeJson(filePath, content);
  } else {
    writeText(filePath, content);
  }
}

function main() {
  const config = readJson(configPath);
  const skillDirs = listSkillDirs();
  const commandFiles = listCommandFiles();

  assertCanonicalInventory(config, skillDirs, commandFiles);

  const generatedFiles = [
    [
      path.join(repoRoot, ".claude-plugin", "plugin.json"),
      buildClaudePluginManifest(config, commandFiles),
      "json",
    ],
    [
      path.join(repoRoot, ".claude-plugin", "marketplace.json"),
      buildClaudeMarketplaceManifest(config),
      "json",
    ],
    [path.join(repoRoot, ".codex-plugin", "plugin.json"), buildCodexPluginManifest(config), "json"],
    [path.join(repoRoot, ".codex", "INSTALL.md"), buildCodexInstallDoc(config), "text"],
  ];

  for (const [filePath, content, format] of generatedFiles) {
    checkOrWriteFile(filePath, content, format);
  }
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
