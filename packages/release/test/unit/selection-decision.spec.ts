import type { VersionOutput } from '@releasekit/core';
import { describe, expect, it } from 'vitest';
import { decideSelection, type SelectionInput } from '../../src/standing-pr/selection-decision.js';

type Update = VersionOutput['updates'][number];
type BodyTicks = NonNullable<SelectionInput['body']>;

const update = (packageName: string, extra: Partial<Update> = {}): Update => ({
  packageName,
  newVersion: '1.1.0',
  filePath: `${packageName}/package.json`,
  ...extra,
});

const fixed = { g: { sync: 'fixed', packages: ['a', 'b'] } };
const fixedRows = { g: { sync: 'fixed', packages: ['c', 'd'] } };

function decide(
  input: Omit<Partial<SelectionInput>, 'body' | 'prior'> & {
    body?: Partial<Omit<BodyTicks, 'channel'>> & { channel?: Partial<BodyTicks['channel']> };
    noBody?: boolean;
    prior?: Partial<SelectionInput['prior']>;
  } = {},
) {
  const { body, noBody, prior, ...rest } = input;
  return decideSelection({
    sync: false,
    strategy: 'async',
    queued: true,
    updates: [update('a'), update('b')],
    graduationNames: [],
    graduatable: new Set(['a', 'b']),
    syncGraduationOffered: false,
    groups: {},
    channelToggle: false,
    bodyAuthorized: true,
    labels: {},
    ...rest,
    body: noBody
      ? undefined
      : {
          deselected: [],
          rows: ['a', 'b'],
          syncGraduation: false,
          ...body,
          channel: { prereleased: [], graduated: [], ungraduated: [], graduationRows: [], ...body?.channel },
        },
    prior: { labels: { conflicts: [] }, ...prior },
  });
}

describe('decideSelection', () => {
  describe('held-back packages', () => {
    it.each<[string, Parameters<typeof decide>[0], string[], boolean]>([
      ['an unticked row', { body: { deselected: ['b'] } }, ['b'], false],
      ['every row unticked', { body: { deselected: ['a', 'b'] } }, ['a', 'b'], true],
      [
        'every row unticked, with a label graduating one of them',
        { body: { deselected: ['a', 'b'] }, labels: { graduate: ['a'] } },
        ['a', 'b'],
        true,
      ],
      ['a package not in the queue', { body: { deselected: ['z'] } }, [], false],
      ['a sync release', { strategy: 'sync', body: { deselected: ['b'] } }, [], false],
      [
        "a lockstep member's row",
        {
          updates: [update('a', { group: 'g' }), update('b', { group: 'g' })],
          groups: fixed,
          body: { deselected: ['a'] },
        },
        [],
        false,
      ],
    ])('should hold back the right packages for %s', (_, input, deselected, allHeldBack) => {
      const decision = decide(input);

      expect([...decision.deselected].sort()).toEqual(deselected);
      expect(decision.allHeldBack).toBe(allHeldBack);
    });

    it('should not count every change as held back while an unchanged package graduates', () => {
      const decision = decide({
        body: { deselected: ['a', 'b'], channel: { graduationRows: ['c'] } },
        graduationNames: ['c'],
      });

      expect(decision.write.graduate).toEqual(['c']);
      expect(decision.allHeldBack).toBe(false);
    });

    it("should warn that a lockstep member's untick is ignored", () => {
      const decision = decide({
        updates: [update('a', { group: 'g' }), update('b', { group: 'g' })],
        groups: fixed,
        body: { deselected: ['a'] },
      });

      expect(decision.warnings).toEqual([
        'Selection: ignoring held-back `a` — lockstep group `g` members release together.',
      ]);
    });

    it("should hold back a held-back primary's whole unit", () => {
      const decision = decide({
        updates: [update('app'), update('lib', { role: 'prerequisite', prerequisiteOf: ['app'] }), update('other')],
        primaryConfig: {
          primaryPackages: ['app'],
          selection: 'streamlined',
          groups: {},
          allPackageNames: ['app', 'lib', 'other'],
        },
        body: { deselected: ['app'], rows: ['app', 'other'] },
      });

      expect([...decision.deselected].sort()).toEqual(['app', 'lib']);
    });
  });

  describe('an editor without permission', () => {
    it.each<[string, Parameters<typeof decide>[0], string[], string[]]>([
      ['an unticked row', { body: { deselected: ['b'] } }, [], ['selection']],
      ['a row the manifest has held back', { body: { deselected: ['b'] }, prior: { deselected: ['b'] } }, ['b'], []],
      [
        'a held-back package without a row of its own',
        { body: { deselected: [], rows: ['a'] }, prior: { deselected: ['b'] } },
        ['b'],
        [],
      ],
      ['a body that could not be read', { noBody: true, prior: { deselected: ['b'] } }, ['b'], []],
    ])('should reset %s to the manifest', (_, input, deselected, denied) => {
      const decision = decide({ ...input, bodyAuthorized: false });

      expect([...decision.deselected]).toEqual(deselected);
      expect(decision.denied).toEqual(denied);
    });

    it('should reset a graduation row tick, with a notice', () => {
      const decision = decide({
        bodyAuthorized: false,
        graduationNames: ['c'],
        body: { channel: { graduationRows: ['c'] } },
      });

      expect([...decision.ticks.graduationRows]).toEqual([]);
      expect(decision.write.graduate).toEqual([]);
      expect(decision.denied).toEqual(['channel']);
    });

    it('should keep the channels the manifest recorded', () => {
      const decision = decide({
        bodyAuthorized: false,
        channelToggle: true,
        prior: { prereleased: ['a'] },
        body: { channel: { prereleased: ['a'] } },
      });

      expect(decision.write.prereleaseScope).toEqual(['a']);
      expect(decision.denied).toEqual([]);
    });
  });

  describe('graduation rows', () => {
    it.each<[string, Parameters<typeof decide>[0], string[]]>([
      ['a ticked row', { body: { channel: { graduationRows: ['c'] } } }, ['c']],
      [
        "a ticked row's lockstep group",
        { groups: fixedRows, body: { channel: { graduationRows: ['c'] } } },
        ['c', 'd'],
      ],
      [
        "an unticked member's lockstep group",
        { groups: fixedRows, prior: { graduationRows: ['c', 'd'] }, body: { channel: { graduationRows: ['d'] } } },
        [],
      ],
      [
        'a tick the last update rendered for a label since removed',
        { prior: { labels: { graduate: ['c'], conflicts: [] } }, body: { channel: { graduationRows: ['c'] } } },
        [],
      ],
      [
        'a tick rendered for a label the last update ignored for a conflict',
        {
          prior: { labels: { graduate: ['c'], conflicts: ['Conflicting labels'] } },
          body: { channel: { graduationRows: ['c'] } },
        },
        ['c'],
      ],
      ['a row a label graduates', { labels: { graduate: ['c'] } }, ['c']],
      ['every row, under the whole-batch graduate label', { labels: { stable: true } }, ['c', 'd']],
    ])('should decide the graduation rows for %s', (_, input, ticked) => {
      const decision = decide({ graduationNames: ['c', 'd'], ...input });

      expect([...decision.ticks.graduationRows].sort()).toEqual(ticked);
    });
  });

  describe('channel toggles', () => {
    it('should move a prerelease toggle across its group', () => {
      const decision = decide({
        channelToggle: true,
        updates: [update('a', { group: 'g' }), update('b', { group: 'g' })],
        body: { channel: { prereleased: ['a'] } },
      });

      expect(decision.write.prereleaseScope.sort()).toEqual(['a', 'b']);
      expect(decision.ticks.prereleased).toEqual(['a']);
    });

    it('should ignore only the prerelease toggle without channelToggle', () => {
      const decision = decide({ body: { channel: { prereleased: ['a'], graduated: ['b'] } } });

      expect(decision.write.prereleaseScope).toEqual([]);
      expect(decision.write.graduate).toEqual(['b']);
    });

    it.each<[string, string, Parameters<typeof decide>[0], string[]]>([
      [
        'only the ticked member of an independent group',
        'independent',
        { body: { channel: { graduated: ['b'] } } },
        ['b'],
      ],
      ['the whole of a linked group', 'linked', { body: { channel: { graduated: ['b'] } } }, ['a', 'b']],
      [
        'nothing once one member of a linked group is unticked',
        'linked',
        { prior: { graduated: ['a', 'b'] }, body: { channel: { graduated: ['b'], ungraduated: ['a'] } } },
        [],
      ],
      [
        "nothing once one of a package's repeated toggles is unticked",
        'independent',
        { prior: { graduated: ['b'] }, body: { channel: { graduated: ['b'], ungraduated: ['b'] } } },
        [],
      ],
    ])('should graduate %s', (_, sync, input, graduated) => {
      const decision = decide({
        groups: { g: { sync, packages: ['a', 'b'] } },
        updates: [update('a', { group: 'g' }), update('b', { group: 'g' })],
        ...input,
      });

      expect(decision.write.graduate.sort()).toEqual(graduated);
      expect(decision.ticks.graduated.sort()).toEqual(graduated);
    });

    it("should drop a held-back package's prerelease toggle", () => {
      const decision = decide({
        channelToggle: true,
        body: { deselected: ['a'], channel: { prereleased: ['a'] } },
      });

      expect(decision.write.prereleaseScope).toEqual([]);
    });

    it('should let a prerelease toggle win over a graduate label, with a warning', () => {
      const decision = decide({
        channelToggle: true,
        labels: { graduate: ['a', 'b'] },
        body: { channel: { prereleased: ['a'] } },
      });

      expect(decision.write.graduate).toEqual(['b']);
      expect(decision.warnings).toEqual([expect.stringContaining('`a` set to prerelease and graduate at once')]);
    });
  });

  describe('the sync graduation checkbox', () => {
    it.each<[string, Parameters<typeof decide>[0], boolean]>([
      ['a tick', { body: { syncGraduation: true } }, true],
      ['no tick', {}, false],
      [
        'a tick given before changes were queued',
        { queued: true, prior: { graduationRows: ['a'] }, body: { syncGraduation: true } },
        false,
      ],
      [
        'a tick rendered for the graduate label',
        { prior: { labels: { stable: true, conflicts: [] } }, body: { syncGraduation: true } },
        false,
      ],
      ['the graduate label', { labels: { stable: true } }, true],
    ])('should decide the sync graduation for %s', (_, input, syncGraduation) => {
      const decision = decide({
        sync: true,
        strategy: 'sync',
        queued: false,
        syncGraduationOffered: true,
        ...input,
      });

      expect(decision.ticks.syncGraduation).toBe(syncGraduation);
    });
  });
});
