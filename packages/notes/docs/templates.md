# Templates

`@releasekit/notes` supports custom templates for both changelog and release notes output. Templates can be single files or composable directory layouts, and can use Liquid, Handlebars, or EJS.

Without a template, the built-in renderer writes [Keep a Changelog](https://keepachangelog.com) sections. The package also ships [templates](../templates) to copy from: `keep-a-changelog` (Liquid), `angular` (Handlebars) and `github-release` (EJS).

---

## Custom Templates

### Single-file template

Pass a path to any single template file:

```bash
releasekit-notes --template ./my-changelog.liquid
```

```json
{
  "notes": {
    "changelog": {
      "templates": { "path": "./my-changelog.liquid" }
    }
  }
}
```

The file receives the full [Document context](#document-context) and renders a changelog document, which is [merged into an existing file](#writing-to-an-existing-changelog).

### Composable directory layout

Pass a directory of template files, each for a different level of the document:

```
templates/
├── document.liquid    # Whole document. Required.
├── version.liquid     # One version block
└── entry.liquid       # One changelog entry
```

```bash
releasekit-notes --template ./templates/
```

The files are named `.liquid`, `.hbs` or `.ejs`. `document` is the only one rendered, and it brings in the others:

| Engine | In `document` | In `version` |
|--------|---------------|--------------|
| Liquid | `{% for version in versions %}{% include "version" %}{% endfor %}` | `{% for entry in section.entries %}{% include "entry" %}{% endfor %}` |
| Handlebars | `{{#each versions}}{{> version}}{{/each}}` | `{{#each entries}}{{> entry}}{{/each}}` |
| EJS | `<%- renderedVersions.join('\n') %>` | `<%- renderedEntries.join('\n') %>` |

- **Liquid** includes share the caller's variables, so the loop variable names matter: `version.liquid` reads `version`, and `entry.liquid` reads `entry`.
- **Handlebars** partials get the [Version](#version-context) or [Entry](#entry)'s fields directly, as in `{{{line}}}`.
- **EJS** fills `renderedVersions` and `renderedEntries` only when both `version.ejs` and `entry.ejs` exist. Otherwise it renders `document.ejs` alone.

### Writing to an existing changelog

A changelog template renders only this run's versions, in `versions`. How the output reaches the file:

- **New or empty file:** the whole output is written.
- **Existing file:** the output from its first version heading goes directly under the file's header, which is everything before the file's first version heading. A version heading is a `# `, `## ` or `### ` heading containing a version outside any link target, such as `## [1.2.0]`, `# [1.2.0](…) (2026-01-01)` or `## [@scope/pkg@1.2.0-next.0]`. `# Changelog` and `## [Unreleased]` aren't, so new versions go below an `## [Unreleased]` section. The rest of the file is kept. Anything the template renders before its first version heading, such as its own header, is dropped. Everything from that heading to the end of the output is inserted on every run, so render only version sections after the header: no footer, such as link reference definitions, and no fixed section, such as `## [Unreleased]`.

So start each version section with a version heading. If the output has none, an existing file is left unchanged and a warning is logged.

In `packages` and `both` modes, each package's changelog is rendered on its own: `versions` holds only that package's version, and `project.name` is the package name.

---

## Template Context

### Document context

The outermost template (`document`) receives:

| Variable | Type | Description |
|----------|------|-------------|
| `project.name` | `string` | Repository/package name |
| `project.repoUrl` | `string \| null` | Repository URL |
| `versions` | `Version[]` | This run's versions, one per released package |
| `compareUrls` | `Record<string, string> \| undefined` | Map of version → compare URL for all versions |
| `shared` | `Section[]` | A root changelog's [project-wide entries](monorepo.md#project-wide-changes) for the run, which the built-in renderer lists after the versions. Empty otherwise |
| `perPackage` | `boolean \| undefined` | `true` when rendered inline for a single package (e.g. GitHub release body). Use this to suppress document-level headings that are redundant when the content is embedded in a release that already shows the package name and version. |
| `output` | `'file' \| 'release' \| undefined` | Which release-notes destination this render targets: `'file'` (an in-repo per-version file) or `'release'` (the GitHub release body). Branch on it to emit content that only suits one — most importantly, docs-site **YAML frontmatter**, which would render as literal text in a GitHub release. |

A release-notes template that adds frontmatter for the in-repo file but not the GitHub release body:

```liquid
{% if output == "file" %}---
title: {{ versions[0].version }}
date: {{ versions[0].date }}
---
{% endif %}{% for v in versions %}{% for entry in v.entries %}- {{ entry.description }}
{% endfor %}{% endfor %}
```

### Version context

Each version block (`version`) receives:

| Variable | Type | Description |
|----------|------|-------------|
| `packageName` | `string` | Package name (e.g. `@releasekit/notes`) |
| `version` | `string` | New version string (e.g. `1.2.0`) |
| `previousVersion` | `string \| null` | Previous version string |
| `date` | `string` | Release date in `YYYY-MM-DD` format |
| `repoUrl` | `string \| null` | Repository URL |
| `compareUrl` | `string \| undefined` | Link to diff between previous and current version |
| `isFirstRelease` | `boolean` | `true` when the package has no previous version |
| `entries` | `Entry[]` | Changelog entries in commit order. Release-notes templates get the LLM-rewritten entries when `tasks.enhance` is on; changelog templates always get the commit-derived ones |
| `sections` | `Section[]` | The same entries grouped as the built-in renderer groups them (see below) |
| `shared` | `Section[]` | [Shared-package entries](monorepo.md#project-wide-changes) in commit-type groups, which the built-in renderer lists under `### Project-wide changes` after the version's own. Empty in a root changelog |
| `bundled` | `Bundled[]` | A primary's [bundled packages](monorepo.md#bundled-release-notes), each with `packageName`, `version`, `firstVersion` (when it released more than once), `sections`, and `releases` (each a `version` and `url`) when it has GitHub releases of its own, in which case `sections` holds only its breaking changes. Release notes only: empty in a changelog |
| `contributors` | `string[] \| undefined` | Credited PR authors as `@username`, deduplicated in order of first appearance, when `notes.releaseNotes.contributors` is set. Custom templates place the list themselves |
| `enhanced` | `object \| undefined` | LLM-written text (see below) |

### Sections

Each section in `sections` has a `label` and its `entries`, in this order:

1. `Breaking`, holding every breaking entry. With LLM categories, `categoryOrder` can place it later.
2. With the `categorize` task on a release-notes template, the LLM categories, ordered by `categoryOrder`. Otherwise the commit types, labelled `Added`, `Changed`, `Deprecated`, `Removed`, `Fixed` and `Security`, in that order.
3. Without LLM categories, `Dependencies & version bumps`, holding non-breaking `deps` and `deps-dev` entries.

Empty sections are left out. To use your own heading, match the label:

```liquid
{% for section in version.sections %}
### {% if section.label == "Added" %}New{% else %}{{ section.label }}{% endif %}
{% for entry in section.entries %}
{{ entry.line }}
{% endfor %}
{% endfor %}
```

A breaking entry is marked by its section, not its line. A template that lists the flat `entries` has to check `entry.breaking` itself.

### Entry

Each entry in `entries` has:

| Field | Type | Values |
|-------|------|--------|
| `type` | `ChangelogType` | `"added"`, `"changed"`, `"deprecated"`, `"removed"`, `"fixed"`, `"security"` |
| `description` | `string` | Entry description (rewritten by LLM if `tasks.enhance` is on) |
| `scope` | `string \| undefined` | Conventional commit scope (may be assigned or validated by LLM) |
| `breaking` | `boolean \| undefined` | `true` for breaking changes |
| `issueIds` | `string[] \| undefined` | Referenced issue/PR numbers |
| `prNumber` | `string \| undefined` | The PR the change shipped through. Merged dependency updates have `prNumbers`, a `string[]`, instead |
| `author` | `string \| undefined` | The credited PR author's `@username` in release-notes templates, including maintainers; absent for bots, excluded authors, entries without a PR and merged dependency updates |
| `leadIn` | `string \| undefined` | Short scannable phrase for notable entries (e.g. `"Streaming API"`). Set by the LLM when `enhance` and `categorize` are both on. `undefined` for routine entries. |
| `line` | `string` | The built-in renderer's Markdown line: `- **scope**: description (refs)`, with the lead-in in the scope's place, refs rendered per `notes.changelog.refs`, and configured contributor thanks after the description |

`line` has `@` mentions written as code and `<!--` comment openers escaped; the other fields are raw commit or LLM text. Print it without the engine's HTML escaping: `{{{ line }}}` in Handlebars, `<%- line %>` in EJS. Liquid doesn't escape.

Handlebars templates also have the helpers `capitalize`, `eq`, `ne` and `join`, as in `{{#if (eq type "fixed")}}`.

### Enhanced data (`enhanced`)

Present in release-notes templates when the `summarize` or `releaseNotes` task produced text. Changelog templates never get it:

| Field | Type | Description |
|-------|------|-------------|
| `enhanced.summary` | `string \| undefined` | 2–3 sentence release summary (`summarize` task) |
| `enhanced.releaseNotes` | `string \| undefined` | Full prose release notes (`releaseNotes` task) |

The `categorize` task's categories come through `sections`.

### Built-in renderer behaviour

When no custom template is configured, the built-in markdown renderer applies the following transformations to LLM-categorised output. Templates get the same grouping in `sections`.

**Breaking change re-routing:** Any entry with `breaking: true` is moved to a `Breaking` category at render time, regardless of which category the LLM assigned it to. See [Sections](#sections) for the order.

**`leadIn` prefix:** Entries with a `leadIn` value render as `**leadIn**: description`, in place of the scope.

**Links section:** When `notes.releaseNotes.links` is configured, a links section is appended after all categories. This section is only rendered in the LLM-categorised path.

---

## Examples

### Liquid (single file)

```liquid
# Changelog

{% for v in versions %}
## [{{ v.version }}] — {{ v.date }}

{% for entry in v.entries %}
- **{{ entry.type }}**: {{ entry.description }}{% if entry.scope %} *({{ entry.scope }})*{% endif %}
{% endfor %}

{% endfor %}
```

### Liquid (composable — `version.liquid`)

```liquid
## [{{ version.version }}]({{ version.compareUrl }}) — {{ version.date }}
{% for section in version.sections %}
### {{ section.label }}
{% for entry in section.entries %}
{{ entry.line }}
{% endfor %}
{% endfor %}
```

### Handlebars (`version.hbs`)

```handlebars
## [{{version}}] — {{date}}

{{#if enhanced.summary}}
> {{{enhanced.summary}}}

{{/if}}
{{#each sections}}
### {{{label}}}

{{#each entries}}
{{{line}}}
{{/each}}

{{/each}}
```

### EJS (single file)

```ejs
<% versions.forEach(version => { %>
## [<%= version.version %>] - <%= version.date %>

<% if (version.enhanced?.releaseNotes) { %>
<%- version.enhanced.releaseNotes %>
<% } else { version.sections.forEach(section => { %>
### <%- section.label %>

<% section.entries.forEach(entry => { -%>
<%- entry.line %>
<% }) %>
<% }) } %>
<% }) %>
```

---

## Engine Selection

The engine comes from the file extension (`.liquid`, `.hbs`/`.handlebars`, `.ejs`). Set `engine` or `--engine` if a single file has another extension. Without a template path it does nothing:

```json
{
  "notes": {
    "changelog": {
      "templates": { "path": "./changelog.tpl", "engine": "handlebars" }
    }
  }
}
```

```bash
releasekit-notes --template ./changelog.tpl --engine handlebars
```
