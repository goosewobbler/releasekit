# GitHub Releases

`@releasekit/publish` creates a GitHub Release for each tag it pushes, so nothing is created with `git.push: false` or `--skip-git`. A release that fails to create only warns, since the packages are already published. This guide covers configuration options and how to use LLM-generated prose as the release body.

## Enabling GitHub Releases

GitHub Releases are enabled by default. Requires `GITHUB_TOKEN` with `contents: write` permission.

```json
{
  "publish": {
    "githubRelease": {
      "enabled": true
    }
  }
}
```

To disable:

```json
{
  "publish": {
    "githubRelease": { "enabled": false }
  }
}
```

---

## Release Body (`body`)

Controls what appears in the GitHub Release description.

| Value | Behaviour |
|-------|-----------|
| `"auto"` (default) | Use release notes if [`notes.releaseNotes`](../../../docs/configuration.md#notesreleasenotes) is on, otherwise changelog entries, otherwise GitHub auto-generated notes |
| `"releaseNotes"` | Use release notes, otherwise GitHub auto-generated notes |
| `"changelog"` | Use the formatted changelog entries for this version |
| `"generated"` | GitHub's auto-generated release notes (from merged PRs and commits) |
| `"none"` | No release body |

Release notes reach this step only through `releasekit release` or a standing PR. The standalone `releasekit-publish` doesn't receive them.

```json
{
  "publish": {
    "githubRelease": {
      "body": "releaseNotes"
    }
  }
}
```

---

## Using LLM-Generated Release Notes

To populate the GitHub Release body with LLM-written prose:

**1. Enable the `releaseNotes` LLM task in notes config:**

```json
{
  "notes": {
    "releaseNotes": {
      "llm": {
        "provider": "openai",
        "model": "<your-model>",
        "tasks": { "releaseNotes": true }
      }
    }
  },
  "publish": {
    "githubRelease": {
      "body": "releaseNotes"
    }
  }
}
```

The notes step runs first, the LLM generates prose release notes, and the publish step forwards them to the GitHub Release API.

If `body` is `"auto"` (default), LLM release notes are used automatically when available — no extra config needed.

**2. Optionally write release notes to in-repo files** as well:

```json
{
  "notes": {
    "releaseNotes": {
      "file": { "dir": "release-notes" },
      "llm": {
        "provider": "anthropic",
        "model": "<your-model>",
        "tasks": { "releaseNotes": true }
      }
    }
  }
}
```

When `file.dir` is set, an immutable per-version file is written under that directory (`release-notes/<package>/<version>.md` in a monorepo) in addition to the GitHub Release being populated.

---

## Draft Releases

Releases are created as drafts by default, giving you a chance to review before publishing.

```json
{
  "publish": {
    "githubRelease": {
      "draft": true
    }
  }
}
```

Set `"draft": false` to publish releases immediately.

---

## Prerelease Marking

```json
{
  "publish": {
    "githubRelease": {
      "prerelease": "auto"
    }
  }
}
```

| Value | Behaviour |
|-------|-----------|
| `"auto"` (default) | Marked as prerelease when the version contains a prerelease identifier (e.g. `1.0.0-beta.1`) |
| `true` | Always marked as prerelease |
| `false` | Never marked as prerelease |

---

## Release Title (`titleTemplate`)

Controls the title of each GitHub Release when a package name is resolved from the tag.

```json
{
  "publish": {
    "githubRelease": {
      "titleTemplate": "${packageName}: ${version}"
    }
  }
}
```

| Variable | Value |
|----------|-------|
| `${packageName}` | Original scoped package name, e.g. `@scope/pkg` |
| `${version}` | The package's new version, with a `v` when its tag has one, e.g. `v1.0.0` |

The default produces titles like `@releasekit/version: v1.0.0`. Tags without a package name, e.g. `v1.0.0` or `release-1.0.0`, are used as the title unchanged.

---

## Per-Package Releases

Every tag gets its own GitHub Release by default, so with `version.packageSpecificTags` each package has one.

```json
{
  "publish": {
    "githubRelease": {
      "perPackage": true
    }
  }
}
```

Set `"perPackage": false` to create a release for the first tag only. When there are several tags, its body can't fall back to the changelog, which covers one package.

---

## Excluding Packages from GitHub Releases

Use `skipPackages` to suppress GitHub Release creation for specific packages while still running the full release process (version bump, commit, tag, npm publish) for them. This is useful for internal or utility packages that shouldn't appear in the GitHub Releases UI.

```json
{
  "publish": {
    "githubRelease": {
      "skipPackages": ["@my-org/internal-utils", "@my-org/build-tools"]
    }
  }
}
```

The name as tags spell it also works, e.g. `my-org-internal-utils` for `@my-org/internal-utils`.

Tags are still created for skipped packages — this is required so that changelog range detection works correctly on the next release.

A skipped package's changes are listed in full in the notes of the [primaries that bundle it](../../notes/docs/monorepo.md#bundled-release-notes), instead of linked.

---

## Configuration Reference

Every key and its default is under [`publish.githubRelease`](../../../docs/configuration.md#publishgithubrelease).
