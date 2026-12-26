# Contributing to ReleaseKit

Thank you for your interest in contributing! This guide covers everything you need to get started.

## Prerequisites

- **Node.js** 22.12 or later
- **pnpm** 12 ([installation](https://pnpm.io/installation))
- **Git**
- **Rust + Cargo** — only needed if working on Cargo.toml support in `@releasekit/version` or
  `@releasekit/publish`

## Setup

```bash
git clone https://github.com/goosewobbler/releasekit.git
cd releasekit
pnpm install
pnpm build
pnpm test
```

All packages live under `packages/`. The monorepo is managed with pnpm workspaces and Turborepo.

## Development Workflow

### Branch naming

| Prefix | Use for |
|--------|---------|
| `feature/` | New features |
| `fix/` | Bug fixes |
| `docs/` | Documentation only changes |
| `refactor/` | Code changes that don't affect behaviour |
| `chore/` | Build, CI, dependency updates |
| `test/` | Test additions or corrections |

Examples: `feature/cargo-workspace-support`, `fix/version-tag-not-found`, `docs/publish-readme`

### Working on a specific package

```bash
# Build one package and its dependencies
pnpm turbo run build --filter=@releasekit/version

# Run tests for one package
pnpm --filter @releasekit/version test

# Watch mode during development
pnpm --filter @releasekit/version dev
```

## Commit Conventions

This project uses [Conventional Commits](https://www.conventionalcommits.org/). All commit
messages must follow the format:

```
type(scope): short description

Optional body

Optional footer(s)
```

**Types:** `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`,
`revert`, `e2e`

**Scopes:** optional, and usually the package name: `version`, `notes`, `publish`, `release`, `config`, `core`,
`forge`, `git`. Others in use include `ci`, `action`, `examples` and `deps`.

**Examples:**
```
feat(version): add workspace-level tag template support
fix(publish): retry cargo publish on transient network error
docs(version): add monorepo versioning mode examples
chore(deps): update vitest to v4
```

Breaking changes: append `!` after the scope, e.g. `feat(core)!: rename VersionOutput fields`.

PR titles are validated by the `pr-title.yml` CI workflow. Since PRs are squash-merged, the PR title becomes the final commit message on `main`.

## Coding Standards

### TypeScript

- Strict mode is enabled (`strict: true` in `tsconfig.json`)
- Prefer `type` imports over `import` for type-only uses
- No `any` — use `unknown` and narrow, or define a proper type

### Style

- [Biome](https://biomejs.dev/) formats and lints the repo, and ESLint adds a few rules for `packages/**/*.ts`; the commit hook runs both on staged files
- Run `pnpm lint` before pushing; CI will reject formatting errors

## Testing

- Tests are written with [Vitest](https://vitest.dev/)
- Run the main suite: `pnpm test` (see [Beyond `pnpm test`](#beyond-pnpm-test) for the rest)
- Run a single package: `pnpm --filter @releasekit/version test`
- Only its unit or integration tests: `pnpm --filter @releasekit/version test:unit` or `test:integration`
- Coverage: `pnpm --filter @releasekit/version test:coverage`

All new features and bug fixes should include tests. Test through the path a user hits, such as a CLI command or a
package's exported API, not only the helper underneath. CI fails a pull request that drops a package's coverage below
its threshold.

### Beyond `pnpm test`

`pnpm test` covers most changes. CI also runs slower suites. Run the matching one locally, after `pnpm build`, if you change:

- **the version CLI:** `pnpm --filter @releasekit/version test:integration`
- **the standing-PR flow:** `pnpm --filter @releasekit/release test:integration`
- **the release CLI:** `pnpm test:action:preview` and `pnpm test:action:release`
- **a CLI's behaviour or what a package ships:** `pnpm exec tsx scripts/test-packages.ts` and `pnpm exec tsx scripts/test-e2e.ts`

### Generated files

`releasekit.schema.json` and `docs/configuration.md` are generated from `packages/config/src/schema.ts`. After changing it,
run `pnpm schema:gen && pnpm docs:config` and commit the result. CI fails if either is out of date.

## Pull Request Process

1. Fork the repo and create a branch from `main`
2. Make your changes with appropriate tests
3. Run `pnpm lint && pnpm typecheck && pnpm test` — all must pass
4. Open a PR against `main` using the PR template
5. A maintainer will review and may request changes

PRs are squash-merged. The PR title becomes the squash commit message, so it must follow the
Conventional Commits format.

## Release Process

ReleaseKit releases itself. Each merge to `main` updates the standing release PR on `release/next`, and merging that PR
publishes the release:

1. `@releasekit/version` calculates the next version from commit history and updates package files
2. `@releasekit/notes` generates changelogs
3. `@releasekit/publish` publishes to npm (with OIDC provenance) and creates GitHub releases

## Code of Conduct

This project follows the [Contributor Covenant Code of Conduct](./CODE_OF_CONDUCT.md). By
participating, you agree to uphold its standards. Please report unacceptable behaviour to
[goosewobbler@protonmail.com](mailto:goosewobbler@protonmail.com).
