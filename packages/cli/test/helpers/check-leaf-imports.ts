import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';

const dataDir = process.argv[2];
const loaded = new Set<string>();
registerHooks({
  load(url, context, next) {
    if (url.startsWith('file:')) {
      try {
        loaded.add(fileURLToPath(url).replaceAll('\\', '/'));
      } catch {
        loaded.add(url);
      }
    }
    return next(url, context);
  },
});

const repoPackageModules = () =>
  [...loaded].filter(
    (p) =>
      /\/packages\/[^/]+\/(?:src|dist|bin)\//.test(p) &&
      !p.endsWith('/packages/cli/test/helpers/check-leaf-imports.ts'),
  );
const cliModules = () => [...loaded].filter((p) => p.includes('/packages/cli/src/'));

const { runCli, startLeafStack } = await import('../../src/leaf.ts');
assert.deepEqual(
  cliModules().map((p) => p.split('/').at(-1)).sort(),
  ['cli-meta.ts', 'leaf.ts'],
);
assert.deepEqual(
  repoPackageModules().map((p) => p.split('/packages/').at(-1)).sort(),
  ['cli/src/cli-meta.ts', 'cli/src/leaf.ts'],
);

// Verify top-level leaf --version and leaf --help fast-path without loading @leaf/platform or other packages.
const origStdoutWrite = process.stdout.write.bind(process.stdout);
const captured: string[] = [];
process.stdout.write = ((chunk: string | Uint8Array) => {
  captured.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
  return true;
}) as typeof process.stdout.write;
try {
  assert.equal(await runCli(['--version']), 0);
  assert.equal(await runCli(['--help']), 0);
} finally {
  process.stdout.write = origStdoutWrite;
}
assert.match(captured[0] ?? '', /^leaf v\d+\.\d+\.\d+/);
assert.match(captured[1] ?? '', /leaf — Leaf Agent cross-platform runtime launcher & CLI/);
assert.deepEqual(
  repoPackageModules().map((p) => p.split('/packages/').at(-1)).sort(),
  ['cli/src/cli-meta.ts', 'cli/src/leaf.ts'],
);

// Verify ctx --help fast-paths without loading @leaf/kernel, @leaf/store, or @leaf/platform.
const { runCtxMain } = await import('../../src/ctx/index.ts');
const ctxHelpRes = await runCtxMain(['--help']);
assert.equal(ctxHelpRes.exitCode, 0);
assert.match(ctxHelpRes.stdout, /ctx - Leaf Agent CLI/);
assert.deepEqual(
  repoPackageModules().map((p) => p.split('/packages/').at(-1)).sort(),
  [
    'cli/src/cli-meta.ts',
    'cli/src/ctx/args.ts',
    'cli/src/ctx/index.ts',
    'cli/src/ctx/oss-boundary.ts',
    'cli/src/leaf.ts',
  ],
);

const beforeStack = performance.now();
const stack = await startLeafStack(
  { mode: 'local', processModel: 'inline', dataDir, gatewayPort: 0, runnerCount: 0 },
  { HOME: dataDir, LEAF_MODEL_PROVIDER: 'mock', LEAF_TEST_FAST_SQLITE: '1' },
  0,
);
try {
  assert.ok('bootMs' in stack.ready && Number(stack.ready.bootMs) >= Math.round(beforeStack));
  assert.ok(stack.worktreeGcCoordinator);
  assert.ok(
    !cliModules().some((p) =>
      /\/(supervisor|runner-daemon|node-cli|doctor-setup|setup-takeover-scan)\.ts$/.test(p),
    ),
  );
  assert.ok(![...loaded].some((p) => p.includes('/packages/runner/src/')));
} finally {
  await stack.stop();
}
