# monorepo-rust — mixed npm + Cargo release

One config releases both npm packages and Rust crates. npm publishes via OIDC
trusted publishing; releasekit doesn't support crates.io's trusted publishing yet
([#546](https://github.com/goosewobbler/releasekit/issues/546)), so crates use a
`CARGO_REGISTRY_TOKEN` secret. Crates are published in topological (path-dependency) order
automatically.

## Files

| File | Copy to |
|------|---------|
| [`release.yml`](./release.yml) | `.github/workflows/release.yml` |
| [`releasekit.config.json`](./releasekit.config.json) | repo root |

## Assumptions

- Layout: npm packages under `packages/*` and Rust crates under `crates/*`, all
  listed in `version.packages`. Adjust the list to your repo, or drop it to
  release everything.
- Secrets: `CARGO_REGISTRY_TOKEN` (crates.io API token with publish scopes) is
  set in repo Actions secrets. npm needs no secret thanks to OIDC.
- npm packages have trusted publishers configured on npmjs.com (see
  [`oidc`](../oidc)).

## Correctness notes

Rust-specific (shared [correctness rules](../../README.md#cross-cutting-correctness-rules) apply too):

- **A second runtime.** Publishing crates needs `cargo`. `dtolnay/rust-toolchain@stable` installs it on any runner and pins the channel.
- crates.io index propagation lags npm; releasekit polls after each publish (`publish.verify.cargo`) and skips already-published versions, so re-running a partially failed release is safe.
