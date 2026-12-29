import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { KernelDb } from '../../../kernel/src/index.ts';
import type { HostHealthSample } from '../../../node/src/index.ts';

export function seedDefaultActors(kdb: KernelDb, now = Date.now()): void {
  const ins = kdb.raw.prepare(
    `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
     VALUES (?, ?, ?, ?, ?, 'idle', 'gemini-4-neon', '.', -1, 0, ?)`,
  );
  ins.run('agent1', 'root', 'Master', null, null, now);
  ins.run('proj1', 'worker', 'Project 1', 'agent1', null, now);
  ins.run('del-sim-w1', 'worker', 'Worker 1', 'agent1', 'proj1', now);
}

export function createWorkspaceTarball(
  rootDir: string,
  sizeBytes = 32_768,
): { tarPath: string; sha256: string; buf: Buffer } {
  const srcDir = path.join(rootDir, `ws-src-${crypto.randomBytes(3).toString('hex')}`);
  fs.mkdirSync(path.join(srcDir, 'apps', 'desktop', 'src-tauri'), { recursive: true });
  fs.writeFileSync(
    path.join(srcDir, 'apps', 'desktop', 'src-tauri', 'tauri.conf.json'),
    JSON.stringify({ version: '0.2.0' }),
    'utf8',
  );
  fs.writeFileSync(path.join(srcDir, 'payload.bin'), crypto.randomBytes(sizeBytes));
  const tarPath = path.join(rootDir, `workspace-${crypto.randomBytes(3).toString('hex')}.tar.gz`);
  const res = spawnSync('tar', ['-czf', tarPath, '-C', srcDir, '.'], { encoding: 'utf8' });
  assert.equal(res.status, 0, `tar failed: ${res.stderr}`);
  const buf = fs.readFileSync(tarPath);
  return { tarPath, sha256: crypto.createHash('sha256').update(buf).digest('hex'), buf };
}

export function makeHealthySample(overrides: Partial<HostHealthSample> = {}): HostHealthSample {
  return {
    onBattery: false,
    batteryPercent: 100,
    load1m: 0.8,
    cpuCount: 8,
    normalizedLoad: 0.1,
    memoryPressure: 'normal',
    ...overrides,
  };
}
