import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BaselineResolver, type BaselineResolverOptions } from '../../../src/core/baselineResolver.js';
import { getNearestReachableTag } from '../../../src/git/tagsAndBranches.js';

vi.mock('../../../src/git/tagsAndBranches.js');

function makeOpts(overrides: Partial<BaselineResolverOptions> = {}): BaselineResolverOptions {
  return { ...overrides };
}

describe('BaselineResolver.sharedFloor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should return a package range unchanged when it is already bounded', async () => {
    const resolver = new BaselineResolver(makeOpts());
    expect(await resolver.sharedFloor('v1.0.0..HEAD')).toBe('v1.0.0..HEAD');
    expect(getNearestReachableTag).not.toHaveBeenCalled();
  });

  it('should bound a HEAD range by the nearest reachable tag and cache it', async () => {
    vi.mocked(getNearestReachableTag).mockResolvedValue('v1.0.0');
    const resolver = new BaselineResolver(makeOpts());
    expect(await resolver.sharedFloor('HEAD')).toBe('v1.0.0..HEAD');
    expect(await resolver.sharedFloor('HEAD')).toBe('v1.0.0..HEAD');
    expect(getNearestReachableTag).toHaveBeenCalledTimes(1);
  });

  it('should stay at HEAD when no reachable tag exists', async () => {
    vi.mocked(getNearestReachableTag).mockResolvedValue('');
    expect(await new BaselineResolver(makeOpts()).sharedFloor('HEAD')).toBe('HEAD');
  });

  it('should not apply a shared floor when baseRef scopes the run', async () => {
    const resolver = new BaselineResolver(makeOpts({ baseRef: 'abc123' }));
    expect(await resolver.sharedFloor('HEAD')).toBe('HEAD');
    expect(getNearestReachableTag).not.toHaveBeenCalled();
  });

  it('should keep the per-package range (union floor) in the default union mode', async () => {
    // Each releasing package contributes its own range; the union floors by the oldest.
    const resolver = new BaselineResolver(makeOpts({ sharedChangelogFloor: 'union' }));
    expect(await resolver.sharedFloor('electron-service@v10.0.0..HEAD')).toBe('electron-service@v10.0.0..HEAD');
    expect(getNearestReachableTag).not.toHaveBeenCalled();
  });

  it('should floor every package by the global nearest-reachable tag in sinceLastRelease mode', async () => {
    // Even a package with its own bounded (older) range is floored by the global nearest tag, so a global commit
    // consumed by the most recent release doesn't recur.
    vi.mocked(getNearestReachableTag).mockResolvedValue('native-types@v2.4.0');
    const resolver = new BaselineResolver(makeOpts({ sharedChangelogFloor: 'sinceLastRelease' }));
    expect(await resolver.sharedFloor('electron-service@v10.0.0..HEAD')).toBe('native-types@v2.4.0..HEAD');
    expect(await resolver.sharedFloor('tauri-service@v1.1.0..HEAD')).toBe('native-types@v2.4.0..HEAD');
    expect(getNearestReachableTag).toHaveBeenCalledTimes(1); // cached across packages
  });

  it('should pass a baseRef run through unbounded even in sinceLastRelease mode', async () => {
    const resolver = new BaselineResolver(makeOpts({ sharedChangelogFloor: 'sinceLastRelease', baseRef: 'abc123' }));
    expect(await resolver.sharedFloor('abc123..HEAD')).toBe('abc123..HEAD');
    expect(getNearestReachableTag).not.toHaveBeenCalled();
  });
});
