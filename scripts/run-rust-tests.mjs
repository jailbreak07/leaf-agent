#!/usr/bin/env node
// Runs `cargo test` for crates/leaf-proc and apps/desktop/src-tauri when `cargo`
// is installed, failing loudly on any cargo test failure (or when --require /
// LEAF_REQUIRE_RUST_TESTS=1 is set and `cargo` is missing).

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');

export const RUST_TEST_TARGETS = Object.freeze([
  Object.freeze({
    id: 'leaf-proc',
    manifestPath: 'crates/leaf-proc/Cargo.toml',
    args: Object.freeze(['test', '--locked', '--manifest-path', 'crates/leaf-proc/Cargo.toml']),
  }),
  Object.freeze({
    id: 'desktop-tauri',
    manifestPath: 'apps/desktop/src-tauri/Cargo.toml',
    args: Object.freeze(['test', '--locked', '--manifest-path', 'apps/desktop/src-tauri/Cargo.toml', '--lib']),
  }),
]);

export function parseRustTestArgs(argv, env = process.env) {
  let requireCargo = env.LEAF_REQUIRE_RUST_TESTS === '1' || env.LEAF_REQUIRE_RUST_TESTS === 'true';
  const crateIds = [];
  const extraCargoArgs = [];
  let passthrough = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (passthrough) {
      extraCargoArgs.push(arg);
      continue;
    }
    if (arg === '--') {
      passthrough = true;
      continue;
    }
    if (arg === '--require') {
      requireCargo = true;
      continue;
    }
    if (arg === '--crate') {
      const next = argv[i + 1];
      if (!next) {
        throw new Error('Missing value for --crate (expected leaf-proc or desktop-tauri)');
      }
      crateIds.push(next);
      i += 1;
      continue;
    }
    extraCargoArgs.push(arg);
  }

  return { requireCargo, crateIds, extraCargoArgs };
}

export function selectRustTestTargets(crateIds) {
  if (!crateIds || crateIds.length === 0) return [...RUST_TEST_TARGETS];
  const byId = new Map(RUST_TEST_TARGETS.map((t) => [t.id, t]));
  const selected = [];
  const seen = new Set();
  for (const id of crateIds) {
    const target = byId.get(id);
    if (!target) {
      throw new Error(`Unknown Rust test target "${id}" (expected one of: ${[...byId.keys()].join(', ')})`);
    }
    if (!seen.has(id)) {
      seen.add(id);
      selected.push(target);
    }
  }
  return selected;
}

export function runRustTests(opts = {}) {
  const cwd = opts.cwd ?? REPO_ROOT;
  const env = opts.env ?? process.env;
  const cargoBin = opts.cargoBin ?? 'cargo';
  const spawnSyncImpl = opts.spawnSyncImpl ?? spawnSync;
  const log = opts.log ?? ((msg) => console.log(msg));
  const errorLog = opts.errorLog ?? ((msg) => console.error(msg));
  const requireCargo = Boolean(opts.requireCargo);
  const extraCargoArgs = Array.isArray(opts.extraCargoArgs) ? opts.extraCargoArgs : [];
  const targets = selectRustTestTargets(opts.crateIds);

  for (const target of targets) {
    const absManifest = path.resolve(cwd, target.manifestPath);
    if (!fs.existsSync(absManifest)) {
      errorLog(`[test:rust] Missing Cargo manifest for ${target.id}: ${target.manifestPath}`);
      return { ok: false, exitCode: 1, skipped: false, failedTarget: target.id, reason: 'manifest_missing' };
    }
  }

  const probe = spawnSyncImpl(cargoBin, ['--version'], {
    cwd,
    env,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (probe.error || probe.status !== 0) {
    const detail = probe.error ? probe.error.message : `exit status ${String(probe.status)}`;
    if (requireCargo) {
      errorLog(
        `[test:rust] cargo is required (--require / LEAF_REQUIRE_RUST_TESTS=1) but unavailable (${detail})`,
      );
      return { ok: false, exitCode: 1, skipped: false, reason: 'cargo_missing' };
    }
    errorLog(
      `[test:rust] cargo not found (${detail}); skipping Rust tests for ${targets.map((t) => t.id).join(', ')} (pass --require or set LEAF_REQUIRE_RUST_TESTS=1 to fail when cargo is unavailable)`,
    );
    return { ok: true, exitCode: 0, skipped: true, reason: 'cargo_missing', ranTargets: [] };
  }

  const ranTargets = [];
  for (const target of targets) {
    const args = [...target.args, ...extraCargoArgs];
    log(`[test:rust] Running ${target.id}: ${cargoBin} ${args.join(' ')}`);
    const res = spawnSyncImpl(cargoBin, args, {
      cwd,
      env,
      stdio: 'inherit',
      windowsHide: true,
    });
    if (res.error) {
      errorLog(`[test:rust] ${target.id} failed to spawn ${cargoBin}: ${res.error.message}`);
      return {
        ok: false,
        exitCode: 1,
        skipped: false,
        failedTarget: target.id,
        reason: 'spawn_error',
        ranTargets,
      };
    }
    if (res.status !== 0) {
      const code = typeof res.status === 'number' && res.status !== 0 ? res.status : 1;
      const reasonDetail = res.signal ? `signal ${res.signal}` : `exit code ${code}`;
      errorLog(`[test:rust] ${target.id} FAILED (${reasonDetail})`);
      return {
        ok: false,
        exitCode: code,
        skipped: false,
        failedTarget: target.id,
        reason: 'cargo_test_failed',
        ranTargets,
      };
    }
    ranTargets.push(target.id);
  }

  return { ok: true, exitCode: 0, skipped: false, ranTargets };
}

const isMain =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  try {
    const parsed = parseRustTestArgs(process.argv.slice(2), process.env);
    const result = runRustTests(parsed);
    process.exit(result.exitCode);
  } catch (err) {
    console.error(`[test:rust] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
