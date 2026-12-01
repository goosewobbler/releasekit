import { describe, expect, it } from 'vitest';

import { resolveVersionAction } from '../../../src/utils/versionAction.js';

const recorded = (version: string) => ({ version, recorded: true });

describe('resolveVersionAction', () => {
  it('should report first-release when the package has no recorded release', () => {
    const result = resolveVersionAction({ current: { version: '1.0.0', recorded: false }, nextVersion: '1.0.0' });
    expect(result.action).toBe('first-release');
    expect(result.reason).toMatch(/first release/i);
  });

  it('should report graduated when a recorded prerelease resolves to its stable form', () => {
    const result = resolveVersionAction({ current: recorded('1.0.0-next.1'), nextVersion: '1.0.0' });
    expect(result.action).toBe('graduated');
    expect(result.reason).toBe('Graduated 1.0.0-next.1 → 1.0.0 (bump ignored).');
  });

  it.each([
    ['a stable-to-stable bump', '1.0.0', '1.1.0'],
    ['a prerelease advancing to a higher base', '1.0.0-next.1', '1.1.0'],
    ['a prerelease advancing to another prerelease', '1.0.0-next.1', '1.0.0-next.2'],
  ])('should report bumped for %s', (_case, version, nextVersion) => {
    const result = resolveVersionAction({ current: recorded(version), nextVersion });
    expect(result).toEqual({ action: 'bumped', reason: `Bumped to ${nextVersion}.` });
  });

  it('should never throw on malformed input and default to bumped', () => {
    expect(resolveVersionAction({ current: recorded('not-a-version'), nextVersion: 'garbage' }).action).toBe('bumped');
  });
});
