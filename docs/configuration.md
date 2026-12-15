<!-- AUTO-GENERATED FROM releasekit.schema.json — DO NOT EDIT DIRECTLY -->
<!-- Run `pnpm docs:config` to regenerate -->

# Configuration Reference

ReleaseKit is configured via a `releasekit.config.json` file in the root of your repository. Add a `$schema` reference for editor autocompletion:

```json
{
  "$schema": "https://goosewobbler.github.io/releasekit/schema.json"
}
```

Comments are supported. You can use `//` line comments and `/* … */` block comments, and trailing commas are allowed. To stop your editor from flagging comments as JSON errors, name the file `releasekit.config.jsonc` instead — both filenames are discovered automatically, with `.json` taking precedence when both are present.

```jsonc
{
  // editor autocompletion + comment support
  "$schema": "https://goosewobbler.github.io/releasekit/schema.json",
  "publish": {
    "npm": { "enabled": true } // publish to npm
  }
}
```

---

## `git`

Git configuration.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `remote` | string | `"origin"` | Git remote name |
| `branch` | string | — | Branch that releases land on: a direct release pushes its commit here, and the standing release PR targets it. When unset, a direct release pushes the current branch and the standing PR targets main. |
| `pushMethod` | `"auto"` \| `"ssh"` \| `"https"` | `"auto"` | Method for pushing to remote |
| `push` | boolean | — | Whether to push changes to remote |
| `httpsTokenEnv` | string | — | Environment variable name containing a GitHub token for HTTPS pushes |
| `skipHooks` | boolean | — | Skip Git hooks when committing |
| `formatCommand` | string | — | Formatter to run on the files a release writes, before committing them, e.g. `npx biome format --write`. ReleaseKit appends their paths and runs the command without a shell: quote an argument that contains spaces, and run a project-local tool through npx or pnpm exec, since the GitHub Action doesn't put node_modules/.bin on the PATH. Pass a flag that skips files the formatter can't handle, e.g. Prettier's `--ignore-unknown`. A non-zero exit fails the release before anything is committed. |

---

## `monorepo`

Monorepo configuration.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `rootPath` | string | — | Path to root changelog |
| `packagesPath` | string | — | Path to packages directory |

---

## `version`

Versioning configuration.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `tagTemplate` | string | — | Template for Git tags, ending with ${version}. Available variables: ${version} (version number), ${prefix} (versionPrefix value, e.g. 'v'), ${packageName} (sanitized package name, e.g. 'scope-pkg'), ${fullPackageName} (e.g. '@scope/pkg'), ${unscopedPackageName} (e.g. 'pkg'; packages that share it get the same tags). Example: "${packageName}-${prefix}${version}" produces "scope-pkg-v1.2.3". Defaults to "${packageName}@${prefix}${version}" with packageSpecificTags, otherwise "${prefix}${version}". |
| `baselineTagTemplate` | string | — | Optional secondary tag template for an internal 'baseline' marker that records the release commit on the source branch. Use this when tagTemplate resolves to a tag that gets force-moved off the source branch by a downstream step (e.g. a GitHub Action distributing built artifacts at the version tag) — the baseline tag stays on the release commit so future version-bump and changelog calculations can still find the previous release. Must end with ${version} so the baseline prefix can be derived. Supports the same variables as tagTemplate. Example: "release/${prefix}${version}" produces "release/v1.2.3". |
| `packageSpecificTags` | boolean | `false` | Tag each package separately, e.g. "scope-pkg@v1.2.3". tagTemplate must then contain ${packageName}, ${fullPackageName} or ${unscopedPackageName}. |
| `preset` | `"angular"` \| `"conventionalcommits"` | `"conventionalcommits"` | Commit convention preset |
| `sync` | boolean | `true` | Version every package in lockstep as one fixed group: one version, one changelog and one tag (one of each per package with packageSpecificTags), with the root manifests bumped too. Overrides version.groups, with a warning; set false to use groups. |
| `packages` | `string[]` | `[]` | Packages to include in versioning. Empty includes every discovered package. `./` matches only a package at the repository root. |
| `sharedPackages` | `string[]` | — | Foundational packages whose changes belong in every package’s notes, as exact names or globs. With `sync: false`, commits touching a shared package and no non-shared package are listed under "Project-wide changes" in each released package’s changelog, release notes and release body, covering those since that package’s previous release. A root changelog lists them once per run, alongside commits that touch no package. Default: none. |
| `primaryPackages` | `string[]` | `[]` | Packages users install, as exact names or globs. Each anchors a release unit with its group-mates and the internal dependencies it releases with. Used by the standing-PR selection list. In async mode or grouped releases, each primary's release notes also list its group-mates' and internal dependencies' releases since its previous release, as the version record's history holds them. |
| `sharedChangelogFloor` | `"union"` \| `"sinceLastRelease"` | `"union"` | How project-wide entries in the standing PR and the root changelog are bounded with `sync: false` (see sharedPackages); each package's own notes list the shared-package entries since its previous release. "union" (default): repo-level commits accrue from the union of the releasing packages' ranges, floored by the OLDEST unreleased baseline — so a genuinely-global commit recurs in every release until the oldest-baselined package is released past it. "sinceLastRelease": floor the block at the newest release in the version record, so global commits already shown by the most recent release don't recur (recommended for per-package-tag monorepos). A package with no entry takes that floor in either mode. |
| `mainPackage` | string | — | The package whose release tags a sync release reads (default: the first package) and whose repository URL it uses. With packageSpecificTags off, it also names the changelog. |
| `skip` | `string[]` | — | Packages to exclude from versioning (glob patterns or exact names). Private packages ("private": true) are skipped automatically — see includePrivate — so they do not need to be listed here. |
| `includePrivate` | boolean | `false` | Include npm packages marked "private": true (in package.json) in the release flow. Default false: private packages are skipped at discovery — they cannot be published to any registry, mirroring the Cargo `publish = false` and pub `publish_to: none` skips already applied during discovery. Set true to version a private package for internal tracking. A private package listed in version.packages by its exact package name or exact directory path (e.g. "packages/app") is always included regardless of this setting; one matched only by a glob (e.g. "packages/*" or "@scope/*") is still skipped. |
| `commitMessage` | string | — | Template for the release commit message. Supports ${version} (the first released version) and ${packageName} (the released packages). Default: 'chore: release ${packageName} v${version}' in sync mode; otherwise 'chore: release' followed by each released package and version. |
| `mismatchStrategy` | `"error"` \| `"warn"` \| `"ignore"` \| `"prefer-package"` \| `"prefer-git"` | `"warn"` | How to handle version mismatches |
| `versionPrefix` | string | `"v"` | Prefix for version tags. Set "" for tags like "1.2.3". |
| `prereleaseIdentifier` | string | — | Identifier for prerelease versions (e.g., 'alpha', 'beta') |
| `allowFirstBump` | boolean | `false` | Acknowledge applying a bump on a first release with an already-stable manifest. On a first release (no prior tag), `--stable --bump <type>` applies the bump (e.g. 1.0.0 → 2.0.0) rather than graduating, which can silently overshoot the staged first version. By default this is flagged per `mismatchStrategy` (warn, or abort under "error"); set true (or pass --allow-first-bump) to apply the bump silently — legitimate when importing a package with prior external version history. |
| `zeroMajor` | `"spec"` \| `"strict"` | `"spec"` | Pre-1.0 handling of commit-inferred breaking changes. 'spec' (default): bump the 0.x minor (0.24.0 → 0.25.0), per semver §4. 'strict': bump the next major (→ 1.0.0). Inferred path only — explicit overrides (--bump major, bump:major) always graduate to 1.0.0. |

### `version.zeroMajor`

How a **commit-inferred** breaking change (`feat!:` / `BREAKING CHANGE:`) bumps a pre-1.0 version (current major `0`):

- `"spec"` (default): bumps the 0.x minor — `0.24.0` → `0.25.0`. Per [semver §4](https://semver.org/#spec-item-4); also matches npm caret (`^0.24.0` excludes `0.25.0`), Cargo, and changesets.
- `"strict"`: bumps the next major — `0.24.0` → `1.0.0` (the semantic-release convention).

Inferred path only. Explicit overrides (`--bump major`, `bump:major` on the standing PR, `release:immediate` + `bump:major` on a feeder PR) always graduate to `1.0.0` — cutting 1.0 stays a deliberate act.

### `version.groups`

Named version groups let a co-evolving family of packages version together while the rest
of the monorepo versions independently. Groups are one of three release-coordination
mechanisms — see the [release taxonomy](./release-taxonomy.md) for groups vs. derived
prerequisites vs. selection. Each entry under `groups` is a group name mapping to
`{ packages, sync }`, where `packages` is a list of patterns (same matching as
`version.packages`) and `sync` is one of:

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `packages` | `string[]` | — | Package patterns (exact names, @scope/*, or globs) whose matched packages form this group. Same matching rules as version.packages. |
| `sync` | `"fixed"` \| `"linked"` \| `"independent"` | — | fixed: all members release together at the shared group version. linked: only changed members release, all at the same computed version. independent: only changed members release, each on its own commit-driven version line (no shared version), but the set ships atomically. |

- **`fixed`** — any releasable change in *any* member releases **all** members at the shared
  group version, computed as `bump(max(member baselines))`. This is the changesets `fixed`
  semantics. The global `version.sync: true` flag is this, applied to one group of every
  package, except that commits anywhere in the repo count and the root manifests are bumped too.
- **`linked`** — only members with a releasable change release, but every releasing member
  shares the same computed version. Unchanged members are left untouched (no empty re-release).
- **`independent`** — only members with a releasable change release, each on its **own**
  commit-driven version line (no shared group version). The set is still atomic: targeting any
  member pulls in the whole group, and dropping a changed member (via `config.skip`) warns. Use
  this for packages coupled by a contract but versioned separately (e.g. a wire protocol across
  an npm package and a Rust crate on different version lines).

**Group baseline** is the highest member version in the version record, or in the members'
manifests when none has an entry; the group bumps from there.

> **Member adoption.** A member below the group baseline — never released, or at an older version
> than the family — adopts the group version on its next release (joining a family at `2.3.0`
> releases at `2.4.0`, skipping its own `1.x` line), overriding the per-package "initial version
> from `package.json`" rule. The version step warns when the jump skips versions.

**`--target` and atomic groups.** Targeting a strict subset of an atomic group (`fixed` or
`independent`) expands to the whole group, so it never silently splits. `linked` groups and
ungrouped packages honor targets as-is.

**Workspace pins.** Intra-group `workspace:*` dependencies resolve to the group version within a
run, so a fixed group publishes internally consistent.

### `version.npm`

npm/JavaScript version handling.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `enabled` | boolean | `true` | Version package.json manifests. Detected npm packages are versioned by default; set false to opt out (e.g. npm versioning handled elsewhere). |

### `version.cargo`

Cargo/Rust configuration.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `enabled` | boolean | `true` | Version Cargo.toml manifests. Detected Rust packages are versioned by default; set false to opt out (e.g. a vendored crate, or Rust versioning handled elsewhere). |
| `paths` | `string[]` | — | Directories, relative to each package, to bump a Cargo.toml in instead of the package's own directory. Not searched recursively. Ignored in group mode. |

### `version.pub`

Dart/Flutter pub configuration.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `enabled` | boolean | `true` | Version pubspec.yaml manifests. Detected Dart/Flutter packages are versioned by default; set false to opt out. |
| `paths` | `string[]` | — | Directories, relative to each package, to bump a pubspec.yaml in instead of the package's own directory. Not searched recursively. Ignored in group mode. |

---

## `publish`

Publishing configuration.


### `publish.git`

Git publishing options.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `push` | boolean | — | Push tags and commits to remote. When unset, inherits the top-level git.push (which defaults to push). |
| `pushMethod` | `"auto"` \| `"ssh"` \| `"https"` | — | Push method override |
| `remote` | string | — | Remote name override |
| `branch` | string | — | Branch name override |
| `httpsTokenEnv` | string | — | Environment variable name containing a GitHub token for HTTPS pushes |
| `skipHooks` | boolean | — | Skip Git hooks when committing |
| `formatCommand` | string | — | Format command override |

### `publish.npm`

NPM publishing configuration.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `enabled` | boolean | `true` | Publish to npm. Detected npm packages are published by default; set false to opt out (version and tag only). |
| `auth` | `"auto"` \| `"oidc"` \| `"token"` | `"auto"` | Authentication method |
| `provenance` | boolean | `true` | Enable npm provenance attestation |
| `access` | `"public"` \| `"restricted"` | `"public"` | Package access level |
| `registry` | string | `"https://registry.npmjs.org"` | NPM registry URL |
| `copyFiles` | `string[]` | `["LICENSE"]` | Files to copy to package before publishing |
| `tag` | string | `"latest"` | NPM dist tag |
| `publishOrder` | `string[]` | `[]` | Explicit publish order for npm packages; empty auto-sorts dependencies first |

### `publish.cargo`

Cargo publishing configuration.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `enabled` | boolean | `true` | Publish to crates.io. Detected Rust packages are published by default; set false to opt out (version and tag only). |
| `noVerify` | boolean | `false` | Pass --no-verify to cargo publish, skipping the pre-publish build of the packaged crate. Use only as a temporary workaround for a build that fails in CI. |
| `publishOrder` | `string[]` | `[]` | Crate names to publish first, in this order; the rest follow in discovery order. Empty sorts crates by their path dependencies. |
| `clean` | boolean | `false` | Run cargo clean in each crate's directory before publishing. |

### `publish.pub`

Dart/Flutter publishing configuration via pub.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `enabled` | boolean | `true` | Publish to pub.dev. Detected Dart/Flutter packages are published by default; set false to opt out (version and tag only). |
| `publishOrder` | `string[]` | `[]` | Package names to publish first, in this order; the rest follow in discovery order. |

### `publish.githubRelease`

GitHub Release configuration.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `enabled` | boolean | `true` | Enable GitHub releases |
| `draft` | boolean | `true` | Create as draft release |
| `perPackage` | boolean | `true` | Create separate release per package |
| `prerelease` | boolean \| `"auto"` | `"auto"` | Mark as prerelease |
| `body` | `"auto"` \| `"releaseNotes"` \| `"changelog"` \| `"generated"` \| `"none"` | `"auto"` | Source for GitHub release body. 'auto': use release notes if enabled, else changelog, else GitHub auto. 'releaseNotes': use LLM-generated release notes. 'changelog': use changelog entries. 'generated': GitHub auto-generated. 'none': no body. |
| `titleTemplate` | string | `"${packageName}: ${version}"` | Template for the GitHub release title when a package name is resolved. Available variables: ${packageName} (original scoped name, e.g. '@scope/pkg'), ${version} (the package's new version, with a 'v' when its tag has one, e.g. 'v1.0.0'). Tags without a package name, e.g. 'v1.0.0' or 'release-1.0.0', are used as the title unchanged. |
| `skipPackages` | `string[]` | `[]` | Package names to exclude from GitHub release creation. The name as tags spell it also matches, e.g. 'scope-pkg' for '@scope/pkg'. |

### `publish.verify`

Registry verification configuration.


#### `publish.verify.npm`

Poll npm after each publish until the new version is visible.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `enabled` | boolean | `true` | Verify NPM publish |
| `maxAttempts` | integer | `5` | Maximum verification attempts |
| `initialDelay` | integer | `15000` | Wait in ms after the first failed check; each later wait is multiplied by backoffMultiplier. |
| `backoffMultiplier` | number | `2` | Exponential backoff multiplier |

#### `publish.verify.cargo`

Poll crates.io after each publish until the new version is visible. Its index updates more slowly than npm's, so the defaults wait longer.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `enabled` | boolean | `true` | Verify Cargo publish |
| `maxAttempts` | integer | `10` | Maximum verification attempts |
| `initialDelay` | integer | `30000` | Wait in ms after the first failed check; each later wait is multiplied by backoffMultiplier. |
| `backoffMultiplier` | number | `2` | Exponential backoff multiplier |

#### `publish.verify.pub`

Poll pub.dev after each publish until the new version is visible.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `enabled` | boolean | `true` | Verify Dart pub publish |
| `maxAttempts` | integer | `10` | Maximum verification attempts |
| `initialDelay` | integer | `30000` | Wait in ms after the first failed check; each later wait is multiplied by backoffMultiplier. |
| `backoffMultiplier` | number | `2` | Exponential backoff multiplier |

---

## `notes`

Changelog and release notes configuration.


### `notes.changelog`

Changelog generation, on by default. Set to false to disable.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `mode` | `"root"` \| `"packages"` \| `"both"` | — | Where to write changelog files: 'root' (the default) at the repo root, 'packages' in each package (monorepos only), or 'both'. |
| `file` | string | — | Changelog file name override (default: CHANGELOG.md) |
| `refs` | `"strip"` \| `"escape"` \| `"link"` | `"link"` | How `#NNN` issue/PR refs in changelog entries are rendered, wherever the entries appear. Applies to the whole entry — both the appended label and any bare `#N` carried over from the commit subject into the description (a description ref that also appears in the appended label is de-duplicated away). 'link' (default): the PR and the issues it closed are labelled as `(PR #503 · closes #500)`, where the PR links to its canonical /pull/ URL with `PR #503` as the visible text — this keeps the GitHub hovercard but stops the bare-token rich inline card that duplicated the entry; closed issues link to /issues/. An entry with no identifiable PR (a non-squash commit, or a non-GitHub repo) falls back to a plain ref list. 'escape': plain text \\#NNN (no link, no hovercard, no PR/closes labelling). 'strip': refs are removed entirely. Scoped-package / @user mentions in entry text are always neutralised regardless of this setting. |

#### `notes.changelog.templates`

Template configuration for changelog.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `path` | string | — | Template file, or a directory of composable templates. |
| `engine` | `"handlebars"` \| `"liquid"` \| `"ejs"` | — | Template engine. Detected from the template files when omitted; ignored without path. |

### `notes.releaseNotes`

Release notes for the GitHub Release body and optional per-version files. Off unless set. {} turns them on using each version's changelog section; set llm or templates to change the content.

#### `notes.releaseNotes.file`

Optional in-repo file output. Omit to keep release notes only on the GitHub release body (the default). When set, writes one immutable Markdown file per version under `dir` — release-notes/<package>/<version>.md in a monorepo, release-notes/<version>.md in a single-package repo — giving a browsable, provider-independent per-release history. Not supported with `ci.releaseStrategy: "standing-pr"`.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `dir` | string | `"release-notes"` | Directory for the per-version release-notes files. |

#### `notes.releaseNotes.templates`

Template for rendering release notes (e.g. to add docs-site frontmatter). Takes precedence over LLM prose and the default formatted section.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `path` | string | — | Template file, or a directory of composable templates. |
| `engine` | `"handlebars"` \| `"liquid"` \| `"ejs"` | — | Template engine. Detected from the template files when omitted; ignored without path. |

#### `notes.releaseNotes.links`

Links section the built-in renderer appends to each version. Rendered only when the categorize task produced categories.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `items` | `object[]` | — | Static links, each { label, url }, listed first. |
| `fromPRBodyMarker` | string | — | Also collect links from each entry's own PR body: each line starting with this marker adds its markdown link or bare URL, skipping URLs already listed. Needs llm.context.pullRequests. |
| `title` | string | — | Heading for the links section. Default: Links. |

#### `notes.releaseNotes.firstRelease`

First-release placeholder intro, shown when a package has no prior version (previousVersion is null). Default-on with a factual line; set to false to disable.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `text` | string | — | Placeholder intro line for a package's first release. Supports ${packageName} and ${version}. Default: '_First release of ${packageName}._'. |

#### `notes.releaseNotes.contributors`

Credit PR authors in release notes and release-notes files. Off unless set; {} enables both per-entry thanks for non-maintainers and a contributors list. Maintainers have author_association OWNER, MEMBER or COLLABORATOR. Needs GITHUB_TOKEN or GH_TOKEN; without one, warns and renders no credits.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `exclude` | `string[]` | `[]` | PR author usernames or globs to leave out of both thanks and the contributors list. Bots are always excluded. |

##### `notes.releaseNotes.contributors.thanks`

Thank each non-maintainer PR author on their entry line. Enabled by default when contributors is set.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `text` | string | — | Text appended after a credited non-maintainer's entry description and before its refs. Supports ${author}, replaced by the author's @username. Default: ', thank you ${author}'. |

##### `notes.releaseNotes.contributors.list`

List every credited PR author once, maintainers included. Enabled by default when contributors is set.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `title` | string | — | Contributors section heading. Default: Contributors. |

### `notes.releaseNotes.llm`

LLM configuration for release notes.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `provider` | `"openai"` \| `"openai-compatible"` \| `"anthropic"` \| `"ollama"` | — | LLM provider |
| `model` | string | — | Model identifier for the selected provider; releasekit ships no default. Checked only when a run calls the LLM, so other runs work without it. |
| `baseURL` | string | — | Custom API base URL. Required for the openai-compatible provider. |
| `apiKey` | string | — | API key. When unset, releasekit uses the key saved by releasekit-notes auth, then the provider's environment variable (e.g. OPENAI_API_KEY); prefer either to an inline key. |
| `concurrency` | integer | — | Maximum packages processed at once and, separately, entries the standalone enhance task rewrites at once. Default: 5. |
| `style` | string | — | Writing-style instruction for the enhance task, alone or combined with categorize. Default: past tense, concise and user-focused, leading with the impact. |
| `examples` | integer | `3` | Number of the project's past GitHub Releases (0–5) used as style examples in the combined enhance and categorize prompt and the releaseNotes prompt. Needs GITHUB_TOKEN or GH_TOKEN. |
| `categoryOrder` | `string[]` | — | Order of the rendered categories. Listed ones come first; the rest keep their order in categories, except Breaking, which stays first unless listed. |
| `cache` | boolean | `false` | Cache LLM responses on disk (under the OS temp dir), keyed by a hash of the provider, model, prompt, and request options. A re-run or backfill with the same inputs reuses the cached generation instead of re-calling the provider. Off by default. |

#### `notes.releaseNotes.llm.options`

Options for each request to the provider.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `timeout` | integer | — | Idle timeout in ms: a streamed response fails only when nothing arrives for this long. Default: 60000. |
| `maxTokens` | integer | — | Max tokens to generate. Default: 16384. |
| `temperature` | number | — | Sampling temperature. Default: 0.7; the anthropic provider ignores it. |

#### `notes.releaseNotes.llm.retry`

Retries for LLM requests that fail with a retryable error.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `maxAttempts` | integer | — | Maximum number of attempts, including the first. Default: 3. |
| `initialDelay` | integer | — | Delay in ms before the first retry. Default: 1000. |
| `maxDelay` | integer | — | Maximum delay in ms between attempts. Default: 30000. |
| `backoffFactor` | number | — | Delay multiplier per attempt. Default: 2. |

#### `notes.releaseNotes.llm.tasks`

LLM tasks to run. Each is off unless set to true.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `summarize` | boolean | — | Write a 2–3 sentence summary of the release. |
| `enhance` | boolean | — | Rewrite each entry's description to be clearer for users. |
| `categorize` | boolean | — | Group entries into the configured categories. |
| `releaseNotes` | boolean | — | Write prose release notes for the GitHub Release body and any release-notes files. |

#### `notes.releaseNotes.llm.scopes`

Validation of the scopes the LLM assigns to entries.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `mode` | `"restricted"` \| `"packages"` \| `"none"` \| `"unrestricted"` | `"unrestricted"` | Scope allowlist source: 'restricted' uses rules.allowed, 'packages' derives scopes from workspace package names, 'none' strips all scopes, 'unrestricted' allows any scope |

##### `notes.releaseNotes.llm.scopes.rules`

Scope validation and transformation rules.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `allowed` | `string[]` | — | Explicit list of valid scope names; commits with unlisted scopes trigger invalidScopeAction |
| `caseSensitive` | boolean | `false` | Whether scope comparison is case-sensitive |
| `invalidScopeAction` | `"remove"` \| `"keep"` \| `"fallback"` | `"remove"` | Action for commits whose scope is not in the allowed list: 'remove' strips the scope, 'keep' leaves it, 'fallback' substitutes fallbackScope |
| `fallbackScope` | string | — | Scope substituted when invalidScopeAction is 'fallback' |

#### `notes.releaseNotes.llm.prompts`

Per-task prompt additions.

##### `notes.releaseNotes.llm.prompts.instructions`

Extra instructions appended to a task's built-in system prompt. The task's output format is unchanged.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `enhance` | string | — | For the standalone enhance task. |
| `categorize` | string | — | For the categorize task when enhance is off. |
| `enhanceAndCategorize` | string | — | For the combined task that replaces enhance and categorize when both are on. |
| `summarize` | string | — | For the summarize task. |
| `releaseNotes` | string | — | For the releaseNotes task. |

#### `notes.releaseNotes.llm.context`

Additional context sources for the LLM.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `pullRequests` | boolean | `true` | Fetch the title and body of each entry's own PR as LLM context. Needs GITHUB_TOKEN or GH_TOKEN. |

#### `notes.releaseNotes.llm.categories`

Categories the categorize task sorts entries into. Default: New, Changed, Fixed and Developer, each with a built-in description. Breaking is never offered to the model, even if listed: only a commit marked breaking puts an entry there. Each item has:

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `name` | string | — | Category label shown in release notes (e.g. 'Features') |
| `description` | string | — | LLM instruction describing what commits belong in this category |
| `scopes` | `string[]` | — | Conventional commit scopes assigned to this category |

---

## `ci`

CI automation configuration for release triggers, PR previews, and label management.


| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `releaseStrategy` | `"manual"` \| `"direct"` \| `"standing-pr"` | `"direct"` | How releases are delivered. 'direct': release on merge to main. 'manual': releases triggered manually (e.g. workflow_dispatch). 'standing-pr': changes accumulate in a release PR; gate mode acts as the immediate-release evaluator, firing only for merges labelled with the immediate label. |
| `releaseTrigger` | `"commit"` \| `"label"` | `"label"` | What triggers a release. 'label': a PR bump label (bump:patch/minor/major) is required. 'commit': conventional commits drive the bump automatically; every merge can trigger a release. |
| `scopeLabels` | object | — | Map of scope labels to package patterns. When a PR has a label matching a key, only packages matching the corresponding pattern are released. |

### `ci.prPreview`

PR preview comments showing what would be released if the PR is merged. `true`/`false` toggles them; the object form additionally enables `markStaleAfterRelease` to mark feeder-PR previews stale after a release.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `enabled` | boolean | `true` | Whether PR preview comments are posted. |
| `markStaleAfterRelease` | boolean | `false` | After a standing-PR publish, or a `releasekit release` that pushes the release branch, mark the preview on open PRs into that branch as stale until the PR's next push or label change. `releasekit publish` on its own doesn't. Best-effort: a failure never fails the release. |

### `ci.labels`

PR label names used for release control. Override to match your repository's label conventions.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `graduate` | string | `"release:graduate"` | Label that graduates a prerelease to its stable base version (e.g. 1.0.0-next.6 → 1.0.0). A standalone release trigger in label/direct mode; in standing-pr mode it sets the next merge to graduate. |
| `graduatePackagePrefix` | string | `"graduate:"` | Prefix for per-package graduate labels on the standing PR. A `graduate:<package>` label graduates just that prerelease package (and, atomically, any fixed/linked group it belongs to) to its stable base version on the next update, while other prerelease packages stay on their line. The whole-batch `graduate` label still graduates everything. Standing-pr mode only. |
| `prerelease` | string | `"channel:prerelease"` | Label that makes the release a prerelease. In label-trigger mode it needs a bump label too. |
| `skip` | string | `"release:skip"` | Label that stops a merged PR from releasing. Commit-trigger mode only; in label mode, leave off the bump label instead. |
| `immediate` | string | `"release:immediate"` | Label to bypass the standing PR for one merge — triggers a direct release. Standing-pr mode only. |
| `retry` | string | `"release:retry"` | Label to retry a failed publish by re-applying it to a merged standing PR. Standing-pr mode only. |
| `previewNotes` | string | `"release:preview-notes"` | Label on the standing PR that generates LLM release notes on demand into an editable region in the PR body, for review and editing before merge. Standing-pr mode only. |
| `major` | string | `"bump:major"` | Label to force a major bump |
| `minor` | string | `"bump:minor"` | Label to force a minor bump |
| `patch` | string | `"bump:patch"` | Label to force a patch bump |
| `withPrerequisites` | string | `"release:with-prerequisites"` | Label on the standing PR that also releases the changed prerequisites (transitive internal dependencies) of the targeted/scoped packages — each at its own commit-driven bump. Standing-pr mode only. |

### `ci.standingPr`

Configuration for the standing release PR feature (ci.releaseStrategy: 'standing-pr').

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `branch` | string | `"release/next"` | Branch name for the standing release PR. Each update resets it to the base branch and force-pushes it, so don't commit to it. |
| `title` | string | — | PR title template. Variables: ${count} (publishable package count), ${version} (the first publishable package's new version), ${tag} (version with tag prefix). Also the release commit's subject, so it must match a release.ci.skipPatterns entry and carry no CI-skip marker. A title with a CI-skip marker is replaced by 'chore: release preparation'. So is one the skip patterns miss, if they match 'chore: release preparation'. The run warns either way. Default depends on the versioning strategy: 'chore: release ${tag}' in sync mode, 'chore: release ${count} package(s)' otherwise. |
| `labels` | `string[]` | `["release"]` | Labels to apply to the standing release PR. Don't include bump, channel, scope or release labels: the standing PR reads its own labels as release overrides. |
| `deleteBranchOnMerge` | boolean | `true` | Whether to auto-delete the release branch after the PR is merged. Publish keeps it if an update has moved it since the merge, or if the merged PR's head commit can't be read. |
| `mergeMethod` | `"merge"` \| `"squash"` \| `"rebase"` | `"merge"` | Merge method for releasekit standing-pr merge. Use 'squash' or 'rebase' so the release commit's subject reaches the base branch, where release.ci.skipPatterns can match it. |
| `minAge` | string | — | Minimum age of the standing PR, counted from when it was first opened, before it can be merged. Duration string, e.g. '6h', '30m', '1d'. Gate enforced via the releasekit/standing-pr commit status check; configure it as a required status check in branch protection to block merges. |
| `minPackages` | integer | — | Minimum number of packages with releasable changes required to create or maintain the standing PR. Below this threshold the PR is closed and no new PR is opened. |
| `selection` | `"streamlined"` \| `"granular"` | `"streamlined"` | How the selection list renders when version.primaryPackages is set. streamlined: one checkbox per primary, coupled members shown read-only in a collapsed pane, and a held-back primary cascades to its unit. granular: every package keeps its own checkbox, nested under its primary, with no cascade. No effect when version.primaryPackages is empty. |
| `combinedChangelogFooter` | boolean | `true` | Append the de-duplicated combined-changelog footer to the standing PR: every change listed once, flat across packages and grouped by change type (Added/Changed/Fixed), breaking changes first. Set false to rely on the per-row changelogs; project-wide (shared) changes still show in their own block. Sync releases, which have no per-row changelogs, always show the footer. |
| `channelToggle` | boolean | `false` | Add a per-row channel toggle to the standing-PR selection list: a nested checkbox under each releasable row to ship a stable package as a prerelease (→ X.Y.Z-next.0 on the `next` dist-tag) or graduate a prerelease package to its stable base — shifting just that package (and its group) without narrowing the release. Off by default so repos that do not need it keep the tight one-line-per-package list. A held-back (unticked) row hides its channel toggle. A sync release, which ships as one unit, instead gets a single graduate-to-stable checkbox under its queued changes when it is on a prerelease line. |
| `summaryTable` | boolean | `false` | Render a collapsed "Version summary" table near the top of the standing PR: one row per publishing package showing its current version, next version, bump magnitude, and dist-tag. A scannable from → to overview (the Dependabot mental model) that complements the interactive checkbox list — which GitHub only renders as a list, never in a table cell. Off by default. |

#### `ci.standingPr.authorization`

Restrict who can steer the standing PR — its selection checkboxes, per-row channel toggles, release labels, and merge. Omit to allow anyone with the GitHub permission GitHub itself requires for each action.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `requiredPermission` | `"admin"` \| `"maintain"` \| `"write"` | `"admin"` | Minimum repository permission an actor needs to steer the standing PR — tick/untick selection checkboxes, flip per-row channel toggles, apply release labels, and (with branch protection) merge. Default: admin. |
| `allowedActors` | `string[]` | — | Extra actors authorized regardless of permission level: GitHub usernames, or "@org/team-slug" to authorize a whole team. Team-membership checks need a token with read:org scope (a PAT or GitHub App), not the default GITHUB_TOKEN; without it, team entries fail closed — the 403 is surfaced as a warning and the actor is not authorized. |
| `enforceMergeAuthor` | boolean | `true` | Refuse to publish the standing PR, or to release from a merged PR, when the actor who merged it is not authorized or cannot be determined (defense-in-depth behind a branch-protection ruleset, which is the primary merge gate). Set false to rely on branch protection alone. |

---

## `release`

Release pipeline automation configuration.


| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `steps` | `string[]` | — | Which steps to run by default. Omitting a step is equivalent to --skip-<step>. Allowed values: `"notes"`, `"publish"`. |

### `release.ci`

CI-specific automation settings.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `skipPatterns` | `string[]` | — | Strings that skip a release, gate run or standing-PR update when found anywhere in the HEAD commit's subject. When unset, only standing-PR updates skip, and only on 'chore: release '. |
| `minChanges` | integer | — | Minimum number of packages with releasable changes required to trigger a release |
| `githubRelease` | boolean | — | Set to false to disable GitHub release creation in CI |
| `notes` | boolean | — | Set to false to disable changelog generation in CI |

---

For the canonical machine-readable schema, see [releasekit.schema.json](https://goosewobbler.github.io/releasekit/schema.json).
