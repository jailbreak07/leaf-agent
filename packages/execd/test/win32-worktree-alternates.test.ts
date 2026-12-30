import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatGitAlternatesPath } from '../src/worktree/git-create.ts';

describe('win32 Git worktree submodule alternates formatting', () => {
  it('normalizes Windows backslashes and extended-length prefixes to Git forward slashes', () => {
    assert.equal(
      formatGitAlternatesPath('C:\\Users\\Alice\\repo\\.git\\modules\\libs\\sub\\objects', 'win32'),
      'C:/Users/Alice/repo/.git/modules/libs/sub/objects',
    );
    assert.equal(
      formatGitAlternatesPath('\\\\?\\C:\\Users\\Alice\\repo\\.git\\modules\\sub\\objects', 'win32'),
      'C:/Users/Alice/repo/.git/modules/sub/objects',
    );
    assert.equal(
      formatGitAlternatesPath('\\\\?\\UNC\\FileServer\\Share\\repo\\.git\\modules\\sub\\objects', 'win32'),
      '//FileServer/Share/repo/.git/modules/sub/objects',
    );
    assert.equal(
      formatGitAlternatesPath('\\\\FileServer\\Share\\repo\\.git\\modules\\sub\\objects', 'win32'),
      '//FileServer/Share/repo/.git/modules/sub/objects',
    );
  });

  it('preserves POSIX paths verbatim and rejects control/newline injection', () => {
    assert.equal(
      formatGitAlternatesPath('/repos/app/.git/modules/sub/objects', 'linux'),
      '/repos/app/.git/modules/sub/objects',
    );
    assert.throws(() => formatGitAlternatesPath('C:\\repo\\objects\nC:\\evil\\objects', 'win32'));
    assert.throws(() => formatGitAlternatesPath('C:\\repo\\objects\r', 'win32'));
    assert.throws(() => formatGitAlternatesPath('C:\\repo\\objects\0', 'win32'));
  });
});
