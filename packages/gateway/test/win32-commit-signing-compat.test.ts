import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  commitEnv,
  formatRedactedSigningError,
  resolveExecutableInPath,
  resolveGlobalDefaultKeyCommand,
  resolveGlobalSigningProgram,
} from '../src/routes/issue-diff-commit.ts';
import { openEditor } from '../src/routes/issue-diff.ts';

describe('win32 commit signing environment, PATHEXT lookup, and editor resolution', () => {
  it('commitEnv hydrates semicolon-delimited Path, strips quotes, skips relative entries, and preserves Windows signing vars', () => {
    const env = commitEnv(
      {
        Path: '.\\evil;C:relative;\\drive-rel;"C:\\Program Files\\1Password\\app\\8";c:\\program files\\1password\\app\\8\\;C:\\Program Files\\GnuPG\\bin',
        UserProfile: 'C:\\Users\\Alice',
        LocalAppData: 'C:\\Users\\Alice\\AppData\\Local',
        AppData: 'C:\\Users\\Alice\\AppData\\Roaming',
        Pathext: '.COM;.EXE;.BAT;.CMD',
        ComSpec: 'C:\\Windows\\System32\\cmd.exe',
        SystemRoot: 'C:\\Windows',
        windir: 'C:\\Windows',
        Temp: 'C:\\Users\\Alice\\AppData\\Local\\Temp',
        Tmp: 'C:\\Users\\Alice\\AppData\\Local\\Temp',
        HomeDrive: 'C:',
        HomePath: '\\Users\\Alice',
        GIT_CONFIG_GLOBAL: 'C:\\Users\\Alice\\.gitconfig',
        UNRELATED_SECRET: 'must-not-propagate',
      },
      'win32',
    );

    assert.equal(
      env.PATH,
      'C:\\Program Files\\1Password\\app\\8;C:\\Program Files\\GnuPG\\bin',
    );
    assert.equal(env.USERPROFILE, 'C:\\Users\\Alice');
    assert.equal(env.LOCALAPPDATA, 'C:\\Users\\Alice\\AppData\\Local');
    assert.equal(env.APPDATA, 'C:\\Users\\Alice\\AppData\\Roaming');
    assert.equal(env.PATHEXT, '.COM;.EXE;.BAT;.CMD');
    assert.equal(env.COMSPEC, 'C:\\Windows\\System32\\cmd.exe');
    assert.equal(env.SYSTEMROOT, 'C:\\Windows');
    assert.equal(env.WINDIR, 'C:\\Windows');
    assert.equal(env.TEMP, 'C:\\Users\\Alice\\AppData\\Local\\Temp');
    assert.equal(env.HOMEDRIVE, 'C:');
    assert.equal(env.HOMEPATH, '\\Users\\Alice');
    assert.equal(env.GIT_CONFIG_GLOBAL, 'C:\\Users\\Alice\\.gitconfig');
    assert.equal(env.UNRELATED_SECRET, undefined);
  });

  it('resolveExecutableInPath honors semicolon PATH splitting and PATHEXT ordering for .exe/.cmd/.bat', () => {
    const existing = new Set<string>([
      'c:\\tools\\op-ssh-sign.exe',
      'c:\\tools\\custom-signer.cmd',
      'c:\\tools\\custom-signer.exe',
    ]);
    const isExec = (candidate: string) => existing.has(candidate.toLowerCase());

    assert.equal(
      resolveExecutableInPath(
        'op-ssh-sign',
        { Path: '"C:\\Empty";C:\\Tools', Pathext: '.EXE;.CMD;.BAT' },
        'win32',
        isExec,
      ),
      'C:\\Tools\\op-ssh-sign.exe',
    );

    // Custom PATHEXT order puts .CMD ahead of .EXE
    assert.equal(
      resolveExecutableInPath(
        'custom-signer',
        { Path: 'C:\\Tools', PATHEXT: '.CMD;.EXE' },
        'win32',
        isExec,
      ),
      'C:\\Tools\\custom-signer.cmd',
    );

    // Explicit extension resolves directly without double-suffixing
    assert.equal(
      resolveExecutableInPath(
        'op-ssh-sign.exe',
        { Path: 'C:\\Tools', PATHEXT: '.EXE;.CMD' },
        'win32',
        isExec,
      ),
      'C:\\Tools\\op-ssh-sign.exe',
    );
  });

  it('resolveGlobalSigningProgram and resolveGlobalDefaultKeyCommand handle Windows paths, extensionless signers, tilde USERPROFILE, and reject relative paths', () => {
    const existing = new Set<string>([
      'c:\\users\\alice\\appdata\\local\\1password\\app\\8\\op-ssh-sign.exe',
      'c:\\program files\\git\\usr\\bin\\ssh-keygen.exe',
    ]);
    const isExec = (candidate: string) => existing.has(candidate.toLowerCase());
    const winEnv: NodeJS.ProcessEnv = {
      USERPROFILE: 'C:\\Users\\Alice',
      Path: '"C:\\Program Files\\Git\\usr\\bin"',
      PATHEXT: '.EXE;.CMD;.BAT',
    };

    // Quoted absolute path with spaces
    assert.equal(
      resolveGlobalSigningProgram('"C:\\Program Files\\Git\\usr\\bin\\ssh-keygen.exe"', winEnv, 'win32', isExec),
      'C:\\Program Files\\Git\\usr\\bin\\ssh-keygen.exe',
    );
    // Extensionless absolute path resolves .exe via PATHEXT
    assert.equal(
      resolveGlobalSigningProgram('C:\\Users\\Alice\\AppData\\Local\\1Password\\app\\8\\op-ssh-sign', winEnv, 'win32', isExec),
      'C:\\Users\\Alice\\AppData\\Local\\1Password\\app\\8\\op-ssh-sign.exe',
    );
    // Tilde path expands against USERPROFILE on win32
    assert.equal(
      resolveGlobalSigningProgram('~\\AppData\\Local\\1Password\\app\\8\\op-ssh-sign.exe', winEnv, 'win32', isExec),
      'C:\\Users\\Alice\\AppData\\Local\\1Password\\app\\8\\op-ssh-sign.exe',
    );
    // Bare program name resolves from semicolon PATH
    assert.equal(
      resolveGlobalSigningProgram('ssh-keygen', winEnv, 'win32', isExec),
      'C:\\Program Files\\Git\\usr\\bin\\ssh-keygen.exe',
    );
    // Quoted defaultKeyCommand validates executable token
    assert.equal(
      resolveGlobalDefaultKeyCommand(
        '"C:\\Users\\Alice\\AppData\\Local\\1Password\\app\\8\\op-ssh-sign.exe" --list',
        winEnv,
        'win32',
        isExec,
      ),
      '"C:\\Users\\Alice\\AppData\\Local\\1Password\\app\\8\\op-ssh-sign.exe" --list',
    );

    // Repo-relative & drive-relative paths are rejected
    assert.equal(resolveGlobalSigningProgram('.\\evil-signer.exe', winEnv, 'win32', isExec), null);
    assert.equal(resolveGlobalSigningProgram('./evil-signer.cmd', winEnv, 'win32', isExec), null);
    assert.equal(resolveGlobalSigningProgram('C:relative\\op-ssh-sign.exe', winEnv, 'win32', isExec), null);
  });

  it('formatRedactedSigningError redacts Windows backslash, forward-slash, and differently-cased paths', () => {
    const detail = formatRedactedSigningError(
      {
        stderr:
          'error: failed in C:/Users/Alice/Repo and c:\\users\\alice\\repo with home C:\\Users\\Alice\\.ssh\\key',
      },
      'C:\\Users\\Alice\\Repo',
      { UserProfile: 'C:\\Users\\Alice' },
      'win32',
    );
    assert.ok(detail);
    assert.equal(detail.includes('Alice'), false);
    assert.equal(detail.includes('Repo'), false);
    assert.match(detail, /<path>/);
  });

  it('resolveExecutableInPath and openEditor resolve real .cmd/.exe files via semicolon PATH on disk', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-win32-commit-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const dirA = path.join(tmp, 'dir-a');
    const dirB = path.join(tmp, 'dir-b');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    const signerExe = path.join(dirB, 'op-ssh-sign.exe');
    const codeCmd = path.join(dirB, 'code.cmd');
    fs.writeFileSync(signerExe, 'stub', 'utf8');
    fs.writeFileSync(codeCmd, '@echo off\r\n', 'utf8');

    assert.equal(
      resolveExecutableInPath('op-ssh-sign', { Path: `${dirA};${dirB}`, PATHEXT: '.EXE;.CMD' }, 'win32'),
      signerExe,
    );

    const invoked: string[] = [];
    const opened = await openEditor(tmp, 'code', {
      platform: 'win32',
      env: { Path: `${dirA};${dirB}`, USERPROFILE: tmp },
      execFileFn: ((file: string, _args: readonly string[], _opts: unknown, cb: (err: Error | null) => void) => {
        invoked.push(file);
        cb(null);
      }) as never,
    });
    assert.equal(opened, true);
    assert.deepEqual(invoked, [codeCmd]);
  });
});
