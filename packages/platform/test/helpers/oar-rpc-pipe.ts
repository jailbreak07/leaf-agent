import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';

export async function assertOarRpcPipeModes(moduleUrl: URL, dir: string): Promise<void> {
  const code = `import { hasOarRpcPipe } from ${JSON.stringify(moduleUrl.href)};
    console.log(hasOarRpcPipe({}), hasOarRpcPipe({ OAR_PI_RPC_DIRECTORY: 'rpc' }));`;
  const probe = async (fd: 'pipe' | 'overlapped' | 'ignore' | number, expected: string) => {
    // Node only supports Windows overlapped handles in asynchronous spawn.
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
      stdio: ['ignore', 'pipe', 'pipe', fd],
    });
    let stdout = '';
    let stderr = '';
    child.stdout!.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr!.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    const [status, signal] = await once(child, 'close');
    assert.equal(status, 0, `fd 3 = ${fd}, signal = ${signal}: ${stderr}`);
    assert.equal(stdout.trim(), expected, `fd 3 = ${fd}`);
  };

  await probe('pipe', 'false true');
  if (process.platform === 'win32') await probe('overlapped', 'false true');
  await probe('ignore', 'false false');
  const file = path.join(dir, 'regular-file');
  fs.writeFileSync(file, 'fd 3 is not an RPC pipe');
  const regularFd = fs.openSync(file, 'r');
  try {
    await probe(regularFd, 'false false');
  } finally {
    fs.closeSync(regularFd);
  }
}
