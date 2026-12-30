import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildPrepWorkerEnv, resolvePrepWorkerUrl } from '../src/remote-cas/prep-worker-pool.ts';

describe('win32 remote-cas prep worker URL and environment resolution', () => {
  it('resolvePrepWorkerUrl produces valid encoded file: URLs for Windows drive, spaces/#, UNC, and .ts sources', () => {
    const tsUrl = resolvePrepWorkerUrl(
      'file:///C:/Program%20Files/Leaf%20Agent/packages/node/src/remote-cas/prep-worker-pool.TS?v=1',
      { platform: 'win32' },
    );
    assert.ok(tsUrl instanceof URL);
    assert.equal(tsUrl.protocol, 'file:');
    assert.equal(
      tsUrl.href,
      'file:///C:/Program%20Files/Leaf%20Agent/packages/node/src/remote-cas/prep-worker.ts',
    );

    const distUrl = resolvePrepWorkerUrl(
      'file:///C:/Program%20Files/Leaf%20%231/packages/cli/dist/_chunks/shared.js',
      {
        platform: 'win32',
        runtimeRoot: 'C:\\Program Files\\Leaf #1',
      },
    );
    assert.ok(distUrl instanceof URL);
    assert.equal(
      distUrl.href,
      'file:///C:/Program%20Files/Leaf%20%231/packages/node/dist/remote-cas/prep-worker.js',
    );

    const uncUrl = resolvePrepWorkerUrl(
      'file://fileserver/share/leaf/packages/cli/dist/_chunks/shared.js',
      {
        platform: 'win32',
        runtimeRoot: '\\\\fileserver\\share\\leaf',
      },
    );
    assert.ok(uncUrl instanceof URL);
    assert.equal(
      uncUrl.href,
      'file://fileserver/share/leaf/packages/node/dist/remote-cas/prep-worker.js',
    );
  });

  it('buildPrepWorkerEnv preserves case-insensitive Windows system variables and excludes secrets', () => {
    const env = buildPrepWorkerEnv(
      {
        Path: 'C:\\Windows\\System32;C:\\Program Files\\Git\\cmd',
        Pathext: '.COM;.EXE;.BAT;.CMD',
        ComSpec: 'C:\\Windows\\System32\\cmd.exe',
        SYSTEMROOT: 'C:\\Windows',
        windir: 'C:\\Windows',
        UserProfile: 'C:\\Users\\Alice',
        LocalAppData: 'C:\\Users\\Alice\\AppData\\Local',
        Temp: 'C:\\Temp',
        OPENAI_API_KEY: 'must-not-leak',
      },
      'win32',
    );
    assert.equal(env.PATH, 'C:\\Windows\\System32;C:\\Program Files\\Git\\cmd');
    assert.equal(env.PATHEXT, '.COM;.EXE;.BAT;.CMD');
    assert.equal(env.COMSPEC, 'C:\\Windows\\System32\\cmd.exe');
    assert.equal(env.SystemRoot, 'C:\\Windows');
    assert.equal(env.WINDIR, 'C:\\Windows');
    assert.equal(env.USERPROFILE, 'C:\\Users\\Alice');
    assert.equal(env.LOCALAPPDATA, 'C:\\Users\\Alice\\AppData\\Local');
    assert.equal(env.TEMP, 'C:\\Temp');
    assert.equal(env.OPENAI_API_KEY, undefined);
  });
});
