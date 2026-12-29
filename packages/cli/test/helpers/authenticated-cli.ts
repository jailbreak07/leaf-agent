import fs from 'node:fs';
import path from 'node:path';

export function installSignedOutCli(dir: string, name: 'codex' | 'claude'): string {
  fs.mkdirSync(dir, { recursive: true });
  const win = process.platform === 'win32';
  const binary = path.join(dir, win ? name + '.cmd' : name);
  fs.writeFileSync(binary, win
    ? '@echo off\r\necho Not logged in 1>&2\r\nexit /b 1\r\n'
    : '#!/bin/sh\necho "Not logged in" >&2\nexit 1\n', { mode: 0o755 });
  return binary;
}

export function installAuthenticatedCli(dir: string, name: 'codex' | 'claude'): void {
  fs.mkdirSync(dir, { recursive: true });
  const args = name === 'codex' ? 'login status' : 'auth status --json';
  const output = name === 'codex' ? 'Logged in using ChatGPT' : '{"loggedIn":true}';
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(dir, name + '.cmd'), `@echo off\r\nif "%*"=="--version" (echo ${name} 1.0.0 & exit /b 0)\r\nif not "%*"=="${args}" exit /b 1\r\necho ${output}\r\n`);
  } else {
    fs.writeFileSync(path.join(dir, name), `#!/bin/sh\nif [ "$*" = "--version" ]; then echo "${name} 1.0.0"; exit 0; fi\n[ "$*" = "${args}" ] || exit 1\necho '${output}'\n`, { mode: 0o755 });
  }
}
