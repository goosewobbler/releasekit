import type { VersionOutput } from '@releasekit/core';
import { describe, expect, it } from 'vitest';
import { type MergeGateInput, mergeGate } from '../../src/standing-pr/merge-gate.js';

const now = Date.parse('2026-01-02T12:00:00.000Z');
const hoursAgo = (hours: number) => new Date(now - hours * 3_600_000).toISOString();

function output(strategy: VersionOutput['strategy'], names: string[]): VersionOutput {
  return {
    dryRun: false,
    strategy,
    updates: names.map((packageName) => ({
      packageName,
      newVersion: '1.1.0',
      filePath: `${packageName}/package.json`,
    })),
    changelogs: [],
    tags: [],
  };
}

function gate(
  overrides: Omit<Partial<MergeGateInput>, 'manifest'> & { manifest?: Partial<MergeGateInput['manifest']> } = {},
) {
  return mergeGate({
    conflicts: [],
    minAge: undefined,
    now,
    ...overrides,
    manifest: { versionOutput: output('async', ['a']), firstUpdatedAt: hoursAgo(1), ...overrides.manifest },
  });
}

describe('mergeGate', () => {
  it('should be ready to merge with nothing holding it', () => {
    expect(gate()).toEqual({ state: 'success', description: 'Ready to merge' });
  });

  it.each([
    ['a sync release', output('sync', []), undefined, 'Nothing to release: tick "graduate to stable"'],
    ['every change held back', output('async', []), ['a', 'b'], 'Nothing ticked to release: re-tick a package'],
    ['only unticked graduation rows', output('async', []), undefined, 'Nothing to release: tick a graduation row'],
  ])('should hold a PR with nothing to release: %s', (_, versionOutput, deselected, description) => {
    expect(gate({ manifest: { versionOutput, deselected } })).toEqual({
      state: 'pending',
      description: expect.stringContaining(description),
    });
  });

  it('should list every hold: label conflicts, graduation holds, then nothing to release', () => {
    const result = gate({
      conflicts: ['Conflicting bump labels'],
      manifest: { versionOutput: output('async', []), graduationHolds: ["`c` can't graduate"] },
    });

    expect(result).toEqual({
      state: 'pending',
      description:
        "Conflicting bump labels; `c` can't graduate; Nothing to release: tick a graduation row to ship its stable version",
    });
  });

  it.each([
    ['not elapsed', '6h', hoursAgo(1), { state: 'pending', description: 'Waiting 5h for minAge' }],
    ['elapsed', '1h', hoursAgo(2), { state: 'success', description: 'Ready to merge' }],
    ['a v1 manifest, without a first update', '6h', undefined, { state: 'success', description: 'Ready to merge' }],
  ])('should apply minAge: %s', (_, minAge, firstUpdatedAt, expected) => {
    expect(gate({ minAge, manifest: { firstUpdatedAt } })).toEqual(expected);
  });

  it('should report a hold rather than the minAge wait', () => {
    expect(gate({ conflicts: ['Conflicting bump labels'], minAge: '6h' })).toEqual({
      state: 'pending',
      description: 'Conflicting bump labels',
    });
  });

  it('should leave an invalid minAge inactive, with a warning', () => {
    expect(gate({ minAge: 'soon' })).toEqual({
      state: 'success',
      description: 'Ready to merge',
      warning: expect.stringContaining('"soon" is not a valid duration'),
    });
  });
});
