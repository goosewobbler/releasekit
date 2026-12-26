import {
  type ChangelogRefsMode,
  renderChangelogEntryLine,
  type VersionChangelogEntry,
  type VersionPackageChangelog,
} from '@releasekit/core';
import { ATTRIBUTION_FOOTER } from '../attribution.js';
import { formatDuration } from '../duration.js';
import { MARKER } from '../github.js';
import { hasLabelConflict, type LabelIntent, needsLabelChange } from '../label-intent.js';
import { changelogSectionLines, wrapDetails } from '../standing-pr/changelog-region.js';
import type { StandingPRSnapshot } from '../standing-pr/standing-pr.js';
import type { ReleaseOutput } from '../types.js';
import { publishableUpdates, syncVersionDisplay, syncVersionRange, toDisplayVersion } from '../version-display.js';
import type { MergedRow } from './merge.js';

export type ReleaseStrategy = 'manual' | 'direct' | 'standing-pr';

export interface FormatOptions {
  refs?: ChangelogRefsMode;
  strategy?: ReleaseStrategy;
  standingPrNumber?: number;
  standingPrSnapshot?: StandingPRSnapshot;
  mergedRows?: MergedRow[];
  labelIntent?: LabelIntent;
  supersedeWarning?: string[];
}

function getNoChangesMessage(strategy: ReleaseStrategy): string {
  switch (strategy) {
    case 'manual':
      return 'Run the release workflow manually if a release is needed.';
    case 'direct':
      return 'Merging this PR will not trigger a release.';
    case 'standing-pr':
      return 'Merging this PR will not affect the release PR.';
  }
}

function getIntroMessage(strategy: ReleaseStrategy, standingPrNumber?: number): string {
  switch (strategy) {
    case 'direct':
      return 'This PR will trigger the following release when merged:';
    case 'standing-pr':
      return standingPrNumber
        ? `These changes will be added to the release PR (#${standingPrNumber}) when merged:`
        : 'Merging this PR will create a new release PR with the following changes:';
    default:
      return 'If released, this PR would include:';
  }
}

function code(label: string): string {
  return `\`${label}\``;
}

function immediateBanner(intent: LabelIntent): string[] {
  const { names, magnitude } = intent;
  const descriptor: string[] = [];
  const sources: string[] = [];
  if (!hasLabelConflict(intent)) {
    if (magnitude) {
      descriptor.push(magnitude);
      sources.push(code(names[magnitude]));
    }
    if (intent.prerelease) {
      descriptor.push('prerelease');
      sources.push(code(names.prerelease));
    }
    if (intent.graduate) {
      descriptor.push('stable');
      sources.push(code(names.graduate));
    }
  }

  const releasePart = descriptor.length > 0 ? `**${descriptor.join(' ')}** release` : 'release';
  const annotations = [
    sources.length > 0 ? `from ${sources.join(', ')}` : 'bump derived from conventional commits',
    ...(intent.scopes.length > 0 ? [`scope: ${intent.scopes.map((s) => code(s.label)).join(', ')}`] : []),
  ];
  return [
    `> **${code(names.immediate)}** — bypassing the standing PR for a direct ${releasePart} (${annotations.join('; ')}).`,
    '',
  ];
}

function advisoryBanner({ names, bumps, scopes, graduate, prerelease }: LabelIntent): string[] {
  const seen = [
    ...bumps.slice(0, 1).map((bump) => `bump:${bump}`),
    ...scopes.map((s) => s.label),
    ...(graduate ? [names.graduate] : []),
    ...(prerelease ? [names.prerelease] : []),
  ].map(code);
  const seenStr = seen.length ? ` (saw: ${seen.join(', ')})` : '';
  return [
    `> **Note:** Labels on this PR are advisory in standing-pr mode${seenStr}. Bumps come from conventional commits in the standing PR; override by editing labels on the standing PR itself. Add ${code(names.immediate)} to bypass the standing PR and release this PR directly.`,
    '',
  ];
}

function directBanner(intent: LabelIntent): string[] {
  const { mode, names, conflicts, magnitude } = intent;
  if (mode === 'commit' && intent.skip) {
    return ['> **Warning:** This PR is marked to skip release.', ''];
  }
  if (mode === 'commit' && magnitude) {
    return [`> **Important:** This PR is labeled for a **${magnitude}** release.`, ''];
  }
  if (conflicts.channel) {
    return [
      '> **Error:** Conflicting release type labels detected.',
      `> **Note:** Please use only one of ${code(names.graduate)} or ${code(names.prerelease)} at a time.`,
      '',
    ];
  }
  if (mode === 'commit') {
    return [];
  }

  const labelExamples = `${code(names.patch)}, ${code(names.minor)}, or ${code(names.major)}`;
  if (conflicts.bump) {
    return [
      '> **Error:** Conflicting bump labels detected.',
      `> **Note:** Please use only one release label at a time. Use ${labelExamples}.`,
      '',
    ];
  }
  if (!intent.releases) {
    return [
      '> No bump label detected.',
      ...(intent.reason ? [`> **Reason:** ${intent.reason}`] : []),
      `> **Note:** Add ${labelExamples} to trigger a release.`,
      '',
    ];
  }
  if (magnitude) {
    return [`> This PR is labeled for a **${magnitude}${intent.prerelease ? ' prerelease' : ''}** release.`, ''];
  }
  if (intent.graduate) {
    return ['> This PR is labeled for a **stable** release (graduation from prerelease).', ''];
  }
  return [];
}

function getLabelBanner(intent?: LabelIntent): string[] {
  if (!intent) {
    return [];
  }
  if (intent.mode === 'immediate') {
    return immediateBanner(intent);
  }
  if (intent.mode === 'advisory') {
    return advisoryBanner(intent);
  }
  const scopes = intent.scopes.map((s) => s.label).join(', ');
  return [...(scopes ? [`> **Scope:** ${scopes}`, ''] : []), ...directBanner(intent)];
}

export function formatPreviewComment(result: ReleaseOutput | null, options?: FormatOptions): string {
  const strategy = options?.strategy ?? 'direct';
  const labelIntent = options?.labelIntent;
  const showStandingPrContext = strategy === 'standing-pr' && labelIntent?.mode !== 'immediate';
  const standingPrSnapshot = showStandingPrContext ? options?.standingPrSnapshot : undefined;
  const mergedRows = showStandingPrContext ? options?.mergedRows : undefined;
  const lines: string[] = [MARKER, ''];

  // The supersede warning and snapshot sit outside the details block so they're always visible.
  if (showStandingPrContext && options?.supersedeWarning && options.supersedeWarning.length > 0) {
    lines.push(...options.supersedeWarning);
  }

  if (standingPrSnapshot) {
    lines.push(...renderStandingPRSnapshot(standingPrSnapshot));
  }

  const banner = getLabelBanner(labelIntent);

  if (!result) {
    const summary = standingPrSnapshot
      ? '<summary><b>Release Preview</b> — this PR contributes no changes</summary>'
      : '<summary><b>Release Preview</b> — no release</summary>';
    lines.push('<details>', summary, '');
    lines.push(...banner);
    if (!labelIntent || !needsLabelChange(labelIntent)) {
      lines.push(`> **Note:** No releasable changes detected. ${getNoChangesMessage(strategy)}`);
    }
    if (standingPrSnapshot) {
      lines.push(...renderQueuedTable(standingPrSnapshot));
    }
    lines.push('', '---', ATTRIBUTION_FOOTER, '</details>');
    return lines.join('\n');
  }

  const { versionOutput } = result;
  const isSync = versionOutput.strategy === 'sync';
  const pkgCount = versionOutput.updates.length;
  // A package count would include the root lockstep bump, so sync leads with the version range.
  let pkgSummary: string;
  if (isSync) {
    pkgSummary = syncVersionRange(versionOutput);
  } else if (pkgCount === 1) {
    const only = versionOutput.updates[0];
    // `action` is absent on manifests that predate it.
    const annotation = only?.action ? ` (${only.action})` : '';
    pkgSummary = `${only?.packageName} ${only?.newVersion}${annotation}`;
  } else {
    pkgSummary = `${pkgCount} packages`;
  }

  lines.push('<details>', `<summary><b>Release Preview</b> — ${pkgSummary}</summary>`, '');
  lines.push(...banner);
  const effectiveStrategy = labelIntent?.mode === 'immediate' ? 'direct' : strategy;
  lines.push(getIntroMessage(effectiveStrategy, options?.standingPrNumber), '');

  const refs = options?.refs ?? 'link';
  // All packages share one repo, so any changelog's repoUrl serves the shared entries.
  const sharedRepoUrl = versionOutput.changelogs.find((cl) => cl.repoUrl)?.repoUrl ?? null;
  const sharedEntries = versionOutput.sharedEntries?.length ? versionOutput.sharedEntries : undefined;
  // An all-synthetic changelog (a lockstep carry with no commits) collapses into the "Also bumped" list below.
  const hasRealEntries = (cl: VersionPackageChangelog) => cl.entries.some((e) => !e.synthetic);
  const hasPackageChangelogs = versionOutput.changelogs.some(hasRealEntries);

  const packagesWithChangelog = new Set(versionOutput.changelogs.filter(hasRealEntries).map((cl) => cl.packageName));
  const syncBumpedOnly = versionOutput.updates.filter((u) => !u.isRoot && !packagesWithChangelog.has(u.packageName));

  if (sharedEntries || hasPackageChangelogs || syncBumpedOnly.length > 0) {
    lines.push('### Changelog', '');

    if (sharedEntries) {
      lines.push(wrapDetails('<b>Project-wide changes</b>', renderEntries(sharedEntries, refs, sharedRepoUrl)), '');
    }

    for (const changelog of versionOutput.changelogs) {
      if (hasRealEntries(changelog)) {
        lines.push(...formatPackageChangelog(changelog, refs));
      }
    }

    if (syncBumpedOnly.length > 0) {
      const bumped: string[] = [];
      if (isSync) {
        const syncListed = syncBumpedOnly;
        if (syncListed.length > 0) {
          const coversAll = syncListed.length === publishableUpdates(versionOutput).length;
          const heading = coversAll ? 'All packages' : 'Also bumped';
          bumped.push(`**${heading} → ${syncListed[0]?.newVersion}** (sync versioning)`, '');
          for (const u of syncListed) {
            bumped.push(`- \`${u.packageName}\``);
          }
        }
      } else {
        if (hasPackageChangelogs || sharedEntries) {
          bumped.push('**Also bumped** (sync versioning)', '');
        } else {
          bumped.push('**Bumped** (sync versioning — no individual changes)', '');
        }
        for (const u of syncBumpedOnly) {
          bumped.push(`- \`${u.packageName}\` → ${u.newVersion}`);
        }
      }
      if (bumped.length > 0) {
        lines.push(...blockquote(bumped), '');
      }
    }
  }

  if (mergedRows && mergedRows.length > 0) {
    lines.push(...renderMergeTable(mergedRows));
  }

  lines.push('---', ATTRIBUTION_FOOTER, '</details>');
  return lines.join('\n');
}

function renderStandingPRSnapshot(snapshot: StandingPRSnapshot): string[] {
  const versionOutput = snapshot.manifest.versionOutput;
  const gateBadge = snapshot.gateState === 'pending' ? `⏳ ${snapshot.gateReason ?? 'pending'}` : '✅ ready to merge';
  const ageMs = Math.max(0, Date.now() - new Date(snapshot.openedAt).getTime());
  const ageStr = formatDuration(ageMs);

  let queuedSummary: string;
  if (versionOutput.strategy === 'sync') {
    // Sync emits one aggregated changelog, so counting changelogs would always say "1 package".
    const pkgCount = publishableUpdates(versionOutput).length;
    const pkgPart = pkgCount > 0 ? ` (${pkgCount} ${pkgCount === 1 ? 'package' : 'packages'})` : '';
    queuedSummary = `${syncVersionDisplay(versionOutput)} queued${pkgPart}`;
  } else {
    const pkgCount = versionOutput.changelogs.filter(
      (cl) => cl.entries.length > 0 || cl.version !== cl.previousVersion,
    ).length;
    queuedSummary = `${pkgCount} ${pkgCount === 1 ? 'package' : 'packages'} queued`;
  }

  return [
    `**Standing release PR:** [#${snapshot.number}](${snapshot.url}) · ${queuedSummary} · open ${ageStr} · ${gateBadge}`,
    '',
  ];
}

function renderQueuedTable(snapshot: StandingPRSnapshot): string[] {
  const changelogs = snapshot.manifest.versionOutput.changelogs.filter(
    (cl) => cl.entries.length > 0 || cl.version !== cl.previousVersion,
  );
  if (changelogs.length === 0) {
    return [];
  }
  const lines: string[] = [
    '',
    '### Currently queued for release',
    '',
    '| Package | Current | Next |',
    '|---------|---------|------|',
  ];
  for (const cl of changelogs) {
    lines.push(
      `| \`${cl.packageName}\` | ${cl.previousVersion ? toDisplayVersion(cl.previousVersion) : '—'} | ${cl.version} |`,
    );
  }
  lines.push('');
  return lines;
}

function renderMergeTable(rows: MergedRow[]): string[] {
  // 'standing-only' rows are queued content unrelated to this PR; counting them would always suppress the message.
  const prParticipatingRows = rows.filter((r) => r.status !== 'standing-only');
  const allUnchanged = prParticipatingRows.length > 0 && prParticipatingRows.every((r) => r.status === 'unchanged');
  const outsideScope = prParticipatingRows.length === 0;

  if (allUnchanged || outsideScope) {
    const prose = outsideScope
      ? "> This PR's packages are outside the standing PR's current scope — they will be picked up when the standing PR rebuilds after merge."
      : "> No version escalation — this PR's changes will be included in the queued release without affecting the projected versions.";
    const lines: string[] = ['### After merge — predicted release', '', prose, ''];
    if (rows.length > 0) {
      lines.push(
        '| Package | Standing PR | This PR | After merge |',
        '|---------|-------------|---------|-------------|',
      );
      for (const row of rows) {
        lines.push(`| \`${row.packageName}\` | ${row.standing ?? '—'} | ${row.current ?? '—'} | ${row.afterMerge} |`);
      }
      lines.push('');
    }
    return lines;
  }

  const lines: string[] = [
    '### After merge — predicted release',
    '',
    '> Approximate. The standing PR rebuilds against `main` at merge time; if other commits land first, the prediction may shift.',
    '',
    '| Package | Standing PR | This PR | After merge |',
    '|---------|-------------|---------|-------------|',
  ];
  for (const row of rows) {
    const standing = row.standing ?? '—';
    const current = row.current ?? '—';
    let afterCell = row.afterMerge;
    if (row.status === 'escalated' && row.standing) {
      afterCell += ` ⚠ escalated from ${row.standing}`;
    }
    if (row.status === 'new-from-pr') {
      afterCell += ' (new)';
    }
    lines.push(`| \`${row.packageName}\` | ${standing} | ${current} | ${afterCell} |`);
  }
  lines.push('');
  return lines;
}

function renderEntries(entries: VersionChangelogEntry[], refs: ChangelogRefsMode, repoUrl: string | null): string[] {
  return changelogSectionLines(
    entries,
    (e) => e,
    (e) => renderChangelogEntryLine(e, refs, repoUrl),
  );
}

function formatPackageChangelog(changelog: VersionPackageChangelog, refs: ChangelogRefsMode): string[] {
  const prevVersion = changelog.previousVersion ? toDisplayVersion(changelog.previousVersion) : 'N/A';
  const summary = `<b>${changelog.packageName}</b> ${prevVersion} → ${changelog.version}`;
  return [wrapDetails(summary, renderEntries(changelog.entries, refs, changelog.repoUrl)), ''];
}

/** Blank lines keep a bare `>` so the quote stays one contiguous block. */
function blockquote(lines: string[]): string[] {
  const trimmed = [...lines];
  while (trimmed.length > 0 && trimmed[trimmed.length - 1] === '') {
    trimmed.pop();
  }
  return trimmed.map((l) => (l.length > 0 ? `> ${l}` : '>'));
}
