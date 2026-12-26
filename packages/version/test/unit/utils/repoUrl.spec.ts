import { describe, expect, it } from 'vitest';
import { remoteRepoUrl, toWebUrl } from '../../../src/utils/repoUrl.js';

describe('toWebUrl', () => {
  it.each([
    ['https://github.com/o/r', 'https://github.com/o/r'],
    ['git+https://github.com/o/r.git', 'https://github.com/o/r'],
    ['https://user:token@github.com/o/r.git', 'https://github.com/o/r'],
    ['https://git.example.com:8443/o/r', 'https://git.example.com:8443/o/r'],
    ['https://github.com/o/r/tree/main/crates/foo', 'https://github.com/o/r'],
    ['https://gitlab.com/g/s/r/-/tree/main/crates/foo', 'https://gitlab.com/g/s/r'],
    ['https://github.com/tree/r', 'https://github.com/tree/r'],
    ['git@github.com:o/r.git', 'https://github.com/o/r'],
    ['git@github.com:/o/r.git', 'https://github.com/o/r'],
    ['ssh://git@git.example.com:2222/o/r.git', 'https://git.example.com/o/r'],
  ])('should turn %s into %s', (url, expected) => {
    expect(toWebUrl(url)).toBe(expected);
  });

  it.each(['/srv/git/r.git', 'file:///srv/git/r.git', 'o/r', 'github:o/r'])('should reject %s', (url) => {
    expect(toWebUrl(url)).toBeUndefined();
  });
});

describe('remoteRepoUrl', () => {
  it('should use a remote only on a host whose web address is known', () => {
    expect(remoteRepoUrl('git@github.com:o/r.git')).toBe('https://github.com/o/r');
    expect(remoteRepoUrl('git@github.com-work:o/r.git')).toBeUndefined();
  });
});
