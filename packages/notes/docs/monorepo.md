# Monorepo Support

`@releasekit/notes` writes the **changelog** at the repo root, inside each package directory, or both. **Release notes** are a separate artifact: they default to the GitHub release body, with opt-in per-version files that nest by package in a monorepo.

## Changelog Modes

| Mode | Changelog written to |
|------|----------------------|
| `"root"` | `<repo-root>/CHANGELOG.md` |
| `"packages"` | `packages/<name>/CHANGELOG.md` (each package) |
| `"both"` | Both root and per-package |

## Release Notes Files

Release notes don't use changelog modes. They go to the GitHub release body by default; set `releaseNotes.file.dir` for opt-in in-repo files, written one **per version** and nested by package:

```json
{
  "notes": {
    "changelog": { "mode": "packages" },
    "releaseNotes": { "file": { "dir": "release-notes" } }
  }
}
```

```
release-notes/
  @myorg/core/2.0.0.md
  utils/1.1.0.md
```

---

## Root Changelog (aggregated)

In `"root"` or `"both"` mode, the root changelog lists every released package's version. When a run releases more than one package, or any package is scoped, each header names its package:

```markdown
## [@myorg/core@2.0.0] - 2026-03-15

### Added

- New streaming API

## [utils@1.1.0] - 2026-03-15

### Fixed

- Memory leak in event handler
```

Otherwise the header is the version alone, such as `## [2.0.0] - 2026-03-15`.

---

## Per-Package Changelogs

In `"packages"` or `"both"` mode, a separate changelog is written inside each package directory. See [Monorepo Path Configuration](#monorepo-path-configuration) for how it's found.

A scope label that just repeats the package's own name is dropped from that package's changelog. Under `@myorg/utils`, `fix(utils): …` gets no label, and `fix(cli,utils): …` is labelled `cli`. The package's unscoped name, its directory name and any scope that [`version.commitScopes`](../../../docs/configuration.md#version) maps to it all count as repeating it. Lead packages are the ones in `version.primaryPackages`. For the other packages in a lead package's group, the names of the whole group and of other lead packages are dropped too. The root changelog keeps every scope.

Custom file name applies to all packages:

```json
{
  "notes": {
    "changelog": { "mode": "packages", "file": "CHANGES.md" }
  }
}
```

---

## Project-wide changes

Commits that touch no package outside `version.sharedPackages` are project-wide. With `sync: false`:

- **Touching a shared package**, such as a bundled core: every released package's changelog, per-version notes file and release body ends with a `### Project-wide changes` block listing the ones since that package's previous release. A shared package's own block leaves out its own commits.
- **Touching no package**, such as CI or root tooling: only the root changelog lists them.

In those releases, the root changelog lists both kinds once per run, after that run's versions:

```markdown
## [utils@1.1.0] - 2026-03-15

### Fixed

- Memory leak in event handler

## Project-wide changes - 2026-03-15

### Fixed

- Pin the bundled zod copy
```

---

## Bundled release notes

A releasing package in `version.primaryPackages` gets a section in its release notes and GitHub release body for each of its group-mates and internal dependencies that released changes of their own since the primary's previous release (its previous stable release, if any, for a stable release), in this run or an earlier one. Its internal dependencies are its `dependencies`, `peerDependencies` and cargo path dependencies, followed transitively but not through another primary, which is never bundled.

```markdown
### @myorg/utils 1.1.0 → 1.2.0

#### Fixed

- Memory leak in event handler
```

A stable release's notes list a package's prereleases under the stable version they became, so `3.0.0-next.1`, `3.0.0-next.2` and `3.0.0` read `### @myorg/utils 3.0.0`. A package still on a prerelease keeps its prerelease version.

Releases come from the history of `releasekit.versions.json`. Of a package's releases from before the record, only its last is there, recorded when the record was seeded, and its section can cover the unrecorded ones before it. Releases are kept by path, so a package that moves starts a new history, and one that reuses a removed package's directory takes on that package's releases. Only async and grouped releases bundle, and a primary's first release bundles nothing. Each section groups the package's entries by type, Breaking first. The LLM `enhance` task rewrites the entries, but `categorize` doesn't regroup them. With `categorize` on and `releaseNotes` off, dependency updates move to the primary's own entries, to be [merged into one](./llm-release-notes.md#combining-dependency-updates). When the run also writes the package's own release notes, the section uses their wording. A section leaves out entries the primary already lists, as its own or under Project-wide changes, and those an earlier section lists, so a change to two bundled packages appears once. Group-mates come before dependencies. A version left with no entries isn't bundled. `CHANGELOG.md` stays per package.

A bundled package with a GitHub release of its own is linked instead, with only its breaking changes repeated:

```markdown
### @myorg/utils 1.1.0 → 1.2.0

Release notes: [1.1.0](https://github.com/myorg/repo/releases/tag/utils%40v1.1.0), [1.2.0](https://github.com/myorg/repo/releases/tag/utils%40v1.2.0)
```

To give it no release and bundle its entries in full, list it in [`publish.githubRelease.skipPackages`](../../../docs/configuration.md#publishgithubrelease). Entries are also bundled in full when:

- a version has no tag of its own that starts with the package's name
- it's the package's first recorded release, which can cover unrecorded ones
- the repository isn't on GitHub
- GitHub releases are turned off, in the config or with `--skip-publish` or `--skip-github-release`
- `publish.githubRelease.body` is `none` or `generated`, so the release doesn't have ReleaseKit's notes

The current config and the version's tag decide, so a version that never got a GitHub release links to its tag page. A run with `--skip-git` or `git.push: false` still links, and those links open once the tags are pushed.

When a commit's scope names a primary, or a package in its group, the other primaries' notes leave the entry out. For example, if `cli` and `api` are both primaries that depend on `utils`, a `fix(cli): …` commit that changes `utils` is listed in `cli`'s notes but not in `api`'s. An entry stays in every primary's notes when it has no scope, or when its scope names only shared packages, only primaries that don't bundle the package, or something ReleaseKit can't place. A group-mate's entries always stay in its own primary's notes. Map short scopes to packages with [`version.commitScopes`](../../../docs/configuration.md#version).

Scope labels are shortened as in [per-package changelogs](#per-package-changelogs).

---

## CLI Flags

`--changelog-mode` overrides the configured changelog location. Every flag is in the [CLI reference](../../../docs/cli.md#releasekit-notes-generate).

```bash
releasekit-notes --changelog-mode packages
```

---

## Monorepo Path Configuration

Each per-package changelog goes in its package's own directory. ReleaseKit looks in one parent directory, taken from the first glob in `pnpm-workspace.yaml` or the `package.json` workspaces (`packages/*` gives `packages`), and finds each package there by the `name` in its `package.json` or by directory name.

- A package anywhere else is skipped, with a `Could not find directory for package` message.
- A repo with neither file gets no per-package changelogs. Use `"root"` mode there.

To use another directory, set `monorepo.packagesPath`, relative to `rootPath` (the directory the command runs in by default):

```json
{
  "monorepo": {
    "packagesPath": "libs"
  },
  "notes": {
    "changelog": { "mode": "both" }
  }
}
```

---

## LLM with Monorepo

LLM tasks run for each package separately, up to `concurrency` packages at once (default: `5`):

```json
{
  "notes": {
    "changelog": { "mode": "packages" },
    "releaseNotes": {
      "llm": {
        "provider": "openai",
        "model": "<your-model>",
        "concurrency": 5,
        "tasks": { "enhance": true }
      }
    }
  }
}
```
