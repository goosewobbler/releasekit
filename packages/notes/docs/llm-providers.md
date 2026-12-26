# LLM Providers

`@releasekit/notes` can use an LLM to shape release notes: rewrite and group their entries, add a summary, or write prose. `CHANGELOG.md` is always rendered from the commit-derived entries. All LLM configuration lives under `notes.releaseNotes.llm` in `releasekit.config.json`.

This page covers providers, models and authentication. For what each task does and how to tune it, see [LLM-enhanced release notes](./llm-release-notes.md#tasks).

## Supported Providers

| Provider key | Service | Auth |
|---|---|---|
| `openai` | OpenAI (GPT models) | `OPENAI_API_KEY` |
| `anthropic` | Anthropic (Claude models) | `ANTHROPIC_API_KEY` |
| `ollama` | Ollama, local or Cloud | None locally; `OLLAMA_API_KEY` for Cloud |
| `openai-compatible` | Any OpenAI-compatible endpoint | `OPENAI_API_KEY`, if the endpoint needs a key |

---

## Storing API Keys

Use the `auth` subcommand to store API keys securely in `~/.config/releasekit/auth.json`:

```bash
# Interactive prompt
releasekit-notes auth openai
releasekit-notes auth anthropic

# Pass key directly
releasekit-notes auth openai --key sk-...
```

In CI, set the provider's environment variable instead. ReleaseKit uses `llm.apiKey` from the config, then a stored key, then the environment variable. In the config, write `"{env:NAME}"` rather than the key itself.

---

## Provider Setup

Model names change frequently — check your provider's documentation for the current model IDs. As a general guide: **mini/haiku-tier models** are fast and cheap, suitable for most release-notes enhancement; **standard/sonnet-tier models** produce higher-quality output and are worth the extra cost for public-facing release notes.

### OpenAI

```json
{
  "notes": {
    "releaseNotes": {
      "llm": {
        "provider": "openai",
        "model": "<your-model>",
        "tasks": { "enhance": true }
      }
    }
  }
}
```

Set `OPENAI_API_KEY` or run `releasekit-notes auth openai`.

See the [OpenAI models documentation](https://platform.openai.com/docs/models) for current model IDs.

### Anthropic

```json
{
  "notes": {
    "releaseNotes": {
      "llm": {
        "provider": "anthropic",
        "model": "<your-model>",
        "tasks": { "releaseNotes": true }
      }
    }
  }
}
```

Set `ANTHROPIC_API_KEY` or run `releasekit-notes auth anthropic`.

See the [Anthropic models documentation](https://docs.anthropic.com/en/docs/about-claude/models) for current model IDs.

### Ollama

A local Ollama needs no API key.

```bash
# Pull a model first
ollama pull llama3.2
```

```json
{
  "notes": {
    "releaseNotes": {
      "llm": {
        "provider": "ollama",
        "model": "<your-model>",
        "tasks": { "enhance": true }
      }
    }
  }
}
```

The default server is `http://localhost:11434`. Set `baseURL` or `OLLAMA_BASE_URL` for another one, and `OLLAMA_API_KEY` if it needs a key, as Ollama Cloud (`https://ollama.com`) does. See the [Ollama model library](https://ollama.com/library) for available models.

### OpenAI-Compatible Endpoint

For self-hosted or third-party OpenAI-compatible APIs (LM Studio, vLLM, Azure OpenAI, etc.):

```json
{
  "notes": {
    "releaseNotes": {
      "llm": {
        "provider": "openai-compatible",
        "model": "<your-model>",
        "baseURL": "http://localhost:1234/v1",
        "tasks": { "enhance": true }
      }
    }
  }
}
```

Set `baseURL` to the endpoint's base path and `model` to the model ID accepted by that endpoint. If the endpoint needs a key, set `OPENAI_API_KEY`, store one with `releasekit-notes auth openai-compatible`, or set `"apiKey": "{env:MY_KEY}"`.

---

## CLI Flags

The `--llm-*` flags set LLM options without a config file. Every flag is in the [CLI reference](../../../docs/cli.md#releasekit-notes-generate).

```bash
releasekit-notes \
  --input version-output.json \
  --release-notes-dir release-notes \
  --llm-provider anthropic \
  --llm-model <your-model> \
  --llm-tasks enhance,release-notes
```
