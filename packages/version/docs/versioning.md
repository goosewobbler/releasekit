# Versioning Strategies and Concepts

`releasekit-version` offers flexible ways to determine the next version for your project based on its history and your configuration.

## How the Next Version is Calculated

The tool decides the version bump (e.g., patch, minor, major) from your Git history using Conventional Commits:

### Conventional Commits

`releasekit-version` analyzes the commits since the package's [last release](#version-source-selection) with the [conventional-commits](https://www.conventionalcommits.org/) specification to determine the bump:

-   **Patch (1.2.3 -> 1.2.4):** `fix:`, `perf:` and `revert:`.
-   **Minor (1.2.3 -> 1.3.0):** `feat:`.
-   **Major (1.2.3 -> 2.0.0):** a `!` before the colon, such as `feat!:`, or a `BREAKING CHANGE:` footer. Before 1.0 a breaking change bumps the minor instead (0.2.3 -> 0.3.0), unless [`version.zeroMajor`](../../../docs/configuration.md#versionzeromajor) is `"strict"`.

Other types don't release anything with the default preset. With `angular` they bump the patch.

The preset used for analysis is set with `version.preset` in `releasekit.config.json`: `conventionalcommits` (the default) or `angular`.

**Format:** `<type>(<scope>): <subject>`

`<scope>` is optional.

**Example Commit Types:**

-   `feat:` (new feature for the user)
-   `fix:` (bug fix for the user)
-   `docs:` (changes to the documentation)
-   `style:` (formatting, missing semi-colons, etc; no production code change)
-   `refactor:` (refactoring production code, e.g. renaming a variable)
-   `test:` (adding missing tests, refactoring tests; no production code change)
-   `chore:` (updating build tasks etc; no production code change)

**References:**

-   [https://www.conventionalcommits.org/](https://www.conventionalcommits.org/)
-   [https://github.com/conventional-changelog/conventional-changelog](https://github.com/conventional-changelog/conventional-changelog)

## Package Type Support

`releasekit-version` updates the version in `package.json`, `Cargo.toml` and `pubspec.yaml`. See the [Rust](../../../docs/rust.md) and [Dart](../../../docs/dart.md) guides for how each is discovered.

### Packages With Several Manifests

When a directory has a `package.json` beside a `Cargo.toml` or `pubspec.yaml`, they're one package, and all its manifests get the same version.

## Version Source Selection

Each package's version and last release come from its entry in `releasekit.versions.json`: the version, and the commit the release was computed at.

1. The next version is bumped from the entry's version. A package without an entry starts from its first enabled ecosystem's manifest version, else `0.1.0`.
2. The commits counted are those in the package's paths after the entry's commit. A commit that changes `releasekit.versions.json` doesn't count, since it records a release; a run warns about one that changes other files too, such as a squash-merged PR with a hand edit of the record. A stable release after prereleases counts from the last stable release, and a package without an entry counts its whole history.
3. Ranges count a pull request's own commits, not its merge commit, so use squash or rebase merges, or give the branch's commits conventional messages. A merge commit with a conventional subject (GitHub's "Pull request title" merge message) whose branch commits aren't conventional gets a warning.

The version step fails in a project without `releasekit.versions.json`. `releasekit init` writes it, with an entry for each package it finds a release tag for.

## Package Targeting in Monorepos

In a monorepo, `version.packages` lists the packages to version and `version.skip` the ones to leave out. Without `packages`, every package the workspace has is versioned, except [private npm packages](../../../docs/configuration.md#version).

```json
{
  "version": {
    "packages": ["@mycompany/*", "packages/legacy"],
    "skip": ["@mycompany/internal-*"]
  }
}
```

| Pattern | Example | `packages` | `skip` |
|---------|---------|:---:|:---:|
| Package name | `@mycompany/core` | ✓ | ✓ |
| Name glob | `@mycompany/*`, `test-*` | ✓ | ✓ |
| Directory or directory glob | `packages/core`, `packages/*` | ✓ | |

`skip` wins over `packages`. If `packages` matches nothing, the run fails with `No packages found in workspace`.

## Tag Templates and Configuration

Three options in the `version` block of `releasekit.config.json` decide how tags are named:

- **versionPrefix**: the `${prefix}` value (default: `"v"`). Set `""` for tags like `1.2.3`.
- **packageSpecificTags**: tag each package separately (default: `false`).
- **tagTemplate**: the tag format. Defaults to `${packageName}@${prefix}${version}` with `packageSpecificTags`, otherwise `${prefix}${version}`.

### Available Template Variables

- `${prefix}`: the value of `versionPrefix`
- `${version}`: the new version
- `${packageName}`: the sanitized package name (`@scope/pkg` becomes `scope-pkg`)
- `${fullPackageName}`: the name as published (`@scope/pkg`)
- `${unscopedPackageName}`: the name without its scope (`pkg`)

The package-name variables are empty in sync mode without `packageSpecificTags`, where one tag covers every package.

A `tagTemplate` must end with `${version}` with no version before it, and with `packageSpecificTags: true` it must contain a package-name variable, or every package would get the same tag. Config loading fails otherwise.

### Examples

| Config | Tags |
|--------|------|
| Defaults | `v1.2.3` |
| `"versionPrefix": ""` | `1.2.3` |
| `"tagTemplate": "release-${version}"` | `release-1.2.3` |
| `"packageSpecificTags": true` | `scope-pkg@v1.2.3`, one per package |
| `"packageSpecificTags": true, "tagTemplate": "${packageName}-${prefix}${version}"` | `scope-pkg-v1.2.3`, one per package |

The next release finds the previous one by the same tag format, so changing it means tagging the last release under the new name.

### Behaviour in Different Modes

- **Sync mode**: one tag for the release, or one per package with `packageSpecificTags`. A single-package repo with `packageSpecificTags` gets `pkg@v1.2.3`.
- **Async mode and groups**: one tag per released package. In a monorepo, set `packageSpecificTags` so packages don't share tag names.

### `Your tagTemplate contains a package-name variable but no package name is available`

One sync tag covers every package, so it has no package name to use. Set `"packageSpecificTags": true` to tag each package, or remove the variable from `tagTemplate`.

### Commit Message Templates

`commitMessage` takes `${version}` and `${packageName}`; see [`version`](../../../docs/configuration.md#version). Keep the `chore: release ` prefix, which standing-PR mode uses to recognise release commits.

## Monorepo Versioning Modes

`sync` and `version.groups` in `releasekit.config.json` choose how a monorepo's packages are versioned: all together, in declared groups, or each on its own.

### Sync Mode (`sync: true`)

This is the default.

-   **Behaviour:** The tool calculates one bump from the whole history and applies the version to every package.
-   **Tags:** One tag from `tagTemplate`, such as `v1.2.3`. With `packageSpecificTags`, one per package, such as `scope-pkg@v1.2.3`.
-   **Use case:** Packages that are tightly coupled and always release together.

### Groups (`sync: false` with `groups`)

Each declared group releases together, and every other package releases on its own, as in async mode. See [`version.groups`](../../../docs/configuration.md#versiongroups).

### Async Mode (`sync: false`)

-   **Behaviour:** Each package gets its own bump from the commits that touch it, and a package with no releasable commits isn't released.
-   **Tags:** One per released package. One release commit covers the batch.
-   **Targeting:** `--target <names>` limits the run to matching packages, still respecting `skip`. `--include-prerequisites` adds their [internal dependencies that have unreleased changes](../../../docs/release-taxonomy.md).
-   **Use case:** Packages that are versioned independently.

`releasekit-version` writes the manifests and the version record and reports the commit message and tags. `releasekit-publish` and `releasekit release` make the commit and the tags.

## Prerelease Handling

`releasekit-version` provides flexible handling for prerelease versions, allowing both creation of prereleases and promotion to stable releases.

### Creating Prereleases

Use the `--prerelease` flag with an identifier to create a prerelease version:

```bash
# Create a beta prerelease
pnpm exec releasekit-version --bump minor --prerelease beta
# or: npx releasekit-version --bump minor --prerelease beta
# Result: 1.0.0 -> 1.1.0-beta.0
```

You can also set a default prerelease identifier in your `releasekit.config.json`:

```json
{
  "version": {
    "prereleaseIdentifier": "beta"
  }
}
```

### Promoting Prereleases to Stable Releases

A prerelease stays on its line until you graduate it. `--bump` moves it along the line:

| From | Command | Result |
| --- | --- | --- |
| `1.0.0-beta.1` | (from commits) | `1.0.0-beta.2` |
| `1.0.0-beta.1` | `--bump major` | `2.0.0-beta.0` |
| `1.0.0-beta.1` | `--stable` | `1.0.0` |

`--stable` drops the prerelease part and ignores any `--bump`. Packages that are already stable are skipped, unless you also pass `--bump`.

### First Releases (no entry)

When a package has no entry in the version record, ReleaseKit takes the version in its manifest as the **floor** and bumps **up** from it. Two things on a first release surprise people:

**Graduating to a stable `X.Y.Z`.** A stable release graduates a *prerelease* floor to its stable form and ignores the bump — but if the floor is *already* stable there is nothing to graduate, so the bump is applied and the result overshoots:

| Manifest floor | Stable release | Result |
| --- | --- | --- |
| `1.0.0-next.0` | `--bump major --stable` | `1.0.0` (graduated; bump ignored) |
| `1.0.0` | `--bump major --stable` | `2.0.0` — overshoot |
| `1.0.0` | `--bump patch --stable` | `1.0.1` — overshoot |

So to publish a first stable release as exactly `X.Y.Z`, stage the manifest at `X.Y.Z-next.0` and graduate — not at a bare `X.Y.Z`.

**Starting a prerelease line at `.0`.** `--bump prerelease` only *increments* an existing prerelease counter, so it cannot produce `…-next.0` from a `…-next.0` floor — it steps to `.1`. To land the first published prerelease on `X.Y.Z-<id>.0`, set the floor *below* it and bump up:

| Manifest floor | Prerelease release | Result |
| --- | --- | --- |
| `1.0.0-next.0` | `--bump prerelease` | `1.0.0-next.1` |
| `0.0.1` | `--bump premajor --prerelease next` | `1.0.0-next.0` |

After the first release its entry becomes the floor; subsequent prereleases increment normally (`next.1`, `next.2`, …) and `--stable` graduates the line when ready.

A stable-floor overshoot fails the run unless [`version.allowFirstBump`](../../../docs/configuration.md#version) is set or `--allow-first-bump` is passed; staging at `X.Y.Z-next.0` avoids it. See also [`--stable`](../../../docs/cli.md) and [`version.zeroMajor`](../../../docs/configuration.md#versionzeromajor) for related pre-1.0 behaviour.