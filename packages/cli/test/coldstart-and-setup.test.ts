import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { HistoryTakeoverScanResult } from '../../node/src/index.ts';
import { DEFAULT_DISCOVERABLE_HARNESSES, OFFICIAL_PROVIDER_DEFAULT_MODELS, isProcessAlive, readProcessIdentity, verifyProcessIdentity, type ProcessIdentity } from '../../platform/src/index.ts';
import { loadLeafUpConfig } from '../src/config.ts';
import { loadCtxEnv, mapKernelConnectError } from '../src/ctx/env.ts';
import { runCtxMain } from '../src/ctx/index.ts';
import { formatLeafDoctorHuman, runLeafDoctor, runLeafDoctorCli, runLeafSetup, runLeafSetupCli, type LeafDoctorReport, type LeafSetupResult } from '../src/doctor-setup.ts';
import { runCli } from '../src/leaf.ts';
import { buildEnrichedLocalInlinePath, startLocalInlineStack, type LocalInlineReadyInfo } from '../src/local-inline.ts';
import { readLocalInlineRuntimeState } from '../src/local-lifecycle.ts';
import { runNodeScanCli } from '../src/node-scan.ts';
import { formatTakeoverScanHuman, runSetupTakeoverScanCli } from '../src/setup-takeover-scan.ts';
import { startLeafStack } from '../src/supervisor.ts';
import { waitForValue as waitFor } from './helpers/async.ts';
import { installAuthenticatedCli, installSignedOutCli } from './helpers/authenticated-cli.ts';
import { cleanCtxTestEnv, makeIsolatedHomeEnv } from './helpers/clean-ctx-env.ts';
import { captureStdio } from './helpers/stdio.ts';
import { makeFakeExecutable, makeFakePiAiStub } from './helpers/stubs.ts';
import { createTempDirTracker } from './helpers/tmp.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const BIN_LEAF_MJS = path.join(REPO_ROOT, 'packages/cli/bin', 'leaf.mjs');
const BIN_LEAF_SH = path.join(REPO_ROOT, 'packages/cli/bin', 'leaf');
const BIN_CTX_SH = path.join(REPO_ROOT, 'packages/cli/bin', 'ctx');

function makeIsolatedEnv(homeDir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { HOME: homeDir, PATH: '/usr/bin:/bin', ...extra };
}

function runLeafBin(args: string[], opts: { env: NodeJS.ProcessEnv; cwd?: string; input?: string; timeout?: number }) {
  return spawnSync(process.execPath, [BIN_LEAF_MJS, ...args], {
    cwd: opts.cwd ?? REPO_ROOT,
    env: opts.env,
    input: opts.input,
    timeout: opts.timeout,
    encoding: 'utf8',
  });
}

function setupSampleHomeAndRepo(tmpDir: string): { home: string; repo: string } {
  const home = path.join(tmpDir, 'home');
  const repo = path.join(tmpDir, 'sample-repo');
  fs.mkdirSync(path.join(home, '.claude', 'projects', 'sample'), { recursive: true });
  fs.mkdirSync(repo, { recursive: true });

  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'pipe' });
  fs.writeFileSync(path.join(repo, 'CLAUDE.md'), '# Project Rules\nKeep CLI verbs minimal.\n');
  execFileSync('git', ['add', 'CLAUDE.md'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'docs: add CLAUDE.md'], {
    cwd: repo,
    stdio: 'pipe',
    env: { ...process.env, GIT_AUTHOR_NAME: 'Tester', GIT_AUTHOR_EMAIL: 'tester@example.com', GIT_COMMITTER_NAME: 'Tester', GIT_COMMITTER_EMAIL: 'tester@example.com' },
  });
  fs.writeFileSync(path.join(repo, 'todo.txt'), 'unfinished work\n');

  const logLine = JSON.stringify({
    type: 'user',
    cwd: repo,
    timestamp: '2026-12-18T10:00:00Z',
    message: { role: 'user', content: 'Can we add a read-only onboarding scanner with strict byte budget?' },
  });
  fs.writeFileSync(path.join(home, '.claude', 'projects', 'sample', 's1.jsonl'), `${logLine}\n`);
  return { home, repo };
}

describe('cold-start, setup/doctor, takeover scan, server/multi bootstrap, and SIGKILL recovery contracts', () => {
  const tmp = createTempDirTracker('leaf-coldstart-setup-');
  afterEach(() => tmp.cleanup());

  // ── Cold-Start P0/P1 & Packaging Regressions ──

  it('package.json files, build:console script, bin wrappers, and docs metadata are aligned', () => {
    const rootPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
      version: string;
      files: string[];
      scripts: Record<string, string>;
    };
    assert.equal(rootPkg.scripts['build:console'], 'node scripts/build-console.mjs');
    assert.ok(fs.existsSync(path.join(REPO_ROOT, 'scripts', 'build-console.mjs')));
    const isIncludedInPackageFiles = (files: string[], relPath: string): boolean => {
      const normalized = relPath.replace(/^\.\/+/, '');
      let included = false;
      for (const rawEntry of files) {
        const negated = rawEntry.startsWith('!');
        const pattern = (negated ? rawEntry.slice(1) : rawEntry).replace(/^\.\/+/, '');
        const matches = pattern.endsWith('/')
          ? normalized.startsWith(pattern)
          : pattern === normalized || path.posix.matchesGlob(normalized, pattern);
        if (matches) included = !negated;
      }
      return included;
    };
    for (const requiredFile of ['docs/welcome.md', 'docs/install-skill.md', 'docs/THIRD_PARTY_NOTICES.md']) {
      assert.ok(isIncludedInPackageFiles(rootPkg.files, requiredFile), `package.json files must include ${requiredFile}`);
      assert.ok(fs.existsSync(path.join(REPO_ROOT, requiredFile)), `${requiredFile} must exist`);
    }

    const binLeafSrc = fs.readFileSync(BIN_LEAF_SH, 'utf8');
    const binCtxSrc = fs.readFileSync(BIN_CTX_SH, 'utf8');
    assert.equal(binLeafSrc.includes('/opt/node-v24.21.0/bin/node'), false);
    assert.equal(binCtxSrc.includes('/opt/node-v24.21.0/bin/node'), false);
    assert.ok(binLeafSrc.includes('/leaf.mjs'));
    assert.ok(binLeafSrc.includes('packages/cli/dist/leaf.js'));

    const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
    const welcome = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'welcome.md'), 'utf8');
    const skill = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'install-skill.md'), 'utf8');
    assert.match(readme, /npm ci/);
    assert.match(readme, /npm run build/);
    assert.match(readme, /node \.\/packages\/cli\/bin\/leaf\.mjs/);
    assert.match(readme, /Devin \(`devin`\)/);
    assert.match(readme, /XDG_DATA_HOME/);
    assert.ok(readme.includes('Ctrl+Alt+Shift+Escape'));
    assert.ok(welcome.includes('Ctrl+Alt+Shift+Escape'));
    assert.ok(skill.includes('Ctrl+Alt+Shift+Escape'));
    assert.equal(skill.includes('`agy login`'), false);
    assert.ok(skill.includes('`agy acp --login`'));
    assert.ok(readme.includes('https://github.com/jailbreak07/leaf-agent/releases/latest'));
    assert.ok(readme.includes('docs/install-skill.md'));
  });

  it('README runtime lists match the discoverable CLI commands and avoid duplicate root README forks', () => {
    assert.equal(fs.existsSync(path.join(REPO_ROOT, 'README.zh-CN.md')), false, 'README.zh-CN.md must not fork root README.md');
    const readmeZh = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
    const readmeEn = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'README.en.md'), 'utf8');
    assert.ok(readmeZh.includes('./docs/README.en.md'));
    assert.ok(readmeEn.includes('../README.md'));
    assert.ok(readmeZh.includes('quickstart.zh.md'));
    assert.ok(readmeEn.includes('quickstart.en.md'));

    for (const [file, content] of [
      ['README.md', readmeZh],
      ['docs/README.en.md', readmeEn],
    ] as const) {
      for (const cmd of DEFAULT_DISCOVERABLE_HARNESSES) {
        assert.ok(content.includes(`\`${cmd}\``), `${file} must document discoverable CLI command \`${cmd}\``);
      }
    }
  });

  it('multi-node guides, macOS data-dir docs, and quickstart uninstall notes stay aligned with runtime behavior', () => {
    for (const relPath of ['docs/multi-node.zh.md', 'docs/multi-node.en.md'] as const) {
      const content = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
      const sectionNums = Array.from(content.matchAll(/^## (\d+)\.\s+/gm), m => Number(m[1]));
      assert.ok(sectionNums.length >= 5, `${relPath} must have numbered sections`);
      assert.deepEqual(
        sectionNums,
        sectionNums.map((_, idx) => idx + 1),
        `${relPath} section numbers must be sequential without gaps`,
      );
      assert.doesNotMatch(content, /macOS 桌面安装包构建|macOS Builds|offload native macOS/i, `${relPath} must not advertise removed remote macOS desktop builds`);
    }
    const readmeEn = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'README.en.md'), 'utf8');
    assert.doesNotMatch(readmeEn, /remote macOS desktop builds/i);

    for (const relPath of [
      'README.md',
      'docs/README.en.md',
      'docs/quickstart.zh.md',
      'docs/quickstart.en.md',
      'docs/install-skill.md',
    ] as const) {
      const content = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
      assert.match(content, /macOS[^\n]*XDG_DATA_HOME[^\n]*\$XDG_DATA_HOME\/leaf/, `${relPath} must document macOS XDG_DATA_HOME fallback alongside ~/.leaf`);
    }

    for (const relPath of ['docs/quickstart.zh.md', 'docs/quickstart.en.md'] as const) {
      const content = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
      assert.ok(content.includes('<data-dir>/worktrees/'), `${relPath} must document <data-dir>/worktrees/ in uninstall`);
      assert.ok(content.includes('LEAF_WORKTREE_BASE_DIR'), `${relPath} must document LEAF_WORKTREE_BASE_DIR in uninstall`);
    }
  });

  it('README.md, docs/README.en.md, docs/welcome.md, and docs/install-skill.md preserve structural onboarding and full_access invariants', () => {
    const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
    const readmeEn = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'README.en.md'), 'utf8');
    const welcome = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'welcome.md'), 'utf8');
    const skill = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'install-skill.md'), 'utf8');

    for (const [name, content] of [
      ['README.md', readme],
      ['docs/README.en.md', readmeEn],
      ['docs/welcome.md', welcome],
      ['docs/install-skill.md', skill],
    ] as const) {
      assert.equal(/只改工作目录|只在你指定的工作目录/.test(content), false, name);
      assert.ok(content.includes('`full_access`'), `${name} must disclose full_access`);
      assert.equal(content.includes('零额外限制'), false, name);
    }

    for (const [name, content] of [
      ['README.md', readme],
      ['docs/README.en.md', readmeEn],
      ['docs/install-skill.md', skill],
    ] as const) {
      assert.match(content, /API Key/i, name);
      assert.match(content, /Ollama/, name);
      assert.match(content, /LM Studio/, name);
      assert.ok(content.includes('`kimi`'), name);
      assert.ok(content.includes('`pi`'), name);
      assert.ok(content.includes('<data-dir>/provider-keys.json'), name);
      assert.match(content, /--provider custom(?:[\s\\]+)--base-url[\s\S]*?--model/, name);
    }

    for (const [name, content] of [['README.md', readme], ['docs/README.en.md', readmeEn]] as const) {
      assert.ok(content.includes('https://github.com/jailbreak07/leaf-agent/releases/latest'), name);
      assert.ok(content.includes('node ./packages/cli/bin/leaf.mjs'), name);
      assert.match(content, /Node\.js\s*(?:\*\*)?(?:24|`>= 24)/i, `${name} must mention Node.js 24+`);
      assert.match(content, /未.*签名|未.*公证|unsigned|notarization|code signing/i, `${name} must disclose unsigned installer status`);
      assert.match(content, /\bGit\b/i, `${name} must mention Git backup/isolation`);
    }
  });

  it('README*.md and docs/*.md do not advertise unpublished npm/npx E404 commands and symmetrically document verified source + desktop quickstart', () => {
    const onboardingDocs = [
      'README.md',
      'docs/README.en.md',
      'docs/quickstart.zh.md',
      'docs/quickstart.en.md',
    ] as const;

    const allDocFiles = [
      ...fs.readdirSync(REPO_ROOT).filter((name) => /^README.*\.md$/.test(name)),
      ...fs.readdirSync(path.join(REPO_ROOT, 'docs')).filter((name) => name.endsWith('.md')).map((name) => path.posix.join('docs', name)),
    ];

    for (const relPath of allDocFiles) {
      const content = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
      assert.doesNotMatch(
        content,
        /\bnpx\s+leaf-agent\b|\bnpm\s+(?:i|install)\s+-g\s+leaf-agent\b/,
        `${relPath} must not advertise unpublished npx/npm global leaf-agent commands that 404 on registry.npmjs.org`,
      );
    }

    for (const relPath of onboardingDocs) {
      const content = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
      assert.ok(content.includes('https://github.com/jailbreak07/leaf-agent/releases/latest'), `${relPath} must link to the desktop releases`);
      assert.ok(content.includes('git clone https://github.com/jailbreak07/leaf-agent.git'), `${relPath} must include git clone in source quickstart`);
      assert.ok(content.includes('npm ci'), `${relPath} must include npm ci in source quickstart`);
      assert.ok(content.includes('npm run build'), `${relPath} must include npm run build in source quickstart`);
      assert.ok(content.includes('node ./packages/cli/bin/leaf.mjs setup'), `${relPath} must include node ./packages/cli/bin/leaf.mjs setup`);
      assert.ok(content.includes('node ./packages/cli/bin/leaf.mjs doctor'), `${relPath} must include node ./packages/cli/bin/leaf.mjs doctor`);
      assert.ok(content.includes('node ./packages/cli/bin/leaf.mjs up'), `${relPath} must include node ./packages/cli/bin/leaf.mjs up`);
      assert.ok(content.includes('registry.npmjs.org'), `${relPath} must disclose current registry.npmjs.org publication status`);
    }
  });

  it('missing apps/console/dist returns HTTP 503 diagnostic HTML (not blank 200) and warns on leaf up stderr', async () => {
    const homeDir = path.join(tmp.makeDir('leaf-i3701-d02-'), 'home');
    fs.mkdirSync(homeDir, { recursive: true });
    const env = makeIsolatedEnv(homeDir, { LEAF_CONSOLE_DIST_DIR: 'none', LEAF_TEST_FAST_SQLITE: '1' });

    const child = spawn(process.execPath, [BIN_LEAF_MJS, 'up', '--port', '0', '--runners', '0', '--json'], {
      cwd: REPO_ROOT,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });

    const ready = await new Promise<LocalInlineReadyInfo>((resolve, reject) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`Timed out waiting for leaf.ready. stderr=${stderr}`)); }, 10_000);
      const rl = readline.createInterface({ input: child.stdout });
      rl.on('line', (line) => {
        try {
          const parsed = JSON.parse(line.trim()) as LocalInlineReadyInfo;
          if (parsed.event === 'leaf.ready') { clearTimeout(timer); rl.close(); resolve(parsed); }
        } catch { /* ignore non-json */ }
      });
      child.once('exit', (code) => { clearTimeout(timer); rl.close(); reject(new Error(`leaf up exited early (${code}). stderr=${stderr}`)); });
    });

    try {
      assert.equal(ready.consoleDistAvailable, false);
      assert.ok(ready.warnings.some((w) => /build:console/i.test(w)));
      assert.match(stderr, /build:console/i);

      const res = await fetch(`${ready.gateway.url}/`);
      assert.equal(res.status, 503);
      assert.match(res.headers.get('content-type') ?? '', /^text\/html/);
      const html = await res.text();
      assert.ok(html.includes('npm run build:console'));
      assert.ok(html.includes('/healthz'));
      assert.equal(html.includes('<div id="root"></div>'), false);
    } finally {
      child.stdin.write(`${JSON.stringify({ cmd: 'shutdown', reason: 'test' })}\n`);
      child.stdin.end();
      if (process.platform !== 'win32') child.kill('SIGTERM');
      await new Promise<void>((resolve) => child.once('exit', () => resolve()));
    }
  });

  it('doctor checks the bundled Pi executable and only requires bwrap in strict mode', () => {
    const home = tmp.makeDir('leaf-bundled-pi-');
    const env = makeIsolatedEnv(home, { LEAF_BWRAP_BIN: path.join(home, 'missing-bwrap') });
    const setup = runLeafBin([
      'setup', '--runtime', 'api', '--provider', 'openai', '--api-key-stdin', '--skip-local-models', '--json',
    ], { env, input: 'fixture-credential\n' });
    assert.equal(setup.status, 0, setup.stdout + setup.stderr);
    const check = (extra: NodeJS.ProcessEnv) => {
      const doc = runLeafBin(['doctor', '--skip-local-models', '--json'], { env: { ...env, ...extra } });
      const report = JSON.parse(doc.stdout) as LeafDoctorReport;
      assert.equal(doc.status, 1, doc.stdout + doc.stderr);
      assert.equal(report.ready, false);
      return report.checks.find(c => c.id === 'execution_backend');
    };
    const missing = check({ NODE_OPTIONS: `--import=${import.meta.resolve('./helpers/incomplete-pi-agent.ts')}` });
    assert.match(missing?.detail ?? '', /@earendil-works\/pi-coding-agent.*cli\.js/);
    assert.match(missing?.fix ?? '', /Reinstall Leaf/);
    if (process.platform === 'linux') {
      const strict = check({ LEAF_CONTAINER_ISOLATED: '1', LEAF_SANDBOX_MODE: 'strict' });
      assert.match(strict?.detail ?? '', /bwrap/);
    }
  });

  it('pure API key without @earendil-works/pi-ai reports NOT READY in setup/doctor and surfaces clear first-message reply in leaf up', async () => {
    const dir = tmp.makeDir('leaf-i3701-d03-');
    const { hooks } = await import('./helpers/without-pi-ai.ts');
    try {
      const homeDir = path.join(dir, 'home');
      const dataDir = path.join(homeDir, '.leaf');
      fs.mkdirSync(homeDir, { recursive: true });
      const isolatedEnv = makeIsolatedEnv(homeDir, {
        LEAF_TEST_FAST_SQLITE: '1',
        LEAF_PI_AI_PATH: '',
        NODE_OPTIONS: `--import=${import.meta.resolve('./helpers/without-pi-ai.ts')}`,
      });

      const setupProc = runLeafBin(
        ['setup', '--runtime', 'api', '--provider', 'custom', '--base-url', 'http://127.0.0.1:19999/v1', '--api-mode', 'chat', '--model', 'test-model', '--api-key-stdin', '--skip-local-models', '--json'],
        { env: isolatedEnv, input: 'sk-custom-test-12345\n' },
      );
      assert.equal(setupProc.status, 1, setupProc.stdout + setupProc.stderr);
      const setupRes = JSON.parse(setupProc.stdout) as LeafSetupResult;
      assert.equal(setupRes.ok, false);
      assert.equal(setupRes.configured, false);
      assert.deepEqual(setupRes.filesWritten, []);
      assert.equal(setupRes.doctor.ready, false);
      const execCheck = setupRes.doctor.checks.find((c) => c.id === 'execution_backend');
      assert.equal(execCheck?.status, 'fail');
      assert.match(execCheck?.detail ?? '', /@earendil-works\/pi-ai/);
      assert.match(execCheck?.fix ?? '', /npm install @earendil-works\/pi-ai/);
      assert.equal(fs.existsSync(path.join(dataDir, 'settings.json')), false);
      assert.equal(fs.existsSync(path.join(dataDir, 'policy.json')), false);
      assert.equal(fs.existsSync(path.join(dataDir, 'provider-keys.json')), false);

      // Now configure cleanly with pi-ai present, then verify doctor + leaf up catch subsequent missing pi-ai.
      const fakePiAi = makeFakePiAiStub(dir);
      const readyEnv = makeIsolatedEnv(homeDir, { LEAF_TEST_FAST_SQLITE: '1', LEAF_PI_AI_PATH: fakePiAi });
      const readySetup = runLeafBin(
        ['setup', '--runtime', 'api', '--provider', 'custom', '--base-url', 'http://127.0.0.1:19999/v1', '--api-mode', 'chat', '--model', 'test-model', '--api-key-stdin', '--skip-local-models', '--json'],
        { env: readyEnv, input: 'sk-custom-test-12345\n' },
      );
      assert.equal(readySetup.status, 0, readySetup.stdout + readySetup.stderr);
      assert.equal(fs.existsSync(path.join(dataDir, 'settings.json')), true);
      assert.equal(fs.existsSync(path.join(dataDir, 'policy.json')), true);

      const docProc = runLeafBin(['doctor', '--skip-local-models', '--json'], { env: isolatedEnv });
      assert.equal(docProc.status, 1, docProc.stdout + docProc.stderr);
      const docRes = JSON.parse(docProc.stdout) as LeafDoctorReport;
      assert.equal(docRes.ready, false);
      assert.ok(docRes.fixes.some((f) => f.includes('@earendil-works/pi-ai')));

      const cfg = loadLeafUpConfig({ mode: 'local', processModel: 'inline', dataDir, gatewayPort: 0, runnerCount: 1, runnerPollMs: 25 }, isolatedEnv);
      const { probePiAiAvailable } = await import('../../runner/src/index.ts');
      const stack = await startLocalInlineStack(cfg, isolatedEnv, true, {
        probe: async (env, checkPi) => ({ harnesses: [], missingPi: checkPi && !probePiAiAvailable(env) }),
      });
      try {
        await stack.discoveryDone;
        assert.ok(stack.ready.warnings.some((w) => w.includes('@earendil-works/pi-ai')));
        const sayRes = await fetch(`${stack.ready.gateway.url}/api/say`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'hello' }),
        });
        assert.equal(sayRes.status, 200);
        const reply = await waitFor(async () => {
          const body = (await (await fetch(`${stack.ready.gateway.url}/api/feed`)).json()) as { feed?: Array<{ text?: string }> };
          return body.feed?.find((item) => typeof item.text === 'string' && item.text.includes('@earendil-works/pi-ai'));
        });
        assert.match(reply.text ?? '', /npm install @earendil-works\/pi-ai/);
      } finally {
        await stack.stop();
      }
    } finally {
      hooks.deregister();
    }
  });

  it('buildEnrichedLocalInlinePath preserves user PATH precedence over node bin dir', () => {
    const dir = tmp.makeDir('leaf-i3701-d04-');
    const userBin = path.join(dir, 'user-bin');
    const fakeNodeBin = path.join(dir, 'node-bin');
    const runtimeBin = path.join(dir, 'runtime-bin');
    makeFakeExecutable(userBin, 'codex');
    makeFakeExecutable(fakeNodeBin, 'codex');
    makeFakeExecutable(fakeNodeBin, 'node');
    fs.mkdirSync(runtimeBin, { recursive: true });

    const enriched = buildEnrichedLocalInlinePath(
      { PATH: `${userBin}:/usr/bin:/bin`, HOME: dir },
      { runtimeBinDir: runtimeBin, nodeExecPath: path.join(fakeNodeBin, 'node'), platform: 'linux', homeDir: dir },
    );
    const parts = enriched.split(':');
    assert.equal(parts[0], userBin);
    assert.ok(parts.indexOf(userBin) < parts.indexOf(fakeNodeBin));
    assert.ok(parts.indexOf(userBin) < parts.indexOf(runtimeBin));
  });

  it('custom API without --model fails readiness, and unready setup never writes onboardingCompleted: true', () => {
    const dir = tmp.makeDir('leaf-i3701-d05-d06-');
    const fakePiAi = makeFakePiAiStub(dir);

    const homeCustom = path.join(dir, 'home-custom');
    fs.mkdirSync(homeCustom, { recursive: true });
    const customProc = runLeafBin(
      ['setup', '--runtime', 'api', '--provider', 'custom', '--base-url', 'http://127.0.0.1:19999/v1', '--api-key-stdin', '--skip-local-models', '--json'],
      { env: makeIsolatedEnv(homeCustom, { LEAF_PI_AI_PATH: fakePiAi }), input: 'sk-custom-no-model-12345\n' },
    );
    assert.equal(customProc.status, 1, customProc.stdout + customProc.stderr);
    const customRes = JSON.parse(customProc.stdout) as LeafSetupResult;
    assert.equal(customRes.ok, false);
    assert.equal(customRes.configured, false);
    assert.deepEqual(customRes.filesWritten, []);
    assert.equal(customRes.doctor.ready, false);
    assert.match(customRes.doctor.checks.find((c) => c.id === 'execution_backend')?.detail ?? '', /--model|model name/i);
    const setupHint = /--provider custom --base-url <url> --model <model-id> --api-key-stdin.*--api-key-env/;
    assert.match(customRes.doctor.checks.find(c => c.id === 'execution_backend')?.fix ?? '', setupHint);
    assert.match(customRes.warnings.join(' '), setupHint);
    assert.equal(fs.existsSync(path.join(homeCustom, '.leaf', 'settings.json')), false);
    assert.equal(fs.existsSync(path.join(homeCustom, '.leaf', 'policy.json')), false);
    assert.equal(fs.existsSync(path.join(homeCustom, '.leaf', 'provider-keys.json')), false);

    const homeCli = path.join(dir, 'home-cli');
    const cliBin = path.join(dir, 'cli-bin');
    fs.mkdirSync(homeCli, { recursive: true });
    makeFakeExecutable(cliBin, 'codex');
    const cliProc = runLeafBin(['setup', '--runtime', 'auto', '--skip-local-models', '--json'], { env: makeIsolatedEnv(homeCli, { PATH: `${cliBin}:/usr/bin:/bin` }) });
    assert.equal(cliProc.status, 1, cliProc.stdout + cliProc.stderr);
    const cliRes = JSON.parse(cliProc.stdout) as LeafSetupResult;
    assert.equal(cliRes.configured, false);
    assert.deepEqual(cliRes.filesWritten, []);
    assert.equal(fs.existsSync(path.join(homeCli, '.leaf', 'settings.json')), false);
    assert.equal(fs.existsSync(path.join(homeCli, '.leaf', 'policy.json')), false);

    const homeEnvRef = path.join(dir, 'home-envref');
    fs.mkdirSync(homeEnvRef, { recursive: true });
    const envRefProc = runLeafBin(
      ['setup', '--runtime', 'api', '--provider', 'openai', '--api-key-env', 'UNSET_I3701_API_KEY', '--skip-local-models', '--json'],
      { env: makeIsolatedEnv(homeEnvRef, { LEAF_PI_AI_PATH: fakePiAi }) },
    );
    assert.equal(envRefProc.status, 1, envRefProc.stdout + envRefProc.stderr);
    const envRefRes = JSON.parse(envRefProc.stdout) as LeafSetupResult;
    assert.equal(envRefRes.configured, false);
    assert.deepEqual(envRefRes.filesWritten, []);
    assert.equal(fs.existsSync(path.join(homeEnvRef, '.leaf', 'settings.json')), false);
    assert.equal(fs.existsSync(path.join(homeEnvRef, '.leaf', 'policy.json')), false);
    assert.equal(fs.existsSync(path.join(homeEnvRef, '.leaf', 'provider-keys.json')), false);
  });

  it('custom API setup Recovery 1 preserves --base-url, --model, and --api-key-env so retrying succeeds without a flag-loss loop', () => {
    const dir = tmp.makeDir('leaf-cli-custom-recovery-');
    const fakePiAi = makeFakePiAiStub(dir);
    const homeDir = path.join(dir, 'home');
    fs.mkdirSync(homeDir, { recursive: true });
    const baseUrl = 'https://relay.example.invalid/v1';
    const model = 'custom-model-1';
    const envVar = 'CUSTOM_KEY';

    // 1. Missing env var: fails closed, preserves --base-url, --model, and --api-key-env in Recovery 1 & 2
    const unsetEnv = makeIsolatedEnv(homeDir, { TMPDIR: dir, LEAF_PI_AI_PATH: fakePiAi });
    const unsetProc = runLeafBin(
      ['setup', '--runtime', 'api', '--provider', 'custom', '--base-url', baseUrl, '--model', model, '--api-key-env', envVar, '--skip-local-models', '--json'],
      { env: unsetEnv },
    );
    assert.equal(unsetProc.status, 1, unsetProc.stdout + unsetProc.stderr);
    const unsetRes = JSON.parse(unsetProc.stdout) as LeafSetupResult;
    assert.equal(unsetRes.ok, false);
    assert.equal(unsetRes.configured, false);
    assert.deepEqual(unsetRes.filesWritten, []);
    const recovery1 = unsetRes.remediation?.[0] ?? '';
    const recovery2 = unsetRes.remediation?.[1] ?? '';
    assert.ok(
      recovery1.includes(`leaf setup --runtime api --provider custom --base-url ${baseUrl} --model ${model} --api-key-env ${envVar}`),
      `Recovery 1 must preserve all custom API flags, got: ${recovery1}`,
    );
    assert.ok(
      recovery2.includes(`leaf setup --runtime api --provider custom --base-url ${baseUrl} --model ${model} --api-key-stdin`),
      `Recovery 2 must preserve --base-url and --model for stdin fallback, got: ${recovery2}`,
    );

    // 2. Following Recovery 1 literally (exporting CUSTOM_KEY and running the suggested command) succeeds
    const retryMatch = /re-run `(leaf setup [^`]+)`/.exec(recovery1);
    assert.ok(retryMatch?.[1], `Expected runnable re-run command in Recovery 1: ${recovery1}`);
    const retryArgs = retryMatch[1].replace(/^leaf\s+/, '').split(/\s+/);
    const retryProc = runLeafBin(
      [...retryArgs, '--skip-local-models', '--json'],
      { env: makeIsolatedEnv(homeDir, { TMPDIR: dir, LEAF_PI_AI_PATH: fakePiAi, [envVar]: 'test-custom-token-value' }) },
    );
    assert.equal(retryProc.status, 0, retryProc.stdout + retryProc.stderr);
    const retryRes = JSON.parse(retryProc.stdout) as LeafSetupResult;
    assert.equal(retryRes.ok, true);
    assert.equal(retryRes.configured, true);
    assert.equal(retryRes.provider, 'custom');
    assert.equal(retryRes.baseUrl, baseUrl);
    assert.equal(retryRes.model, `api:custom/${model}`);

    // 3. When env var IS set but --base-url and --model are missing, Recovery 1 keeps --api-key-env and shows required placeholders
    const homeMissingFlags = path.join(dir, 'home-missing-flags');
    fs.mkdirSync(homeMissingFlags, { recursive: true });
    const missingFlagsProc = runLeafBin(
      ['setup', '--runtime', 'api', '--provider', 'custom', '--api-key-env', envVar, '--skip-local-models', '--json'],
      { env: makeIsolatedEnv(homeMissingFlags, { TMPDIR: dir, LEAF_PI_AI_PATH: fakePiAi, [envVar]: 'test-custom-token-value' }) },
    );
    assert.equal(missingFlagsProc.status, 1, missingFlagsProc.stdout + missingFlagsProc.stderr);
    const missingFlagsRes = JSON.parse(missingFlagsProc.stdout) as LeafSetupResult;
    const missingRecovery1 = missingFlagsRes.remediation?.[0] ?? '';
    assert.ok(
      missingRecovery1.includes(`--provider custom --base-url <url> --model <model-id> --api-key-env ${envVar}`),
      `Recovery 1 must keep --api-key-env and show missing custom flags, got: ${missingRecovery1}`,
    );
  });

  it('~/LeafAgent is readable via /api/work-file, leaf ctx shares default ~/.leaf & XDG_DATA_HOME, and /api/onboarding/status matches package version', async () => {
    const dir = tmp.makeDir('leaf-i3701-d07-d08-');
    const homeDir = path.join(dir, 'home');
    fs.mkdirSync(homeDir, { recursive: true });
    const isolatedEnv = makeIsolatedEnv(homeDir, { LEAF_CONSOLE_DIST_DIR: 'none', LEAF_TEST_FAST_SQLITE: '1' });

    const beforeCtx = runLeafBin(['ctx', 'status'], { cwd: dir, env: isolatedEnv });
    assert.equal(beforeCtx.status, 1);
    assert.ok(beforeCtx.stderr.includes(path.join(homeDir, '.leaf', 'state.db')));
    assert.match(beforeCtx.stderr, /LEAF_DATA_DIR/);

    const cfg = loadLeafUpConfig({ mode: 'local', processModel: 'inline', gatewayPort: 0, runnerCount: 0 }, isolatedEnv);
    const stack = await startLocalInlineStack(cfg, isolatedEnv, true);
    try {
      const helloPath = path.join(homeDir, 'LeafAgent', 'hello.md');
      assert.equal(fs.existsSync(path.dirname(helloPath)), false);
      const save = await fetch(`${stack.ready.gateway.url}/api/settings`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ settings: { workspaceDir: '~/LeafAgent' } }),
      });
      assert.equal(save.status, 200, await save.clone().text());
      fs.writeFileSync(helloPath, '# Hello Leaf\n', 'utf8');
      const workRes = await fetch(`${stack.ready.gateway.url}/api/work-file?path=${encodeURIComponent(helloPath)}`);
      assert.equal(workRes.status, 200, await workRes.clone().text());
      const workBody = (await workRes.json()) as { content?: string; text?: string };
      assert.match(String(workBody.content ?? workBody.text ?? JSON.stringify(workBody)), /Hello Leaf/);

      const afterCtx = runLeafBin(['ctx', 'status', '--json'], { cwd: dir, env: isolatedEnv });
      assert.equal(afterCtx.status, 0, afterCtx.stderr || afterCtx.stdout);

      const desktopPkgPath = path.join(REPO_ROOT, 'apps', 'desktop', 'package.json');
      const expectedAppVersion = (JSON.parse(fs.readFileSync(fs.existsSync(desktopPkgPath) ? desktopPkgPath : path.join(REPO_ROOT, 'package.json'), 'utf8')) as { version: string }).version;
      const onboardRes = await fetch(`${stack.ready.gateway.url}/api/onboarding/status`);
      assert.equal(onboardRes.status, 200);
      assert.equal(((await onboardRes.json()) as { appVersion?: string }).appVersion, expectedAppVersion);
    } finally {
      await stack.stop();
    }

    if (process.platform === 'linux') {
      const xdgDir = path.join(dir, 'xdg-data');
      const xdgCtx = runLeafBin(['ctx', 'status'], { cwd: dir, env: makeIsolatedEnv(homeDir, { XDG_DATA_HOME: xdgDir }) });
      assert.equal(xdgCtx.status, 1);
      assert.ok(xdgCtx.stderr.includes(path.join(xdgDir, 'leaf', 'state.db')));
    }
  });

  it('CLI --version/-v, unknown flags exit 2, human-readable errors without --json, and unmangled setup error text', () => {
    const dir = tmp.makeDir('leaf-i3701-d09-d10-');
    const env = makeIsolatedEnv(dir);
    const rootPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as { version: string };

    for (const flag of ['--version', '-v']) {
      const res = runLeafBin([flag], { env });
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout.trim(), `leaf v${rootPkg.version}`);
    }

    for (const badArgs of [['--bogus-flag'], ['-z'], ['up', '--bogus-flag'], ['up', '--port', 'abc'], ['up', '--mode', 'invalid'], ['unknown-subcmd']]) {
      const res = runLeafBin(badArgs, { env });
      assert.equal(res.status, 2, `${badArgs.join(' ')}: ${res.stderr}`);
      assert.equal(res.stderr.trim().startsWith('{'), false);
      assert.match(res.stderr, /^leaf: /);
    }

    const jsonErr = runLeafBin(['up', '--port', 'abc', '--json'], { env });
    assert.equal(jsonErr.status, 2);
    const parsed = JSON.parse(jsonErr.stderr.trim()) as { event?: string; error?: string };
    assert.equal(parsed.event, 'cli.error');
    assert.match(parsed.error ?? '', /--port=abc/);

    const setupErr = runLeafBin(['setup', '--runtime', 'api', '--skip-local-models'], { env });
    assert.equal(setupErr.status, 2);
    assert.ok(setupErr.stderr.includes('--api-key-stdin or --api-key-env'));
    assert.equal(setupErr.stderr.includes('[REDACTED]'), false);
  });

  it('empty {}, whitespace, corrupt JSON, and empty-field CLI auth files never mark ready or onboardingCompleted: true', () => {
    const dir = tmp.makeDir('leaf-i3701-empty-auth-');
    const cliBin = path.join(dir, 'cli-bin');
    installSignedOutCli(cliBin, 'codex');

    for (const tc of [
      { label: 'empty-object', content: '{}' },
      { label: 'whitespace-only', content: '   \n\t  ' },
      { label: 'corrupt-json', content: '{"OPENAI_API_KEY": ' },
      { label: 'empty-fields', content: JSON.stringify({ OPENAI_API_KEY: '', tokens: { access_token: null } }) },
      { label: 'metadata-only', content: JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: null }) },
    ]) {
      const homeDir = path.join(dir, `home-${tc.label}`);
      fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
      fs.writeFileSync(path.join(homeDir, '.codex', 'auth.json'), tc.content, 'utf8');
      const env = makeIsolatedEnv(homeDir, { PATH: cliBin, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' });

      const setupProc = runLeafBin(['setup', '--runtime', 'auto', '--skip-local-models', '--json'], { env });
      assert.equal(setupProc.status, 1, `[${tc.label}] ${setupProc.stdout}${setupProc.stderr}`);
      const setupRes = JSON.parse(setupProc.stdout) as LeafSetupResult;
      assert.equal(setupRes.ok, false);
      assert.equal(setupRes.configured, false);
      assert.deepEqual(setupRes.filesWritten, []);
      assert.equal(setupRes.doctor.ready, false);
      assert.equal(setupRes.doctor.runtimes.configured.onboardingCompleted, false);
      assert.equal(setupRes.doctor.runtimes.clis.find((c) => c.id === 'codex')?.hasCredentialFile, false);
      assert.match(setupRes.warnings.join('\n'), /not logged in|codex login/i);
      assert.equal(fs.existsSync(path.join(homeDir, '.leaf', 'settings.json')), false);
      assert.equal(fs.existsSync(path.join(homeDir, '.leaf', 'policy.json')), false);

      const doctorProc = runLeafBin(['doctor', '--skip-local-models', '--json'], { env });
      assert.equal(doctorProc.status, 1, `[${tc.label}] ${doctorProc.stdout}${doctorProc.stderr}`);
      const docReport = JSON.parse(doctorProc.stdout) as LeafDoctorReport;
      assert.equal(docReport.ready, false);
      assert.equal(docReport.runtimes.configured.onboardingCompleted, false);
      const execCheck = docReport.checks.find((c) => c.id === 'execution_backend');
      assert.equal(execCheck?.status, 'fail');
      assert.match(execCheck?.detail ?? '', /not logged in/i);
      assert.match(execCheck?.fix ?? '', /codex login/i);
    }

    const homeValid = path.join(dir, 'home-valid');
    const canaryToken = 'codex-placeholder-oauth-token-must-not-leak';
    fs.mkdirSync(path.join(homeValid, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(homeValid, '.codex', 'auth.json'), JSON.stringify({ OPENAI_API_KEY: null, tokens: { access_token: canaryToken } }), 'utf8');
    installAuthenticatedCli(cliBin, 'codex');
    const validSetup = runLeafBin(['setup', '--runtime', 'auto', '--skip-local-models', '--json'], { env: makeIsolatedEnv(homeValid, { PATH: `${cliBin}:/usr/bin:/bin`, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' }) });
    assert.equal(validSetup.status, 0, validSetup.stdout + validSetup.stderr);
    assert.equal(validSetup.stdout.includes(canaryToken), false);
    const validRes = JSON.parse(validSetup.stdout) as LeafSetupResult;
    assert.equal(validRes.ok, true);
    assert.equal(validRes.doctor.ready, true);
    // Without --workspace (and outside a user project repo), onboardingCompleted stays false so Console opens its workspace picker.
    assert.equal(validRes.doctor.runtimes.configured.onboardingCompleted, false);

    // Passing explicit --workspace marks onboardingCompleted: true for fully non-interactive setup.
    const explicitWs = path.join(homeValid, 'my-app');
    fs.mkdirSync(explicitWs, { recursive: true });
    const withWsSetup = runLeafBin(
      ['setup', '--runtime', 'auto', '--workspace', explicitWs, '--skip-local-models', '--json'],
      { env: makeIsolatedEnv(homeValid, { PATH: `${cliBin}:/usr/bin:/bin`, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' }) },
    );
    assert.equal(withWsSetup.status, 0, withWsSetup.stdout + withWsSetup.stderr);
    const withWsRes = JSON.parse(withWsSetup.stdout) as LeafSetupResult;
    assert.equal(withWsRes.ok, true);
    assert.equal(withWsRes.doctor.ready, true);
    assert.equal(withWsRes.doctor.runtimes.configured.onboardingCompleted, true);
    assert.ok(withWsRes.workspace);
    assert.equal(fs.realpathSync(withWsRes.workspace), fs.realpathSync(explicitWs));
  });

  // ── `leaf setup scan-work` takeover scanner ──

  it('leaf setup scan-work supports --json, --days, --max-bytes, --roots, --home, and human output without writing files', async () => {
    const dir = tmp.makeDir('leaf-i3701-scan-');
    const { home, repo } = setupSampleHomeAndRepo(dir);
    const extraRoot = path.join(dir, 'extra-root');
    fs.mkdirSync(extraRoot, { recursive: true });
    fs.writeFileSync(path.join(extraRoot, 'AGENTS.md'), 'Extra root guidelines.\n');
    const beforeEntries = fs.readdirSync(home).sort();

    let jsonOut = '';
    let jsonErr = '';
    assert.equal(
      await runLeafSetupCli(['scan-work', '--days', '7', '--max-bytes', '4096', '--home', home, '--roots', extraRoot, '--json'], {
        env: { HOME: home }, now: () => Date.parse('2026-12-18T12:00:00Z'), stdout: (c) => { jsonOut += c; }, stderr: (c) => { jsonErr += c; },
      }),
      0,
      jsonErr,
    );
    assert.equal(jsonErr, '');
    const trimmedJson = jsonOut.trim();
    assert.ok(Buffer.byteLength(trimmedJson, 'utf8') <= 4096);
    const parsed = JSON.parse(trimmedJson) as HistoryTakeoverScanResult;
    assert.equal(parsed.schemaVersion, 1);
    assert.equal(parsed.windowDays, 7);
    assert.equal(parsed.meta.maxBytes, 4096);
    assert.equal(parsed.meta.actualBytes, Buffer.byteLength(trimmedJson, 'utf8'));
    assert.equal(parsed.projects.length, 2);
    assert.equal(parsed.projects[0]!.path, fs.realpathSync(repo));
    assert.equal(parsed.projects[0]!.git.dirty, true);
    assert.equal(parsed.projects[0]!.git.untrackedCount, 1);
    assert.equal(parsed.projects[0]!.rules[0]?.file, 'CLAUDE.md');
    assert.ok(parsed.projects[0]!.recentUserMessages[0]?.text.includes('read-only onboarding scanner'));

    let humanOut = '';
    assert.equal(
      await runSetupTakeoverScanCli(['--days', '7', '--home', home], {
        env: { HOME: home }, now: () => Date.parse('2026-12-18T12:00:00Z'), stdout: (c) => { humanOut += c; }, stderr: () => {},
      }),
      0,
    );
    assert.equal(humanOut.isWellFormed(), true);
    assert.match(humanOut, /Leaf Work Takeover Scan \(last 7d/);
    assert.match(humanOut, /sample-repo/);
    assert.match(humanOut, /CLAUDE\.md/);

    const emojiHome = path.join(dir, 'emoji-home');
    fs.mkdirSync(path.join(emojiHome, '.claude', 'projects', 'e'), { recursive: true });
    fs.writeFileSync(
      path.join(emojiHome, '.claude', 'projects', 'e', 's.jsonl'),
      `${JSON.stringify({ type: 'user', cwd: repo, timestamp: '2026-12-18T11:00:00Z', message: { role: 'user', content: `emoji preview ${'🚀🔥🧪中文'.repeat(40)}` } })}\n`,
    );
    let emojiHumanOut = '';
    assert.equal(
      await runSetupTakeoverScanCli(['--days', '7', '--home', emojiHome], {
        env: { HOME: emojiHome }, now: () => Date.parse('2026-12-18T12:00:00Z'), stdout: (c) => { emojiHumanOut += c; }, stderr: () => {},
      }),
      0,
    );
    assert.equal(emojiHumanOut.isWellFormed(), true);
    assert.deepEqual(fs.readdirSync(home).sort(), beforeEntries);
  });

  it('leaf setup scan-work scans all documented CLI sources by default, supports --sources filtering, and rejects invalid flags', async () => {
    const dir = tmp.makeDir('leaf-scan-sources-parity-');
    const home = path.join(dir, 'home');
    const repo = path.join(dir, 'workspace', 'parity-repo');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'pipe' });
    const ts = '2026-12-25T10:00:00Z';

    fs.mkdirSync(path.join(home, '.cursor', 'projects', 'p1'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.cursor', 'projects', 'p1', 'chat.jsonl'),
      `${JSON.stringify({ role: 'user', cwd: repo, timestamp: ts, content: '<user_query>Cursor parity check prompt</user_query>' })}\n`,
    );
    fs.mkdirSync(path.join(home, '.kimi', 'sessions', 'k1'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.kimi', 'sessions', 'k1', 'chat.jsonl'),
      `${JSON.stringify({ role: 'user', cwd: repo, timestamp: ts, content: 'Kimi default dir parity prompt' })}\n`,
    );
    fs.mkdirSync(path.join(home, '.kimi-code', 'sessions', 'k2'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.kimi-code', 'sessions', 'k2', 'chat.jsonl'),
      `${JSON.stringify({ role: 'user', cwd: repo, timestamp: ts, content: 'Kimi Code dir parity prompt' })}\n`,
    );
    fs.mkdirSync(path.join(home, '.pi', 'agent', 'sessions', 'pi1'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.pi', 'agent', 'sessions', 'pi1', 'chat.jsonl'),
      `${JSON.stringify({ type: 'session', cwd: repo, timestamp: ts })}\n${JSON.stringify({ type: 'message', timestamp: ts, message: { role: 'user', content: 'Pi CLI parity prompt' } })}\n`,
    );
    fs.mkdirSync(path.join(home, '.gemini', 'tmp', 'proj1', 'chats'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.gemini', 'tmp', 'proj1', 'chats', 'session-1.json'),
      JSON.stringify({ cwd: repo, messages: [{ role: 'user', timestamp: ts, text: 'Gemini CLI parity prompt' }] }),
    );

    let allOut = '';
    assert.equal(
      await runSetupTakeoverScanCli(['--days', '14', '--home', home, '--json'], {
        env: { HOME: home },
        now: () => Date.parse('2026-12-26T00:00:00Z'),
        stdout: (c) => { allOut += c; },
        stderr: () => {},
      }),
      0,
    );
    const allParsed = JSON.parse(allOut) as HistoryTakeoverScanResult;
    const allTexts = allParsed.projects.flatMap((p) => p.recentUserMessages.map((m) => m.text));
    for (const expected of [
      'Cursor parity check prompt',
      'Kimi default dir parity prompt',
      'Kimi Code dir parity prompt',
      'Pi CLI parity prompt',
      'Gemini CLI parity prompt',
    ]) {
      assert.ok(allTexts.some((t) => t.includes(expected)), `default scan-work missing "${expected}"`);
    }

    let filteredOut = '';
    assert.equal(
      await runSetupTakeoverScanCli(['--days', '14', '--home', home, '--sources', 'cursor,pi', '--json'], {
        env: { HOME: home },
        now: () => Date.parse('2026-12-26T00:00:00Z'),
        stdout: (c) => { filteredOut += c; },
        stderr: () => {},
      }),
      0,
    );
    const filteredParsed = JSON.parse(filteredOut) as HistoryTakeoverScanResult;
    assert.deepEqual(filteredParsed.meta.sources.map((s) => s.source).sort(), ['cursor', 'pi']);
    const filteredTexts = filteredParsed.projects.flatMap((p) => p.recentUserMessages.map((m) => m.text));
    assert.ok(filteredTexts.some((t) => t.includes('Cursor parity check prompt')));
    assert.ok(filteredTexts.some((t) => t.includes('Pi CLI parity prompt')));
    assert.equal(filteredTexts.some((t) => t.includes('Gemini CLI parity prompt')), false);

    for (const args of [['--days', '0'], ['--days', 'abc'], ['--max-bytes', '500'], ['--max-projects', '99'], ['--sources', 'invalid-tool'], ['--sources', ' , '], ['--unknown-flag'], ['unexpected-positional']]) {
      let err = '';
      assert.equal(await runSetupTakeoverScanCli(args, { stdout: () => {}, stderr: (c) => { err += c; } }), 2);
      assert.ok(err.includes('leaf setup scan-work:'));
    }

    let helpOut = '';
    assert.equal(await runSetupTakeoverScanCli(['--help'], { stdout: (c) => { helpOut += c; }, stderr: () => {} }), 0);
    assert.match(helpOut, /leaf setup scan-work/);
    assert.match(helpOut, /--days/);
    assert.match(helpOut, /--max-bytes/);
    assert.match(helpOut, /--roots/);
    assert.match(helpOut, /--sources/);

    let setupHelp = '';
    assert.equal(await runLeafSetupCli(['--help'], { stdout: (c) => { setupHelp += c; } }), 0);
    assert.match(setupHelp, /leaf setup scan-work/);
    assert.match(setupHelp, /leaf setup import-history/);

    const rootHelpRes = await captureStdio(() => runCli(['--help']));
    assert.equal(rootHelpRes.code, 0);
    assert.match(rootHelpRes.stdout, /leaf setup scan-work/);
    assert.match(rootHelpRes.stdout, /leaf setup import-history/);

    const dispatchRes = await captureStdio(() => runCli(['setup', 'scan-work', '--help']));
    assert.equal(dispatchRes.code, 0);
    assert.match(dispatchRes.stdout, /leaf setup scan-work/);

    const importHelpRes = await captureStdio(() => runCli(['setup', 'import-history', '--help']));
    assert.equal(importHelpRes.code, 0);
    assert.match(importHelpRes.stdout, /leaf setup import-history/);
    assert.match(importHelpRes.stdout, /--apply/);
    assert.match(importHelpRes.stdout, /--project <dir>/);
  });

  it('runs end-to-end through bin/leaf.mjs setup scan-work --json with scrubbed env and tilde expansion', () => {
    const dir = tmp.makeDir('leaf-i3701-bin-');
    const { home, repo } = setupSampleHomeAndRepo(dir);
    const env = cleanCtxTestEnv({ HOME: home });
    const proc = runLeafBin(['setup', 'scan-work', '--days', '14', '--max-bytes', '8192', '--home', home, '--json'], { env });
    assert.equal(proc.status, 0, `stderr=${proc.stderr}`);
    const payload = JSON.parse(proc.stdout) as HistoryTakeoverScanResult;
    assert.equal(payload.schemaVersion, 1);
    assert.ok(Buffer.byteLength(proc.stdout.trim(), 'utf8') <= 8192);
    assert.equal(payload.projects[0]?.path, fs.realpathSync(repo));

    const homeRepo = path.join(home, 'tilde-repo');
    fs.mkdirSync(homeRepo, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: homeRepo, stdio: 'pipe' });
    fs.writeFileSync(path.join(homeRepo, 'AGENTS.md'), '# Tilde Repo Rules\n', 'utf8');
    const tildeProc = runLeafBin(['setup', 'scan-work', '--days', '14', '--roots', '~/tilde-repo', '--home', home, '--json'], { env });
    assert.equal(tildeProc.status, 0, `stderr=${tildeProc.stderr}`);
    assert.ok((JSON.parse(tildeProc.stdout) as HistoryTakeoverScanResult).projects.some((p) => p.path === fs.realpathSync(homeRepo)));
  });

  it('cold-start scan-work batch handover via bin/leaf.mjs ctx issue create surfaces todos immediately in GET /api/issues/owner-rail and rejects legacy --notify', async () => {
    const installSkill = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'install-skill.md'), 'utf8');
    const installSkillEn = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'install-skill.en.md'), 'utf8');
    const expectedLine = 'ctx issue create --status todo --title "<事项标题>" --file -';
    assert.ok(installSkill.includes(expectedLine), 'docs/install-skill.md must use canonical ctx issue create without --notify');
    assert.doesNotMatch(installSkill, /--notify\b/);
    for (const [name, doc] of [
      ['docs/install-skill.md', installSkill],
      ['docs/install-skill.en.md', installSkillEn],
    ] as const) {
      assert.ok(doc.includes('curl -fsSLO'), `${name} must include deterministic curl download commands`);
      assert.ok(doc.includes('releases/latest/download/latest.json'), `${name} must reference latest.json`);
      assert.ok(doc.includes('Invoke-RestMethod'), `${name} must include Windows PowerShell 5.1 Invoke-RestMethod`);
      assert.ok(doc.includes('Invoke-WebRequest -UseBasicParsing'), `${name} must include Windows PowerShell 5.1 Invoke-WebRequest`);
      assert.ok(doc.includes('$env:API_KEY | & "$env:LOCALAPPDATA'), `${name} must include PowerShell 5.1 --api-key-stdin pipe`);
      assert.ok(doc.includes('--file $bodyFile'), `${name} must include PowerShell 5.1 temp-file ctx issue create pattern`);
      assert.ok(doc.includes('leaf status --json'), `${name} must verify runtime readiness with leaf status --json`);
      assert.ok(doc.includes('/api/onboarding/verify-provider'), `${name} must probe real model connectivity via /api/onboarding/verify-provider`);
      const launchIdx = doc.indexOf('/api/onboarding/verify-provider');
      const handoverIdx = doc.indexOf('ctx issue create --status todo');
      assert.ok(launchIdx > 0 && handoverIdx > launchIdx, `${name} must place launch & connectivity verification before ctx issue create`);
    }

    const dir = tmp.makeDir('leaf-i4823-e2e-');
    const homeDir = path.join(dir, 'home');
    fs.mkdirSync(homeDir, { recursive: true });
    const dataDir = path.join(homeDir, '.leaf');
    const isolatedEnv = makeIsolatedEnv(homeDir, {
      LEAF_DATA_DIR: dataDir,
      LEAF_CONSOLE_DIST_DIR: 'none',
      LEAF_TEST_FAST_SQLITE: '1',
    });

    const cfg = loadLeafUpConfig({ mode: 'local', processModel: 'inline', gatewayPort: 0, runnerCount: 0 }, isolatedEnv);
    const stack = await startLocalInlineStack(cfg, isolatedEnv, true);
    const runLeafBinAsync = (args: string[], input: string, envOverride: NodeJS.ProcessEnv = isolatedEnv) =>
      new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(process.execPath, [BIN_LEAF_MJS, ...args], {
          cwd: dir,
          env: envOverride,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error(`Timed out running bin/leaf.mjs ${args.join(' ')}`));
        }, 15_000);
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (chunk: string) => { stdout += chunk; });
        child.stderr.on('data', (chunk: string) => { stderr += chunk; });
        child.on('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.on('close', (code) => {
          clearTimeout(timer);
          resolve({ code, stdout, stderr });
        });
        child.stdin.end(input);
      });
    try {
      // 0. Legacy --notify on ctx issue create is rejected fail-closed with zero ghost issue created
      const pRejected = await runLeafBinAsync(
        ['ctx', 'issue', 'create', '--status', 'todo', '--notify', '--title', '幽灵通知单', '--file', '-'],
        '不应入库\n',
      );
      assert.notEqual(pRejected.code, 0);
      assert.match(pRejected.stderr, /--notify is not supported on "ctx issue create"/);
      assert.match(pRejected.stderr, /ctx issue say <id> --to user/);

      // 1. Documented SKILL.md unbound external CLI handover command (without --notify)
      const p1 = await runLeafBinAsync(
        ['ctx', 'issue', 'create', '--status', 'todo', '--title', '接手登录页改造', '--file', '-'],
        '项目：/repo/web（分支：feat/auth）\n依据：近期追问\n下一步：跑通集成测试\n',
      );
      assert.equal(p1.code, 0, p1.stderr || p1.stdout);
      assert.match(p1.stdout.trim(), /^I1 接手登录页改造$/);

      // 2. Bound agent turn contract: ctx issue create (internal) + ctx issue say --to user (explicit recorded message)
      const boundRootEnv = { ...isolatedEnv, LEAF_ACTOR_ID: 'root', LEAF_TURN_ID: 'turn-handover-1' };
      const p2 = await runLeafBinAsync(
        ['ctx', 'issue', 'create', '--status', 'todo', '--title', '接手未完成重构', '--file', '-'],
        '项目：/repo/core（分支：refactor/store）\n依据：工作区未提交改动\n下一步：清理废弃导出\n',
        boundRootEnv,
      );
      assert.equal(p2.code, 0, p2.stderr || p2.stdout);
      assert.match(p2.stdout.trim(), /^I2 接手未完成重构$/);

      const p2Say = await runLeafBinAsync(
        ['ctx', 'issue', 'say', 'I2', '--to', 'user', '--file', '-'],
        '已接手 /repo/core 未提交重构，下一步清理废弃导出。\n',
        boundRootEnv,
      );
      assert.equal(p2Say.code, 0, p2Say.stderr || p2Say.stdout);

      const railRes = await fetch(`${stack.ready.gateway.url}/api/issues/owner-rail`);
      assert.equal(railRes.status, 200);
      const rail = (await railRes.json()) as {
        pending: Array<{ id: string; title: string; status: string; ownerExposedAt: number }>;
        recent: Array<{ id: string }>;
        counts: { pending: number; totalExposed: number };
      };
      assert.equal(rail.counts.totalExposed, 2);
      assert.equal(rail.counts.pending, 2);
      assert.deepEqual(
        rail.pending.map((item) => item.id).sort(),
        ['I1', 'I2'],
      );
    } finally {
      await stack.stop();
    }
  });

  it('reports dirty accurately for >256 KiB git status and never prints [clean] on truncated/failed/skipped status', async () => {
    const dir = tmp.makeDir('leaf-i4181-cli-');
    const home = path.join(dir, 'home');
    const repo = path.join(dir, 'big-dirty-repo');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(repo, { recursive: true });

    const gitEnv: NodeJS.ProcessEnv = { ...process.env, HOME: home, GIT_AUTHOR_NAME: 'Tester', GIT_AUTHOR_EMAIL: 'tester@example.com', GIT_COMMITTER_NAME: 'Tester', GIT_COMMITTER_EMAIL: 'tester@example.com' };
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, env: gitEnv, stdio: 'pipe' });
    fs.writeFileSync(path.join(repo, 'work.txt'), 'initial\n');
    execFileSync('git', ['add', 'work.txt'], { cwd: repo, env: gitEnv, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, env: gitEnv, stdio: 'pipe' });
    fs.writeFileSync(path.join(repo, 'work.txt'), 'edited\n');

    const suffix = `${'sample-'.repeat(23)}.txt`;
    for (let i = 0; i < 1514; i += 1) fs.writeFileSync(path.join(repo, `${i}-${suffix}`), '');

    let humanOut = '';
    let humanErr = '';
    assert.equal(
      await runSetupTakeoverScanCli(['--home', home, '--roots', repo], {
        env: { ...process.env, HOME: home }, now: () => Date.parse('2026-12-19T12:00:00Z'), stdout: (c) => { humanOut += c; }, stderr: (c) => { humanErr += c; },
      }),
      0,
      humanErr,
    );
    assert.match(humanOut, /git:main \[dirty: \+0 ~1 \?1514\]/);
    assert.equal(humanOut.includes('[clean]'), false);
    assert.ok(humanOut.includes('work.txt'));

    let jsonOut = '';
    assert.equal(
      await runSetupTakeoverScanCli(['--home', home, '--roots', repo, '--json'], {
        env: { ...process.env, HOME: home }, now: () => Date.parse('2026-12-19T12:00:00Z'), stdout: (c) => { jsonOut += c; }, stderr: () => {},
      }),
      0,
    );
    const parsed = JSON.parse(jsonOut) as HistoryTakeoverScanResult;
    assert.equal(parsed.projects.length, 1);
    assert.equal(parsed.projects[0]!.git.dirty, true);
    assert.equal(parsed.projects[0]!.git.stagedCount, 0);
    assert.equal(parsed.projects[0]!.git.unstagedCount, 1);
    assert.equal(parsed.projects[0]!.git.untrackedCount, 1514);
    assert.ok(parsed.projects[0]!.git.changedFiles.includes('work.txt'));
    assert.deepEqual(parsed.meta.warnings, []);

    let truncOut = '';
    assert.equal(
      await runSetupTakeoverScanCli(['--home', home, '--roots', repo], {
        env: { ...process.env, HOME: home }, now: () => Date.parse('2026-12-19T12:00:00Z'), scanOverrides: { gitStatusMaxBytes: 1024 }, stdout: (c) => { truncOut += c; }, stderr: () => {},
      }),
      0,
    );
    assert.match(truncOut, /\[dirty:.*truncated\]/);
    assert.equal(truncOut.includes('[clean]'), false);
    assert.match(truncOut, /Warnings \(\d+\):/);
    assert.match(truncOut, /Git status truncated/);

    const makeResult = (git: HistoryTakeoverScanResult['projects'][number]['git']): HistoryTakeoverScanResult => ({
      schemaVersion: 1, scannedAt: '2026-12-19T12:00:00.000Z', windowDays: 14,
      projects: [{ path: '/tmp/demo', name: 'demo', sources: ['root'], lastActiveAt: null, messageCount: 0, git, rules: [], recentUserMessages: [] }],
      unassignedMessages: [],
      meta: { durationMs: 1, maxBytes: 32768, actualBytes: 200, truncated: Boolean(git.statusTruncated), totalProjectsDiscovered: 1, sources: [], warnings: [] },
    });

    const truncatedZeroOut = formatTakeoverScanHuman(makeResult({ isGitRepo: true, branch: 'main', dirty: true, stagedCount: 0, unstagedCount: 0, untrackedCount: 0, changedFiles: [], recentCommits: [], statusTruncated: true }));
    assert.match(truncatedZeroOut, /git:main \[dirty: truncated\]/);
    assert.equal(truncatedZeroOut.includes('[clean]'), false);

    const failedOut = formatTakeoverScanHuman(makeResult({ isGitRepo: true, branch: 'main', dirty: true, stagedCount: 0, unstagedCount: 0, untrackedCount: 0, changedFiles: [], recentCommits: [], statusError: 'git status failed (exit 128)' }));
    assert.match(failedOut, /git:main \[dirty: git status failed \(exit 128\)\]/);
    assert.equal(failedOut.includes('[clean]'), false);

    const skippedOut = formatTakeoverScanHuman(makeResult({ isGitRepo: true, branch: 'main', dirty: false, stagedCount: 0, unstagedCount: 0, untrackedCount: 0, changedFiles: [], recentCommits: [], statusError: 'git status skipped (unsafe git driver config)' }));
    assert.match(skippedOut, /git:main \[status unavailable: git status skipped \(unsafe git driver config\)\]/);
    assert.equal(skippedOut.includes('[clean]'), false);
  });

  // ── Server/multi cold start ──

  it('fresh empty DB in server/multi mode bootstraps unique root actor and completes first /api/say end-to-end without manual DB seeding', async () => {
    const dir = tmp.makeDir('leaf-i3749-multi-mock-');
    const homeDir = path.join(dir, 'home');
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    const env = cleanCtxTestEnv({
      HOME: homeDir, LEAF_MODE: 'server', LEAF_PROCESS_MODEL: 'multi', LEAF_REQUIRE_AUTH: '0',
      LEAF_CONSOLE_DIST_DIR: 'none', LEAF_MODEL_PROVIDER: 'mock', LEAF_SANDBOX_MODE: 'lightweight',
      LEAF_CONTAINER_ISOLATED: '1', LEAF_TEST_FAST_SQLITE: '1',
    });

    const stack = await startLeafStack(
      { mode: 'server', processModel: 'multi', dataDir, gatewayHost: '127.0.0.1', gatewayPort: 0, runnerCount: 1, runnerPollMs: 25, startupTimeoutMs: 15_000, shutdownTimeoutMs: 5_000 },
      env,
    );
    try {
      const db = new DatabaseSync(stack.ready.kernel.stateDbPath, { readOnly: true });
      try {
        const roots = db.prepare(`SELECT id, kind, status FROM actors WHERE kind = 'root'`).all() as Array<{ id: string; status: string }>;
        assert.equal(roots.length, 1);
        assert.equal(roots[0]?.id, 'root');
        assert.equal(roots[0]?.status, 'idle');
      } finally {
        db.close();
      }

      const sayRes = await fetch(`${stack.ready.gateway.url}/api/say`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'hello server multi cold start' }),
      });
      assert.equal(sayRes.status, 200, await sayRes.clone().text());

      const completedTurn = await waitFor(async () => {
        const ro = new DatabaseSync(stack.ready.kernel.stateDbPath, { readOnly: true });
        try {
          const inboxRow = ro.prepare(`SELECT drained_at FROM inbox WHERE target_actor_id = 'root' AND kind = 'user_message' ORDER BY seq DESC LIMIT 1`).get() as { drained_at: number | null } | undefined;
          const msgRow = ro.prepare(`SELECT actor_id, role FROM messages_meta WHERE actor_id = 'root' AND role = 'assistant' ORDER BY rowid DESC LIMIT 1`).get() as { actor_id: string } | undefined;
          return inboxRow?.drained_at != null && msgRow ? { drainedAt: inboxRow.drained_at, msgRow } : null;
        } finally {
          ro.close();
        }
      });
      assert.ok(completedTurn.drainedAt > 0);
      assert.equal(completedTurn.msgRow.actor_id, 'root');
    } finally {
      await stack.stop();
    }

    const stack2 = await startLeafStack(
      { mode: 'server', processModel: 'multi', dataDir, gatewayHost: '127.0.0.1', gatewayPort: 0, runnerCount: 0, startupTimeoutMs: 15_000, shutdownTimeoutMs: 5_000 },
      env,
    );
    try {
      const db2 = new DatabaseSync(stack2.ready.kernel.stateDbPath, { readOnly: true });
      try {
        const roots2 = db2.prepare(`SELECT id FROM actors WHERE kind = 'root'`).all() as Array<{ id: string }>;
        assert.equal(roots2.length, 1);
        assert.equal(roots2[0]?.id, 'root');
      } finally {
        db2.close();
      }
    } finally {
      await stack2.stop();
    }
  });

  it('unconfigured server/multi cold start replies with setup guidance instead of hanging or falling back to mock echo', async () => {
    const dir = tmp.makeDir('leaf-i3749-multi-unconf-');
    const homeDir = path.join(dir, 'home');
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    const env = cleanCtxTestEnv({
      HOME: homeDir, LEAF_MODE: 'server', LEAF_PROCESS_MODEL: 'multi', LEAF_REQUIRE_AUTH: '0',
      LEAF_CONSOLE_DIST_DIR: 'none', LEAF_SANDBOX_MODE: 'lightweight', LEAF_CONTAINER_ISOLATED: '1', LEAF_TEST_FAST_SQLITE: '1',
    });

    const stack = await startLeafStack(
      { mode: 'server', processModel: 'multi', dataDir, gatewayHost: '127.0.0.1', gatewayPort: 0, runnerCount: 1, runnerPollMs: 25, startupTimeoutMs: 15_000, shutdownTimeoutMs: 5_000 },
      env,
    );
    try {
      const sayRes = await fetch(`${stack.ready.gateway.url}/api/say`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'hello unconfigured server' }),
      });
      assert.equal(sayRes.status, 200, await sayRes.clone().text());
      const reply = await waitFor(async () => {
        const res = await fetch(`${stack.ready.gateway.url}/api/feed`);
        if (!res.ok) return null;
        const body = (await res.json()) as { feed?: Array<{ text?: string }> };
        return body.feed?.find((item) => typeof item.text === 'string' && item.text.includes('尚未完成模型或编程助手配置'));
      });
      assert.ok(reply.text?.includes('完成配置或登录'));
    } finally {
      await stack.stop();
    }
  });

  // ── Cold-start CLI, doctor & setup ergonomics ──

  function coldFixture() {
    const dataDir = tmp.makeDir('leaf-cold-');
    const env = { HOME: dataDir, PATH: dataDir, LEAF_DATA_DIR: dataDir, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1', LEAF_PI_AI_PATH: path.join(dataDir, 'pi-ai.mjs') };
    fs.writeFileSync(env.LEAF_PI_AI_PATH, 'export default {};');
    const fetchFn = async () => { throw new TypeError('offline'); };
    const opts = { env, dataDir, homeDir: dataDir, fetchFn, skipLocalModels: true };
    const leaf = (...args: string[]) => runLeafBin(args, { env, timeout: 15000 });
    const ctx = (...args: string[]) => runCtxMain(args, { env, cwd: dataDir });
    return { ...opts, opts, leaf, ctx };
  }

  it('discovers desktop port only for a live runtime and respects explicit URL', async () => {
    const { opts, dataDir } = coldFixture();
    const run = path.join(dataDir, 'run');
    fs.mkdirSync(run);
    fs.writeFileSync(path.join(run, 'desktop-local-runtime.pid'), JSON.stringify({ runtimePid: process.pid }));
    fs.writeFileSync(path.join(dataDir, 'desktop-port'), '17823');
    const fetchFn = async (url: string | URL) => {
      if (String(url) !== 'http://127.0.0.1:17823/healthz') throw new Error('offline');
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };
    const live = await runLeafDoctor({ ...opts, fetchFn });
    assert.equal(live.gateway.running, true);
    assert.equal(live.checks.find((c) => c.id === 'gateway')?.fix, undefined);
    const explicit = await runLeafDoctor({ ...opts, fetchFn, gatewayUrl: 'http://127.0.0.1:19000' });
    assert.equal(explicit.gateway.url, 'http://127.0.0.1:19000');
    assert.equal(explicit.gateway.running, false);
    fs.unlinkSync(path.join(run, 'desktop-local-runtime.pid'));
    assert.equal((await runLeafDoctor({ ...opts, fetchFn })).gateway.running, false);
  });

  it('reports invalid JSON paths and recommends --force backup-and-rebuild while plain setup fails closed', async () => {
    const { dataDir, opts } = coldFixture();
    const files = ['settings.json', 'provider-keys.json', 'policy.json'].map((name) => path.join(dataDir, name));
    for (const file of files) fs.writeFileSync(file, '{ broken');
    const { fixes } = await runLeafDoctor(opts);
    for (const file of files) assert.ok(fixes.some((f) => f.includes(file) && f.includes('Back up')), fixes.join('\n'));
    assert.match(fixes.join('\n'), /leaf setup --force/);
    await assert.rejects(
      runLeafSetup({ ...opts, runtime: 'api', provider: 'openai', apiKeyFromStdin: 'sk-test-12345678' }),
      /Pass --force/,
    );
    for (const file of files) assert.equal(fs.readFileSync(file, 'utf8'), '{ broken');
  });

  it('rejects TTY stdin before reading and still handles empty input', async () => {
    const { env } = coldFixture();
    const descriptor = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
    let error = '';
    try {
      Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
      assert.equal(await runLeafSetupCli(['--api-key-stdin'], { env, stderr: (s) => { error += s; } }), 2);
      assert.match(error, process.platform === 'win32' ? /\$env:API_KEY \| leaf setup/ : /printf.*\| leaf setup/);
    } finally {
      if (descriptor) Object.defineProperty(process.stdin, 'isTTY', descriptor);
      else Reflect.deleteProperty(process.stdin, 'isTTY');
    }
    assert.equal(await runLeafSetupCli(['--api-key-stdin'], { env, readStdin: async () => '', stderr: (s) => { error = s; } }), 2);
    assert.match(error, /empty input/);
  });

  it('retains the same API model and warns when a workspace disappears', async () => {
    const { dataDir, opts } = coldFixture();
    const workspace = path.join(dataDir, 'workspace');
    await assert.rejects(runLeafSetup({ ...opts, workspace }), /Invalid --workspace/);
    fs.mkdirSync(workspace);
    await runLeafSetup({ ...opts, workspace, runtime: 'api', provider: 'custom', model: 'deepseek-chat', baseUrl: 'https://api.deepseek.com/v1', apiKeyFromStdin: 'test-only-key' });
    await runLeafSetup({ ...opts, runtime: 'auto' });
    const read = (name: string) => JSON.parse(fs.readFileSync(path.join(dataDir, name), 'utf8'));
    assert.equal(read('settings.json')['model.root'], 'deepseek-chat');
    assert.equal(read('policy.json').defaultModel, 'api:custom/deepseek-chat');
    fs.rmdirSync(workspace);
    assert.ok((await runLeafDoctor(opts)).fixes.some((f) => f.includes('workspaceDir')));
  });

  it('ctx cold reads and writes explain recovery in both JSON positions and text', async () => {
    const { ctx, dataDir } = coldFixture();
    const write = ['issue', 'create', '--title', 'test'];
    for (const args of [['status'], ['search', 'hello'], ['sql', 'SELECT 1'], write]) {
      for (const argv of [['--json', ...args], [...args, '--json']]) {
        const result = await ctx(...argv);
        assert.equal(result.exitCode, 1);
        assert.match(JSON.parse(result.stderr).error, /leaf up.*LEAF_DATA_DIR/);
      }
    }
    if (process.platform !== 'win32') {
      fs.writeFileSync(path.join(dataDir, 'kernel.sock'), '');
      assert.match((await ctx(...write)).stderr, /(?:connection refused|not a socket).*leaf up.*LEAF_KERNEL_SOCK/);
    }
    const enotsockErr = Object.assign(new Error('connect ENOTSOCK'), { code: 'ENOTSOCK' });
    const kernelCtxEnv = loadCtxEnv({ LEAF_DATA_DIR: dataDir }, dataDir);
    const mappedKernel = mapKernelConnectError(kernelCtxEnv, enotsockErr);
    assert.ok(mappedKernel instanceof Error);
    assert.match(mappedKernel.message, /not a socket.*leaf up.*LEAF_KERNEL_SOCK/);
    const proxyCtxEnv = loadCtxEnv(
      { LEAF_DATA_DIR: dataDir, LEAF_CTX_PROXY_SOCK: path.join(dataDir, 'proxy.sock') },
      dataDir,
    );
    const mappedProxy = mapKernelConnectError(proxyCtxEnv, enotsockErr);
    assert.ok(mappedProxy instanceof Error);
    assert.match(mappedProxy.message, /capability proxy.*not a socket.*LEAF_CTX_PROXY_SOCK/);
  });

  it('ctx enforces priority bounds before connecting and documents workflow and waits', async () => {
    const { ctx } = coldFixture();
    for (const args of [['create', '--title', 'test'], ['set', 'I1']]) {
      for (const p of ['4', '99', 'p4', '-1']) assert.match((await ctx('issue', ...args, '--priority', p)).stderr, /Invalid --priority/);
      for (const p of ['0', '3', 'p2', 'urgent']) assert.match((await ctx('issue', ...args, '--priority', p)).stderr, /leaf up/);
    }
    for (const args of [[], ['create']]) assert.match((await ctx('issue', ...args, '--help')).stdout, /doing/);
    assert.match((await ctx('wait', '--help')).stdout, /ctx wait list/);
    assert.doesNotMatch((await ctx('search')).stderr, /架构防腐/);
  });

  it('leaf rejects unknown help and emits redacted JSON on usage errors', () => {
    const { leaf } = coldFixture();
    for (const flag of ['-h', '--help']) assert.equal(leaf('init', flag).status, 2);
    for (const args of [
      ...['doctor', 'setup', 'status', 'stop', 'uninstall', 'up'].map((cmd) => [cmd, '--bad']),
      ['setup', '--api-key', 'test-sensitive-value'], ['setup', '--runtime', 'bogus'],
      ['setup', 'scan-work', '--days', 'bad'], ['setup', 'import-history', '--apply'], ['node', 'scan', '--bad'], ['node', 'connect'],
    ]) {
      const result = leaf(...args, '--json');
      assert.equal(result.status, 2, result.stderr);
      assert.equal(JSON.parse(result.stderr).event, 'cli.error');
      assert.doesNotMatch(result.stdout + result.stderr, /test-sensitive-value/);
    }
  });

  it('routes a leading --json through nested verbs and keeps it before the option terminator', () => {
    const { leaf, dataDir } = coldFixture();
    const doctor = leaf('--json', 'doctor', '--skip-local-models', '--');
    assert.equal(doctor.status, 1, doctor.stderr);
    assert.equal(JSON.parse(doctor.stdout).ready, false);
    const scan = leaf('--json', 'node', 'scan', '--data-dir', dataDir, '--skip-local-models');
    assert.equal(scan.status, 0, scan.stderr);
    assert.equal(JSON.parse(scan.stdout).configPath, path.join(dataDir, 'node-capabilities.json'));
    for (const args of [['setup', 'scan-work', '--days', 'bad'], ['status', '--bad'], ['up', '--bad']]) {
      const result = leaf('--json', ...args);
      assert.equal(result.status, 2);
      const error = JSON.parse(result.stderr);
      assert.equal(error.event, 'cli.error');
      assert.doesNotMatch(error.error, /Unknown command/);
    }
    const policy = leaf('--json', 'policy', 'get', '--', 'unexpected');
    assert.equal(policy.status, 2);
    assert.match(JSON.parse(policy.stderr).error, /Unexpected extra arguments.*unexpected/);
  });

  it('node usage, offline scan and stopped doctor agree with the CLI', async () => {
    const { leaf, dataDir, env, fetchFn } = coldFixture();
    const rootHelp = leaf('--help');
    assert.doesNotMatch(rootHelp.stdout, /\.leaf-worktrees/);
    assert.match(rootHelp.stdout, /<data-dir>\/worktrees/);
    assert.match(rootHelp.stdout, /LEAF_WORKTREE_BASE_DIR/);
    for (const help of [rootHelp, leaf('node', '--help')]) {
      for (const cmd of ['info', 'pair', 'scan', 'connect', 'setup', 'doctor']) assert.ok(help.stdout.includes('leaf node ' + cmd));
      assert.match(help.stdout, /connect .* --url /);
      assert.match(help.stdout, /XDG_DATA_HOME.*~\/.leaf/);
    }
    const result = leaf('node', 'doctor', '--config-dir', dataDir, '--json');
    assert.equal(JSON.parse(result.stdout).localNode, 'stopped');
    assert.doesNotMatch(result.stdout, /leaf doctor --verify-inference/);
    let output = '';
    await runNodeScanCli(['--home', dataDir, '--config', path.join(dataDir, 'scan.json')], { scanOverrides: { env, fetchFn }, stdout: (s) => { output += s; } });
    assert.match(output, /offline.*local model server/);
    assert.doesNotMatch(output, /TypeError/);
  });

  it('doctor recommends each login or missing environment variable once', async () => {
    const { opts, dataDir } = coldFixture();
    installSignedOutCli(dataDir, 'codex');
    const cold = await runLeafDoctor(opts);
    assert.equal(cold.fixes.filter((f) => f.includes('codex login')).length, 1);
    const setup = await runLeafSetup({ ...opts, runtime: 'api', provider: 'openai', apiKeyEnv: 'TEST_MISSING_KEY' });
    assert.equal(setup.doctor.fixes.filter((f) => f.includes('TEST_MISSING_KEY')).length, 1);
  });

  it('doctor deduplicates Recommended actions across multiple timed-out and signed-out CLIs while preserving order', async () => {
    const { opts, dataDir } = coldFixture();
    installSignedOutCli(dataDir, 'claude');
    const slowBin = `#!/bin/sh\nsleep 2\n`;
    for (const cli of ['codex', 'agy']) {
      fs.writeFileSync(path.join(dataDir, cli), slowBin, { mode: 0o755 });
    }
    const report = await runLeafDoctor({ ...opts, timeoutMs: 100 });
    const retryHint = 'Check your connection and retry with `leaf doctor --timeout-ms 15000`';
    const matchingFixes = report.fixes.filter((f) => f.includes(retryHint));
    assert.equal(matchingFixes.length, 1, `expected retry hint once in report.fixes, got: ${JSON.stringify(report.fixes)}`);

    const human = formatLeafDoctorHuman(report);
    const retryMatches = human.match(/leaf doctor --timeout-ms 15000/g) ?? [];
    assert.equal(retryMatches.length, 1, `expected retry hint once in human output, got:\n${human}`);

    const manualDup = formatLeafDoctorHuman({
      ...report,
      fixes: [retryHint, 'Log in to detected CLI (`claude auth login`)', retryHint],
    });
    const actionsSection = manualDup.split('Recommended actions:\n')[1] ?? '';
    assert.equal(
      actionsSection,
      `  1. ${retryHint}\n  2. Log in to detected CLI (\`claude auth login\`)\n`,
    );
  });

  it('rejects empty directory overrides before reading stdin or falling back to ambient settings', async () => {
    const { env, dataDir, leaf } = coldFixture();
    for (const flag of ['--home', '--data-dir']) {
      let error = '';
      let read = false;
      assert.equal(await runLeafSetupCli([flag, '  ', '--api-key-stdin'], { env, stderr: (chunk) => { error += chunk; }, readStdin: async () => { read = true; return 'dummy'; } }), 2);
      assert.equal(read, false);
      assert.ok(error.includes(flag));
      const doctor = leaf('doctor', flag + '=');
      assert.equal(doctor.status, 2);
      assert.ok(doctor.stderr.includes(flag));
    }
    assert.equal(fs.existsSync(path.join(dataDir, 'settings.json')), false);
  });

  it('uses the OS home for CLI discovery when the environment omits home variables', async (t: TestContext) => {
    const { opts, dataDir } = coldFixture();
    t.mock.method(os, 'homedir', () => dataDir);
    const bin = path.join(dataDir, '.local', 'bin');
    installSignedOutCli(bin, 'codex');
    const isolated = { ...opts, homeDir: undefined, env: { PATH: '', LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' } };
    const setup = await runLeafSetup(isolated);
    assert.equal(setup.selectedRuntime, 'codex');
    assert.equal(setup.ok, false);
    const report = await runLeafDoctor(isolated);
    assert.ok(report.runtimes.clis.find((c) => c.id === 'codex')?.found);
    assert.match(report.fixes.join(' '), /codex login/);

    if (process.platform !== 'win32') {
      fs.writeFileSync(path.join(bin, 'codex.cmd'), '@exit /b 1\r\n');
      for (const platform of ['darwin', 'win32'] as const) {
        const cross = await runLeafDoctor({ ...isolated, platform });
        const actualBinaryPath = cross.runtimes.clis.find((c) => c.id === 'codex')?.binaryPath;
        assert.ok(actualBinaryPath);
        assert.equal(
          fs.realpathSync(actualBinaryPath),
          fs.realpathSync(path.join(bin, platform === 'win32' ? 'codex.cmd' : 'codex')),
        );
      }
    }
  });

  it('offers a PowerShell pipe on Windows when no runtime is installed', async () => {
    const { opts } = coldFixture();
    const report = await runLeafDoctor({ ...opts, platform: 'win32' });
    assert.equal(report.ready, false);
    assert.match(report.fixes.join(' '), /\$env:API_KEY \| leaf setup/);
    assert.doesNotMatch(report.fixes.join(' '), /printf/);
  });

  it('requires search permission to use or create a data directory on POSIX', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
    const { opts, dataDir } = coldFixture();
    const locked = path.join(dataDir, 'locked');
    fs.mkdirSync(locked, { mode: 0o600 });
    try {
      for (const dir of [locked, path.join(locked, 'child')]) {
        assert.equal((await runLeafDoctor({ ...opts, dataDir: dir })).checks.find((c) => c.id === 'data_dir')?.status, 'fail');
      }
    } finally {
      fs.chmodSync(locked, 0o700);
    }
  });

  // ── Server child SIGKILL recovery & IPv6/external runtime probe guards ──

  it('recovers server children on the next up and on stop after SIGKILL', async (t: TestContext) => {
    const dataDir = tmp.makeDir('leaf-4603-');
    const unauthEnv = makeIsolatedHomeEnv(dataDir, { LEAF_DATA_DIR: dataDir });
    const unauthUp = runLeafBin(['up', '--mode', 'server', '--port', '0'], { env: unauthEnv, timeout: 15000 });
    assert.notEqual(unauthUp.status, 0);
    assert.match(unauthUp.stderr, /LEAF_AUTH_PASSPHRASE/);
    assert.equal(readLocalInlineRuntimeState(dataDir), null);

    const env = makeIsolatedHomeEnv(dataDir, {
      LEAF_DATA_DIR: dataDir,
      LEAF_AUTH_PASSPHRASE: 'test-server-passphrase-i4603',
    });

    async function crash(): Promise<readonly ProcessIdentity[]> {
      // Kill the process that actually owns the server children, including in source mode.
      const proc = spawn(process.execPath, ['--conditions=@leaf/source', BIN_LEAF_MJS, 'up', '--mode', 'server', '--port', '0'], { env });
      let log = '';
      proc.stdout.on('data', (chunk) => { log += chunk; });
      proc.stderr.on('data', (chunk) => { log += chunk; });
      try {
        const deadline = Date.now() + 30000;
        while (!log.includes('leaf.ready') && proc.exitCode === null && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        assert.match(log, /leaf.ready/);
        const state = readLocalInlineRuntimeState(dataDir)!;
        assert.equal(state.children?.length, 5);
        const report = await runLeafDoctor({ dataDir, env, skipLocalModels: true });
        assert.equal(report.gateway.url, `http://127.0.0.1:${state.port}`);
        assert.equal(report.gateway.running, true);
        return state.children!;
      } finally {
        if (proc.exitCode === null && !proc.signalCode) {
          const exit = once(proc, 'exit');
          proc.kill('SIGKILL');
          await exit;
        }
      }
    }

    t.after(() => {
      for (const child of readLocalInlineRuntimeState(dataDir)?.children ?? []) {
        if (verifyProcessIdentity(child, readProcessIdentity(child.pid))) process.kill(child.pid, 'SIGKILL');
      }
    });

    const first = await crash();
    const file = path.join(dataDir, 'run', 'local-inline.json');
    const stale = JSON.parse(fs.readFileSync(file, 'utf8'));
    stale.children.push({ pid: process.pid, ppid: stale.pid, startTime: 'stale' });
    fs.writeFileSync(file, JSON.stringify(stale));
    const second = await crash();
    assert.ok(first.every((child) => !isProcessAlive(child.pid)));
    const stop = runLeafBin(['stop', '--json'], { env, timeout: 20000 });
    assert.equal(stop.status, 0, stop.stderr + stop.stdout);
    assert.ok(second.every((child) => !isProcessAlive(child.pid)));
    assert.equal(readLocalInlineRuntimeState(dataDir), null);
  });

  it('probes the IPv6 wildcard port via loopback and rejects external runtime addresses', async () => {
    const dataDir = tmp.makeDir('leaf-4603-');
    const env = makeIsolatedHomeEnv(dataDir);
    fs.mkdirSync(path.join(dataDir, 'run'));
    for (const [host, expected] of [['[::]', '[::1]:54321'], ['example.invalid', '127.0.0.1:3140']]) {
      fs.writeFileSync(path.join(dataDir, 'run', 'local-inline.json'), JSON.stringify({
        pid: process.pid, dataDir, socketPath: path.join(dataDir, 'kernel.sock'),
        gatewayUrl: `http://${host}:54321`, port: 54321,
      }));
      const report = await runLeafDoctor({ dataDir, env, skipLocalModels: true, fetchFn: async () => Response.json({ ok: true }) });
      assert.equal(report.gateway.url, `http://${expected}`);
    }
  });

  it('leaf setup without --workspace inside a user Git repository binds workspaceDir and leaf up boots root actor in that repository instead of ~/.leaf/workspace', async () => {
    const dir = tmp.makeDir('leaf-git-cwd-setup-');
    const { home, repo } = setupSampleHomeAndRepo(dir);
    const cliBin = path.join(dir, 'bin');
    installAuthenticatedCli(cliBin, 'codex');
    const env = makeIsolatedEnv(home, {
      PATH: `${cliBin}:/usr/bin:/bin`,
      LEAF_SKIP_SHELL_ENV_HYDRATION: '1',
      LEAF_TEST_FAST_SQLITE: '1',
    });

    const setupProc = runLeafBin(['setup', '--runtime', 'auto', '--skip-local-models', '--json'], {
      cwd: repo,
      env,
    });
    assert.equal(setupProc.status, 0, setupProc.stderr + setupProc.stdout);
    const canonicalRepo = fs.realpathSync(repo);
    const setupOut = JSON.parse(setupProc.stdout) as LeafSetupResult;
    assert.equal(setupOut.ok, true);
    assert.equal(setupOut.workspace, canonicalRepo);

    const dataDir = path.join(home, '.leaf');
    const savedSettings = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8')) as Record<string, unknown>;
    const savedPolicy = JSON.parse(fs.readFileSync(path.join(dataDir, 'policy.json'), 'utf8')) as { workFileRoots?: string[] };
    assert.equal(savedSettings.onboardingCompleted, true);
    assert.equal(savedSettings.workspaceDir, canonicalRepo);
    assert.ok(savedPolicy.workFileRoots?.includes(canonicalRepo));

    // Re-running `leaf setup` from another repo without --workspace preserves already-configured workspaceDir
    const otherRepo = path.join(dir, 'other-repo');
    fs.mkdirSync(path.join(otherRepo, '.git'), { recursive: true });
    const rerunProc = runLeafBin(['setup', '--runtime', 'auto', '--skip-local-models', '--json'], {
      cwd: otherRepo,
      env,
    });
    assert.equal(rerunProc.status, 0, rerunProc.stderr + rerunProc.stdout);
    const afterRerunSettings = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8')) as Record<string, unknown>;
    assert.equal(afterRerunSettings.workspaceDir, canonicalRepo);

    // Subsequent `leaf up` initializes root.work_dir to canonicalRepo (not ~/.leaf/workspace)
    const inline = await startLocalInlineStack(
      loadLeafUpConfig({ mode: 'local', gatewayPort: 0, runnerCount: 0 }, env),
      { env },
    );
    try {
      const db = new DatabaseSync(inline.ready.kernel.stateDbPath, { readOnly: true });
      try {
        const rootRow = db
          .prepare(`SELECT work_dir FROM actors WHERE kind = 'root' LIMIT 1`)
          .get() as { work_dir: string | null } | undefined;
        assert.equal(rootRow?.work_dir, canonicalRepo);
      } finally {
        db.close();
      }
    } finally {
      await inline.stop('TEST_CLEANUP');
    }

    // Running `leaf setup` from Leaf's own repository root does not auto-bind Leaf's install root
    // and leaves onboardingCompleted: false so Console opens the workspace picker on first `leaf up`.
    const homeOwnRepo = path.join(dir, 'home-own-repo');
    fs.mkdirSync(homeOwnRepo, { recursive: true });
    const ownRepoEnv = makeIsolatedEnv(homeOwnRepo, {
      PATH: `${cliBin}:/usr/bin:/bin`,
      LEAF_SKIP_SHELL_ENV_HYDRATION: '1',
      LEAF_TEST_FAST_SQLITE: '1',
    });
    const ownRepoSetup = runLeafBin(['setup', '--runtime', 'auto', '--skip-local-models', '--json'], {
      cwd: REPO_ROOT,
      env: ownRepoEnv,
    });
    assert.equal(ownRepoSetup.status, 0, ownRepoSetup.stderr + ownRepoSetup.stdout);
    const ownRepoRes = JSON.parse(ownRepoSetup.stdout) as LeafSetupResult;
    assert.equal(ownRepoRes.workspace, null);
    assert.equal(ownRepoRes.doctor.runtimes.configured.onboardingCompleted, false);

    const ownRepoStack = await startLocalInlineStack(
      loadLeafUpConfig({ mode: 'local', gatewayPort: 0, runnerCount: 0 }, ownRepoEnv),
      { env: ownRepoEnv },
    );
    try {
      const bootRes = await fetch(`${ownRepoStack.ready.gateway.url}/api/bootstrap`);
      assert.equal(bootRes.status, 200);
      const bootJson = (await bootRes.json()) as { onboardingDone?: boolean };
      assert.equal(bootJson.onboardingDone, false);

      const statusRes = await fetch(`${ownRepoStack.ready.gateway.url}/api/onboarding/status`);
      assert.equal(statusRes.status, 200);
      const statusJson = (await statusRes.json()) as { onboardingCompleted?: boolean; workspaceDir?: string | null };
      assert.equal(statusJson.onboardingCompleted, false);
      assert.equal(statusJson.workspaceDir, null);
    } finally {
      await ownRepoStack.stop('TEST_CLEANUP');
    }
  });

  it('ready API setup demotes unauthenticated codex CLI hints in leaf doctor and keeps English output free of Chinese', () => {
    const dir = tmp.makeDir('leaf-doctor-api-ready-');
    const homeDir = path.join(dir, 'home');
    const cliBin = path.join(dir, 'bin');
    fs.mkdirSync(homeDir, { recursive: true });
    installSignedOutCli(cliBin, 'codex');

    const env = makeIsolatedEnv(homeDir, {
      PATH: `${cliBin}:/usr/bin:/bin`,
      OPENAI_API_KEY: 'sk-proj-' + 'day1-doctor-hygiene-0123456789',
      LEAF_SKIP_SHELL_ENV_HYDRATION: '1',
    });

    const setupProc = runLeafBin(
      ['setup', '--runtime', 'api', '--provider', 'openai', '--api-key-env', 'OPENAI_API_KEY', '--skip-local-models'],
      { cwd: homeDir, env },
    );
    assert.equal(setupProc.status, 0, setupProc.stderr + setupProc.stdout);
    assert.match(setupProc.stdout, /Runtime:\s+api\n/);
    assert.equal(setupProc.stdout.match(/Model:\s+(\S+)/)?.[1], `api:openai/${OFFICIAL_PROVIDER_DEFAULT_MODELS.openai}`);
    assert.doesNotMatch(setupProc.stdout, /Runtime:.*rootRuntime=/);

    const doctorProc = runLeafBin(['doctor', '--skip-local-models'], { cwd: homeDir, env });
    assert.equal(doctorProc.status, 0, doctorProc.stderr + doctorProc.stdout);
    assert.match(doctorProc.stdout, /Leaf Agent Doctor — READY/);
    assert.doesNotMatch(doctorProc.stdout, /Recommended actions:/);
    assert.doesNotMatch(doctorProc.stdout, /codex login/);
    assert.doesNotMatch(doctorProc.stdout, /[\u4e00-\u9fff]/);
  });

  it('does not probe default 127.0.0.1:3140 as running when data dir is uninitialized or has no live local runtime', async () => {
    const root = tmp.makeDir('leaf-doctor-foreign-gw-');
    const homeDir = path.join(root, 'home');
    const cliBin = path.join(root, 'bin');
    fs.mkdirSync(homeDir, { recursive: true });
    installAuthenticatedCli(cliBin, 'codex');

    const baseEnv: NodeJS.ProcessEnv = {
      HOME: homeDir,
      PATH: `${cliBin}:/usr/bin:/bin`,
      LEAF_SCAN_SKIP_SYSTEM_DIRS: '1',
      LEAF_SKIP_SHELL_ENV_HYDRATION: '1',
    };

    const probedUrls: string[] = [];
    const foreignListenerFetch = async (url: string | URL) => {
      const target = String(url);
      probedUrls.push(target);
      if (target === 'http://127.0.0.1:3140/healthz' || target === 'http://127.0.0.1:4321/healthz' || target === 'http://127.0.0.1:18432/healthz') {
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      throw new TypeError('offline');
    };

    // 1. Nonexistent explicit --data-dir must NOT fall back to probing 127.0.0.1:3140.
    const nonexistentExplicit = path.join(root, 'uninitialized-explicit');
    const explicitReport = await runLeafDoctor({
      dataDir: nonexistentExplicit,
      homeDir,
      env: baseEnv,
      skipLocalModels: true,
      fetchFn: foreignListenerFetch,
    });
    assert.equal(explicitReport.gateway.running, false);
    assert.match(explicitReport.gateway.detail, /^Not running/);
    assert.equal(explicitReport.checks.find((c) => c.id === 'gateway')?.status, 'info');
    assert.match(explicitReport.checks.find((c) => c.id === 'data_dir')?.detail ?? '', /not created yet/);
    assert.deepEqual(probedUrls, []);

    // 2. Nonexistent LEAF_DATA_DIR via env must also NOT fall back to probing 127.0.0.1:3140.
    const nonexistentEnv = path.join(root, 'uninitialized-env');
    const envDirReport = await runLeafDoctor({
      homeDir,
      env: { ...baseEnv, LEAF_DATA_DIR: nonexistentEnv },
      skipLocalModels: true,
      fetchFn: foreignListenerFetch,
    });
    assert.equal(envDirReport.gateway.running, false);
    assert.deepEqual(probedUrls, []);

    // 3. Existing dataDir with no active runtime (empty dir and stale dead-PID runtime file) must NOT probe :3140.
    const existingStopped = path.join(root, 'existing-stopped');
    fs.mkdirSync(path.join(existingStopped, 'run'), { recursive: true });
    const emptyExistingReport = await runLeafDoctor({
      dataDir: existingStopped,
      homeDir,
      env: baseEnv,
      skipLocalModels: true,
      fetchFn: foreignListenerFetch,
    });
    assert.equal(emptyExistingReport.gateway.running, false);
    assert.deepEqual(probedUrls, []);

    fs.writeFileSync(
      path.join(existingStopped, 'run', 'local-inline.json'),
      JSON.stringify({
        pid: 99999999,
        dataDir: existingStopped,
        socketPath: path.join(existingStopped, 'kernel.sock'),
        gatewayUrl: 'http://127.0.0.1:3140',
        port: 3140,
      }),
    );
    const staleRuntimeReport = await runLeafDoctor({
      dataDir: existingStopped,
      homeDir,
      env: baseEnv,
      skipLocalModels: true,
      fetchFn: foreignListenerFetch,
    });
    assert.equal(staleRuntimeReport.gateway.running, false);
    assert.deepEqual(probedUrls, []);

    // 4. Foreign host Leaf env inherited alongside an explicit --data-dir must NOT leak LEAF_GATEWAY_URL/PORT.
    const foreignHostDir = path.join(root, 'foreign-host');
    const pollutedReport = await runLeafDoctor({
      dataDir: existingStopped,
      homeDir,
      env: {
        ...baseEnv,
        LEAF_DATA_DIR: foreignHostDir,
        LEAF_ACTOR_ID: 'agent-host-root',
        LEAF_GATEWAY_URL: 'http://127.0.0.1:3140',
        LEAF_GATEWAY_PORT: '3140',
      },
      skipLocalModels: true,
      fetchFn: foreignListenerFetch,
    });
    assert.equal(pollutedReport.gateway.running, false);
    assert.deepEqual(probedUrls, []);

    // 5. Explicit --gateway-url and explicit LEAF_GATEWAY_URL still probe their requested endpoint.
    const explicitFlagReport = await runLeafDoctor({
      dataDir: nonexistentExplicit,
      homeDir,
      gatewayUrl: 'http://127.0.0.1:3140',
      env: baseEnv,
      skipLocalModels: true,
      fetchFn: foreignListenerFetch,
    });
    assert.equal(explicitFlagReport.gateway.url, 'http://127.0.0.1:3140');
    assert.equal(explicitFlagReport.gateway.running, true);
    assert.deepEqual(probedUrls, ['http://127.0.0.1:3140/healthz', 'http://127.0.0.1:3140/api/diagnostics/perf']);

    probedUrls.length = 0;
    const explicitEnvUrlReport = await runLeafDoctor({
      dataDir: nonexistentExplicit,
      homeDir,
      env: { ...baseEnv, LEAF_GATEWAY_URL: 'http://127.0.0.1:4321' },
      skipLocalModels: true,
      fetchFn: foreignListenerFetch,
    });
    assert.equal(explicitEnvUrlReport.gateway.url, 'http://127.0.0.1:4321');
    assert.equal(explicitEnvUrlReport.gateway.running, true);
    assert.deepEqual(probedUrls, ['http://127.0.0.1:4321/healthz', 'http://127.0.0.1:4321/api/diagnostics/perf']);

    // Invalid/SSRF LEAF_GATEWAY_URL fails closed via CLI with exit code 2.
    let badEnvErr = '';
    const badEnvCode = await runLeafDoctorCli(['--data-dir', nonexistentExplicit, '--skip-local-models'], {
      env: { ...baseEnv, LEAF_GATEWAY_URL: 'http://169.254.169.254' },
      fetchFn: foreignListenerFetch,
      stdout: () => {},
      stderr: (chunk) => { badEnvErr += chunk; },
    });
    assert.equal(badEnvCode, 2);
    assert.match(badEnvErr, /LEAF_GATEWAY_URL.*forbidden/i);

    // 6. Live local runtime record in dataDir still probes that profile's own loopback port.
    probedUrls.length = 0;
    fs.writeFileSync(
      path.join(existingStopped, 'run', 'local-inline.json'),
      JSON.stringify({
        pid: process.pid,
        dataDir: existingStopped,
        socketPath: path.join(existingStopped, 'kernel.sock'),
        gatewayUrl: 'http://127.0.0.1:18432',
        port: 18432,
      }),
    );
    const liveOwnReport = await runLeafDoctor({
      dataDir: existingStopped,
      homeDir,
      env: baseEnv,
      skipLocalModels: true,
      fetchFn: foreignListenerFetch,
    });
    assert.equal(liveOwnReport.gateway.url, 'http://127.0.0.1:18432');
    assert.equal(liveOwnReport.gateway.running, true);
    assert.deepEqual(probedUrls, ['http://127.0.0.1:18432/healthz', 'http://127.0.0.1:18432/api/diagnostics/perf']);

    // 7. leaf setup on a brand-new --data-dir does not misclassify a foreign :3140 listener as restart-required.
    probedUrls.length = 0;
    const setupTargetDir = path.join(root, 'setup-fresh-target');
    const setupRes = await runLeafSetup({
      runtime: 'codex',
      dataDir: setupTargetDir,
      homeDir,
      env: baseEnv,
      skipLocalModels: true,
      fetchFn: foreignListenerFetch,
    });
    assert.equal(setupRes.ok, true);
    assert.equal(setupRes.doctor.gateway.running, false);
    assert.equal(setupRes.liveSync, undefined);
    assert.deepEqual(probedUrls, []);
  });
});
