import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { openKernelDb } from '../../kernel/src/index.ts';
import { GatewayRoStore } from '../src/ro-store.ts';
import type { RouteContext } from '../src/routes/context.ts';
import {
  clearResourcesCache,
  collectResourcesTelemetry,
  type ResourcesTelemetryProbes,
} from '../src/routes/resources.ts';
import { createTestRouteContext } from './helpers/route-context.ts';
import { makeTmpDir } from './helpers/tmp.ts';

async function withIsolatedResourcesCtx(
  fn: (fakeCtx: RouteContext) => Promise<void>,
): Promise<void> {
  const dir = makeTmpDir('leaf-res-slices-');
  const dbPath = path.join(dir, 'state.db');
  const tracesDir = path.join(dir, 'traces');
  fs.mkdirSync(tracesDir, { recursive: true });
  const kdb = openKernelDb(dbPath);
  kdb.close();
  const store = new GatewayRoStore({ dbPath, tracesDir, buildId: 'res-slices-test' });
  const fakeCtx = createTestRouteContext({
    store,
    dbPath,
    tracesDir,
    config: { socketPath: path.join(dir, 'missing.sock'), workFileRoots: [dir] },
    eventLoopDelay: undefined,
  });
  try {
    await fn(fakeCtx);
  } finally {
    clearResourcesCache(store);
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('Gateway /api/resources service slices optional runtime hygiene', () => {
  it('omits empty agy row on non-agy multi-process, inline, and Windows hosts while surfacing active runtime CLIs', async () => {
    await withIsolatedResourcesCtx(async (fakeCtx) => {
      const pid = process.pid;

      // 1. Multi-process mode with no optional runtime processes: only the 4 core Leaf slices appear
      const multiNoRuntimeProbes: ResourcesTelemetryProbes = {
        sampleProcesses: async () => [
          { pid, ppid: 1, cpuPct: 1.5, rssKb: 64 * 1024, args: 'node packages/gateway/src/index.ts --leaf-instance=inst1' },
          { pid: pid + 1, ppid: 1, cpuPct: 1.0, rssKb: 48 * 1024, args: 'node packages/kernel/src/index.ts --leaf-instance=inst1' },
          { pid: pid + 2, ppid: 1, cpuPct: 0.5, rssKb: 32 * 1024, args: 'node packages/cli/src/runner-daemon.ts --leaf-instance=inst1' },
        ],
        sampleGit: async () => null,
        probeKernelEventLoop: async () => null,
      };
      const multiNoRuntime = (
        await collectResourcesTelemetry(fakeCtx, { probes: multiNoRuntimeProbes, bypassCache: true })
      ).snapshot.blocks.services;
      assert.deepEqual(
        multiNoRuntime.items.map((s) => s.name),
        ['leaf-kernel', 'leaf-gateway', 'leaf-runner', 'leaf-execd'],
      );

      // 2. Multi-process mode with active owned codex + claude children: dynamically surfaces only active optional runtimes
      const multiWithCodexClaudeProbes: ResourcesTelemetryProbes = {
        sampleProcesses: async () => [
          { pid, ppid: 1, cpuPct: 1.0, rssKb: 64 * 1024, args: 'node packages/gateway/src/index.ts --leaf-instance=inst1' },
          { pid: pid + 2, ppid: 1, cpuPct: 0.5, rssKb: 32 * 1024, args: 'node packages/cli/src/runner-daemon.ts --leaf-instance=inst1' },
          { pid: pid + 10, ppid: pid + 2, cpuPct: 12.0, rssKb: 128 * 1024, args: '/usr/local/bin/codex exec --full-auto' },
          { pid: pid + 11, ppid: pid + 2, cpuPct: 8.0, rssKb: 96 * 1024, args: '/usr/local/bin/claude --print' },
          { pid: pid + 99, ppid: 1, cpuPct: 40.0, rssKb: 256 * 1024, args: '/usr/local/bin/agy unowned-external-session' },
        ],
        sampleGit: async () => null,
        probeKernelEventLoop: async () => null,
      };
      const multiWithRuntimes = (
        await collectResourcesTelemetry(fakeCtx, { probes: multiWithCodexClaudeProbes, bypassCache: true })
      ).snapshot.blocks.services;
      assert.deepEqual(
        multiWithRuntimes.items.map((s) => s.name),
        ['leaf-kernel', 'leaf-gateway', 'leaf-runner', 'leaf-execd', 'codex', 'claude'],
      );
      assert.equal(multiWithRuntimes.items.find((s) => s.name === 'codex')?.pidCount.value, 1);
      assert.equal(multiWithRuntimes.items.find((s) => s.name === 'claude')?.pidCount.value, 1);
      assert.equal(multiWithRuntimes.items.find((s) => s.name === 'agy'), undefined);

      // 3. Inline mode without agy: only leaf-inline row appears
      fakeCtx.env = { LEAF_PROCESS_MODEL: 'inline' };
      const inlineNoAgy = (
        await collectResourcesTelemetry(fakeCtx, {
          probes: {
            sampleProcesses: async () => [
              { pid, ppid: 1, cpuPct: 2.0, rssKb: 80 * 1024, args: 'node bin/leaf.mjs up' },
            ],
            sampleGit: async () => null,
            probeKernelEventLoop: async () => null,
          },
          bypassCache: true,
        })
      ).snapshot.blocks.services;
      assert.deepEqual(inlineNoAgy.items.map((s) => s.name), ['leaf-inline']);

      // 4. Inline mode on Windows (selfOnly fallback): only leaf-inline row appears
      const winInline = (
        await collectResourcesTelemetry(fakeCtx, {
          probes: { platform: 'win32', sampleGit: async () => null, probeKernelEventLoop: async () => null },
          bypassCache: true,
        })
      ).snapshot.blocks.services;
      assert.deepEqual(winInline.items.map((s) => s.name), ['leaf-inline']);
    });
  });
});
