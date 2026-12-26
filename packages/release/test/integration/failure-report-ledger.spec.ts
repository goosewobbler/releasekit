import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { VersionOutput } from '@releasekit/core';
import { getDefaultConfig, PipelineError, runPipeline } from '@releasekit/publish';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildLedger } from '../../src/failure-report/failure-report.js';

const NOT_ATTEMPTED = { status: 'not-attempted' };

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'rk-failure-ledger-'));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  // `npm view` finds nothing, and a publish fails from the package that $FAILS names.
  const stub =
    '#!/bin/sh\n[ "$1" = view ] && exit 1\ncase "$PWD $*" in *"/$FAILS"*) echo "403 denied" >&2; exit 1;; esac\n';
  for (const name of ['npm', 'cargo']) {
    writeFileSync(join(bin, name), stub);
    chmodSync(join(bin, name), 0o755);
  }
  vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH}`);
  vi.stubEnv('FAILS', 'none');
  vi.stubEnv('NPM_TOKEN', 'token');
  vi.stubEnv('CARGO_REGISTRY_TOKEN', 'token');
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ status: 404 }));
  process.chdir(root);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  process.chdir(tmpdir());
  rmSync(root, { recursive: true, force: true });
});

function addPackages(kind: 'npm' | 'cargo', names: string[], perPackage: boolean): VersionOutput {
  const manifest = kind === 'npm' ? 'package.json' : 'Cargo.toml';
  for (const name of names) {
    mkdirSync(join(root, name));
    writeFileSync(
      join(root, name, manifest),
      kind === 'npm'
        ? JSON.stringify({ name, version: '1.0.0' })
        : `[package]\nname = "${name}"\nversion = "1.0.0"\nedition = "2021"\n`,
    );
  }
  return {
    dryRun: false,
    updates: names.map((name) => ({
      packageName: name,
      newVersion: '1.0.0',
      filePath: `${name}/${manifest}`,
      ...(perPackage ? { tag: `${name}@v1.0.0` } : {}),
    })),
    changelogs: [],
    tags: [],
  };
}

async function ledgerAfterFailure(input: VersionOutput) {
  const config = getDefaultConfig();
  config.cargo.enabled = true;
  const error = await runPipeline(input, config, {
    registry: 'all',
    npmAuth: 'auto',
    dryRun: false,
    skipGit: true,
    skipPublish: false,
    skipGithubRelease: true,
    skipVerification: true,
    json: false,
    verbose: false,
  }).then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(error instanceof PipelineError)) {
    throw new Error(`Expected the publish to fail, got ${error}`);
  }
  return buildLedger(input, error.partialOutput);
}

describe('the package table after a failed publish', () => {
  it('should show a crate as not attempted when the cargo token is missing', async () => {
    vi.stubEnv('CARGO_REGISTRY_TOKEN', undefined);

    expect(await ledgerAfterFailure(addPackages('cargo', ['crate'], false))).toMatchObject([NOT_ATTEMPTED]);
  });

  it('should show a crate as not attempted when an earlier crate fails in batch mode', async () => {
    vi.stubEnv('FAILS', 'a');

    expect(await ledgerAfterFailure(addPackages('cargo', ['a', 'b'], false))).toMatchObject([
      { status: 'failed', registry: 'cargo', detail: expect.stringContaining('403 denied') },
      NOT_ATTEMPTED,
    ]);
  });

  it.each(['cargo', 'npm'] as const)('should show the %s package that failed in per-package mode', async (kind) => {
    vi.stubEnv('FAILS', 'b');

    expect(await ledgerAfterFailure(addPackages(kind, ['a', 'b', 'c'], true))).toMatchObject([
      { status: 'published', registry: kind },
      { status: 'failed', registry: kind, detail: expect.stringContaining('403 denied') },
      NOT_ATTEMPTED,
    ]);
  });
});
