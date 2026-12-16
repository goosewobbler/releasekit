# Getting Started

This guide walks through installing ReleaseKit, verifying your setup with a dry run, and wiring it into CI.

## Prerequisites

- Node.js 22+
- A git repository using [Conventional Commits](https://www.conventionalcommits.org/)
- At least one git tag marking a previous release (e.g. `v0.0.0`), or no tags at all for a first release

---

## 1. Install

Install the unified CLI:

**npm:**

```bash
npm install -g @releasekit/release
```

**pnpm:**

```bash
pnpm add -g @releasekit/release
```

This provides the `releasekit` command. Individual tools (`releasekit-version`, `releasekit-notes`, `releasekit-publish`) are also available if you need them independently. See the [CLI reference](./cli.md) for every command and flag.

---

## 2. Create a config file

Run the init command to create a `releasekit.config.json` with sensible defaults:

```bash
releasekit init
```

`init` also writes `releasekit.versions.json`, which holds each package's current version and the commit of its last release. In a project with releases made by changesets, lerna, release-it, semantic-release, release-please or ReleaseKit, it reads them from the release tags; check the entries it lists, then commit the record in a commit of its own, since no commit that changes it counts towards a release. See [`releasekit init`](cli.md#releasekit-init) for how it reads the tags.

Or create the config manually. The minimal config for a single-package npm project:

> Comments (`//` and `/* … */`) and trailing commas are supported. Name the file `releasekit.config.jsonc` if you want your editor to accept comments without warnings — both filenames are auto-discovered.

```json
{
  "$schema": "https://goosewobbler.github.io/releasekit/schema.json",
  "notes": {
    "changelog": { "mode": "root" }
  },
  "publish": {
    "npm": { "enabled": true }
  }
}
```

For a scoped package (`@scope/name`), add `"access": "public"` — npm defaults scoped packages to restricted:

```json
{
  "publish": {
    "npm": { "enabled": true, "access": "public" }
  }
}
```

The `$schema` line enables autocompletion and validation in editors that support JSON Schema.

### Monorepo

For a monorepo with packages under `packages/`, write a changelog per package:

```json
{
  "$schema": "https://goosewobbler.github.io/releasekit/schema.json",
  "notes": {
    "changelog": { "mode": "packages" }
  },
  "publish": {
    "npm": { "enabled": true }
  }
}
```

---

## 3. Dry run

Before making any real changes, preview what ReleaseKit would do:

```bash
releasekit release --dry-run
```

This runs the full pipeline — version analysis, changelog generation, publish simulation — without writing any files, creating git tags, or publishing packages. Check the output to confirm the version bump and changelog entries look correct.

If nothing is detected, make sure:
- Your commits follow the [Conventional Commits](https://www.conventionalcommits.org/) format (`feat:`, `fix:`, etc.)
- There is at least one commit since the last git tag

---

## 4. First release

When the dry run looks right, run the real thing:

```bash
releasekit release
```

This will:
1. Bump version in `package.json` (and `Cargo.toml` if present)
2. Generate / update `CHANGELOG.md`
3. Create a git commit and tag
4. Publish to npm
5. Push to remote
6. Create a GitHub Release (draft by default)

**npm authentication** — for a local run you need to be logged in to npm:

```bash
npm login
```

Or set `NODE_AUTH_TOKEN` in your environment if you prefer token-based auth:

```bash
NODE_AUTH_TOKEN=npm_... releasekit release
```

**GitHub Release** — set `GITHUB_TOKEN` in your environment:

```bash
GITHUB_TOKEN=ghp_... releasekit release
```

In CI, both tokens are typically available as secrets or via OIDC — see the [CI setup guide](../packages/release/docs/ci-setup.md) for details.

---

## 5. Set up CI

The most common setup releases on every push to `main`. Set `"ci": { "releaseTrigger": "commit" }` in `releasekit.config.json`; the default, `"label"`, releases only PRs with a `bump:*` label. Then copy [`release.yml`](../examples/ci/minimal/release.yml) from [`examples/ci/minimal`](../examples/ci/minimal) into `.github/workflows/`. Its release step:

```yaml
- run: pnpm exec releasekit release
  env:
    GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
```

If you publish with an npm token rather than OIDC, drop its `id-token: write` permission and uncomment its `NODE_AUTH_TOKEN` line.

For other setups, see [`examples/`](../examples/README.md) (which also covers npm instead of pnpm) and the [CI setup guide](../packages/release/docs/ci-setup.md):

- Label-based triggers (release only when a PR has a `bump:patch/minor/major` label)
- npm OIDC trusted publishing (no `NPM_TOKEN` secret required)
- A standing release PR
- PR preview comments
- Prerelease workflows

If you use the [label-based trigger](../packages/release/docs/ci-setup.md#label-based-trigger), create the required `bump:*`, `channel:*`, and `release:skip` labels with `releasekit labels sync` — see [Create the labels](../packages/release/docs/ci-setup.md#create-the-labels).

---

## Next steps

- **[Architecture](./architecture.md)** — pipeline design, mental model, and how everything fits together
- **[Release taxonomy](./release-taxonomy.md)** — groups vs prerequisites vs selection, for monorepos with coupled packages
- **[CI setup guide](../packages/release/docs/ci-setup.md)** — how each CI setup works, including the standing PR; the workflows are in [`examples/`](../examples/README.md)
- **[CLI reference](./cli.md)** — every command and flag
- **[Configuration reference](./configuration.md)** — all `releasekit.config.json` options
- **[Troubleshooting](./troubleshooting.md)** — symptom-indexed error guide
- **[@releasekit/notes — LLM providers](../packages/notes/docs/llm-providers.md)** — add AI-enhanced release notes
- **[@releasekit/publish — GitHub Releases](../packages/publish/docs/github-releases.md)** — release body options
- **[Rust / Cargo guide](./rust.md)** — Rust crate versioning and crates.io publishing
- **[Migration guide](./migration.md)** — from semantic-release or changesets
