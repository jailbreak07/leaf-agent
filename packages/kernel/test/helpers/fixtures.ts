import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

export function assertFtsIntegrity(
  raw: DatabaseSync,
  ftsTable: 'deliverables_fts_v2' | 'deliverables_fts_v3' | 'messages_meta_fts_v2' = 'messages_meta_fts_v2',
): void {
  raw.exec(`INSERT INTO ${ftsTable}(${ftsTable}) VALUES('integrity-check');`);
}

export function generateEd25519PubPem(): string {
  return crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  }).publicKey;
}

export function deterministicVec(text: string, dims: number): Float32Array {
  const out = new Float32Array(dims);
  let seed = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    seed ^= text.charCodeAt(i);
    seed = Math.imul(seed, 16777619) >>> 0;
  }
  let x = seed || 1;
  for (let i = 0; i < dims; i += 1) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    out[i] = (x / 0xffffffff) * 2 - 1;
  }
  return out;
}

export function runGit(cwd: string, args: string[], envExtra?: Record<string, string>): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Leaf Test',
      GIT_AUTHOR_EMAIL: 'leaf-test@example.com',
      GIT_COMMITTER_NAME: 'Leaf Test',
      GIT_COMMITTER_EMAIL: 'leaf-test@example.com',
      ...envExtra,
    },
  }).trim();
}

export function initGitRepo(
  repoDir: string,
  initialFile: { relPath: string; content: string; message?: string } = {
    relPath: path.join('packages', 'core', 'src', 'index.ts'),
    content: 'export const v = 1;\n',
    message: 'chore: initial commit',
  },
): string {
  fs.mkdirSync(repoDir, { recursive: true });
  runGit(repoDir, ['init', '-b', 'main']);
  runGit(repoDir, ['config', 'user.name', 'Leaf Test']);
  runGit(repoDir, ['config', 'user.email', 'leaf-test@example.com']);
  const abs = path.join(repoDir, initialFile.relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, initialFile.content, 'utf8');
  runGit(repoDir, ['add', '.']);
  runGit(repoDir, ['commit', '-m', initialFile.message ?? 'chore: initial commit']);
  return runGit(repoDir, ['rev-parse', 'HEAD']);
}

export function commitFile(repoDir: string, relPath: string, content: string, message: string): string {
  const abs = path.join(repoDir, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  runGit(repoDir, ['add', '-A']);
  runGit(repoDir, ['commit', '-m', message]);
  return runGit(repoDir, ['rev-parse', 'HEAD']);
}

// Opt in only the tests that exercise automatic dispatch, before their first observation.
export function seedAutopilot(raw: DatabaseSync, allowDiscovery = false): void {
  if (allowDiscovery) raw.prepare("INSERT OR IGNORE INTO kernel_meta(key, val, updated_at) VALUES ('autopilotDiscovery', '1', ?)").run(Date.now());
  raw.prepare("INSERT OR IGNORE INTO kernel_meta(key, val, updated_at) VALUES ('autopilotUntil', ?, ?)")
    .run(String(Number.MAX_SAFE_INTEGER), Date.now());
}
