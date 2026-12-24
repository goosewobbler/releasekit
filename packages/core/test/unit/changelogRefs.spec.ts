import { describe, expect, it } from 'vitest';
import {
  escapeChangelogMentions,
  neutralizeDescriptionRefs,
  parseGitHubOwnerRepo,
  removeDescriptionRefs,
  renderChangelogEntryLine,
  renderIssueRefs,
} from '../../src/changelogRefs.js';

describe('parseGitHubOwnerRepo', () => {
  it('should parse an HTTPS GitHub URL', () => {
    expect(parseGitHubOwnerRepo('https://github.com/owner/repo')).toEqual({ owner: 'owner', repo: 'repo' });
  });

  it('should strip a trailing .git suffix', () => {
    expect(parseGitHubOwnerRepo('https://github.com/owner/repo.git')).toEqual({ owner: 'owner', repo: 'repo' });
  });

  it('should parse an SCP-style SSH URL', () => {
    expect(parseGitHubOwnerRepo('git@github.com:owner/repo.git')).toEqual({ owner: 'owner', repo: 'repo' });
  });

  it('should parse an SCP-style SSH URL without .git', () => {
    expect(parseGitHubOwnerRepo('git@github.com:owner/repo')).toEqual({ owner: 'owner', repo: 'repo' });
  });

  it('should strip only a trailing .git', () => {
    expect(parseGitHubOwnerRepo('https://github.com/owner/owner.github.io')).toEqual({
      owner: 'owner',
      repo: 'owner.github.io',
    });
  });

  it('should return null for a non-GitHub host', () => {
    expect(parseGitHubOwnerRepo('https://gitlab.com/owner/repo')).toBeNull();
  });

  it('should return null for an unparseable input', () => {
    expect(parseGitHubOwnerRepo('not a url')).toBeNull();
  });
});

describe('renderIssueRefs', () => {
  const repo = 'https://github.com/octocat/hello';

  it('should render a canonical /issues/ link wrapped in parens in link mode', () => {
    expect(renderIssueRefs(['#481'], 'link', repo)).toBe('([#481](https://github.com/octocat/hello/issues/481))');
  });

  it('should join multiple refs with a comma in link mode', () => {
    expect(renderIssueRefs(['#1', '#2'], 'link', repo)).toBe(
      '([#1](https://github.com/octocat/hello/issues/1), [#2](https://github.com/octocat/hello/issues/2))',
    );
  });

  it('should normalise a bare numeric token without a leading #', () => {
    expect(renderIssueRefs(['481'], 'link', repo)).toBe('([#481](https://github.com/octocat/hello/issues/481))');
  });

  it('should fall back to escape when the repo URL is null in link mode', () => {
    expect(renderIssueRefs(['#481'], 'link', null)).toBe('(\\#481)');
  });

  it('should fall back to escape when the repo URL is non-GitHub in link mode', () => {
    expect(renderIssueRefs(['#481'], 'link', 'https://gitlab.com/o/r')).toBe('(\\#481)');
  });

  it('should render literal escaped refs in escape mode (no link even with a repo URL)', () => {
    expect(renderIssueRefs(['#481', '#7'], 'escape', repo)).toBe('(\\#481, \\#7)');
  });

  it('should return an empty string in strip mode', () => {
    expect(renderIssueRefs(['#481'], 'strip', repo)).toBe('');
  });

  it('should return an empty string when there are no refs', () => {
    expect(renderIssueRefs([], 'link', repo)).toBe('');
  });

  it('should label the PR and closed issues when a prNumber is given in link mode', () => {
    expect(renderIssueRefs(['#503', '#500'], 'link', repo, '#503')).toBe(
      '(PR [#503](https://github.com/octocat/hello/pull/503) · closes [#500](https://github.com/octocat/hello/issues/500))',
    );
  });

  it('should render PR-only (no `· closes`) when there are no closed issues', () => {
    expect(renderIssueRefs(['#503'], 'link', repo, '#503')).toBe(
      '(PR [#503](https://github.com/octocat/hello/pull/503))',
    );
  });

  it('should list every closed issue after the PR', () => {
    expect(renderIssueRefs(['#503', '#500', '#499'], 'link', repo, '#503')).toBe(
      '(PR [#503](https://github.com/octocat/hello/pull/503) · closes [#500](https://github.com/octocat/hello/issues/500), [#499](https://github.com/octocat/hello/issues/499))',
    );
  });

  it('should compare PR vs closed issues by numeric value, with or without a leading #', () => {
    expect(renderIssueRefs(['503', '500'], 'link', repo, '503')).toBe(
      '(PR [#503](https://github.com/octocat/hello/pull/503) · closes [#500](https://github.com/octocat/hello/issues/500))',
    );
  });

  it('should fall back to the plain ref list when a prNumber is given but the repo is non-GitHub', () => {
    expect(renderIssueRefs(['#503', '#500'], 'link', null, '#503')).toBe('(\\#503, \\#500)');
  });

  it('should not label the PR in escape mode even when a prNumber is given', () => {
    expect(renderIssueRefs(['#503', '#500'], 'escape', repo, '#503')).toBe('(\\#503, \\#500)');
  });

  it('should drop the refs in strip mode even when a prNumber is given', () => {
    expect(renderIssueRefs(['#503', '#500'], 'strip', repo, '#503')).toBe('');
  });

  it('should still render a prNumber that is absent from issueIds (never silently dropped)', () => {
    expect(renderIssueRefs([], 'escape', repo, '#503')).toBe('(\\#503)');
    expect(renderIssueRefs(['#500'], 'escape', repo, '#503')).toBe('(\\#503, \\#500)');
  });
});

describe('escapeChangelogMentions', () => {
  it('should escape a leading @user mention', () => {
    expect(escapeChangelogMentions('Thanks @octocat for the fix')).toBe('Thanks `@octocat` for the fix');
  });

  it('should escape a scoped-package @org/team mention', () => {
    expect(escapeChangelogMentions('Bump @wdio/native-cdp-bridge')).toBe('Bump `@wdio/native-cdp-bridge`');
  });

  it('should escape a mention at the start of the text', () => {
    expect(escapeChangelogMentions('@octocat opened this')).toBe('`@octocat` opened this');
  });

  it('should not mangle an email address', () => {
    expect(escapeChangelogMentions('Contact support@example.com please')).toBe('Contact support@example.com please');
  });

  it('should not touch a mid-word @ (foo@bar)', () => {
    expect(escapeChangelogMentions('handle foo@bar inline')).toBe('handle foo@bar inline');
  });

  it('should replace a backslash escape, which GitHub still counts as a mention', () => {
    expect(escapeChangelogMentions('see \\@octocat')).toBe('see `@octocat`');
  });

  it.each([
    ['bump @wdio/cli@^9.0.0.', 'bump `@wdio/cli@^9.0.0`.'],
    ['install @wdio/cli@next', 'install `@wdio/cli@next`'],
    ['install @wdio/cli@canary_test', 'install `@wdio/cli@canary_test`'],
    ['move the @wdio/* packages', 'move the `@wdio/*` packages'],
    ["handle @octocat's case", "handle `@octocat`'s case"],
  ])('should keep the whole package name and only that in the code: %s', (text, expected) => {
    expect(escapeChangelogMentions(text)).toBe(expected);
    expect(escapeChangelogMentions(expected)).toBe(expected);
  });

  it('should not let an unpaired backtick pair with the ones it adds', () => {
    expect(escapeChangelogMentions('accept ` in @octocat paths')).toBe('accept \\` in `@octocat` paths');
    expect(escapeChangelogMentions('@octocat: accept ` in paths')).toBe('`@octocat`: accept ` in paths');
    expect(escapeChangelogMentions('accept \\` in @octocat paths')).toBe('accept \\` in `@octocat` paths');
  });

  it('should leave a mention inside an inline code span untouched', () => {
    expect(escapeChangelogMentions('install `@wdio/native-cdp-bridge` now')).toBe(
      'install `@wdio/native-cdp-bridge` now',
    );
  });

  it.each([
    ['a longer code span', '``@scope/pkg uses `x` ``'],
    ['a code span that wraps', '`npm i\n@scope/pkg`'],
    ['a fenced block', "```js\nimport '@scope/pkg';\nconst q = '`';\n```"],
    ['a fenced block holding a fence', '````md\n```js\n@scope/pkg\n```\n````'],
    ['a compare link', '[Full](https://github.com/o/r/compare/@scope/pkg@1.0.0...@scope/pkg@1.1.0)'],
  ])('should leave %s intact', (_, code) => {
    expect(escapeChangelogMentions(`${code}\n\nby @octocat`)).toBe(`${code}\n\nby \`@octocat\``);
  });

  it.each([
    [
      'in one list item',
      '- accept ` in paths\n- by @hubot\n- handle `x`',
      '- accept ` in paths\n- by `@hubot`\n- handle `x`',
    ],
    ['on an earlier line', 'accept ` in paths\nby @hubot', 'accept \\` in paths\nby `@hubot`'],
    ['that opens an unclosed fence', '```js\nby @hubot', '\\`\\`\\`js\nby `@hubot`'],
  ])('should not let a backtick %s hide a mention', (_, text, expected) => {
    expect(escapeChangelogMentions(text)).toBe(expected);
  });

  it('should keep the emphasis around a package name', () => {
    expect(escapeChangelogMentions('_First release of @scope/pkg._')).toBe('_First release of `@scope/pkg`._');
  });

  it('should escape a real mention while leaving a code-span mention alone', () => {
    expect(escapeChangelogMentions('ping @octocat about `@wdio/foo`')).toBe('ping `@octocat` about `@wdio/foo`');
  });

  it('should handle adversarial backtick input in linear time (no catastrophic backtracking)', () => {
    const start = Date.now();
    const out = escapeChangelogMentions('`'.repeat(100_000));
    expect(out).toContain('`');
    escapeChangelogMentions('` `` '.repeat(20_000));
    escapeChangelogMentions(Array.from({ length: 400 }, (_, i) => '`'.repeat(i + 1)).join(' '));
    expect(Date.now() - start).toBeLessThan(1000);
  });
});

describe('neutralizeDescriptionRefs', () => {
  const repo = 'https://github.com/octocat/hello';

  it('should remove a parenthesised ref that is duplicated in the appended label', () => {
    expect(neutralizeDescriptionRefs('failed queued batch (#467)', ['#475', '#467'], 'link', repo)).toBe(
      'failed queued batch',
    );
  });

  it('should remove a bare duplicated ref without leaving a double space', () => {
    expect(neutralizeDescriptionRefs('reverts #461 behaviour', ['#461'], 'escape', repo)).toBe('reverts behaviour');
  });

  it('should keep the parentheses of a description-only ref', () => {
    expect(neutralizeDescriptionRefs('fix (#12)', [], 'escape', repo)).toBe('fix (\\#12)');
  });

  it('should escape a description-only ref in escape mode', () => {
    expect(neutralizeDescriptionRefs('see #999 for context', [], 'escape', repo)).toBe('see \\#999 for context');
  });

  it('should link a description-only ref in link mode', () => {
    expect(neutralizeDescriptionRefs('see #999', [], 'link', repo)).toBe(
      'see [#999](https://github.com/octocat/hello/issues/999)',
    );
  });

  it('should fall back to escape for a description-only ref when the repo is non-GitHub', () => {
    expect(neutralizeDescriptionRefs('see #999', [], 'link', null)).toBe('see \\#999');
  });

  it('should drop every description ref in strip mode', () => {
    expect(neutralizeDescriptionRefs('see #999 and (#467)', [], 'strip', repo)).toBe('see and');
  });

  it('should leave a ref inside an inline code span untouched', () => {
    expect(neutralizeDescriptionRefs('use `#999` literally', [], 'escape', repo)).toBe('use `#999` literally');
  });

  it('should not touch an already-linked or already-escaped ref', () => {
    expect(neutralizeDescriptionRefs('see [#999](url) and \\#42', [], 'escape', repo)).toBe(
      'see [#999](url) and \\#42',
    );
  });

  it('should not leave a leading space when a duplicated ref opens the description', () => {
    expect(neutralizeDescriptionRefs('(#467) failed task', ['#467'], 'link', repo)).toBe('failed task');
  });

  it('should not leave a leading space when a stripped bare ref opens the description', () => {
    expect(neutralizeDescriptionRefs('#999 see here', [], 'strip', repo)).toBe('see here');
  });
});

describe('removeDescriptionRefs', () => {
  it('should remove the given refs and leave other refs and code spans as written', () => {
    expect(removeDescriptionRefs('Fixed the parser (#720), see #12 (#720)', ['#720'])).toBe(
      'Fixed the parser, see #12',
    );
    expect(removeDescriptionRefs('Kept `#720` in code (#720)', ['#720'])).toBe('Kept `#720` in code');
  });
});

describe('renderChangelogEntryLine', () => {
  const repo = 'https://github.com/octocat/hello';
  const line = (entry: Parameters<typeof renderChangelogEntryLine>[0], suffix?: string) =>
    renderChangelogEntryLine(entry, 'escape', repo, suffix);

  it('should lead with the bold scope and follow the description with refs and the suffix', () => {
    expect(line({ description: 'Fix parser', scope: 'cli', issueIds: ['#12'] }, ' _(a, b)_')).toBe(
      '- **cli**: Fix parser (\\#12) _(a, b)_',
    );
  });

  it("should show the lead-in in the scope's place", () => {
    expect(line({ description: 'Add streaming', scope: 'api', leadIn: 'Streaming API' })).toBe(
      '- **Streaming API**: Add streaming',
    );
  });

  it('should fall back to the scope when the lead-in is empty', () => {
    expect(line({ description: 'Add mock IPC', scope: 'ipc', leadIn: '' })).toBe('- **ipc**: Add mock IPC');
  });

  it('should render an entry with neither scope nor refs as the bare description', () => {
    expect(line({ description: 'Fix parser' })).toBe('- Fix parser');
  });

  it('should not mark a breaking entry', () => {
    const entry = { description: 'Drop node 18', breaking: true };
    expect(line(entry)).toBe('- Drop node 18');
  });

  it('should label the PR and drop its duplicate from the description', () => {
    expect(
      renderChangelogEntryLine({ description: 'Fix parser (#5)', issueIds: ['#5'], prNumber: '#5' }, 'link', repo),
    ).toBe('- Fix parser (PR [#5](https://github.com/octocat/hello/pull/5))');
  });

  it('should escape mentions in the scope and description', () => {
    expect(line({ description: 'Thanks @octocat', scope: '@scope/pkg' })).toBe('- **`@scope/pkg`**: Thanks `@octocat`');
  });

  it('should place a trusted description suffix before refs without escaping its author mention', () => {
    expect(
      line({
        description: 'Fix parser for @octocat',
        issueIds: ['#12'],
        descriptionSuffix: ', thank you @hubot',
      }),
    ).toBe('- Fix parser for `@octocat`, thank you @hubot (\\#12)');
  });

  it('should escape a comment opener formed across the description suffix boundary', () => {
    expect(line({ description: 'Fix <!-', issueIds: ['#12'], descriptionSuffix: '- thank you @hubot' })).toBe(
      '- Fix &lt;!-- thank you @hubot (\\#12)',
    );
  });

  it('should escape a credited entry exactly as it escapes the same entry without the suffix', () => {
    const entry = { description: 'use `foo and @octocat', scope: 'a`b', issueIds: ['#12'] };
    const suffix = ', thank you @hubot';

    expect(line({ ...entry, descriptionSuffix: suffix })).toBe(line(entry).replace(' (\\#12)', `${suffix} (\\#12)`));
  });

  it('should put a description suffix after the description without its closing full stop', () => {
    expect(line({ description: 'Fixed the parser.', issueIds: ['#12'], descriptionSuffix: ', thank you @hubot' })).toBe(
      '- Fixed the parser, thank you @hubot (\\#12)',
    );
  });

  it('should keep other closing punctuation before a description suffix', () => {
    expect(line({ description: 'Add Node 22!', descriptionSuffix: ', thank you @hubot' })).toBe(
      '- Add Node 22!, thank you @hubot',
    );
    expect(line({ description: 'Handle foo...', descriptionSuffix: ', thank you @hubot' })).toBe(
      '- Handle foo..., thank you @hubot',
    );
  });

  it('should keep a private-use character in an entry with no suffix', () => {
    expect(line({ description: 'icon \uE000 glyph' })).toBe('- icon \uE000 glyph');
  });

  describe('comment openers', () => {
    it('should escape one in the description, scope and lead-in', () => {
      expect(line({ description: 'handle <!-- in templates', scope: 'a<!--' })).toBe(
        '- **a&lt;!--**: handle &lt;!-- in templates',
      );
      expect(line({ description: 'four', leadIn: 'c<!--' })).toBe('- **c&lt;!--**: four');
    });

    it('should break one inside a code span with a zero-width space', () => {
      expect(line({ description: 'escape `<!--` in output' })).toBe('- escape `<!\u200B--` in output');
    });

    it('should escape one between escaped backticks, which are not a code span', () => {
      expect(line({ description: 'handle \\`<!-- template -->\\` markers' })).toBe(
        '- handle \\`&lt;!-- template -->\\` markers',
      );
    });

    it('should treat a code span after an escaped backslash as a code span', () => {
      expect(line({ description: 'show \\\\`<!--` here' })).toBe('- show \\\\`<!\u200B--` here');
    });
  });
});
