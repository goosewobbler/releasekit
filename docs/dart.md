# Dart / pub.dev Setup

This guide covers configuring releasekit for Dart and Flutter projects that publish to [pub.dev](https://pub.dev). It applies whether you have a single package, a multi-package Dart workspace, or a mixed npm + Dart monorepo.

See [configuration.md](./configuration.md) for the full config reference.

---

## What's supported

- `pubspec.yaml` version bumping driven by conventional commits — **comments and formatting are preserved** (only the `version:` line is rewritten, including any inline comment)
- Per-package git tags (via `version.packageSpecificTags`)
- Publishing to pub.dev with `dart pub publish` — or `flutter pub publish` for Flutter packages (auto-detected from a `flutter` SDK constraint in the pubspec's `environment`)
- Token auth via `PUB_TOKEN`, or pub.dev's OIDC automated publishing in a workflow that a tag push starts
- Custom/private registries via `publish_to` in `pubspec.yaml`
- A pubspec with `publish_to: none` or no `version` (a Dart workspace root or app manifest) is never bumped or published
- Idempotent publish: versions already on pub.dev are skipped both before publish (via the pub.dev REST API) and after (via error pattern matching)
- Post-publish verification: polls pub.dev until the new version is visible, and warns if it never is
- Explicit publish order override (`publish.pub.publishOrder`)
- `--force` is passed so publishing is non-interactive in CI
- Transient registry errors (timeouts, 5xx, connection resets) are auto-retried per package

## What's not supported

- **Automatic dependency-graph ordering** — unlike the Cargo workspace topological sort, releasekit does not infer publish order from Dart path/workspace dependencies. If one package must publish before another, set `publish.pub.publishOrder` explicitly.
- **Flutter build numbers** — a bump drops the `+N` part of the version, so `1.0.0+7` becomes `1.0.1`.
- **A package's first version** — pub.dev automates existing packages only, so publish the first version yourself with `dart pub publish`.

---

## Quickstart — Dart-only repo

Minimum `releasekit.config.json`:

```json
{
  "$schema": "https://goosewobbler.github.io/releasekit/schema.json",
  "version": {
    "pub": {
      "enabled": true
    }
  },
  "publish": {
    "pub": {
      "enabled": true
    }
  }
}
```

With `version.packages` unset, releasekit versions every Dart package it discovers in the repo. A single-package repo with nested packages, such as examples, should set `"packages": ["./"]` or mark them `publish_to: none`. The repo doesn't need a `package.json`.

`version.pub.enabled` and `publish.pub.enabled` both default to `true`, so those keys are optional but make intent explicit. Set `publish.pub.enabled` to `false` to version and tag without publishing to pub.dev.

Then set up [authentication](#auth).

---

## Quickstart — mixed npm + Dart monorepo

List npm and Dart package directories together in `version.packages`:

```json
{
  "$schema": "https://goosewobbler.github.io/releasekit/schema.json",
  "version": {
    "packages": ["packages/js-lib", "packages/cli", "packages/dart-core", "packages/flutter-widget"]
  },
  "publish": {
    "npm": {
      "enabled": true
    },
    "pub": {
      "enabled": true
    }
  }
}
```

releasekit discovers a Dart package from its `pubspec.yaml`, within your `pnpm-workspace.yaml` globs if you have one. A `pubspec.yaml` beside a `package.json` is versioned with that npm package, which is only discovered when the repo has a root `package.json`. With `version.pub.enabled: false` it's neither versioned nor published.

---

## Config reference

The Dart keys are [`version.pub`](./configuration.md#versionpub), [`publish.pub`](./configuration.md#publishpub) and [`publish.verify.pub`](./configuration.md#publishverifypub) in the configuration reference.

---

## Auth

releasekit runs `dart pub publish` in the job that releases, and authenticates with `PUB_TOKEN` when it's set. pub.dev's keyless OIDC publishing works only in a workflow started by pushing a tag, and rejects the publish from a push to `main` or a merged PR, which is where releasekit usually runs.

### Option 1 — token from a Google Cloud service account

pub.dev accepts short-lived identity tokens from a [service account](https://dart.dev/tools/pub/automated-publishing#publish-from-anywhere-using-a-service-account). On the package's **Admin** page, under **Automated publishing**, enable **publishing with Google Cloud Service account** and enter the account's email. Then mint a token in the release job, using [workload identity federation](https://github.com/google-github-actions/auth) so there's no key to store:

```yaml
- id: gcp
  uses: google-github-actions/auth@v3
  with:
    workload_identity_provider: ${{ vars.GCP_WORKLOAD_IDENTITY_PROVIDER }}
    service_account: ${{ vars.GCP_SERVICE_ACCOUNT }}
    token_format: id_token
    id_token_audience: https://pub.dev
    id_token_include_email: true
    create_credentials_file: false

- uses: goosewobbler/releasekit@v0
  with:
    mode: release
  env:
    PUB_TOKEN: ${{ steps.gcp.outputs.id_token }}
```

The job needs `id-token: write`. Before publishing, releasekit registers the token with `dart pub token add https://pub.dev --env-var PUB_TOKEN`.

### Option 2 — publish from the tag with OIDC

Let releasekit version and tag, and let the tag start pub.dev's own workflow:

1. Set `publish.pub.enabled` to `false`, so releasekit only versions, tags and creates the GitHub release.
2. Choose tags that pub.dev accepts. Its tag patterns allow letters, digits and `-._/`, so the default `v{{version}}` works, but `packageSpecificTags` needs a `tagTemplate` without `@`, such as `"${unscopedPackageName}-${prefix}${version}"`.
3. Push the tags as something other than `GITHUB_TOKEN`, whose pushes don't start workflows: pass a deploy key to the action's `ssh-key` input, or a GitHub App's token to its [`github-token` input](./action.md#required-permissions-and-env). If your workflow does its own checkout, give the key or token to `actions/checkout`.
4. Leave `[skip ci]` out of [`version.commitMessage`](./configuration.md#version), since GitHub then skips the tag's workflow too.
5. On pub.dev, enable **publishing from GitHub Actions** with your repository and the tag pattern, and add the [workflow that pub.dev documents](https://dart.dev/tools/pub/automated-publishing#configuring-a-github-action-workflow-for-publishing-to-pub-dev).

---

## Publish ordering

releasekit does **not** infer Dart dependency order automatically. Packages publish in discovery order unless you set `publish.pub.publishOrder`:

```json
{
  "publish": {
    "pub": {
      "enabled": true,
      "publishOrder": ["my_core", "my_widgets", "my_app"]
    }
  }
}
```

Packages listed in `publishOrder` are published in that order; any not listed are appended after. Use this when one package depends on another being available on pub.dev first.

---

## GitHub Actions workflow

Add the Dart SDK to a release job that uses the [ReleaseKit action](./action.md), with the token step from [Auth](#auth):

```yaml
- uses: dart-lang/setup-dart@v1

- uses: goosewobbler/releasekit@v0
  with:
    mode: release
  env:
    PUB_TOKEN: ${{ steps.gcp.outputs.id_token }}
```

For **Flutter** packages, use `subosito/flutter-action@v2`, which provides both `flutter` and `dart`.

---

## Edge cases and troubleshooting

**`dart: command not found`**

The Dart SDK is not pre-installed on GitHub-hosted runners. Add the `dart-lang/setup-dart@v1` step before releasekit runs (see the workflow example above). For Flutter packages, use `subosito/flutter-action@v2` instead — it provides both `flutter` and `dart`.

**Dart vs Flutter**

The publish command is chosen per package: if the pubspec's `environment` includes a `flutter` SDK constraint, releasekit runs `flutter pub publish`; otherwise `dart pub publish`. No configuration is needed.

**Private registries / `publish_to`**

A package with `publish_to: none` is skipped entirely. A package with a custom `publish_to` (a private registry) is published to that server, without the already-published check, which only covers pub.dev. Verification still polls pub.dev, so turn it off with `publish.verify.pub.enabled: false`.

**Publish verification takes hours**

A package that never becomes visible holds the job for about four hours with the defaults: 10 checks, waiting 30 seconds after the first and twice as long after each. Verification only warns, so lower `publish.verify.pub.maxAttempts` to give up sooner.

**Re-running a partially failed release**

Re-running is safe. releasekit checks pub.dev before each publish via the REST API, and also catches the "already published" error from `dart pub publish` itself. Both paths mark the package as skipped rather than failing the pipeline. Transient registry errors are auto-retried per package before the stage fails, so a brief pub.dev blip rarely needs a manual re-run.

**`pubspec.yaml` parse errors**

A malformed or comment-only `pubspec.yaml` produces a clear `PUBSPEC_YAML_ERROR` rather than a cryptic failure. Ensure each package's pubspec has a `name` and `version`.
