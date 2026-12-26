import { describe, expect, it } from 'vitest';
import { hasLabelConflict, type LabelIntent, needsLabelChange, readLabelIntent } from '../../src/label-intent.js';
import { DEFAULT_LABELS } from '../../src/label-utils.js';

const direct = { label: { releaseTrigger: 'label' }, commit: { releaseTrigger: 'commit' } } as const;
const standing = {
  label: { releaseTrigger: 'label', releaseStrategy: 'standing-pr' },
  commit: { releaseTrigger: 'commit', releaseStrategy: 'standing-pr' },
} as const;

describe('readLabelIntent', () => {
  it.each<[string, string[], Parameters<typeof readLabelIntent>[1], LabelIntent['mode']]>([
    ['the label trigger by default', [], undefined, 'label'],
    ['the commit trigger', [], direct.commit, 'commit'],
    ['a feeder PR', ['bump:major'], standing.label, 'advisory'],
    ['a feeder PR released on its own', ['release:immediate'], standing.commit, 'immediate'],
    ['release:immediate without a standing PR', ['release:immediate'], direct.label, 'label'],
  ])('should read the mode of %s', (_case, labels, ciConfig, mode) => {
    expect(readLabelIntent(labels, ciConfig).mode).toBe(mode);
  });

  it("should read the standing PR's own labels whatever the trigger", () => {
    const intent = readLabelIntent(['bump:minor'], standing.commit, { standingPr: true });

    expect(intent).toMatchObject({ mode: 'standing-pr', bump: 'minor', releases: true });
  });

  it.each<[string[], LabelIntent['bump'], LabelIntent['bump']]>([
    [[], undefined, undefined],
    [['bump:major'], 'major', 'major'],
    [['bump:minor'], 'minor', undefined],
    [['bump:patch'], 'patch', undefined],
    [['bump:major', 'channel:prerelease'], 'premajor', 'premajor'],
    [['bump:minor', 'channel:prerelease'], 'preminor', undefined],
    [['bump:patch', 'channel:prerelease'], 'prepatch', undefined],
    [['channel:prerelease'], undefined, undefined],
    [['release:graduate', 'bump:major'], undefined, undefined],
    [['bump:major', 'bump:minor'], undefined, 'major'],
  ])('should compose the bump of %j', (labels, labelMode, commitMode) => {
    expect(readLabelIntent(labels, direct.label).bump).toBe(labelMode);
    expect(readLabelIntent(labels, direct.commit).bump).toBe(commitMode);
  });

  it.each<[string[], Parameters<typeof readLabelIntent>[1], boolean, string]>([
    [[], direct.label, false, 'No release labels found (need bump:* or release:graduate)'],
    [['channel:prerelease'], direct.label, false, 'channel:prerelease requires a bump:* label'],
    [['bump:minor', 'release:skip'], direct.label, true, 'bump label found: minor'],
    [['release:graduate'], direct.label, true, 'release:graduate label found'],
    [[], direct.commit, true, 'No skip label in commit mode - proceeding with release'],
    [['release:skip'], direct.commit, false, 'release:skip label found'],
    [['release:immediate'], standing.label, true, 'release:immediate label found'],
    [['release:immediate', 'release:skip'], standing.commit, false, 'release:skip label found'],
    [['release:immediate', 'release:skip'], standing.label, true, 'release:immediate label found'],
  ])('should decide whether %j releases under %j', (labels, ciConfig, releases, reason) => {
    expect(readLabelIntent(labels, ciConfig)).toMatchObject({ releases, reason });
  });

  it.each<[string[], Parameters<typeof readLabelIntent>[1], boolean]>([
    [['bump:major', 'bump:minor'], direct.label, true],
    [['bump:major', 'bump:minor'], direct.commit, false],
    [['bump:major', 'bump:minor', 'release:immediate'], standing.commit, true],
    [['bump:major', 'bump:minor'], standing.label, false],
    [['release:graduate', 'channel:prerelease'], direct.commit, true],
    [['release:graduate', 'channel:prerelease'], standing.commit, false],
  ])('should tell whether %j conflict under %j', (labels, ciConfig, conflict) => {
    const intent = readLabelIntent(labels, ciConfig);

    expect(hasLabelConflict(intent)).toBe(conflict);
    expect(needsLabelChange(intent)).toBe(conflict);
  });

  it('should list the scopes in config order', () => {
    const scopeLabels = { 'scope:a': '@x/a', 'scope:b': '@x/b', 'scope:c': '@x/c' };

    expect(readLabelIntent(['scope:c', 'scope:a'], { scopeLabels }).scopes).toEqual([
      { label: 'scope:a', target: '@x/a' },
      { label: 'scope:c', target: '@x/c' },
    ]);
  });

  it('should read renamed labels', () => {
    const labels = { ...DEFAULT_LABELS, major: 'bump/major', prerelease: 'next' };

    expect(readLabelIntent(['bump/major', 'next'], { labels }).bump).toBe('premajor');
  });
});
