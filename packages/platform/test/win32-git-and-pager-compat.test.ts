import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  applyHeadlessPagerEnvInPlace,
  buildSafeGitEnv,
  buildTrustedGitLfsConfigArgs,
  collectExactSafeDirectories,
  isForbiddenWritableMountPath,
  isNonInteractivePagerValue,
  resolveTrustedGitLfsBinary,
  withHeadlessPagerEnv,
} from '../src/index.ts';

describe('win32 hardened-git, LFS resolution, safe.directory, and pager hygiene', () => {
  it('resolveTrustedGitLfsBinary splits win32 PATH on semicolons, strips quotes, and honors case-insensitive Path', () => {
    const existing = new Set<string>([
      'c:\\program files\\git lfs\\git-lfs.exe',
    ]);
    const isExecutable = (candidate: string) => existing.has(candidate.toLowerCase());

    const resolved = resolveTrustedGitLfsBinary(
      'win32',
      {
        Path: '.\\relative;C:drive-relative;\\root-relative;"C:\\Program Files\\Git LFS";D:\\Tools',
      },
      { isExecutable },
    );
    assert.equal(resolved, 'C:\\Program Files\\Git LFS\\git-lfs.exe');

    const configArgs = buildTrustedGitLfsConfigArgs(
      'win32',
      { Path: '"C:\\Program Files\\Git LFS"' },
      { isExecutable },
    );
    assert.deepEqual(configArgs, [
      '-c', "filter.lfs.process='C:/Program Files/Git LFS/git-lfs.exe' filter-process",
      '-c', "filter.lfs.smudge='C:/Program Files/Git LFS/git-lfs.exe' smudge -- %f",
      '-c', "filter.lfs.clean='C:/Program Files/Git LFS/git-lfs.exe' clean -- %f",
      '-c', 'filter.lfs.required=false',
    ]);
  });

  it('resolveTrustedGitLfsBinary falls back to standard Windows ProgramFiles/LocalAppData dirs and skips .git entries', () => {
    const existing = new Set<string>([
      'c:\\repo\\.git\\hooks\\git-lfs.exe',
      'c:\\program files\\git\\mingw64\\bin\\git-lfs.exe',
    ]);
    const isExecutable = (candidate: string) => existing.has(candidate.toLowerCase());

    const resolved = resolveTrustedGitLfsBinary(
      'win32',
      {
        PATH: 'C:\\repo\\.GIT\\hooks;D:\\Empty',
        ProgramFiles: 'C:\\Program Files',
      },
      { isExecutable },
    );
    assert.equal(resolved, 'C:\\Program Files\\Git\\mingw64\\bin\\git-lfs.exe');
  });

  it('resolveTrustedGitLfsBinary resolves a real git-lfs.exe file via semicolon-delimited PATH on disk', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-win32-lfs-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const binA = path.join(tmp, 'dir-a');
    const binB = path.join(tmp, 'dir-b');
    fs.mkdirSync(binA, { recursive: true });
    fs.mkdirSync(binB, { recursive: true });
    const lfsExe = path.join(binB, 'git-lfs.exe');
    fs.writeFileSync(lfsExe, 'stub', 'utf8');

    const found = resolveTrustedGitLfsBinary('win32', {
      Path: `${binA};${binB}`,
    });
    assert.equal(found, lfsExe);
  });

  it('collectExactSafeDirectories normalizes win32 drive paths to forward slashes and blocks wildcards', () => {
    assert.deepEqual(
      collectExactSafeDirectories('C:\\Users\\Dev\\Workspace\\repo', 'win32'),
      ['C:/Users/Dev/Workspace/repo'],
    );
    assert.deepEqual(
      collectExactSafeDirectories('\\\\?\\C:\\Users\\Dev\\Workspace\\repo', 'win32'),
      ['C:/Users/Dev/Workspace/repo'],
    );
    assert.deepEqual(collectExactSafeDirectories('C:\\Users\\Dev\\*', 'win32'), []);
    assert.deepEqual(collectExactSafeDirectories('*', 'win32'), []);
  });

  it('buildSafeGitEnv reads case-insensitive Windows variables and sets NUL global config', () => {
    const env = buildSafeGitEnv('win32', {
      Path: 'C:\\Windows\\System32;C:\\Program Files\\Git\\cmd',
      SystemRoot: 'C:\\Windows',
      windir: 'C:\\Windows',
      Pathext: '.COM;.EXE;.BAT;.CMD',
      Temp: 'C:\\Users\\Dev\\AppData\\Local\\Temp',
      Tmp: 'C:\\Users\\Dev\\AppData\\Local\\Temp',
      SECRET_TOKEN: 'must-not-leak',
    });
    assert.equal(env.PATH, 'C:\\Windows\\System32;C:\\Program Files\\Git\\cmd');
    assert.equal(env.SYSTEMROOT, 'C:\\Windows');
    assert.equal(env.WINDIR, 'C:\\Windows');
    assert.equal(env.PATHEXT, '.COM;.EXE;.BAT;.CMD');
    assert.equal(env.TEMP, 'C:\\Users\\Dev\\AppData\\Local\\Temp');
    assert.equal(env.TMP, 'C:\\Users\\Dev\\AppData\\Local\\Temp');
    assert.equal(env.GIT_CONFIG_GLOBAL, 'NUL');
    assert.equal(env.SECRET_TOKEN, undefined);
  });

  it('headless-pager-env recognizes Windows cat.exe/true.exe sinks and cleans mixed-case duplicates', () => {
    assert.equal(isNonInteractivePagerValue('cat.exe'), true);
    assert.equal(isNonInteractivePagerValue('true.exe'), true);
    assert.equal(isNonInteractivePagerValue('C:\\Program Files\\Git\\usr\\bin\\cat.exe'), true);
    assert.equal(isNonInteractivePagerValue('"C:\\Program Files\\Git\\usr\\bin\\cat.exe"'), true);
    assert.equal(isNonInteractivePagerValue('C:/Program Files/Git/usr/bin/true.exe'), true);

    assert.equal(isNonInteractivePagerValue('more.com'), false);
    assert.equal(isNonInteractivePagerValue('less.exe'), false);
    assert.equal(isNonInteractivePagerValue('"C:\\Program Files\\Git\\usr\\bin\\cat.exe'), false);
    assert.equal(isNonInteractivePagerValue('C:\\Git\\cat.exe & calc.exe'), false);

    const preserved = applyHeadlessPagerEnvInPlace({
      git_pager: 'C:\\Program Files\\Git\\usr\\bin\\cat.exe',
      GIT_PAGER: undefined,
      Pager: 'more.com',
      gh_pager: 'less',
      git_terminal_prompt: '',
    });
    assert.equal(preserved.git_pager, 'C:\\Program Files\\Git\\usr\\bin\\cat.exe');
    assert.equal(Object.hasOwn(preserved, 'GIT_PAGER'), false);
    assert.equal(preserved.PAGER, 'cat');
    assert.equal(Object.hasOwn(preserved, 'Pager'), false);
    assert.equal(preserved.GH_PAGER, 'cat');
    assert.equal(preserved.GIT_TERMINAL_PROMPT, '0');

    const copy = withHeadlessPagerEnv({ PAGER: 'cat.exe' });
    assert.equal(copy.PAGER, 'cat.exe');
  });

  it('isForbiddenWritableMountPath blocks Windows system directories while allowing user workspaces', () => {
    assert.equal(isForbiddenWritableMountPath('C:\\Windows'), true);
    assert.equal(isForbiddenWritableMountPath('c:\\windows\\System32'), true);
    assert.equal(isForbiddenWritableMountPath('C:\\Program Files\\Leaf'), true);
    assert.equal(isForbiddenWritableMountPath('C:\\Program Files (x86)\\Tool'), true);
    assert.equal(isForbiddenWritableMountPath('C:\\ProgramData\\Leaf'), true);
    assert.equal(isForbiddenWritableMountPath('C:\\Users'), true);
    assert.equal(isForbiddenWritableMountPath('C:\\Users\\Alice\\LeafAgent', { hostHomeDir: 'C:\\Users\\Alice' }), false);
  });
});
