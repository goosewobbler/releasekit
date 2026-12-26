# LLM-Enhanced Release Notes

The LLM pipeline transforms raw conventional commit entries into polished, user-readable release notes. It can rewrite entry descriptions for clarity, group them into semantic categories, generate scannable `leadIn` phrases for notable features, and produce full prose release notes suitable for a GitHub release body. See [LLM providers](./llm-providers.md) for provider setup and authentication.

---

## Setup

Add an `llm` block under `notes.releaseNotes` in `releasekit.config.json`:

```json
{
  "notes": {
    "releaseNotes": {
      "llm": {
        "provider": "openai",
        "model": "<your-model>",
        "tasks": { "enhance": true, "categorize": true }
      }
    }
  }
}
```

> By default no file is written — the generated content is passed directly to the publish step (e.g. as a GitHub release body). Add a `file` property (`"file": { "dir": "release-notes" }`) to also write an immutable per-version file under that directory.

---

## What the LLM changes

Without LLM, the built-in renderer groups entries by their conventional commit type, breaking changes first:

```markdown
## [2.0.0] - 2026-01-15

### Breaking

- rename connect() to initialize() across public API

### Added

- **ipc**: add triggerDeeplink() for deep link testing
- **ipc**: add mock IPC handler support

### Fixed

- null pointer in renderer process memory management
```

With `enhance + categorize` enabled, the same commits produce:

```markdown
## [2.0.0] - 2026-01-15

### Breaking

- **API rename**: Rename connect() to initialize()

### New

- **Deeplink testing**: Add deep link support via triggerDeeplink()
- **ipc**: Add mock IPC support

### Fixed

- Resolve memory leak in renderer process
```

The LLM rewrites descriptions, groups by user intent instead of commit type, and generates scannable `leadIn` phrases for notable entries.

This applies to release notes only: GitHub release bodies, per-version notes files and the standing PR's notes region. `CHANGELOG.md` always keeps the commit-type form.

---

## Tasks

Four tasks are available. Any combination can be enabled simultaneously.

| Task | What it does | Output location |
|------|-------------|-----------------|
| `enhance` | Rewrites entry descriptions to be clear and user-facing | `entries[].description` (replaced in-place) |
| `categorize` | Groups entries into semantic categories | `sections` in template context |
| `summarize` | Generates a 2–3 sentence release summary | `enhanced.summary` in template context |
| `releaseNotes` | Writes full prose markdown release notes | GitHub release body, and `enhanced.releaseNotes` in template context |

**Recommended starting point:** Enable `enhance` and `categorize` together. They then share [one LLM call](#combined-enhance--categorize) per batch of 30 entries, which also produces `leadIn` phrases. Add `summarize` or `releaseNotes` when you want prose output for GitHub releases.

---

## Task: `enhance`

Rewrites each entry description to be clear, concise, and user-focused.

**Input:** `"fix: npe in auth middleware when token is null"`
**Output:** `"Fix crash during authentication when no token is provided"`

Each entry is its own request. `concurrency` (default: `5`) sets how many run at once, and also how many packages are processed at once, so a monorepo can reach `concurrency` × `concurrency` requests. Lower it if your provider rate-limits you:

```json
{ "concurrency": 3 }
```

It also rewrites [bundled release notes](./monorepo.md#bundled-release-notes), which stay grouped by type even with `categorize` on.

> **Note:** `enhance` alone rewrites descriptions only. Scopes come from `categorize`.

---

## Task: `categorize`

Groups entries into user-friendly categories. The result populates `sections` in the release-notes template context and drives the section layout of the built-in release notes.

### Default categories

When `categories` is not configured, the following defaults are used:

| Name | Description |
|------|-------------|
| `New` | New features and capabilities |
| `Changed` | Changes to existing functionality |
| `Fixed` | Bug fixes |
| `Developer` | Internal changes: CI, tooling, dependencies, refactoring |

The LLM is constrained to these exact names. If the model returns an invalid category, the pipeline sends a follow-up message pointing out the error and asking it to revise — this is called a corrective retry. If every attempt fails, the entries in that request go under `"General"`: a batch of up to 30 in the combined call, or the whole version with `categorize` alone.

### Custom categories

Override the defaults by providing your own category list (shown as `notes.releaseNotes.llm` fragment):

```json
{
  "tasks": { "categorize": true },
  "categories": [
    { "name": "Features", "description": "New user-facing functionality" },
    { "name": "Bug Fixes", "description": "Corrections to existing behaviour" },
    { "name": "Under the Hood", "description": "Internal changes users may not notice" }
  ]
}
```

Each category object:

| Field | Required | Description |
|-------|----------|-------------|
| `name` | yes | Display name used in section headers |
| `description` | yes | Hint sent to the LLM to guide grouping |
| `scopes` | no | Scope values that always map to this category |

### Combining dependency updates

A release can collect many small dependency updates. Within each category, these are merged into one entry by default, so six `Updated …` lines become one:

```markdown
- **Dependencies**: Updated Electron, Biome, ESLint and Vitest (PRs [#982](…), [#1059](…), [#1187](…))
```

An entry counts as a dependency update when its commit type is `chore`, `build` or `ci`, and either its scope is `deps`, `dependencies`, `dependency` or `deps-dev` or its PR comes from the `dependabot` or `renovate` account. A `fix` counts only when it comes from one of those accounts, so a person's `fix(deps)` security patch stays on its own line, and so does an update that Renovate marks `[SECURITY]`. Dependabot doesn't mark its security updates, so those are merged. An entry the model gave a lead-in stays separate too. The PR check needs [`llm.context.pullRequests`](#pr-body-context-contextpullrequests) and a conventional commit subject.

The merged entry takes the first one's place, is labelled with a scope only if all the updates share it, and keeps every entry's PR, closed issues and contributor thanks, but not a `#123` mentioned in its text. Each merge makes one more LLM call, which follows `style`. If it fails, the category's updates stay on their own lines. Breaking entries and changelogs aren't merged. It works on the categories the `categorize` task produces, so it does nothing with `enhance` alone, and a custom template that loops over `entries` instead of `sections` still lists every update.

Dependency updates in a primary's [bundled sections](./monorepo.md#bundled-release-notes) move to its own entries first, so they're merged too, and a section left empty is dropped. Breaking updates stay in their section, and so do those recognised only by their Dependabot or Renovate author. With the `releaseNotes` task on, none of them move, because its prose replaces the primary's own entries.

Set `combineDependencies` to `false` to keep every update on its own line:

```json
{ "notes": { "releaseNotes": { "llm": { "combineDependencies": false } } } }
```

### Category order

Control the render order with `categoryOrder`. Categories not in the list appear after the listed ones. The `Breaking` category always pins first even if omitted.

```json
{
  "llm": {
    "categoryOrder": ["Breaking", "New", "Fixed", "Changed", "Developer"]
  }
}
```

---

## Task: `summarize`

Generates a 2–3 sentence summary of the entire release. The result is available as `enhanced.summary` in the template context. The built-in renderer prints it above the entries, unless `releaseNotes` prose replaces them.

```json
{ "tasks": { "summarize": true } }
```

---

## Task: `releaseNotes`

Generates complete prose markdown release notes for the version — suitable for a GitHub release body. It becomes the GitHub release body unless `publish.githubRelease.body` is `"changelog"`, `"generated"` or `"none"`.

```json
{ "tasks": { "releaseNotes": true } }
```

No `file` is needed for this task: the text reaches the GitHub release without it.

---

## Combined enhance + categorize

When both `enhance: true` and `categorize: true` are set, the pipeline runs a single `enhanceAndCategorize` call that returns:

- Rewritten `description` for each entry
- Assigned `category`
- Assigned `scope` (or `null`)
- `leadIn` phrase (or `null`)

Use the `enhanceAndCategorize` key in `prompts.instructions` to customise this combined call:

```json
{
  "llm": {
    "prompts": {
      "instructions": {
        "enhanceAndCategorize": "Prefer 'New' over 'Changed' for purely additive changes."
      }
    }
  }
}
```

---

## Breaking change handling

Any entry with `breaking: true`, which only its commit can set, is moved to a `Breaking` category by the built-in markdown renderer at render time, regardless of which category the LLM assigned it to. The model is never offered `Breaking` as a category, even if `categories` lists it. The `Breaking` category comes first unless `categoryOrder` places it.

Templates get the same grouping in [`sections`](templates.md#sections).

The section marks an entry as breaking, so its line has no prefix: `- **API rename**: Rename connect() to initialize()`.

---

## `leadIn` phrases

When running the combined `enhanceAndCategorize` task, the LLM generates a `leadIn` phrase for notable entries — a short noun phrase (e.g. `"Streaming API"`, `"Deeplink testing"`) that makes the entry scannable at a glance.

The LLM sets `leadIn` only for entries that introduce a named API, feature, or concept. Routine fixes, dependency bumps, and internal refactors receive `null` and render with just their scope, if any.

Rendered format:
- With `leadIn`: `- **Deeplink testing**: Add deep link support via triggerDeeplink()`
- Without `leadIn`: `- **ipc**: Add mock IPC support`, or `- Add mock IPC support` with no scope

The `leadIn` value is available in templates as `entry.leadIn` (may be `undefined`).

---

## Scope validation (`scopes`)

Controls how the LLM assigns scopes to entries.

| Mode | Behaviour |
|------|-----------|
| `unrestricted` | LLM assigns any scope it chooses (default) |
| `none` | Scopes are disabled; all assigned scopes are cleared |
| `restricted` | Only scopes in `rules.allowed` are permitted |
| `packages` | Scopes must match package names (monorepo only) |

```json
{
  "llm": {
    "scopes": {
      "mode": "restricted",
      "rules": {
        "allowed": ["api", "ui", "core"],
        "caseSensitive": false
      }
    }
  }
}
```

A scope that isn't allowed doesn't trigger another request. `rules.invalidScopeAction` decides what happens to it: `"remove"` (the default) clears it, `"keep"` leaves it, and `"fallback"` replaces it with `rules.fallbackScope`.

---

## PR body context (`context.pullRequests`)

When `context.pullRequests` is `true` (the default), the pipeline fetches the body of each entry's own pull request (the `(#N)` on a squash-merge subject) and includes it in the LLM prompt. This gives the LLM additional context — PR descriptions, linked issues, migration notes — for writing accurate enhanced entries.

Requires `GITHUB_TOKEN` or `GH_TOKEN`. Without a token, a warning is logged and the entries go to the LLM without their PR bodies.

Set to `false` to disable:

```json
{ "context": { "pullRequests": false } }
```

---

## Few-shot examples (`examples`)

The pipeline fetches up to `examples` (default: `3`) past GitHub releases and includes them as style references in the combined enhance and categorize prompt and the `releaseNotes` prompt. The LLM uses the format and tone of prior releases to make new output consistent with your project's history.

```json
{ "examples": 5 }
```

Allowable range: `0`–`5`. Set to `0` to disable. Requires `GITHUB_TOKEN` or `GH_TOKEN` and a valid `repoUrl` in the input. Without either, no examples are used.

---

## Writing style (`style`)

`style` sets the writing style for `enhance`, alone or combined with `categorize`, and for [merged dependency updates](#combining-dependency-updates). To steer the other tasks, use [`prompts.instructions`](#prompt-customisation). Default:

```
Write in past tense ("Added feature", not "Add feature"). Be concise and user-focused. Lead with the impact, not the implementation detail.
```

Override to change tone or focus:

```json
{
  "llm": {
    "style": "Use friendly language for non-technical users. Keep entries under 15 words."
  }
}
```

---

## Links section (`notes.releaseNotes.links`)

The built-in renderer can append a links section at the bottom of each release. This section is only rendered when LLM categorisation is active (`tasks.categorize: true`).

Two sources of links can be combined:

- **`items`** — static label/URL pairs hardcoded in config
- **`fromPRBodyMarker`** — scans each entry's own PR body for lines starting with the marker string and extracts markdown links or bare URLs from them

```json
{
  "notes": {
    "releaseNotes": {
      "links": {
        "title": "Migration guide",
        "items": [
          { "label": "v2.0 migration", "url": "https://docs.example.com/migrate-v2" }
        ],
        "fromPRBodyMarker": "Migration:"
      }
    }
  }
}
```

Rendered output:

```markdown
### Migration guide

- [v2.0 migration](https://docs.example.com/migrate-v2)
- [Full guide](https://docs.example.com/full-guide)
```

Links are de-duplicated by URL. Explicit `items` take precedence over discovered links. The `title` defaults to `"Links"` if not set.

---

## Prompt customisation

Add to the built-in prompt for any task with `prompts.instructions`. The string is appended to that task's system prompt, and the structured output contract is kept.

```json
{
  "llm": {
    "prompts": {
      "instructions": {
        "enhance": "Write from the perspective of an end user, not a developer.",
        "enhanceAndCategorize": "Prefer 'New' over 'Changed' for additive changes.",
        "categorize": "When enhance is disabled, this key applies to the standalone categorize call.",
        "summarize": "Write a single sentence, not a paragraph.",
        "releaseNotes": "Start with a one-sentence executive summary, then group changes by theme."
      }
    }
  }
}
```

`enhanceAndCategorize` applies when both tasks are on. `enhance` applies when `categorize` is off, and to bundled release notes.

For fully custom output formatting, use [templates](./templates.md) instead: release-notes templates get the result after all LLM tasks have run.

---

## Error handling and fallback

A failed LLM step warns and never stops the release, with one exception: a direct release fails before it writes anything if `llm.model` is missing. A standing PR only warns about that too. Rate limits, timeouts, server and network errors are retried (`llm.retry`, 3 attempts by default); other errors, such as a rejected key, aren't:

| Failure | Behaviour |
|---------|-----------|
| Provider can't be set up, such as a missing API key | No LLM task runs; entries are grouped by commit type |
| `categorize` request fails, or its replies don't validate | The request's entries go under `"General"`, unrewritten in the combined call |
| `enhance` request fails for an entry | That entry keeps its original description |
| `summarize` or `releaseNotes` request fails | The text is left out; the other tasks' results are kept |

Set `RELEASEKIT_DEBUG=1` to print each request's messages. They include PR bodies, so don't leave it on in public CI logs. `--dry-run` still calls the LLM.

---

## Full example

### Input entries

```
refactor!: rename connect() to initialize() across public API
feat(ipc): add triggerDeeplink() for deep link testing
feat(ipc): add mock IPC handler support
fix: null pointer in renderer process memory management
chore: migrate bundler from webpack to esbuild 0.20
```

### Config

```json
{
  "notes": {
    "releaseNotes": {
      "llm": {
        "provider": "anthropic",
        "model": "<your-model>",
        "tasks": { "enhance": true, "categorize": true },
        "categoryOrder": ["Breaking", "New", "Fixed", "Changed", "Developer"]
      },
      "links": {
        "fromPRBodyMarker": "Migration:",
        "items": [{ "label": "v2.0 migration guide", "url": "https://docs.example.com/migrate-v2" }]
      }
    }
  }
}
```

Note that `links` is a property of `releaseNotes`, not `llm`.

### Rendered output

```markdown
## [2.0.0] - 2026-01-15

### Breaking

- **API rename**: Rename connect() to initialize()

### New

- **Deeplink testing**: Add deep link support via triggerDeeplink()
- **ipc**: Add mock IPC support

### Fixed

- Resolve memory leak in renderer process

### Developer

- Migrate bundler to esbuild 0.20

### Links

- [v2.0 migration guide](https://docs.example.com/migrate-v2)
```

**What happened:**
- The `refactor!` commit has `breaking: true`, so it was re-routed to `Breaking` regardless of the LLM's original category. The `leadIn` phrase `"API rename"` was generated because it introduces a named API change.
- The first `feat(ipc)` commit gets a `leadIn` (`"Deeplink testing"`), shown in place of its scope; the second is a routine addition and shows its `ipc` scope.
- The `fix` commit maps to `Fixed` with no scope or `leadIn` (routine fix).
- The `chore` commit maps to `Developer` (internal tooling change).
- The static link from `items` is appended under `### Links`.
