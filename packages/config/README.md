# @releasekit/config

Loads and validates `releasekit.config.json` for the ReleaseKit packages, and parses `Cargo.toml` and `pubspec.yaml`. Private: the published packages bundle it.

- [`src/index.ts`](./src/index.ts): the exports.
- [`src/schema.ts`](./src/schema.ts): the config schema. [`docs/configuration.md`](../../docs/configuration.md) and `releasekit.schema.json` are generated from it with `pnpm docs:config` and `pnpm schema:gen`.

## License

MIT
