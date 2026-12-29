import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import {
  buildRemoteBuildScript, extractPlatformArtifactsAndManifest, REPO_ROOT,
  resolveDesktopBuildSha,
} from '../../../scripts/ci-desktop-remote.mjs';

it('rejects app-only, empty, ambiguous and mismatched DMG archives before publishing a manifest', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-dmg-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stage = path.join(root, 'stage');
  const archive = path.join(root, 'macos.tar.gz');
  const out = path.join(root, 'out');
  fs.mkdirSync(path.join(stage, 'Leaf Agent.app'), { recursive: true });
  fs.writeFileSync(path.join(stage, 'Leaf Agent.app', 'Info.plist'), 'plist');
  async function reject(options = {}) {
    execFileSync('tar', ['-czf', path.basename(archive), '-C', 'stage', '.'], { cwd: root });
    const result = await extractPlatformArtifactsAndManifest(archive, out, 'macos', options);
    assert.equal(result.ok, false);
    assert.ok(result.error);
    assert.match(result.error, /\.dmg/);
    assert.equal(fs.existsSync(path.join(out, 'manifest.json')), false);
  }
  await reject();
  fs.writeFileSync(path.join(stage, 'a.dmg'), '');
  await reject();
  fs.writeFileSync(path.join(stage, 'a.dmg'), 'a');
  await reject({ expectedArtifacts: [{ name: 'a.dmg', sha256: '0'.repeat(64), sizeBytes: 1 }] });
  fs.writeFileSync(path.join(stage, 'b.dmg'), 'b');
  await reject();
});

it('prepares the selected Node on each remote target and announces the same macOS minimum as the bundle', () => {
  const sha = resolveDesktopBuildSha(REPO_ROOT, {});
  assert.ok(buildRemoteBuildScript('macos', { buildSha: sha }).includes(`export LEAF_DESKTOP_BUILD_SHA="${sha}"`));
  for (const [platform, target] of [['macos', 'darwin-arm64'], ['windows', 'win-x64'], ['linux', 'linux-x64']]) {
    const script = buildRemoteBuildScript(platform, {});
    const node = script.indexOf(`prepare-tauri-build.mjs --node-only --target ${target}`);
    assert.ok(node >= 0 && node < script.indexOf('cargo tauri build'));
  }
  const desktop = path.join(REPO_ROOT, 'apps/desktop');
  const conf = JSON.parse(fs.readFileSync(path.join(desktop, 'src-tauri/tauri.conf.json'), 'utf8'));
  assert.equal(conf.bundle.macOS.minimumSystemVersion, '13.5');
  const guide = fs.readFileSync(path.join(REPO_ROOT, 'docs/install-skill.md'), 'utf8');
  assert.match(guide, /Apple Silicon \(arm64\).*13\.5 或更高版本/);
});
