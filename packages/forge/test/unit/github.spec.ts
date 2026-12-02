import type { Octokit } from '@octokit/rest';
import { describe, expect, it, vi } from 'vitest';
import { forgeErrorStatus } from '../../src/errors.js';
import { createGitHubForge, GitHubForge } from '../../src/github.js';

function makeOctokit() {
  const fns = {
    listPullRequestsAssociatedWithCommit: vi.fn(),
    createCommitStatus: vi.fn().mockResolvedValue({}),
    listReleases: vi.fn(),
    createRelease: vi.fn(),
    updateRelease: vi.fn(),
    getReleaseByTag: vi.fn(),
    getCollaboratorPermissionLevel: vi.fn(),
    getMembershipForUserInOrg: vi.fn(),
    pullsList: vi.fn(),
    pullsGet: vi.fn(),
    pullsCreate: vi.fn(),
    pullsUpdate: vi.fn().mockResolvedValue({}),
    pullsMerge: vi.fn().mockResolvedValue({}),
    issuesGet: vi.fn(),
    issuesCreate: vi.fn(),
    issuesUpdate: vi.fn().mockResolvedValue({}),
    issuesListForRepo: vi.fn(),
    createComment: vi.fn().mockResolvedValue({ data: { id: 1, body: 'b', user: null } }),
    updateComment: vi.fn().mockResolvedValue({ data: { id: 1, body: 'b', user: null } }),
    createLabel: vi.fn().mockResolvedValue({}),
    setLabels: vi.fn().mockResolvedValue({}),
    iterator: vi.fn(),
    graphql: vi.fn(),
  };
  const octokit = {
    rest: {
      repos: {
        listPullRequestsAssociatedWithCommit: fns.listPullRequestsAssociatedWithCommit,
        createCommitStatus: fns.createCommitStatus,
        listReleases: fns.listReleases,
        createRelease: fns.createRelease,
        updateRelease: fns.updateRelease,
        getReleaseByTag: fns.getReleaseByTag,
        getCollaboratorPermissionLevel: fns.getCollaboratorPermissionLevel,
      },
      teams: {
        getMembershipForUserInOrg: fns.getMembershipForUserInOrg,
      },
      pulls: {
        list: fns.pullsList,
        get: fns.pullsGet,
        create: fns.pullsCreate,
        update: fns.pullsUpdate,
        merge: fns.pullsMerge,
      },
      issues: {
        get: fns.issuesGet,
        create: fns.issuesCreate,
        update: fns.issuesUpdate,
        listForRepo: fns.issuesListForRepo,
        createComment: fns.createComment,
        updateComment: fns.updateComment,
        listComments: { __ref: 'listComments' },
        listLabelsForRepo: { __ref: 'listLabelsForRepo' },
        listEvents: { __ref: 'listEvents' },
        createLabel: fns.createLabel,
        setLabels: fns.setLabels,
      },
    },
    paginate: { iterator: fns.iterator },
    graphql: fns.graphql,
  } as unknown as Octokit;
  return { octokit, fns };
}

/** Mimics octokit.paginate.iterator over the given pages. */
function pages<T>(...batches: T[][]) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const data of batches) {
        yield { data };
      }
    },
  };
}

const labelError = (code: string) =>
  Object.assign(new Error('422'), { status: 422, response: { data: { errors: [{ code }] } } });

describe('GitHubForge', () => {
  describe('createLabel idempotency', () => {
    it('should report a label as created on success', async () => {
      const { octokit, fns } = makeOctokit();
      fns.createLabel.mockResolvedValue({});
      const forge = new GitHubForge(octokit, 'o', 'r');
      expect(await forge.createLabel({ name: 'a', color: 'fff', description: 'd' })).toBe('created');
      expect(fns.createLabel).toHaveBeenCalledWith({
        owner: 'o',
        repo: 'r',
        name: 'a',
        color: 'fff',
        description: 'd',
      });
    });

    it('should treat an already_exists 422 as exists, not an error', async () => {
      const { octokit, fns } = makeOctokit();
      fns.createLabel.mockRejectedValue(labelError('already_exists'));
      const forge = new GitHubForge(octokit, 'o', 'r');
      expect(await forge.createLabel({ name: 'a', color: 'fff', description: 'd' })).toBe('exists');
    });

    it('should rethrow a 422 that is not already_exists (validation failure)', async () => {
      const { octokit, fns } = makeOctokit();
      fns.createLabel.mockRejectedValue(labelError('invalid'));
      const forge = new GitHubForge(octokit, 'o', 'r');
      await expect(forge.createLabel({ name: 'a', color: 'fff', description: 'd' })).rejects.toThrow();
    });

    it('should rethrow a non-422 createLabel error (auth / rate limit)', async () => {
      const { octokit, fns } = makeOctokit();
      fns.createLabel.mockRejectedValue(Object.assign(new Error('403'), { status: 403 }));
      const forge = new GitHubForge(octokit, 'o', 'r');
      await expect(forge.createLabel({ name: 'a', color: 'fff', description: 'd' })).rejects.toThrow();
    });
  });

  describe('getReleaseByTag', () => {
    it('should map a found release', async () => {
      const { octokit, fns } = makeOctokit();
      fns.getReleaseByTag.mockResolvedValue({ data: { id: 7, html_url: 'u', tag_name: 'v1' } });
      expect(await new GitHubForge(octokit, 'o', 'r').getReleaseByTag('v1')).toEqual({
        id: 7,
        url: 'u',
        tagName: 'v1',
      });
    });

    it('should return null when the release is not found (throws)', async () => {
      const { octokit, fns } = makeOctokit();
      fns.getReleaseByTag.mockRejectedValue(Object.assign(new Error('404'), { status: 404 }));
      expect(await new GitHubForge(octokit, 'o', 'r').getReleaseByTag('v1')).toBeNull();
    });
  });

  describe('findStandingPR', () => {
    it('should map the open PR, drop empty label names, and query the head branch', async () => {
      const { octokit, fns } = makeOctokit();
      fns.pullsList.mockResolvedValue({
        data: [
          { number: 5, html_url: 'u', node_id: 'PR_n', labels: ['a', { name: 'b' }, { name: '' }, { name: null }] },
        ],
      });
      const forge = new GitHubForge(octokit, 'o', 'r');
      expect(await forge.findStandingPR('release/next')).toEqual({
        number: 5,
        url: 'u',
        labels: ['a', 'b'],
        nodeId: 'PR_n',
      });
      expect(fns.pullsList).toHaveBeenCalledWith(
        expect.objectContaining({ owner: 'o', repo: 'r', head: 'o:release/next', state: 'open', per_page: 1 }),
      );
    });

    it('should return null when there is no open standing PR', async () => {
      const { octokit, fns } = makeOctokit();
      fns.pullsList.mockResolvedValue({ data: [] });
      expect(await new GitHubForge(octokit, 'o', 'r').findStandingPR('b')).toBeNull();
    });
  });

  describe('getAuthoredBody', () => {
    it('should read the body with its author and editors, typing bots by GraphQL typename', async () => {
      const { octokit, fns } = makeOctokit();
      const bot = { login: 'github-actions', __typename: 'Bot' };
      const rando = { login: 'rando', __typename: 'User' };
      fns.graphql.mockResolvedValue({
        node: {
          body: 'b',
          lastEditedAt: '2026-01-01T00:00:00Z',
          author: bot,
          editor: bot,
          userContentEdits: { nodes: [bot, rando, null, bot].map((editor) => ({ editor })) },
        },
      });

      expect(await new GitHubForge(octokit, 'o', 'r').getAuthoredBody('PR_n')).toEqual({
        body: 'b',
        lastEditedAt: '2026-01-01T00:00:00Z',
        author: { login: 'github-actions', type: 'Bot' },
        editor: { login: 'github-actions', type: 'Bot' },
        editors: [
          { login: 'github-actions', type: 'Bot' },
          { login: 'rando', type: 'User' },
          undefined,
          { login: 'github-actions', type: 'Bot' },
        ],
      });
      expect(fns.graphql).toHaveBeenCalledWith(expect.stringContaining('... on Comment'), { id: 'PR_n' });
    });

    it('should leave the editor unset for a body never edited', async () => {
      const { octokit, fns } = makeOctokit();
      fns.graphql.mockResolvedValue({
        node: {
          body: 'b',
          lastEditedAt: null,
          author: { login: 'a', __typename: 'User' },
          editor: null,
          userContentEdits: { nodes: [] },
        },
      });

      const authored = await new GitHubForge(octokit, 'o', 'r').getAuthoredBody('PR_n');

      expect(authored.editor).toBeUndefined();
      expect(authored.lastEditedAt).toBeUndefined();
      expect(authored.editors).toEqual([]);
    });

    it('should throw when the node has no body', async () => {
      const { octokit, fns } = makeOctokit();
      fns.graphql.mockResolvedValue({ node: null });

      await expect(new GitHubForge(octokit, 'o', 'r').getAuthoredBody('X')).rejects.toThrow('X');
    });
  });

  describe('listLabelEvents', () => {
    it('should keep only label events, in order, across pages', async () => {
      const { octokit, fns } = makeOctokit();
      fns.iterator.mockReturnValue(
        pages(
          [
            { event: 'labeled', label: { name: 'bump:major' }, actor: { login: 'rando', type: 'User' } },
            { event: 'renamed', actor: { login: 'rando', type: 'User' } },
          ],
          [{ event: 'unlabeled', label: { name: 'bump:major' }, actor: { login: 'github-actions[bot]', type: 'Bot' } }],
        ),
      );

      expect(await new GitHubForge(octokit, 'o', 'r').listLabelEvents(7)).toEqual([
        { action: 'labeled', label: 'bump:major', actor: { login: 'rando', type: 'User' } },
        { action: 'unlabeled', label: 'bump:major', actor: { login: 'github-actions[bot]', type: 'Bot' } },
      ]);
      expect(fns.iterator).toHaveBeenCalledWith(
        { __ref: 'listEvents' },
        expect.objectContaining({ owner: 'o', repo: 'r', issue_number: 7 }),
      );
    });
  });

  describe('marker comments', () => {
    const bot = { login: 'github-actions[bot]', type: 'Bot' };

    it('should return the first comment whose body starts with the marker', async () => {
      const { octokit, fns } = makeOctokit();
      fns.iterator.mockReturnValue(
        pages([
          { id: 1, body: 'nope' },
          { id: 2, node_id: 'IC_2', body: 'MARK hello' },
        ]),
      );
      expect(await new GitHubForge(octokit, 'o', 'r').findComment(9, 'MARK')).toEqual({
        id: 2,
        nodeId: 'IC_2',
        body: 'MARK hello',
      });
    });

    it('should update the existing marker comment on upsert (never stack a second)', async () => {
      const { octokit, fns } = makeOctokit();
      fns.iterator.mockReturnValue(pages([{ id: 2, body: 'MARK old', user: bot }]));
      fns.updateComment.mockResolvedValue({ data: { id: 2, body: 'MARK new', user: bot } });
      const written = await new GitHubForge(octokit, 'o', 'r').upsertMarkerComment(9, 'MARK', 'MARK new');
      expect(fns.updateComment).toHaveBeenCalledWith({ owner: 'o', repo: 'r', comment_id: 2, body: 'MARK new' });
      expect(fns.createComment).not.toHaveBeenCalled();
      expect(written).toEqual({ id: 2, body: 'MARK new', user: bot });
    });

    it('should not adopt a marker comment with no recorded author on upsert', async () => {
      const { octokit, fns } = makeOctokit();
      fns.iterator.mockReturnValue(pages([{ id: 2, body: 'MARK old', user: null }]));
      fns.createComment.mockResolvedValue({ data: { id: 3, body: 'MARK new', user: null } });
      const written = await new GitHubForge(octokit, 'o', 'r').upsertMarkerComment(9, 'MARK', 'MARK new');
      expect(fns.updateComment).not.toHaveBeenCalled();
      expect(written).toEqual({ id: 3, body: 'MARK new', user: undefined });
    });

    it('should create a new comment on upsert when none matches the marker', async () => {
      const { octokit, fns } = makeOctokit();
      fns.iterator.mockReturnValue(pages([{ id: 1, body: 'unrelated' }]));
      await new GitHubForge(octokit, 'o', 'r').upsertMarkerComment(9, 'MARK', 'MARK new');
      expect(fns.createComment).toHaveBeenCalledWith({ owner: 'o', repo: 'r', issue_number: 9, body: 'MARK new' });
      expect(fns.updateComment).not.toHaveBeenCalled();
    });
  });

  describe('getIssue', () => {
    it('should map body/title/labels and detect a pull request', async () => {
      const { octokit, fns } = makeOctokit();
      fns.issuesGet.mockResolvedValue({
        data: {
          body: 'b',
          title: 't',
          labels: ['x', { name: 'y' }],
          pull_request: {},
          state: 'closed',
          user: { login: 'github-actions[bot]', type: 'Bot', id: 1 },
          author_association: 'CONTRIBUTOR',
        },
      });
      expect(await new GitHubForge(octokit, 'o', 'r').getIssue(3)).toEqual({
        body: 'b',
        title: 't',
        labels: ['x', 'y'],
        isPullRequest: true,
        state: 'closed',
        author: { login: 'github-actions[bot]', type: 'Bot' },
        authorAssociation: 'CONTRIBUTOR',
      });
    });

    it('should default a null body to empty and report a plain issue as not a PR', async () => {
      const { octokit, fns } = makeOctokit();
      fns.issuesGet.mockResolvedValue({ data: { body: null, title: 't', labels: [], state: 'open' } });
      expect(await new GitHubForge(octokit, 'o', 'r').getIssue(3)).toEqual({
        body: '',
        title: 't',
        labels: [],
        isPullRequest: false,
        state: 'open',
      });
    });
  });

  describe('pull requests', () => {
    it('should map a created PR to {number,url}', async () => {
      const { octokit, fns } = makeOctokit();
      fns.pullsCreate.mockResolvedValue({ data: { number: 11, html_url: 'pr-url' } });
      const ref = await new GitHubForge(octokit, 'o', 'r').createPullRequest({
        title: 't',
        body: 'b',
        head: 'h',
        base: 'm',
      });
      expect(ref).toEqual({ number: 11, url: 'pr-url' });
      expect(fns.pullsCreate).toHaveBeenCalledWith({
        owner: 'o',
        repo: 'r',
        title: 't',
        body: 'b',
        head: 'h',
        base: 'm',
      });
    });

    it('should merge via the requested method, pinned to the given head', async () => {
      const { octokit, fns } = makeOctokit();
      await new GitHubForge(octokit, 'o', 'r').mergePullRequest(7, 'squash', 'abc');
      expect(fns.pullsMerge).toHaveBeenCalledWith({
        owner: 'o',
        repo: 'r',
        pull_number: 7,
        merge_method: 'squash',
        sha: 'abc',
      });
    });
  });

  describe('issues', () => {
    it('should map a created issue to {number,url}', async () => {
      const { octokit, fns } = makeOctokit();
      fns.issuesCreate.mockResolvedValue({ data: { number: 21, html_url: 'issue-url' } });
      const ref = await new GitHubForge(octokit, 'o', 'r').createIssue({
        title: 't',
        body: 'b',
        labels: ['release:draft'],
      });
      expect(ref).toEqual({ number: 21, url: 'issue-url' });
      expect(fns.issuesCreate).toHaveBeenCalledWith({
        owner: 'o',
        repo: 'r',
        title: 't',
        body: 'b',
        labels: ['release:draft'],
      });
    });

    it('should update an issue (body / close via state)', async () => {
      const { octokit, fns } = makeOctokit();
      await new GitHubForge(octokit, 'o', 'r').updateIssue(21, { body: 'edited', state: 'closed' });
      expect(fns.issuesUpdate).toHaveBeenCalledWith({
        owner: 'o',
        repo: 'r',
        issue_number: 21,
        body: 'edited',
        state: 'closed',
      });
    });

    it('should list open issues by label across pages, skipping PRs', async () => {
      const { octokit, fns } = makeOctokit();
      fns.iterator.mockReturnValue(
        pages(
          [
            { number: 9, html_url: 'newest-url' },
            { number: 5, html_url: 'pr-url', pull_request: {} },
          ],
          [{ number: 8, html_url: 'issue-url' }],
        ),
      );
      const refs = await new GitHubForge(octokit, 'o', 'r').listOpenIssuesByLabel('release:draft');
      expect(refs).toEqual([
        { number: 9, url: 'newest-url' },
        { number: 8, url: 'issue-url' },
      ]);
      expect(fns.iterator).toHaveBeenCalledWith(fns.issuesListForRepo, {
        owner: 'o',
        repo: 'r',
        state: 'open',
        labels: 'release:draft',
        per_page: 100,
      });
    });

    it('should return no issues when none carries the label', async () => {
      const { octokit, fns } = makeOctokit();
      fns.iterator.mockReturnValue(pages([{ number: 5, html_url: 'pr-url', pull_request: {} }]));
      expect(await new GitHubForge(octokit, 'o', 'r').listOpenIssuesByLabel('release:draft')).toEqual([]);
    });
  });

  describe('listReleases', () => {
    const full = (tag: string) =>
      Array.from({ length: 100 }, () => ({ tag_name: tag, draft: false, prerelease: false, body: 'b' }));

    it('should paginate until a short page and map fields', async () => {
      const { octokit, fns } = makeOctokit();
      fns.listReleases
        .mockResolvedValueOnce({ data: full('t') })
        .mockResolvedValueOnce({ data: [{ tag_name: 'last', draft: true, prerelease: false, body: null }] });
      const releases = await new GitHubForge(octokit, 'o', 'r').listReleases();
      expect(fns.listReleases).toHaveBeenCalledTimes(2);
      expect(releases).toHaveLength(101);
      expect(releases[100]).toEqual({ tagName: 'last', draft: true, prerelease: false, body: '' });
    });

    it('should stop at the 3-page cap when every page is full', async () => {
      const { octokit, fns } = makeOctokit();
      fns.listReleases.mockResolvedValue({ data: full('t') });
      await new GitHubForge(octokit, 'o', 'r').listReleases();
      expect(fns.listReleases).toHaveBeenCalledTimes(3);
    });
  });

  describe('remaining read/write operations', () => {
    it('should map PRs associated with a commit', async () => {
      const { octokit, fns } = makeOctokit();
      fns.listPullRequestsAssociatedWithCommit.mockResolvedValue({
        data: [
          { number: 1, merged_at: '2026-01-01' },
          { number: 2, merged_at: null },
        ],
      });
      expect(await new GitHubForge(octokit, 'o', 'r').listPullRequestsForCommit('sha')).toEqual([
        { number: 1, mergedAt: '2026-01-01' },
        { number: 2, mergedAt: null },
      ]);
      expect(fns.listPullRequestsAssociatedWithCommit).toHaveBeenCalledWith({
        owner: 'o',
        repo: 'r',
        commit_sha: 'sha',
      });
    });

    it('should list recently-closed PRs for the head branch, bounded by limit', async () => {
      const { octokit, fns } = makeOctokit();
      fns.pullsList.mockResolvedValue({ data: [{ number: 9, merged_at: '2026-01-02' }] });
      expect(await new GitHubForge(octokit, 'o', 'r').listRecentlyClosedPullRequests('release/next', 10)).toEqual([
        { number: 9, mergedAt: '2026-01-02' },
      ]);
      expect(fns.pullsList).toHaveBeenCalledWith(
        expect.objectContaining({
          head: 'o:release/next',
          state: 'closed',
          sort: 'updated',
          direction: 'desc',
          per_page: 10,
        }),
      );
    });

    it('should list open PRs into the base branch only', async () => {
      const { octokit, fns } = makeOctokit();
      fns.pullsList.mockResolvedValue({ data: [{ number: 9, head: { ref: 'feat/x' }, base: { ref: 'main' } }] });
      expect(await new GitHubForge(octokit, 'o', 'r').listOpenPullRequests('main', 52)).toEqual([
        { number: 9, headRef: 'feat/x', baseRef: 'main' },
      ]);
      expect(fns.pullsList).toHaveBeenCalledTimes(1);
      expect(fns.pullsList).toHaveBeenCalledWith(
        expect.objectContaining({ state: 'open', base: 'main', per_page: 52, page: 1 }),
      );
    });

    it('should page open PRs until it has `limit` of them', async () => {
      const { octokit, fns } = makeOctokit();
      const page = (start: number) =>
        Array.from({ length: 100 }, (_, i) => ({ number: start + i, head: { ref: 'h' }, base: { ref: 'main' } }));
      fns.pullsList.mockResolvedValueOnce({ data: page(1) }).mockResolvedValueOnce({ data: page(101) });
      const prs = await new GitHubForge(octokit, 'o', 'r').listOpenPullRequests('main', 150);
      expect(prs.map((pr) => pr.number)).toEqual(Array.from({ length: 150 }, (_, i) => i + 1));
      expect(fns.pullsList).toHaveBeenCalledTimes(2);
    });

    it('should map a pull request to {body,labels,headSha,headRef,baseRef,merged,mergeCommitSha,mergedBy}', async () => {
      const { octokit, fns } = makeOctokit();
      fns.pullsGet.mockResolvedValue({
        data: {
          body: 'b',
          labels: [{ name: 'x' }],
          head: { sha: 'abc', ref: 'release/next' },
          base: { ref: 'main' },
          merged: true,
          merge_commit_sha: 'def',
          merged_by: { login: 'maintainer', type: 'User', id: 1 },
        },
      });
      expect(await new GitHubForge(octokit, 'o', 'r').getPullRequest(4)).toEqual({
        body: 'b',
        labels: ['x'],
        headSha: 'abc',
        headRef: 'release/next',
        baseRef: 'main',
        merged: true,
        mergeCommitSha: 'def',
        mergedBy: { login: 'maintainer', type: 'User' },
      });
    });

    it('should update a pull request with the given changes', async () => {
      const { octokit, fns } = makeOctokit();
      await new GitHubForge(octokit, 'o', 'r').updatePullRequest(4, { state: 'closed' });
      expect(fns.pullsUpdate).toHaveBeenCalledWith({ owner: 'o', repo: 'r', pull_number: 4, state: 'closed' });
    });

    it('should create and update comments directly', async () => {
      const { octokit, fns } = makeOctokit();
      const forge = new GitHubForge(octokit, 'o', 'r');
      await forge.createComment(4, 'hi');
      await forge.updateComment(99, 'edited');
      expect(fns.createComment).toHaveBeenCalledWith({ owner: 'o', repo: 'r', issue_number: 4, body: 'hi' });
      expect(fns.updateComment).toHaveBeenCalledWith({ owner: 'o', repo: 'r', comment_id: 99, body: 'edited' });
    });

    it('should set labels and list label names', async () => {
      const { octokit, fns } = makeOctokit();
      const forge = new GitHubForge(octokit, 'o', 'r');
      await forge.setLabels(4, ['a', 'b']);
      expect(fns.setLabels).toHaveBeenCalledWith({ owner: 'o', repo: 'r', issue_number: 4, labels: ['a', 'b'] });

      fns.iterator.mockReturnValue(pages([{ name: 'a' }, { name: 'b' }]));
      expect(await forge.listLabelNames()).toEqual(['a', 'b']);
    });

    it('should list label names from every page', async () => {
      const { octokit, fns } = makeOctokit();
      fns.iterator.mockReturnValue(pages([{ name: 'a' }, { name: 'b' }], [{ name: 'c' }]));

      expect(await new GitHubForge(octokit, 'o', 'r').listLabelNames()).toEqual(['a', 'b', 'c']);
      expect(fns.iterator).toHaveBeenCalledWith(
        { __ref: 'listLabelsForRepo' },
        { owner: 'o', repo: 'r', per_page: 100 },
      );
    });

    it('should set a commit status', async () => {
      const { octokit, fns } = makeOctokit();
      await new GitHubForge(octokit, 'o', 'r').setCommitStatus({
        sha: 's',
        state: 'success',
        description: 'd',
        context: 'c',
      });
      expect(fns.createCommitStatus).toHaveBeenCalledWith({
        owner: 'o',
        repo: 'r',
        sha: 's',
        state: 'success',
        description: 'd',
        context: 'c',
      });
    });

    it('should create a release with generate_release_notes mapped from generateReleaseNotes', async () => {
      const { octokit, fns } = makeOctokit();
      fns.createRelease.mockResolvedValue({ data: { id: 3, html_url: 'u', tag_name: 'v1' } });
      const ref = await new GitHubForge(octokit, 'o', 'r').createRelease({
        tagName: 'v1',
        name: 'v1',
        body: 'b',
        draft: false,
        prerelease: false,
        generateReleaseNotes: true,
      });
      expect(ref).toEqual({ id: 3, url: 'u', tagName: 'v1' });
      expect(fns.createRelease).toHaveBeenCalledWith(
        expect.objectContaining({ tag_name: 'v1', generate_release_notes: true }),
      );
    });

    it('should update a release', async () => {
      const { octokit, fns } = makeOctokit();
      fns.updateRelease.mockResolvedValue({ data: { id: 3, html_url: 'u', tag_name: 'v1' } });
      const ref = await new GitHubForge(octokit, 'o', 'r').updateRelease(3, {
        tagName: 'v1',
        name: 'v1',
        body: 'b',
        draft: true,
        prerelease: false,
      });
      expect(ref).toEqual({ id: 3, url: 'u', tagName: 'v1' });
      expect(fns.updateRelease).toHaveBeenCalledWith(expect.objectContaining({ release_id: 3, draft: true }));
    });
  });
});

describe('createGitHubForge', () => {
  it('should build a GitHubForge bound to owner/repo', () => {
    expect(createGitHubForge({ token: 't', owner: 'o', repo: 'r' })).toBeInstanceOf(GitHubForge);
  });
});

describe('GitHubForge.getActorPermission', () => {
  it('should prefer role_name so maintain/triage are distinguished', async () => {
    const { octokit, fns } = makeOctokit();
    fns.getCollaboratorPermissionLevel.mockResolvedValue({ data: { permission: 'write', role_name: 'maintain' } });
    expect(await new GitHubForge(octokit, 'o', 'r').getActorPermission('alice')).toBe('maintain');
    expect(fns.getCollaboratorPermissionLevel).toHaveBeenCalledWith({ owner: 'o', repo: 'r', username: 'alice' });
  });

  it('should fall back to permission when role_name is unrecognised', async () => {
    const { octokit, fns } = makeOctokit();
    fns.getCollaboratorPermissionLevel.mockResolvedValue({ data: { permission: 'admin', role_name: 'custom' } });
    expect(await new GitHubForge(octokit, 'o', 'r').getActorPermission('bob')).toBe('admin');
  });

  it('should return none when the user is not a collaborator (404)', async () => {
    const { octokit, fns } = makeOctokit();
    fns.getCollaboratorPermissionLevel.mockRejectedValue(Object.assign(new Error('404'), { status: 404 }));
    expect(await new GitHubForge(octokit, 'o', 'r').getActorPermission('stranger')).toBe('none');
  });

  it('should rethrow non-404 errors (e.g. a mis-scoped token) rather than silently report none', async () => {
    const { octokit, fns } = makeOctokit();
    fns.getCollaboratorPermissionLevel.mockRejectedValue(Object.assign(new Error('403'), { status: 403 }));
    await expect(new GitHubForge(octokit, 'o', 'r').getActorPermission('alice')).rejects.toThrow('403');
  });
});

describe('GitHubForge.isTeamMember', () => {
  it('should return true for an active member', async () => {
    const { octokit, fns } = makeOctokit();
    fns.getMembershipForUserInOrg.mockResolvedValue({ data: { state: 'active' } });
    expect(await new GitHubForge(octokit, 'o', 'r').isTeamMember('acme', 'releasers', 'alice')).toBe(true);
    expect(fns.getMembershipForUserInOrg).toHaveBeenCalledWith({
      org: 'acme',
      team_slug: 'releasers',
      username: 'alice',
    });
  });

  it('should return false for a pending (not yet active) invite', async () => {
    const { octokit, fns } = makeOctokit();
    fns.getMembershipForUserInOrg.mockResolvedValue({ data: { state: 'pending' } });
    expect(await new GitHubForge(octokit, 'o', 'r').isTeamMember('acme', 'releasers', 'bob')).toBe(false);
  });

  it('should return false when not a member (404)', async () => {
    const { octokit, fns } = makeOctokit();
    fns.getMembershipForUserInOrg.mockRejectedValue(Object.assign(new Error('404'), { status: 404 }));
    expect(await new GitHubForge(octokit, 'o', 'r').isTeamMember('acme', 'releasers', 'stranger')).toBe(false);
  });

  it('should rethrow a non-404 (e.g. 403 missing org-read scope) so the caller can surface it', async () => {
    const { octokit, fns } = makeOctokit();
    fns.getMembershipForUserInOrg.mockRejectedValue(Object.assign(new Error('403'), { status: 403 }));
    await expect(new GitHubForge(octokit, 'o', 'r').isTeamMember('acme', 'releasers', 'alice')).rejects.toThrow('403');
  });
});

describe('forgeErrorStatus', () => {
  it('should read a numeric status off an error', () => {
    expect(forgeErrorStatus(Object.assign(new Error('x'), { status: 404 }))).toBe(404);
  });

  it('should return undefined for errors without a numeric status', () => {
    expect(forgeErrorStatus(new Error('plain'))).toBeUndefined();
    expect(forgeErrorStatus({ status: 'nope' })).toBeUndefined();
    expect(forgeErrorStatus(undefined)).toBeUndefined();
  });
});
