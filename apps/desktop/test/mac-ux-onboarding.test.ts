import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { scanLocalNodeCapabilities } from '../../../packages/node/src/index.ts';
import { buildUiScanSnapshot, resolveCliCredentialLocator } from '../src/scan-adapter.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(TEST_DIR, '..');
const ICONS_DIR = path.join(DESKTOP_ROOT, 'src-tauri', 'icons');

function decodePngRgba(png: Buffer): { width: number; height: number; rgba: Uint8Array } {
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  let width = 0;
  let height = 0;
  const idat: Buffer[] = [];
  for (let off = 8; off < png.length; ) {
    const len = png.readUInt32BE(off);
    const type = png.subarray(off + 4, off + 8).toString('ascii');
    const data = png.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      assert.equal(data[8], 8, 'expected 8-bit PNG');
      assert.equal(data[9], 6, 'expected RGBA PNG');
    } else if (type === 'IDAT') {
      idat.push(data);
    }
    off += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const rgba = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const srcOff = y * (stride + 1) + 1;
    const dstOff = y * stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[srcOff + x] ?? 0;
      const a = x >= 4 ? rgba[dstOff + x - 4]! : 0;
      const b = y > 0 ? rgba[dstOff - stride + x]! : 0;
      if (filter === 0) rgba[dstOff + x] = v;
      else if (filter === 1) rgba[dstOff + x] = (v + a) & 0xff;
      else if (filter === 2) rgba[dstOff + x] = (v + b) & 0xff;
      else throw new Error(`Unsupported PNG filter ${filter}`);
    }
  }
  return { width, height, rgba };
}

function writeFile(filePath: string, content: string, mode = 0o600): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { encoding: 'utf8', mode });
}

function writeExec(filePath: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, '#!/bin/sh\necho ok\n', { encoding: 'utf8', mode: 0o755 });
  if (process.platform !== 'win32') {
    fs.chmodSync(filePath, 0o755);
  }
}

describe('macOS Desktop onboarding: agy readiness/locator & explicit primaryCodingCliId routing', () => {
  it(
    'discovers Antigravity CLI without reading ~/.gemini/antigravity-cli/antigravity-oauth-token and defers auth to official CLI',
    { skip: process.platform === 'win32' ? '[PLATFORM_ONLY] POSIX colon-delimited PATH and executable fixtures' : false },
    async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3727-desktop-scan-'));
    try {
      const binDir = path.join(tmp, 'bin');
      writeExec(path.join(binDir, 'agy'));
      writeFile(path.join(tmp, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'oauth-token-data');

      const scan = await scanLocalNodeCapabilities({
        homeDir: tmp,
        platform: 'darwin',
        includeSystemDirs: false,
        env: { HOME: tmp, PATH: binDir },
        skipLocalModels: true,
      });
      const snapshot = buildUiScanSnapshot({
        scan,
        nodeId: 'node-mac-test',
        nodeName: 'MacBook Pro',
        homeDir: tmp,
        env: { HOME: tmp, PATH: binDir },
      });

      const agy = snapshot.codingClis.find((c) => c.id === 'cli-antigravity');
      assert.ok(agy, 'expected cli-antigravity in snapshot');
      assert.equal(agy.readiness, 'unknown');
      assert.equal(agy.credential, null);

      const winLocator = resolveCliCredentialLocator('agy', 'win32', tmp, { USERPROFILE: tmp });
      assert.equal(winLocator.kind, 'oauth_session');
      assert.equal(winLocator.locator, 'official CLI (agy verified on demand)');
      assert.equal(winLocator.uploaded, false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    },
  );

  it('never reads jetski_state.pbtxt, refuses false-positive ready on IDE Electron files, and surfaces pure IDE installs honestly', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3727-desktop-keychain-'));
    const tmpApp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3727-desktop-appsupport-'));
    const tmpIdeOnly = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3727-desktop-ide-only-'));
    try {
      if (process.platform !== 'win32') {
        const binDir = path.join(tmp, 'bin');
        writeExec(path.join(binDir, 'agy'));
        writeFile(path.join(tmp, '.gemini', 'antigravity-cli', 'jetski_state.pbtxt'), 'state: "signed_in"');

        const scan = await scanLocalNodeCapabilities({
          homeDir: tmp,
          platform: 'darwin',
          includeSystemDirs: false,
          env: { HOME: tmp, PATH: binDir },
          skipLocalModels: true,
        });
        const snapshot = buildUiScanSnapshot({
          scan,
          nodeId: 'node-mac-keychain',
          nodeName: 'MacBook Pro',
          homeDir: tmp,
          env: { HOME: tmp, PATH: binDir },
        });

        const agy = snapshot.codingClis.find((c) => c.id === 'cli-antigravity');
        assert.ok(agy);
        assert.equal(agy.readiness, 'unknown');
        assert.equal(agy.credential, null);

        // Co-installed unauthenticated agy CLI + Antigravity IDE Electron files MUST NOT report ready
        const binDirApp = path.join(tmpApp, 'bin');
        writeExec(path.join(binDirApp, 'agy'));
        writeFile(
          path.join(tmpApp, 'Library', 'Application Support', 'Antigravity', 'User', 'globalStorage', 'state.vscdb'),
          'state-db',
        );
        writeFile(
          path.join(tmpApp, 'Library', 'Application Support', 'Antigravity', 'Local State'),
          '{}',
        );
        const scanApp = await scanLocalNodeCapabilities({
          homeDir: tmpApp,
          platform: 'darwin',
          includeSystemDirs: false,
          env: { HOME: tmpApp, PATH: binDirApp },
          skipLocalModels: true,
        });
        const snapApp = buildUiScanSnapshot({
          scan: scanApp,
          nodeId: 'node-mac-app',
          nodeName: 'MacBook Pro',
          homeDir: tmpApp,
          env: { HOME: tmpApp, PATH: binDirApp },
        });
        const agyApp = snapApp.codingClis.find((c) => c.id === 'cli-antigravity');
        assert.ok(agyApp);
        assert.equal(agyApp.readiness, 'unknown');
        assert.equal(agyApp.credential, null);
        assert.equal(agyApp.ideDetected, true);
        assert.ok(agyApp.note?.includes('Antigravity IDE'));
        assert.ok(!agyApp.note?.includes('Detected Antigravity IDE'), `sidecar must emit Chinese note instead of English detectionNote: ${agyApp.note}`);
        const macLocator = resolveCliCredentialLocator('agy', 'darwin', tmpApp, { HOME: tmpApp });
        assert.equal(macLocator.kind, 'oauth_session');
        assert.equal(macLocator.locator, 'official CLI (agy verified on demand)');
      }

      // Pure Antigravity IDE on Windows (no agy.exe): visible as unsupported + explicit Chinese warning (never silently dropped or marked ready)
      const winUser = path.join(tmpIdeOnly, 'Users', 'Ada');
      const winAppData = path.join(winUser, 'AppData', 'Roaming');
      const winLocalAppData = path.join(winUser, 'AppData', 'Local');
      const ideExe = path.join(winLocalAppData, 'Programs', 'Antigravity', 'Antigravity.exe');
      writeFile(ideExe, 'MZ');
      writeFile(path.join(winAppData, 'Antigravity', 'User', 'globalStorage', 'state.vscdb'), 'sqlite');

      const winEnv: NodeJS.ProcessEnv = {
        PATH: '',
        USERPROFILE: winUser,
        APPDATA: winAppData,
        LOCALAPPDATA: winLocalAppData,
      };
      const scanIdeOnly = await scanLocalNodeCapabilities({
        homeDir: winUser,
        platform: 'win32',
        env: winEnv,
        skipLocalModels: true,
      });
      const snapIdeOnly = buildUiScanSnapshot({
        scan: scanIdeOnly,
        nodeId: 'node-win-ide-only',
        nodeName: 'Windows PC',
        homeDir: winUser,
        env: winEnv,
      });
      const agyIdeOnly = snapIdeOnly.codingClis.find((c) => c.id === 'cli-antigravity');
      assert.ok(agyIdeOnly, 'pure Antigravity IDE install must remain visible in snapshot');
      assert.equal(agyIdeOnly.name, 'Antigravity IDE');
      assert.equal(agyIdeOnly.readiness, 'unsupported');
      assert.equal(agyIdeOnly.credential, null);
      assert.equal(agyIdeOnly.ideDetected, true);
      assert.equal(agyIdeOnly.ideInstallPath, ideExe);
      assert.ok(agyIdeOnly.note?.includes('agy CLI'));
      assert.ok(
        snapIdeOnly.warnings.some((w) => w.includes('Antigravity IDE') && w.includes('agy CLI')),
        `expected IDE-only warning in snapshot.warnings, got: ${JSON.stringify(snapIdeOnly.warnings)}`,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(tmpApp, { recursive: true, force: true });
      fs.rmSync(tmpIdeOnly, { recursive: true, force: true });
    }
  });

  it('keeps the overlay title bar draggable and applies native appearance before the first boot paint', () => {
    const config = JSON.parse(fs.readFileSync(path.join(DESKTOP_ROOT, 'src-tauri', 'tauri.conf.json'), 'utf8'));
    const html = fs.readFileSync(path.resolve(DESKTOP_ROOT, 'src-tauri', config.build.frontendDist, 'index.html'), 'utf8');
    assert.equal(config.app.windows[0].titleBarStyle, 'Overlay');
    assert.match(html, /<header data-tauri-drag-region>/);
    const beforeContent = html.split('<header')[0]!;
    assert.match(beforeContent, /window\.__LEAF_BOOT_APPEARANCE__/);
    assert.match(beforeContent, /appearance\(\);/);
    assert.match(html, /<button id="cancel" autofocus>/);
  });

  it('Bug 8: desktop app icons render the canonical Leaf Estuary teal squircle + #F6FBF8 sprout mark across PNG, ICNS, and ICO', () => {
    const icon512 = decodePngRgba(fs.readFileSync(path.join(ICONS_DIR, 'icon.png')));
    assert.equal(icon512.width, 512);
    assert.equal(icon512.height, 512);
    // Transparent rounded squircle corner at (0,0)
    assert.equal(icon512.rgba[3], 0, 'outer corner must be transparent');
    // Estuary VI v2 teal tile interior at (140, 140) (`#077662` -> `#045647`)
    const tileIdx = (140 * 512 + 140) * 4;
    assert.ok(icon512.rgba[tileIdx]! <= 16, `expected Estuary teal R <= 16, got ${icon512.rgba[tileIdx]}`);
    assert.ok(
      icon512.rgba[tileIdx + 1]! >= 80 && icon512.rgba[tileIdx + 1]! <= 130,
      `expected Estuary teal G in [80, 130], got ${icon512.rgba[tileIdx + 1]}`,
    );
    assert.ok(
      icon512.rgba[tileIdx + 2]! >= 65 && icon512.rgba[tileIdx + 2]! <= 110,
      `expected Estuary teal B in [65, 110], got ${icon512.rgba[tileIdx + 2]}`,
    );
    assert.equal(icon512.rgba[tileIdx + 3], 255);
    // Canonical mist-white (`#F6FBF8`) sprout stem at center (256, 256)
    const stemIdx = (256 * 512 + 256) * 4;
    assert.ok(icon512.rgba[stemIdx]! >= 240, `expected mist-white stem R >= 240, got ${icon512.rgba[stemIdx]}`);
    assert.ok(icon512.rgba[stemIdx + 1]! >= 245, `expected mist-white stem G >= 245, got ${icon512.rgba[stemIdx + 1]}`);
    assert.ok(icon512.rgba[stemIdx + 2]! >= 242, `expected mist-white stem B >= 242, got ${icon512.rgba[stemIdx + 2]}`);

    // Verify macOS ICNS carries ic07/ic08/ic09 with valid macOS safe-margin Estuary squircle PNGs
    const icns = fs.readFileSync(path.join(ICONS_DIR, 'icon.icns'));
    assert.equal(icns.subarray(0, 4).toString('ascii'), 'icns');
    assert.equal(icns.readUInt32BE(4), icns.length);
    const chunks: Array<{ type: string; data: Buffer }> = [];
    for (let off = 8; off + 8 <= icns.length; ) {
      const type = icns.subarray(off, off + 4).toString('ascii');
      const size = icns.readUInt32BE(off + 4);
      chunks.push({ type, data: icns.subarray(off + 8, off + size) });
      off += size;
    }
    assert.deepEqual(
      chunks.map((c) => c.type),
      ['ic07', 'ic08', 'ic09'],
    );
    const ic09 = decodePngRgba(chunks[2]!.data);
    assert.equal(ic09.width, 512);
    assert.equal(ic09.height, 512);
    // macOS HIG safe margin: (20, 20) is outside the ~82% squircle
    const macMarginIdx = (20 * 512 + 20) * 4;
    assert.equal(ic09.rgba[macMarginIdx + 3], 0, 'macOS ICNS must keep HIG outer safe margin transparent');
    const macStemIdx = (256 * 512 + 256) * 4;
    assert.ok(ic09.rgba[macStemIdx]! >= 240, 'macOS ICNS must render mist-white canonical sprout stem');

    // Verify Windows ICO has 32x32 32-bpp BMP + 256x256 PNG
    const ico = fs.readFileSync(path.join(ICONS_DIR, 'icon.ico'));
    assert.deepEqual([...ico.subarray(0, 4)], [0, 0, 1, 0]);
    assert.equal(ico.readUInt16LE(4), 2);
    assert.equal(ico.readUInt8(6), 32);
    assert.equal(ico.readUInt8(22), 0);
  });

  it(
    'desktop scan adapter marks CLIs with empty {} credential files as unknown and skips empty candidates when resolving locators',
    { skip: process.platform === 'win32' ? '[PLATFORM_ONLY] POSIX colon-delimited PATH and executable fixtures' : false },
    async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3701-desktop-empty-cred-'));
    try {
      const binDir = path.join(tmp, 'bin');
      const codexHome = path.join(tmp, 'custom-codex');
      writeExec(path.join(binDir, 'codex'));
      writeExec(path.join(binDir, 'claude'));
      writeFile(path.join(tmp, '.codex', 'auth.json'), '{}');
      writeFile(path.join(tmp, '.claude', '.credentials.json'), '{"claudeAiOauth":{"accessToken":""}}');

      const scanEmpty = await scanLocalNodeCapabilities({
        homeDir: tmp,
        platform: 'darwin',
        env: { HOME: tmp, PATH: binDir },
        skipLocalModels: true,
      });
      const snapEmpty = buildUiScanSnapshot({
        scan: scanEmpty,
        nodeId: 'node-empty-cred',
        nodeName: 'MacBook Pro',
        homeDir: tmp,
        env: { HOME: tmp, PATH: binDir },
      });
      const codexEmpty = snapEmpty.codingClis.find((c) => c.id === 'cli-codex');
      const claudeEmpty = snapEmpty.codingClis.find((c) => c.id === 'cli-claude-code');
      assert.equal(codexEmpty?.readiness, 'unknown');
      assert.equal(codexEmpty?.credential, null);
      assert.equal(claudeEmpty?.readiness, 'unknown');
      assert.equal(claudeEmpty?.credential, null);

      // resolveCliCredentialLocator never reads third-party auth.json; resolves official CLI session reference
      writeFile(path.join(codexHome, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'placeholder-codex-key' }));
      const defaultLocator = resolveCliCredentialLocator('codex', 'darwin', tmp, { HOME: tmp, CODEX_HOME: codexHome });
      assert.equal(defaultLocator.kind, 'oauth_session');
      assert.equal(defaultLocator.locator, 'official CLI (codex login status)');
      assert.equal(defaultLocator.uploaded, false);

      const envLocator = resolveCliCredentialLocator('codex', 'darwin', tmp, {
        HOME: tmp,
        OPENAI_API_KEY: 'sk-proj-' + 'canary-never-exposed',
      });
      assert.equal(envLocator.kind, 'oauth_session');
      assert.equal(envLocator.locator, 'official CLI (codex login status)');
      assert.equal(envLocator.uploaded, false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    },
  );
});
