import { PublishOutput, PublishResult, PipelineError } from '@releasekit/publish';
import { Workspace } from '@releasekit/version';

interface VersionChangelogEntry {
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
interface VersionPackageChangelog {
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
interface VersionBundledPackage {
    packageName: string;
    versions: string[];
}
interface VersionBundledRelease {
    packageName: string;
    version: string;
    /** Absent when the release has no tag here, and in older manifests. */
    tag?: string;
    entries: VersionChangelogEntry[];
}
/** `'graduated'`: a prerelease promoted to stable, ignoring any requested bump. `'first-release'`: no recorded release of its own. */
type VersionAction = 'first-release' | 'graduated' | 'bumped';
type ReleaseChannel = 'stable' | 'prerelease';
/**
 * The `data` of @releasekit/version's `--json` envelope, passed between pipeline stages and persisted in standing-PR
 * manifests. Open PRs carry old manifests, so new fields must be optional and consumers must tolerate their absence.
 */
interface VersionOutput {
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
interface VersionPackageUpdate {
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

type CommitStatusState = 'error' | 'failure' | 'pending' | 'success';
type PullRequestState = 'open' | 'closed';
type MergeMethod = 'merge' | 'squash' | 'rebase';
interface PullRequestRef {
    number: number;
    url: string;
}
interface StandingPullRequest extends PullRequestRef {
    labels: string[];
    /** Identifies the PR to `getAuthoredBody`. */
    nodeId: string;
}
interface AssociatedPullRequest {
    number: number;
    mergedAt: string | null;
}
interface OpenPullRequest {
    number: number;
    headRef: string;
    baseRef: string;
}
interface IssueDetails {
    body: string;
    title: string;
    labels: string[];
    /** The issues endpoint also returns PRs. */
    isPullRequest: boolean;
    state: IssueState;
    author?: CommentAuthor;
    /** GitHub's author_association: OWNER, MEMBER and COLLABORATOR identify maintainers. */
    authorAssociation?: string;
}
interface IssueRef {
    number: number;
    url: string;
}
type IssueState = 'open' | 'closed';
interface NewIssue {
    title: string;
    body: string;
    labels?: string[];
}
interface IssueChanges {
    title?: string;
    body?: string;
    state?: IssueState;
}
interface PullRequestDetails {
    body: string;
    labels: string[];
    headSha?: string;
    headRef?: string;
    baseRef?: string;
    merged?: boolean;
    /** For a merged PR, the commit the merge put on the base branch. */
    mergeCommitSha?: string;
    mergedBy?: {
        login: string;
        type?: string;
    };
}
interface CommentAuthor {
    login?: string;
    /** `'Bot'` for a GitHub App / bot actor, `'User'` for a human. */
    type?: string;
}
interface ForgeComment {
    id: number;
    /** Identifies the comment to `getAuthoredBody`. */
    nodeId: string;
    body: string;
    user?: CommentAuthor;
}
/** A PR's, issue's or comment's body with who wrote it and who last edited it, read together. */
interface AuthoredBody {
    body: string;
    author?: CommentAuthor;
    /** Unset when the body was never edited. */
    editor?: CommentAuthor;
    lastEditedAt?: string;
    /**
     * Who made each of the latest 100 revisions, newest first, ending with the original if it's among them. `undefined`
     * for an account that no longer exists.
     */
    editors: Array<CommentAuthor | undefined>;
}
interface LabelEvent {
    action: 'labeled' | 'unlabeled';
    label: string;
    actor?: CommentAuthor;
}
interface NewPullRequest {
    title: string;
    body: string;
    head: string;
    base: string;
}
interface PullRequestChanges {
    title?: string;
    body?: string;
    state?: PullRequestState;
}
interface NewLabel {
    name: string;
    color: string;
    description: string;
}
type CreateLabelResult = 'created' | 'exists';
interface CommitStatus {
    sha: string;
    state: CommitStatusState;
    description: string;
    context: string;
}
interface ReleaseRef {
    id: number;
    url: string;
    tagName: string;
}
interface ReleaseSummary {
    tagName: string;
    draft: boolean;
    prerelease: boolean;
    body: string;
}
interface NewRelease {
    tagName: string;
    name: string;
    body: string;
    draft: boolean;
    prerelease: boolean;
    generateReleaseNotes?: boolean;
}
interface ReleaseChanges {
    tagName: string;
    name: string;
    body: string;
    draft: boolean;
    prerelease: boolean;
}
type RepoPermission = 'admin' | 'maintain' | 'write' | 'triage' | 'read' | 'none';
/**
 * The hosting platform's collaboration API behind one vendor-neutral interface. Methods take/return plain data, never
 * Octokit types, so the seam stays swappable and the in-memory fake can stand in for the platform. `owner`/`repo`/auth
 * are bound at construction, so callers speak only in domain terms.
 */
interface Forge {
    listPullRequestsForCommit(commitSha: string): Promise<AssociatedPullRequest[]>;
    /** The open PR whose head is `branch`. */
    findStandingPR(branch: string): Promise<StandingPullRequest | null>;
    /** PRs whose head is `branch`, most-recently-updated first. */
    listRecentlyClosedPullRequests(branch: string, limit: number): Promise<AssociatedPullRequest[]>;
    /** Up to `limit` open PRs into `base`, most-recently-updated first. */
    listOpenPullRequests(base: string, limit: number): Promise<OpenPullRequest[]>;
    getIssue(issueNumber: number): Promise<IssueDetails>;
    getPullRequest(prNumber: number): Promise<PullRequestDetails>;
    /** The body, author and editors of the PR, issue or comment `nodeId` identifies. */
    getAuthoredBody(nodeId: string): Promise<AuthoredBody>;
    createPullRequest(pr: NewPullRequest): Promise<PullRequestRef>;
    updatePullRequest(prNumber: number, changes: PullRequestChanges): Promise<void>;
    /** With `sha`, the merge fails unless the PR's head is still that commit. */
    mergePullRequest(prNumber: number, method: MergeMethod, sha?: string): Promise<void>;
    createIssue(issue: NewIssue): Promise<IssueRef>;
    updateIssue(issueNumber: number, changes: IssueChanges): Promise<void>;
    /** Open issues (not PRs) carrying `label`, most-recent first. */
    listOpenIssuesByLabel(label: string): Promise<IssueRef[]>;
    /** The first bot comment whose body starts with `marker`, else the first such comment by anyone. */
    findComment(prNumber: number, marker: string): Promise<ForgeComment | null>;
    createComment(prNumber: number, body: string): Promise<ForgeComment>;
    updateComment(commentId: number, body: string): Promise<ForgeComment>;
    upsertMarkerComment(prNumber: number, marker: string, body: string): Promise<ForgeComment>;
    listLabelNames(): Promise<string[]>;
    /** Resolves to 'exists' rather than throwing when the label is already present. */
    createLabel(label: NewLabel): Promise<CreateLabelResult>;
    setLabels(issueNumber: number, labels: string[]): Promise<void>;
    /** Every label added to or removed from an issue or PR, oldest first. */
    listLabelEvents(issueNumber: number): Promise<LabelEvent[]>;
    /** Returns 'none' for an unknown/outside actor rather than throwing. */
    getActorPermission(username: string): Promise<RepoPermission>;
    /** Returns false only for a non-member; throws on an access error (e.g. a token without org-read scope) so the
     *  caller can surface it. */
    isTeamMember(org: string, teamSlug: string, username: string): Promise<boolean>;
    setCommitStatus(status: CommitStatus): Promise<void>;
    listReleases(): Promise<ReleaseSummary[]>;
    createRelease(release: NewRelease): Promise<ReleaseRef>;
    updateRelease(releaseId: number, release: ReleaseChanges): Promise<ReleaseRef>;
    getReleaseByTag(tag: string): Promise<ReleaseRef | null>;
}

/** What a release run answers to, resolved once so the gate, the version step and the failure report agree on it. */
interface ReleaseTrigger {
    forge: Forge;
    /** Null outside GitHub Actions. */
    pushedSha: string | null;
    /** The commit a triggering workflow run tested, on `workflow_run` events. */
    testedSha?: string;
    /** The tested commit, else the pushed one. */
    releaseSha: string | null;
    /** A `workflow_dispatch` run, which no merged PR has a say in. */
    manual: boolean;
    /** The release commit's merged PRs, looked up once; a failed lookup throws a {@link PRLookupError}. */
    mergedPRs(): Promise<number[]>;
}
/** `context` when there is no repository or commit to look at, `token` when only the token is missing. */
type TriggerResolution = {
    trigger: ReleaseTrigger;
} | {
    trigger?: undefined;
    missing: 'context' | 'token';
};

declare function resolveScopeToTarget(scopeName: string, scopeLabels: Record<string, string>): string;

interface PREvaluation {
    prNumber: number;
    labels: string[];
    shouldRelease: boolean;
    bump?: string;
    scope?: string;
    target?: string;
    stable?: boolean;
    /** Commit mode's `channel:prerelease`: a prerelease at the bump the commits give. */
    prerelease?: boolean;
    blocked?: boolean;
    reason?: string;
    /** The merged PR is the standing release PR, which publishes from its manifest, so `release` refuses it. */
    refusedStandingPr?: boolean;
    /** Decides whether a non-releasing verdict gets a notify comment; not simply "has release labels". */
    hasReleaseIntent: boolean;
}

interface GateOutput {
    shouldRelease: boolean;
    bump?: string;
    scope?: string;
    target?: string;
    stable?: boolean;
    prerelease?: boolean;
    labels: string[];
    prNumbers: number[];
    blocked?: boolean;
    reason?: string;
    evaluations: PREvaluation[];
}
interface GateOptions {
    config?: string;
    projectDir: string;
    scope?: string;
    json?: boolean;
    verbose?: boolean;
    quiet?: boolean;
    /** Comment on PRs whose release intent didn't produce a release; disable for dry runs and local scripts. */
    notify?: boolean;
}
declare function runGate(options: GateOptions, { trigger, ...resolution }?: TriggerResolution): Promise<GateOutput>;

interface ReleaseOptions {
    config?: string;
    dryRun: boolean;
    bump?: string;
    prerelease?: string | boolean;
    stable?: boolean;
    /** Package patterns to graduate to stable; `stable` graduates every prerelease. */
    graduate?: string[];
    /** Package patterns to shift onto a prerelease line; `prerelease` shifts every package. */
    prereleaseScope?: string[];
    /** Apply a first-release bump on an already-stable manifest, which otherwise fails the run. */
    allowFirstBump?: boolean;
    sync: boolean;
    target?: string;
    /** Also release the changed internal dependencies of `target` packages (and the rest of their groups). */
    includePrerequisites?: boolean;
    /** Matched by exact package name. */
    exclude?: string[];
    scope?: string;
    branch?: string;
    skipNotes: boolean;
    /** Release notes only (LLM & per-version notes files); CHANGELOG.md is still written. */
    skipReleaseNotes?: boolean;
    /** CHANGELOG.md only; release notes are still generated. */
    skipChangelogs?: boolean;
    /** Generate release notes only for these packages, and no changelogs. */
    releaseNotesFor?: string[];
    skipPublish: boolean;
    skipGit: boolean;
    skipGitCommit?: boolean;
    skipGithubRelease: boolean;
    skipVerification: boolean;
    json: boolean;
    verbose: boolean;
    quiet: boolean;
    projectDir: string;
    npmAuth?: 'auto' | 'oidc' | 'token';
    /** When set, scope commit analysis (bump type & changelog) to commits after this SHA. */
    baseRef?: string;
    /** Wins per package over generated notes. Set by the draft dispatch; not a CLI flag. */
    editedNotes?: Record<string, string>;
    /** Ignore the gate's decision on the merged PR's labels. Set by preview and draft; not a CLI flag. */
    skipGate?: boolean;
    /** Skip a package last released at this commit or a later one. Set from the merged PR's commit; not a CLI flag. */
    skipReleasedAfter?: string;
}
interface ReleaseOutput {
    versionOutput: VersionOutput;
    notesGenerated: boolean;
    packageNotes?: Record<string, string>;
    releaseNotes?: Record<string, string>;
    publishOutput?: PublishOutput;
}

/** What the update last wrote into a key's notes region, so a later run can tell it from a human edit. */
interface NotesRegionState {
    /** `changelogInputHash` of the key when its notes were generated. */
    inputHash: string;
    /** `regionTextHash` of the text as rendered into the region. */
    renderedHash: string;
    truncated?: boolean;
}
type NotesRegionStates = Record<string, NotesRegionState>;

interface StandingPROptions {
    config?: string;
    projectDir: string;
    verbose: boolean;
    quiet: boolean;
    json: boolean;
    npmAuth?: string;
    /**
     * Post-release reconcile: bypass the skip-pattern guard, since HEAD is by definition a release commit matching the
     * skip pattern, and analyse `origin/<base>` rather than the job's checkout.
     */
    reconcile?: boolean;
    /** Ad-hoc CLI override: release only these comma-split package patterns (supplements label overrides). */
    target?: string;
    /** Ad-hoc CLI override: also release the changed prerequisites (and group members) of the targets. */
    includePrerequisites?: boolean;
    /** Show an in-progress banner on the standing PR while a label edit, body edit or dispatched run updates it. */
    ack?: boolean;
}
interface StandingPRResult {
    action: 'created' | 'updated' | 'closed' | 'noop';
    /** Why the update waited for a release still publishing. */
    reason?: string;
    prNumber?: number;
    prUrl?: string;
    versionOutput?: VersionOutput;
}
interface StandingPRMergeOutput {
    merged: true;
    prNumber: number;
}
type StandingPRMergeResult = StandingPRMergeOutput | null;
/** Old manifests live in open PRs: fields added after v1 must stay optional and be tolerated when absent. */
interface StandingPRManifest {
    schemaVersion: 1 | 2;
    versionOutput: VersionOutput;
    releaseNotes: Record<string, string>;
    notesFiles: string[];
    createdAt: string;
    baseSha: string;
    /** The release-branch commit this manifest describes, so a merge can be pinned to it. */
    headSha?: string;
    /** When the standing PR was first created, preserved across updates. */
    firstUpdatedAt?: string;
    /**
     * Override-relevant labels on the standing PR when this manifest was computed, sorted, so publish can refuse a
     * manifest whose labels diverged from the merged PR.
     */
    overrideLabels?: string[];
    /** Packages unticked in the selection region. Provenance only - `versionOutput` already excludes them. */
    deselected?: string[];
    /**
     * Lets the channel-grouped render flag graduated rows; `versionOutput` already holds the stable versions. When
     * absent, consumers re-derive from each update's `channel`/`action`.
     */
    graduated?: string[];
    /** The `graduated` packages ticked as graduation rows: approved without changes, so the tick lapses once they have some. */
    graduationRows?: string[];
    /** Why a graduation can't merge yet, for the feeder previews' snapshot, which can't recompute it. */
    graduationHolds?: string[];
    /**
     * Packages (and their groups) shifted onto a prerelease line by the per-row channel toggle. Provenance & round-trip
     * only - `versionOutput` already holds the prerelease versions.
     */
    prereleased?: string[];
    /** A key without state is treated as edited. */
    notesRegions?: NotesRegionStates;
}
declare function runStandingPRUpdate(options: StandingPROptions): Promise<StandingPRResult>;
/**
 * Every failure throws: once a PR is named there is no "nothing to do" outcome, so a returned result means the
 * publish ran.
 */
declare function publishFromManifest(prNumber: number, options: StandingPROptions): Promise<ReleaseOutput>;
/**
 * `null` means nothing to do (the caller reports success); anything that went wrong throws so a misconfiguration
 * can't read as a successful no-op. `pull_request: closed` fires for every closed PR, and a push for every commit, so
 * both stay quiet no-ops unless they find a standing release to publish.
 */
declare function runStandingPRPublish(options: StandingPROptions, explicitPrNumber?: number): Promise<ReleaseOutput | null>;
interface StandingReleaseTarget {
    pr: number;
    /** The commit to check out for the publish, which refuses any other. */
    mergeSha: string;
}
/**
 * The standing PR a publish would take (`explicitPrNumber`, or the merged one still waiting for its tags) and the merge
 * commit to check out for it. Null when there is none.
 */
declare function resolveStandingRelease(options: StandingPROptions, explicitPrNumber?: number): Promise<StandingReleaseTarget | null>;
declare function runStandingPRMerge(options: StandingPROptions): Promise<StandingPRMergeResult>;

declare const FAILURE_MARKER = "<!-- releasekit-publish-failure -->";
/** Lets a later run detect an outstanding failure without re-deriving it from a ledger. */
type FailureReportStatus = 'unresolved' | 'resolved';
type FailureReportMode = 'standing-pr' | 'direct' | 'manual';
type LedgerStatus = 'published' | 'skipped' | 'failed' | 'not-attempted';
interface LedgerEntry {
    packageName: string;
    version: string;
    status: LedgerStatus;
    registry?: PublishResult['registry'];
    detail?: string;
}
/** The publish output only has entries for packages the pipeline reached; any other update is `not-attempted`. */
declare function buildLedger(versionOutput: VersionOutput, publishOutput: PublishOutput | undefined): LedgerEntry[];
interface RecoveryContext {
    mode: FailureReportMode;
    standingPrNumber?: number;
    retryLabelAvailable?: boolean;
    /** A release tag is already on the remote at another commit, so a retry fails the same way. */
    alreadyReleased?: boolean;
}
interface FailureReportInput {
    versionOutput: VersionOutput;
    publishOutput: PublishOutput | undefined;
    failedStage: string;
    errorMessage: string;
    recovery: RecoveryContext;
}
declare function renderFailureReport(input: FailureReportInput): string;
declare function renderResolvedReport(versionOutput: VersionOutput): string;
/** A report predating the status line reads as `unresolved`: surface the warning rather than hide it. */
declare function parseFailureReportStatus(body: string): FailureReportStatus | null;
interface SupersedeWarningInput {
    previousLabel: string;
    published: number;
    total: number;
    refused?: boolean;
    retryable?: boolean;
    standingPrNumber?: number;
    retryLabelAvailable?: boolean;
}
declare function renderSupersedeWarning(input: SupersedeWarningInput): string[];

interface PostFailureReportContext {
    forge: Forge;
    mode: FailureReportMode;
    /** Omitted with no PR (manual dispatch): the report goes to the step summary. */
    prNumber?: number;
    standingPrNumber?: number;
    retryLabelAvailable?: boolean;
}
declare function postFailureReport(ctx: PostFailureReportContext, versionOutput: VersionOutput, error: PipelineError): Promise<void>;
declare function resolveFailureReportIfPresent(forge: Forge, prNumber: number, versionOutput: VersionOutput): Promise<void>;
interface UnresolvedFailure {
    previousLabel: string;
    published: number;
    total: number;
    refused?: boolean;
    retryable?: boolean;
    prNumber: number;
}
declare function detectUnresolvedFailure(forge: Forge, prNumber: number): Promise<UnresolvedFailure | null>;

interface PreviewOptions {
    config?: string;
    projectDir: string;
    pr?: string;
    repo?: string;
    dryRun: boolean;
    prerelease?: string | boolean;
    stable?: boolean;
    bump?: string;
    target?: string;
}
declare function runPreview(options: PreviewOptions): Promise<void>;

declare function runRelease(flags: ReleaseOptions, resolution?: TriggerResolution): Promise<ReleaseOutput | null>;

interface NotesStepResult {
    packageNotes: Record<string, string>;
    releaseNotes?: Record<string, string>;
    files: string[];
}
/** Skips discovery when given a `workspace` loaded from the same project and config. */
declare function runVersionStep(options: ReleaseOptions, workspace?: Workspace): Promise<VersionOutput>;
declare function runNotesStep(versionOutput: VersionOutput, options: ReleaseOptions, { linkReleases }?: {
    linkReleases?: boolean;
}): Promise<NotesStepResult>;
declare function runPublishStep(versionOutput: VersionOutput, options: ReleaseOptions, releaseNotes?: Record<string, string>, additionalFiles?: string[]): Promise<ReleaseOutput['publishOutput']>;

export { FAILURE_MARKER, buildLedger, detectUnresolvedFailure, parseFailureReportStatus, postFailureReport, publishFromManifest, renderFailureReport, renderResolvedReport, renderSupersedeWarning, resolveFailureReportIfPresent, resolveScopeToTarget, resolveStandingRelease, runGate, runNotesStep, runPreview, runPublishStep, runRelease, runStandingPRMerge, runStandingPRPublish, runStandingPRUpdate, runVersionStep };
export type { FailureReportInput, FailureReportMode, FailureReportStatus, GateOptions, GateOutput, LedgerEntry, LedgerStatus, NotesStepResult, PreviewOptions, RecoveryContext, ReleaseOptions, ReleaseOutput, StandingPRManifest, StandingPRMergeOutput, StandingPRMergeResult, StandingPROptions, StandingPRResult, StandingReleaseTarget, SupersedeWarningInput };
