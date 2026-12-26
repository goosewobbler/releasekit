export interface VersionChangelogEntry {
  /** The first 12 characters of the commit's SHA, compared only for equality. Absent in older manifests. */
  id?: string;
  type: string;
  description: string;
  issueIds?: string[];
  /**
   * The PR this entry shipped through, from the trailing `(#N)` GitHub appends to a squash-merge subject. Marks which
   * of the {@link issueIds} is the PR (the rest are closed issues); the number stays in `issueIds` too, so a consumer
   * that ignores this field still shows the ref. Absent when there's no identifiable PR (a non-squash commit or an
   * old manifest).
   */
  prNumber?: string;
  scope?: string;
  /**
   * `scope` without the names that repeat the package's own heading, so possibly empty. Set only when it differs, and
   * absent in older manifests.
   */
  packageScope?: string;
  /**
   * The only primaries whose notes bundle the entry: those its commit's scope names, and the package's own. Absent when
   * the scope limits nothing, and in older manifests.
   */
  primaries?: string[];
  originalType?: string;
  breaking?: boolean;
  /**
   * True when this entry is a fabricated `Update version to X` placeholder minted by the version-groups engine for a
   * lockstep carry - a group member bumped only to stay in sync, with no commits of its own. Not set on an
   * extraction-error fallback, which isn't a no-change carry.
   */
  synthetic?: boolean;
  /** On a `sharedEntries` entry: its commit touched a `sharedPackages` package. Absent for a repo-level entry. */
  sharedPackage?: boolean;
}

export interface VersionPackageChangelog {
  packageName: string;
  version: string;
  previousVersion: string | null;
  revisionRange: string;
  repoUrl: string | null;
  entries: VersionChangelogEntry[];
  /** The tag this changelog releases: the package's own, or a sync release's shared one. Absent in older manifests. */
  tag?: string;
  /**
   * Entries from commits in this changelog's range that touch a `sharedPackages` package and no non-shared package,
   * leaving out commits under this package's own directories. Recorded, possibly empty, by non-sync releases with
   * shared packages; absent otherwise and in older manifests.
   */
  sharedPackageEntries?: VersionChangelogEntry[];
  /** A primary's bundled packages, each with the versions of that package the primary's notes include, oldest first. */
  bundled?: VersionBundledPackage[];
}

export interface VersionBundledPackage {
  packageName: string;
  versions: string[];
}

export interface VersionBundledRelease {
  packageName: string;
  version: string;
  /** Absent when the release has no tag here, and in older manifests. */
  tag?: string;
  entries: VersionChangelogEntry[];
}

/** `'graduated'`: a prerelease promoted to stable, ignoring any requested bump. `'first-release'`: no recorded release of its own. */
export type VersionAction = 'first-release' | 'graduated' | 'bumped';

export type ReleaseChannel = 'stable' | 'prerelease';

/**
 * The `data` of @releasekit/version's `--json` envelope, passed between pipeline stages and persisted in standing-PR
 * manifests. Open PRs carry old manifests, so new fields must be optional and consumers must tolerate their absence.
 */
export interface VersionOutput {
  dryRun: boolean;
  /** Absent in older manifests. */
  strategy?: 'sync' | 'single' | 'async' | 'group';
  updates: VersionPackageUpdate[];
  changelogs: VersionPackageChangelog[];
  /** Entries from commits that touch no package outside `sharedPackages`, counting the directories a package
   *  versions through `cargo.paths` / `pub.paths`. */
  sharedEntries?: VersionChangelogEntry[];
  /**
   * Earlier releases a primary's `bundled` packages made since its previous release, each stored once however many
   * primaries include it. A bundled package's release in this run is its own changelog record.
   */
  bundledReleases?: VersionBundledRelease[];
  commitMessage?: string;
  tags: string[];
  /**
   * Files the version step wrote that no update names, such as the `Cargo.toml` of a non-releasing crate that depends
   * on a releasing crate. Absent when there are none, and in older manifests.
   */
  additionalFiles?: string[];
}

export interface VersionPackageUpdate {
  packageName: string;
  newVersion: string;
  /**
   * In the same consumer-tag display form as {@link VersionPackageChangelog.previousVersion}. Absent for a first
   * release, when the baseline was unreachable or fell back to all-history, and in older manifests.
   */
  previousVersion?: string;
  filePath: string;
  /** Every manifest bumped in this directory, `filePath` included. Absent in older manifests. */
  files?: string[];
  /** Absent when all packages share one tag. */
  tag?: string;
  /**
   * The workspace-root package.json, bumped only to keep the root version in lockstep. Not a publishable package, so
   * exclude it from package counts and lists.
   */
  isRoot?: boolean;
  group?: string;
  /**
   * Set in an `--include-prerequisites` release: `'target'` is an explicitly-selected (group-expanded) package that
   * gets the bump/prerelease/stable override; `'prerequisite'` is a changed transitive dependency pulled in to keep
   * the targets installable, which keeps its own commit-driven bump. Absent on plain releases and for the root
   * lockstep bump - treat an absent role as a target.
   */
  role?: 'target' | 'prerequisite';
  prerequisiteOf?: string[];
  /** Absent in older manifests. */
  action?: VersionAction;
  actionReason?: string;
  /** Absent in older manifests - re-derive it with {@link deriveReleaseChannel}. */
  channel?: ReleaseChannel;
}
