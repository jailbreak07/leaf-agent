import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');

function packFiles(fixtureDir: string, tempDir: string): Set<string> {
  const npmExecPath = process.env.npm_execpath;
  const command = npmExecPath ? process.execPath : process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const args = [...(npmExecPath ? [npmExecPath] : []), 'pack', '--dry-run', '--ignore-scripts', '--json'];
  const result = spawnSync(command, args, {
    cwd: fixtureDir,
    encoding: 'utf8',
    shell: !npmExecPath && process.platform === 'win32',
    maxBuffer: 16 * 1024 * 1024,
    env: {
      PATH: process.env.PATH || '/usr/bin:/bin',
      HOME: tempDir,
      TMPDIR: tempDir,
      NPM_CONFIG_CACHE: path.join(tempDir, 'npm-cache'),
    },
  });
  assert.equal(result.status, 0, `npm pack --dry-run failed:\n${result.stdout}\n${result.stderr}`);
  const [manifest] = JSON.parse(result.stdout) as Array<{ files: Array<{ path: string }> }>;
  return new Set(manifest!.files.map((entry) => entry.path));
}

function collectLocalRelativeDocRefs(docRelPath: string): string[] {
  const absDoc = path.join(REPO_ROOT, docRelPath);
  const content = fs.readFileSync(absDoc, 'utf8');
  const docDir = path.dirname(absDoc);
  const rawTargets: string[] = [];

  for (const match of content.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    rawTargets.push(match[1]!);
  }
  for (const match of content.matchAll(/\b(?:src|srcset|href)=["']([^"']+)["']/gi)) {
    for (const part of match[1]!.split(',')) {
      const token = part.trim().split(/\s+/)[0];
      if (token) rawTargets.push(token);
    }
  }

  const resolved = new Set<string>();
  for (const raw of rawTargets) {
    const clean = raw.split('#')[0]!.split('?')[0]!.trim();
    if (!clean || /^(?:https?:|mailto:|tel:|data:|#)/i.test(clean)) continue;
    const absTarget = path.resolve(docDir, clean);
    const repoRel = path.relative(REPO_ROOT, absTarget).split(path.sep).join('/');
    if (!repoRel || repoRel.startsWith('..')) continue;
    resolved.add(repoRel);
  }
  return [...resolved].sort();
}

it('npm pack includes the CLI, docs, and every local relative asset linked from README.md and docs/README.en.md without deployment scripts, credentials or operator files', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-pack-'));
  try {
    const fixtureDir = path.join(tempDir, 'fixture');
    fs.mkdirSync(fixtureDir, { recursive: true });
    const actual = packFiles(REPO_ROOT, tempDir);
    for (const file of [
      'packages/cli/bin/leaf.mjs',
      'packages/cli/bin/ctx.mjs',
      'README.md',
      'docs/README.en.md',
      'docs/THIRD_PARTY_NOTICES.md',
      'docs/install-skill.md',
      'docs/self-hosting.md',
      'docs/assets/workbench-light.webp',
      'docs/assets/workbench-dark.webp',
      'docs/assets/context-xray-light.webp',
      'docs/assets/context-xray-dark.webp',
      'docs/assets/social-preview-1280x640.png',
    ]) {
      assert.ok(actual.has(file), `missing ${file}`);
    }
    assert.equal(actual.has('docs/assets/parallel-work.svg'), false, 'dead parallel-work.svg must not be packed');
    assert.equal(actual.has('docs/distribution.md'), false, 'removed distribution.md must not be packed');

    let checkedDocRefs = 0;
    for (const docRel of ['README.md', 'docs/README.en.md'] as const) {
      for (const targetRel of collectLocalRelativeDocRefs(docRel)) {
        const absTarget = path.join(REPO_ROOT, targetRel);
        if (!fs.existsSync(absTarget) || !fs.statSync(absTarget).isFile()) continue;
        checkedDocRefs += 1;
        assert.ok(actual.has(targetRel), `npm pack missing ${targetRel} referenced by ${docRel}`);
      }
    }
    assert.ok(checkedDocRefs >= 10, `expected at least 10 relative doc/asset references, checked ${checkedDocRefs}`);
    for (const file of actual) {
      assert.doesNotMatch(file, /(?:^|\/)(?:deploy|host-ops|leaf-ops-lib)(?:\/|$)|(?:^|\/)[^/]*\.env(?:\.|$)|\.(?:key|pem|p12|pfx)$/i);
    }
    const rootPackage = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
      files: string[];
    };
    fs.writeFileSync(
      path.join(fixtureDir, 'package.json'),
      JSON.stringify({ name: 'leaf-pack-fixture', version: '0.0.0', files: rootPackage.files }),
    );

    const fixtures: Record<string, string> = {
      '.env': 'SECRET=root\n',
      '.env.local': 'SECRET=local\n',
      'skills/.optional/host-ops/SKILL.md': 'operator\n',
      'deploy/scripts/internal.mjs': 'operator\n',
      'deploy/container/.env': 'SECRET=container\n',
      'deploy/container/.env.local': 'SECRET=local\n',
      'deploy/container/.env.production': 'SECRET=production\n',
      'deploy/container/service.env': 'SECRET=service\n',
      'deploy/container/tls.key': 'PRIVATE KEY\n',
      'deploy/container/cert.pem': 'PRIVATE CERT\n',
      'deploy/container/cert.crt': 'PRIVATE CERT\n',
      'deploy/container/cert.p12': 'PRIVATE CERT\n',
      'deploy/container/cert.pfx': 'PRIVATE CERT\n',
      'deploy/container/credentials.secret': 'SECRET=credential\n',
      'deploy/systemd/leaf.env': 'SECRET=systemd\n',
      'deploy/systemd/leaf.env.bak': 'SECRET=backup\n',
      'deploy/systemd/leaf.env.orig': 'SECRET=original\n',
      'deploy/systemd/runtime.bak': 'SECRET=backup\n',
    };
    for (const [relativePath, content] of Object.entries(fixtures)) {
      const absolutePath = path.join(fixtureDir, relativePath);
      fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
      fs.writeFileSync(absolutePath, content);
    }

    const packed = packFiles(fixtureDir, tempDir);
    for (const relativePath of Object.keys(fixtures)) {
      assert.equal(packed.has(relativePath), false, `secret or backup must not be packed: ${relativePath}`);
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

it('dist-only layout resolves every workspace package export and plugin manifest to ./dist/*.js without packages/*/src', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-dist-exports-'));
  try {
    const packagesRoot = path.join(REPO_ROOT, 'packages');
    const packed = packFiles(REPO_ROOT, tempDir);
    for (const file of packed) {
      assert.doesNotMatch(file, /^packages\/[^/]+\/src\//, `npm pack must not ship TypeScript sources: ${file}`);
    }

    const distRoot = path.join(tempDir, 'dist-only');
    fs.mkdirSync(path.join(distRoot, 'node_modules', '@leaf'), { recursive: true });
    fs.writeFileSync(
      path.join(distRoot, 'package.json'),
      JSON.stringify({ name: 'dist-only-probe', private: true, type: 'module' }, null, 2),
    );

    const exportChecks: Array<{ specifier: string; expectedRel: string }> = [];
    const pkgDirs = fs
      .readdirSync(packagesRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => e.name)
      .sort();

    assert.ok(pkgDirs.length > 0, 'expected workspace packages under packages/');

    for (const pkgDirName of pkgDirs) {
      const srcPkgDir = path.join(packagesRoot, pkgDirName);
      const pkgJsonPath = path.join(srcPkgDir, 'package.json');
      if (!fs.existsSync(pkgJsonPath)) continue;

      const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as {
        name: string;
        exports?: Record<string, unknown>;
      };
      assert.ok(pkgJson.exports && typeof pkgJson.exports === 'object' && !Array.isArray(pkgJson.exports));

      const dstPkgDir = path.join(distRoot, 'packages', pkgDirName);
      fs.mkdirSync(dstPkgDir, { recursive: true });
      fs.copyFileSync(pkgJsonPath, path.join(dstPkgDir, 'package.json'));

      const srcDistDir = path.join(srcPkgDir, 'dist');
      assert.ok(
        fs.existsSync(srcDistDir) && fs.statSync(srcDistDir).isDirectory(),
        `missing packages/${pkgDirName}/dist/ (run npm run build:dist first)`,
      );
      fs.cpSync(srcDistDir, path.join(dstPkgDir, 'dist'), { recursive: true });

      const pluginManifestSrc = path.join(srcPkgDir, 'leaf-plugin.json');
      if (fs.existsSync(pluginManifestSrc)) {
        const pluginManifestDst = path.join(dstPkgDir, 'leaf-plugin.json');
        fs.copyFileSync(pluginManifestSrc, pluginManifestDst);
        const manifest = JSON.parse(fs.readFileSync(pluginManifestDst, 'utf8')) as { entry?: unknown };
        assert.equal(typeof manifest.entry, 'string');
        assert.match(
          manifest.entry as string,
          /^\.\/dist\/.+\.js$/,
          `packages/${pkgDirName}/leaf-plugin.json entry must point to ./dist/*.js`,
        );
        const resolvedPluginEntry = path.resolve(dstPkgDir, manifest.entry as string);
        assert.ok(
          fs.existsSync(resolvedPluginEntry) && fs.statSync(resolvedPluginEntry).size > 0,
          `dist-only plugin entry missing: packages/${pkgDirName}/${manifest.entry as string}`,
        );
        assert.ok(
          packed.has(`packages/${pkgDirName}/leaf-plugin.json`),
          `npm pack missing packages/${pkgDirName}/leaf-plugin.json`,
        );
      }

      const scopeName = pkgJson.name.startsWith('@leaf/') ? pkgJson.name.slice('@leaf/'.length) : pkgDirName;
      fs.symlinkSync(dstPkgDir, path.join(distRoot, 'node_modules', '@leaf', scopeName), 'dir');

      for (const [subpath, target] of Object.entries(pkgJson.exports)) {
        assert.ok(
          target && typeof target === 'object' && !Array.isArray(target),
          `packages/${pkgDirName}/package.json export "${subpath}" must use conditional exports`,
        );
        const cond = target as Record<string, unknown>;
        assert.equal(typeof cond['@leaf/source'], 'string');
        assert.equal(typeof cond.default, 'string');
        const srcMatch = /^\.\/src\/(.+)\.ts$/.exec(cond['@leaf/source'] as string);
        assert.ok(
          srcMatch,
          `packages/${pkgDirName}/package.json export "${subpath}" "@leaf/source" must be ./src/*.ts`,
        );
        const expectedDistTarget = `./dist/${srcMatch[1]}.js`;
        assert.equal(
          cond.default,
          expectedDistTarget,
          `packages/${pkgDirName}/package.json export "${subpath}" "default" must be ${expectedDistTarget}`,
        );

        const packedRel = `packages/${pkgDirName}/dist/${srcMatch[1]}.js`;
        assert.ok(packed.has(packedRel), `npm pack missing compiled export target ${packedRel}`);

        const specifier = subpath === '.' ? pkgJson.name : `${pkgJson.name}/${subpath.slice(2)}`;
        exportChecks.push({ specifier, expectedRel: packedRel });
      }
    }

    assert.ok(exportChecks.length > 0, 'expected workspace package exports to verify');

    const probeScript = path.join(distRoot, 'resolve-probe.mjs');
    fs.writeFileSync(
      probeScript,
      [
        "import assert from 'node:assert/strict';",
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        "import { fileURLToPath } from 'node:url';",
        'const checks = JSON.parse(process.argv[2]);',
        'const distRoot = fs.realpathSync(process.argv[3]);',
        'for (const { specifier, expectedRel } of checks) {',
        '  const resolvedUrl = import.meta.resolve(specifier);',
        '  const resolvedPath = fs.realpathSync(fileURLToPath(resolvedUrl));',
        '  const expectedPath = fs.realpathSync(path.join(distRoot, expectedRel));',
        '  assert.equal(resolvedPath, expectedPath, `unexpected resolution for ${specifier}`);',
        '  assert.ok(fs.statSync(resolvedPath).size > 0, `empty dist export for ${specifier}`);',
        '}',
      ].join('\n'),
    );

    const probe = spawnSync(
      process.execPath,
      [probeScript, JSON.stringify(exportChecks), distRoot],
      {
        cwd: distRoot,
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH || '/usr/bin:/bin',
          HOME: tempDir,
          TMPDIR: tempDir,
          NODE_DISABLE_COMPILE_CACHE: '1',
        },
      },
    );
    assert.equal(
      probe.status,
      0,
      `dist-only ESM export resolution failed:\nSTDOUT:\n${probe.stdout}\nSTDERR:\n${probe.stderr}`,
    );
    // Double-check the dist-only tree contains zero src/ directories.
    for (const pkgDirName of pkgDirs) {
      assert.equal(fs.existsSync(path.join(distRoot, 'packages', pkgDirName, 'src')), false);
    }
    assert.ok(fileURLToPath(import.meta.url).endsWith('.ts'));
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
