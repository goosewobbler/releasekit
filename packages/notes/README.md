# @releasekit/notes

> [!WARNING]
> 🚧 **Pre-1.0.0** — ReleaseKit is evolving fast and **💥 breaking changes are common**; it's **not production-ready** until `v1.0.0`. Pin exact versions. See the [main README](../../README.md) for details.

[![@releasekit/notes](https://img.shields.io/badge/@releasekit-notes-9feaf9?labelColor=1a1a1a&style=plastic)](https://www.npmjs.com/package/@releasekit/notes)
[![Version](https://img.shields.io/npm/v/@releasekit/notes?color=28a745&labelColor=1a1a1a)](https://www.npmjs.com/package/@releasekit/notes)
[![Downloads](https://img.shields.io/npm/dw/@releasekit/notes?color=6f42c1&labelColor=1a1a1a)](https://www.npmjs.com/package/@releasekit/notes)

**Changelog and release notes generation from conventional commits**

Generates CHANGELOG.md and release notes from `@releasekit/version` output, with flexible templating and optional LLM-enhanced release notes.

## Features

- 📝 **Conventional changelog** — Keep a Changelog, Angular, or custom format
- 🤖 **LLM-enhanced release notes** — enhance descriptions, summarize, categorize, or generate prose; `CHANGELOG.md` stays commit-derived
- 🎨 **Flexible templating** — Liquid, Handlebars, or EJS; single-file or composable layout
- 📦 **Monorepo support** — root aggregation, per-package changelogs, or both
- 🔀 **Changelog + release notes** — a cumulative `CHANGELOG.md` and per-release notes (GitHub release body, or opt-in per-version files), configured independently
- 🙌 **Contributor credits** — thank PR authors on their entries and list a release's contributors
- 🔍 **Dry-run mode** — preview without writing files

## Installation

**npm:**

```bash
npm install -g @releasekit/notes
```

**pnpm:**

```bash
pnpm add -g @releasekit/notes
```

> **Note:** ESM only. Requires Node.js 22.12+.

## Quick Start

```bash
# Pipe from @releasekit/version
releasekit-version --json | releasekit-notes

# From a file
releasekit-notes --input version-data.json

# Preview without writing
releasekit-notes --dry-run

# With LLM-enhanced release notes
releasekit-notes --input version-data.json \
  --release-notes-dir release-notes \
  --llm-provider openai \
  --llm-model gpt-4o-mini \
  --llm-tasks enhance,summarize
```

## CLI Reference

The commands are in the [CLI reference](../../docs/cli.md#releasekit-notes): [`generate`](../../docs/cli.md#releasekit-notes-generate) (the default), [`auth`](../../docs/cli.md#releasekit-notes-auth-provider) and [`providers`](../../docs/cli.md#releasekit-notes-providers).

## Configuration

All options live under the `notes` key in `releasekit.config.json`:

```json
{
  "$schema": "https://goosewobbler.github.io/releasekit/schema.json",
  "notes": {
    "changelog": {
      "mode": "root",
      "file": "CHANGELOG.md",
      "templates": {
        "path": "./templates/changelog/",
        "engine": "liquid"
      }
    },
    "releaseNotes": {
      "llm": {
        "provider": "openai",
        "model": "gpt-4o-mini",
        "tasks": {
          "enhance": true,
          "summarize": true
        }
      }
    }
  }
}
```

`changelog` and `releaseNotes` are configured independently. Set either to `false` to disable it entirely.

## Contributor credits

Set `notes.releaseNotes.contributors` to credit the authors of the PRs that changes shipped through. `{}` enables both per-entry thanks and a contributors list:

```json
{
  "notes": {
    "releaseNotes": {
      "contributors": {
        "thanks": { "text": ", thank you ${author}" },
        "list": { "title": "Contributors" },
        "exclude": ["some-login", "external-bot-*"]
      }
    }
  }
}
```

The default thanks text is `, thank you ${author}` and the default list title is `Contributors`; the example shows both explicitly. Set `thanks: false` or `list: false` to disable only that output. `${author}` expands to the PR author's `@username`.

Credits apply to GitHub release bodies and release-notes files. Thanks go after an entry's description and before its refs, and skip maintainers whose GitHub `author_association` is `OWNER`, `MEMBER`, or `COLLABORATOR`. The list comes after the release entries and before its links section, includes maintainers, and deduplicates authors in order of first appearance. LLM-generated release prose gets only the list appended, with no inline thanks, including in the project-wide and bundled sections beside it. Bots, excluded usernames or globs, and entries without a PR are not credited. In a standing PR or release draft body the notes show the author's `\@username`, so writing the body pings nobody; the published release shows the same text.

An org member whose membership is private reads as `CONTRIBUTOR` to a token that can't see it, including a workflow's `GITHUB_TOKEN`, so CI thanks them on every entry. They can make their membership public, or you can list them in `exclude`, which also leaves them out of the contributors list.

Lookup needs `GITHUB_TOKEN` or `GH_TOKEN`; without either, ReleaseKit warns and renders no credits. It works without an LLM and shares each PR lookup with `llm.context.pullRequests` when both are enabled. Custom release-notes templates receive each credited entry's `author` and the version's `contributors` array; see the [templates guide](./docs/templates.md).

## LLM Providers

LLM configuration lives under `notes.releaseNotes.llm`:

| Provider | Key | Auth |
|----------|-----|------|
| OpenAI | `openai` | `OPENAI_API_KEY` or `releasekit-notes auth openai` |
| Anthropic | `anthropic` | `ANTHROPIC_API_KEY` or `releasekit-notes auth anthropic` |
| Ollama | `ollama` | None (local) |
| OpenAI-compatible | `openai-compatible` | Varies — set `baseURL` and `apiKey` |

### LLM Tasks

| Task | What it does |
|------|-------------|
| `enhance` | Rewrites each entry description in the release notes to be clearer |
| `summarize` | Generates a one-paragraph summary of the release |
| `categorize` | Groups entries into semantic categories (default set: New, Changed, Fixed, Developer); breaking entries lead under Breaking |
| `releaseNotes` | Generates full prose release notes (use as GitHub release body) |

## Templates

### Built-in Templates

| Name | Engine | Description |
|------|--------|-------------|
| `keep-a-changelog` | Liquid | [Keep a Changelog](https://keepachangelog.com) format (default) |
| `angular` | Handlebars | Angular-style changelog |
| `github-release` | EJS | GitHub release notes format |

### Custom Templates

```bash
# Single file
releasekit-notes --template ./my-changelog.liquid

# Composable directory (document + version + entry)
releasekit-notes --template ./templates/
```

See **[Templates guide](./docs/templates.md)** for the full template context reference and authoring guide.

## Monorepo Support

```bash
# Root changelog only (aggregates all packages)
releasekit-notes --changelog-mode root

# Per-package changelogs
releasekit-notes --changelog-mode packages

# Both root and per-package
releasekit-notes --changelog-mode both
```

See **[Monorepo guide](./docs/monorepo.md)** for details on file placement and aggregation behaviour.

## Programmatic API

`@releasekit/notes` can be used as a library in Node.js code.

### With a `VersionOutput` object (recommended)

When integrating with `@releasekit/version` programmatically, pass the typed output directly — no JSON round-trip needed:

```ts
import { versionOutputToChangelogInput, runPipeline, loadConfig } from '@releasekit/notes';
import type { VersionOutput } from '@releasekit/version';

// versionOutput comes from getJsonData() after running VersionEngine
const input = versionOutputToChangelogInput(versionOutput);

const config = loadConfig('/path/to/project');
const result = await runPipeline(input, config, /* dryRun */ false);

// result.packageNotes — per-package rendered markdown, keyed by package name
// result.releaseNotes — per-package release notes (when configured)
// result.files        — file paths written to disk
```

### From JSON

When reading version output from a file or stdin:

```ts
import {
  parseVersionOutput,      // from a JSON string
  parseVersionOutputFile,  // from a file path
  parseVersionOutputStdin, // from stdin
  runPipeline,
  loadConfig,
} from '@releasekit/notes';

const input = parseVersionOutputFile('./version-output.json');
const config = loadConfig();
const result = await runPipeline(input, config, false);
```

### Key exports

| Export | Description |
|--------|-------------|
| `versionOutputToChangelogInput(data)` | Transform a `VersionOutput` to `ChangelogInput` directly |
| `parseVersionOutput(json)` | Parse a JSON string into `ChangelogInput` |
| `parseVersionOutputFile(path)` | Read a file and parse it into `ChangelogInput` |
| `parseVersionOutputStdin()` | Read stdin and parse it into `ChangelogInput` |
| `runPipeline(input, config, dryRun)` | Run the full notes pipeline (templates, LLM, file writes) |
| `loadConfig(projectDir?, configFile?)` | Load `notes` config from `releasekit.config.json` |

## Documentation

**Getting Started**
- [Configuration reference](../../docs/configuration.md#notes) — all `notes.*` options
- [LLM providers](./docs/llm-providers.md) — provider setup, auth, tasks, prompt customisation

**Guides**
- [LLM-enhanced release notes](./docs/llm-release-notes.md) — full guide to LLM tasks, categories, output rendering
- [Templates](./docs/templates.md) — custom template authoring and context reference
- [Monorepo](./docs/monorepo.md) — per-package and root output modes

## License

MIT
