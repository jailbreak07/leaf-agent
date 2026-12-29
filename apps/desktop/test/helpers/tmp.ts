import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function makeTempDirSync(prefix = 'leaf-desktop-test-'): string {
  // The scanner, ESM loader and process.cwd() resolve aliases such as macOS /var.
  // Native realpath also expands Windows 8.3 components before paths are passed
  // to child processes and security checks.
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

// Keep a deliberately narrow PATH while allowing native Windows subprocesses
// to find the system shell and write only inside the fixture.
export function windowsTestEnv(homeDir: string, tmpDir: string): NodeJS.ProcessEnv {
  if (process.platform !== 'win32') return {};
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  return {
    SystemRoot: systemRoot,
    WINDIR: process.env.WINDIR || systemRoot,
    ComSpec: process.env.ComSpec || path.join(systemRoot, 'System32', 'cmd.exe'),
    PATHEXT: process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD',
    TEMP: tmpDir,
    TMP: tmpDir,
    USERPROFILE: homeDir,
    APPDATA: path.join(homeDir, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local'),
  };
}

export function writeFixture(filePath: string, content: string, mode?: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  if (mode !== undefined && process.platform !== 'win32') {
    fs.chmodSync(filePath, mode);
  }
}

export function writeExecutable(filePath: string, content = '#!/bin/sh\necho "1.0.0"\n'): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  if (process.platform !== 'win32') {
    fs.chmodSync(filePath, 0o755);
  }
  return filePath;
}

export function writeJson(filePath: string, data: unknown): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  return filePath;
}

// Match npm's forwarding shim so both the scanner and OAR can launch without a shell.
export function writeCrossPlatformClaudeStub(homeDir: string): void {
  const dir = path.join(homeDir, '.claude', 'local');
  if (process.platform === 'win32') {
    writeFixture(path.join(dir, 'claude.cmd'), '@node "%~dp0claude.cjs" %*\r\n');
    writeFixture(
      path.join(dir, 'claude.cjs'),
      `console.log(process.argv[2] === 'auth' ? '{"loggedIn":true}' : '2.1.320 (Claude Code)');\n`,
    );
    // Finder/Explorer startup tests deliberately exclude Node from PATH.
    fs.copyFileSync(process.execPath, path.join(dir, 'node.exe'));
    return;
  }
  writeExecutable(
    path.join(dir, 'claude'),
    '#!/bin/sh\nif [ "$1" = "auth" ] && [ "$2" = "status" ]; then echo \'{"loggedIn":true}\'; exit 0; fi\necho "2.1.320 (Claude Code)"\n',
  );
}
