import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { DoctorReport } from '../../node/src/index.ts';
import { scrubLiveLeafEnv } from '../../platform/src/index.ts';
import { runLeafDoctor, type LeafDoctorReport } from '../src/doctor-setup.ts';
import { runLeafTaskCli } from '../src/leaf-run.ts';
import { runLeafNodeCli } from '../src/node-cli.ts';
import { startLeafStack } from '../src/up.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const BIN_LEAF = path.join(REPO_ROOT, 'packages', 'cli', 'bin', 'leaf.mjs');
const BIN_CTX = path.join(REPO_ROOT, 'packages', 'cli', 'bin', 'ctx.mjs');

function makeCleanEnv(homeDir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const clean = scrubLiveLeafEnv({
    PATH: process.env.PATH ?? '',
    HOME: homeDir,
    USERPROFILE: homeDir,
    XDG_DATA_HOME: path.join(homeDir, '.local', 'share'),
    XDG_CONFIG_HOME: path.join(homeDir, '.config'),
    TMPDIR: os.tmpdir(),
  });
  return { ...clean, ...extra };
}

function initGitRepo(dir: string, branchName: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: dir,
    GIT_AUTHOR_NAME: 'Leaf Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Leaf Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    GIT_TERMINAL_PROMPT: '0',
  };
  execFileSync('git', ['init', '-b', branchName], { cwd: dir, env, stdio: 'pipe' });
  fs.writeFileSync(path.join(dir, 'README.md'), `# ${path.basename(dir)}\n`, 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir, env, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'Initial commit'], { cwd: dir, env, stdio: 'pipe' });
  return fs.realpathSync(dir);
}

function spawnBinAsync(
  bin: string,
  args: readonly string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...args], {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs ?? 20_000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

function writeFakeCli(binDir: string, name: string, scriptBody: string): void {
  fs.mkdirSync(binDir, { recursive: true });
  const filePath = path.join(binDir, name);
  fs.writeFileSync(filePath, `#!/bin/sh\n${scriptBody}\n`, { mode: 0o755 });
}

describe('Direct terminal task submission & multi-repo workspace binding', () => {
  it('does not replay an earlier assistant reply while a follow-up is still running', async () => {
    let submission = 0;
    let detailReads = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const pathname = new URL(String(input)).pathname;
      if (pathname === '/api/onboarding/status') {
        return new Response(
          JSON.stringify({ ok: true, configured: true, configuredRuntimeCount: 1 }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (pathname.endsWith('/say') && init?.method === 'POST') {
        submission += 1;
        return new Response(JSON.stringify({
          ok: true,
          seq: submission === 1 ? 2 : 4,
          input: { seq: submission === 1 ? 1 : 3, targetActorId: 'root' },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (pathname.endsWith('/api/issues/follow-test')) {
        detailReads += 1;
        if (submission === 1) {
          return new Response(JSON.stringify({
            status: 'done',
            replies: [{ seq: 2, from: 'agent', text: 'BUILD PASS - old revision' }],
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        // The new answer is deliberately delayed beyond the follow timeout.
        // The issue detail still contains the previous answer in the meantime.
        return new Response(JSON.stringify({
          status: 'doing',
          replies: [{ seq: 2, from: 'agent', text: 'BUILD PASS - old revision' }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`unexpected fake Gateway request ${pathname}`);
    };

    const firstOutput: string[] = [];
    const firstExit = await runLeafTaskCli(
      ['--issue', 'follow-test', '--follow', '--timeout-ms', '100', '--gateway-url', 'http://leaf.test', '--json', 'Check build 1'],
      { fetchImpl, stdout: chunk => firstOutput.push(chunk), stderr: () => {} },
    );
    assert.equal(firstExit, 0);
    assert.match(firstOutput.join(''), /BUILD PASS - old revision/);

    const secondOutput: string[] = [];
    const secondExit = await runLeafTaskCli(
      ['--issue', 'follow-test', '--follow', '--timeout-ms', '50', '--gateway-url', 'http://leaf.test', '--json', 'Check build 2'],
      { fetchImpl, stdout: chunk => secondOutput.push(chunk), stderr: () => {} },
    );
    assert.equal(secondExit, 124);
    const secondJson = secondOutput.join('');
    assert.doesNotMatch(secondJson, /BUILD PASS - old revision/);
    assert.match(secondJson, /"event":"follow\.timeout"/);
    assert.match(secondJson, /"replies":0/);
    assert.ok(detailReads >= 2);
  });

  it('exits non-zero immediately (never 124) and cancels pending CLI input when unconfigured or actor is held', async () => {
    const interruptCalls: Array<{ pathname: string; body: Record<string, unknown> }> = [];
    let mode: 'unconfigured_reply' | 'held_actor' = 'unconfigured_reply';
    const sayBodies: Array<Record<string, unknown>> = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const pathname = new URL(String(input)).pathname;
      if (pathname === '/api/onboarding/status') {
        return new Response(
          JSON.stringify({ ok: true, configured: true, configuredRuntimeCount: 1 }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (pathname.endsWith('/say') && init?.method === 'POST') {
        sayBodies.push(JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>);
        return new Response(
          JSON.stringify({ ok: true, seq: 11, input: { seq: 10, targetActorId: 'root' } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (pathname.endsWith('/api/issues/unconf-test')) {
        if (mode === 'unconfigured_reply') {
          return new Response(
            JSON.stringify({
              status: 'doing',
              replies: [
                {
                  seq: 12,
                  from: 'root',
                  kind: 'issue_say',
                  text: '尚未完成模型或编程助手配置，本次命令未执行。请先运行 `leaf setup` 完成配置后再重新执行。',
                  payload: { reason: 'model_not_configured', tag: 'model_not_configured', terminalFailure: true },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({ status: 'doing', replies: [] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (pathname === '/api/agents') {
        return new Response(
          JSON.stringify({
            agents: [
              {
                id: 'root',
                kind: 'root',
                status: 'held',
                holdReason: 'circuit_breaker',
                runtimeState: { kind: 'held', reason: 'circuit_breaker' },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (pathname === '/api/agents/root/interrupt' && init?.method === 'POST') {
        interruptCalls.push({
          pathname,
          body: JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>,
        });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`unexpected fake Gateway request ${pathname}`);
    };

    // Case 1: unconfigured setup failure reply stops follow immediately with exit 1
    const out1: string[] = [];
    const exit1 = await runLeafTaskCli(
      ['--issue', 'unconf-test', '--follow', '--timeout-ms', '5000', '--gateway-url', 'http://leaf.test', '--json', 'hello-1'],
      { fetchImpl, stdout: (c) => out1.push(c), stderr: () => {} },
    );
    assert.equal(exit1, 1);
    assert.equal(sayBodies[0]?.source, 'cli');
    assert.match(out1.join(''), /"event":"follow\.failed"/);
    assert.match(out1.join(''), /"reason":"model_not_configured"/);
    assert.equal(interruptCalls.length, 1);
    assert.equal(interruptCalls[0]?.body.issueId, 'unconf-test');
    assert.equal(interruptCalls[0]?.body.throughInboxSeq, 10);

    // Case 2: already-held actor (circuit_breaker) with zero replies stops follow immediately and drains pending CLI inbox
    mode = 'held_actor';
    const out2: string[] = [];
    const err2: string[] = [];
    const exit2 = await runLeafTaskCli(
      ['--issue', 'unconf-test', '--follow', '--timeout-ms', '5000', '--gateway-url', 'http://leaf.test', 'hello-2'],
      { fetchImpl, stdout: (c) => out2.push(c), stderr: (c) => err2.push(c) },
    );
    assert.equal(exit2, 1);
    assert.match(err2.join(''), /circuit_breaker/);
    assert.match(err2.join(''), /leaf setup/);
    assert.equal(interruptCalls.length, 2);
    assert.equal(interruptCalls[1]?.body.throughInboxSeq, 10);
  });

  it('runs the root tools in the requested directory and restores the main chat workspace', { timeout: 45_000 }, async t => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-task-cwd-')));
    const home = path.join(dir, 'home');
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(home);
    const a = initGitRepo(path.join(dir, 'alpha'), 'main');
    const b = initGitRepo(path.join(dir, 'beta'), 'main');
    const nested = path.join(b, 'sub');
    fs.mkdirSync(nested);
    for (const root of [a, b, nested]) fs.writeFileSync(path.join(root, 'title.txt'), 'draft');
    const env = makeCleanEnv(home, {
      LEAF_SKIP_SHELL_ENV_HYDRATION: '1', LEAF_CONSOLE_DIST_DIR: 'none',
      LEAF_DATA_DIR: dataDir,
    });
    const requests: { cwd: string | undefined; tools: string[] }[] = [];
    // Exercise the real API wire and tool bridge. Always ask for the same
    // relative path regardless of which directory the prompt reports.
    const provider = createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const { messages } = JSON.parse(raw) as { messages: { role: string; content: string }[] };
      const cwd = messages
        .map(m => ({
          ...m,
          contentText: typeof m.content === 'string'
            ? m.content
            : Array.isArray(m.content)
              ? m.content.map(part => typeof part === 'object' && part && 'text' in part ? String(part.text) : '').join('\n')
              : '',
        }))
        .find(m => m.role === 'user' && m.contentText.includes('<leaf-system-context>'))
        ?.contentText.match(/^- Working directory: (.+)$/m)?.[1];
      const tools = messages.filter(m => m.role === 'tool').map(m => m.content);
      const turn = Math.floor(requests.length / 2);
      const reply = requests.length % 2 === 1;
      requests.push({ cwd, tools });
      const calls = [
        ['edit', { path: 'title.txt', oldText: 'draft', newText: 'edited-' + turn }],
        ['read', { path: path.join(a, 'README.md') }],
        ['write', { path: 'result.txt', content: 'created-' + turn }],
        ['bash', { command: turn < 2 ? `pwd && ctx issue say I${turn + 1} --to user -m Done` : 'pwd && ctx post --to user -m Done' }],
      ];
      const delta = {
        role: 'assistant',
        tool_calls: calls.map(([name, args], index) => ({
          index, id: 'call-' + requests.length + '-' + index, type: 'function',
          function: { name, arguments: JSON.stringify(args) },
        })),
      };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta: reply ? { role: 'assistant', content: 'Done' } : delta, finish_reason: reply ? 'stop' : 'tool_calls' }] }) + '\n\ndata: [DONE]\n\n');
    });
    await new Promise<void>(resolve => provider.listen(0, '127.0.0.1', resolve));
    t.after(() => {
      provider.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const addr = provider.address();
    assert.ok(addr && typeof addr === 'object');
    const setup = await spawnBinAsync(BIN_LEAF, [
      'setup', '--runtime', 'api', '--provider', 'custom', '--base-url', 'http://127.0.0.1:' + addr.port + '/v1',
      '--model', 'test-model', '--api-mode', 'chat', '--workspace', a, '--data-dir', dataDir, '--skip-local-models',
    ], { cwd: a, env });
    assert.equal(setup.status, 0, setup.stderr);
    const stack = await startLeafStack({
      mode: 'local', processModel: 'inline', gatewayHost: '127.0.0.1', gatewayPort: 0, runnerCount: 1,
    }, { ...env, LEAF_WORK_FILE_ROOTS: [a, b].join(path.delimiter), LEAF_SANDBOX_MODE: 'strict' });
    try {
      const run = (cwd: string, ...args: string[]) => spawnBinAsync(BIN_LEAF,
        ['run', 'Edit title.txt', '--json', '--data-dir', dataDir, ...args], { cwd, env });
      const waitForCalls = async (count: number) => {
        for (let i = 0; i < 200; i++) {
          if (requests.length >= count) {
            const act = (await (await fetch(stack.ready.gateway.url + '/api/agents?activeOnly=1&view=activity')).json()) as {
              agents: Array<{ id: string; status: string }>;
            };
            if (!act.agents.some(agent => agent.id === 'root' && agent.status !== 'idle')) break;
          }
          await new Promise(r => setTimeout(r, 50));
        }
        assert.equal(requests.length, count, JSON.stringify(requests));
      };
      const denied = await run(a, '--cwd', dir);
      assert.notEqual(denied.status, 0);
      assert.match(denied.stderr, /LEAF_WORK_FILE_ROOTS/);
      const task = await run(a, '--cwd', b);
      assert.equal(task.status, 0, task.stderr);
      assert.equal(JSON.parse(task.stdout).issueId, 'I1');
      await waitForCalls(2);
      assert.equal(fs.readFileSync(path.join(a, 'title.txt'), 'utf8'), 'draft');
      assert.equal(fs.readFileSync(path.join(b, 'title.txt'), 'utf8'), 'edited-0');
      assert.equal(fs.readFileSync(path.join(b, 'result.txt'), 'utf8'), 'created-0');
      assert.match(requests[1]!.tools.join(' '), /ENOENT|EACCES|Permission denied/);
      assert.ok(requests[1]!.tools.some(out => out.includes(b)), JSON.stringify(requests[1]));

      const follow = await run(nested);
      assert.equal(follow.status, 0, follow.stderr);
      await waitForCalls(4);
      assert.equal(fs.readFileSync(path.join(nested, 'title.txt'), 'utf8'), 'edited-1');
      const post = (route: string, headers: Record<string, string> = {}) => fetch(stack.ready.gateway.url + route, {
        method: 'POST', headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ text: '[workspace: ' + b + '] edit title.txt', taskCwd: b, meta: { workspace: { cwd: b } } }),
      });
      const forwarded = await post('/api/issues/I1/say', { 'x-forwarded-for': '192.0.2.1' });
      assert.equal(forwarded.status, 403);
      assert.equal((await post('/api/say')).status, 200);
      await waitForCalls(6);
      assert.deepEqual(requests.map(r => r.cwd), [b, b, nested, nested, a, a]);
      assert.equal(fs.readFileSync(path.join(a, 'title.txt'), 'utf8'), 'edited-2');
    } finally {
      await stack.stop('TEST_CLEANUP');
    }
  });

  it('submits direct `leaf "<task>"` and `leaf run "<task>"` bound to per-issue Git repos without mutating global workspaceDir and auto-routes `ctx delegate --worktree`', { timeout: 60_000 }, async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-direct-task-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const homeDir = path.join(tmpDir, 'home');
    const dataDir = path.join(tmpDir, 'data');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    const repoA = initGitRepo(path.join(tmpDir, 'repo-a'), 'main');
    const repoB = initGitRepo(path.join(tmpDir, 'repo-b'), 'feature/multi-repo');
    const repoBSubdir = path.join(repoB, 'packages', 'api');
    fs.mkdirSync(repoBSubdir, { recursive: true });

    // Configure global workspaceDir to repoA.
    fs.writeFileSync(
      path.join(dataDir, 'settings.json'),
      `${JSON.stringify({ onboardingCompleted: true, workspaceDir: repoA, rootRuntime: 'api' }, null, 2)}\n`,
      { mode: 0o600 },
    );

    const stackEnv = makeCleanEnv(homeDir, {
      LEAF_CONSOLE_DIST_DIR: 'none',
      LEAF_TEST_FAST_SQLITE: '1',
      LEAF_SKIP_CLI_AUTH_PROBE: '1',
      LEAF_MODEL_PROVIDER: 'mock',
    });

    const stack = await startLeafStack(
      {
        mode: 'local',
        processModel: 'inline',
        dataDir,
        gatewayHost: '127.0.0.1',
        gatewayPort: 0,
        runnerCount: 0,
      },
      stackEnv,
    );
    t.after(async () => {
      await stack.stop('TEST_CLEANUP');
    });

    const cliEnv = makeCleanEnv(homeDir, {
      LEAF_SKIP_SHELL_ENV_HYDRATION: '1',
    });

    // 1. Direct prompt invocation (`leaf "<task>"`) from a nested subdir inside repoB.
    const directRes = await spawnBinAsync(
      BIN_LEAF,
      ['帮我排查当前仓库的构建失败', '--data-dir', dataDir, '--json'],
      { cwd: repoBSubdir, env: cliEnv },
    );
    assert.equal(directRes.status, 0, `stderr=${directRes.stderr}\nstdout=${directRes.stdout}`);
    const directOut = JSON.parse(directRes.stdout) as {
      ok: boolean;
      created: boolean;
      issueId: string;
      inboxSeq: number;
      gatewayUrl: string;
      workspace: { workDir: string; cwd: string; relativeCwd?: string; isGitRepo: boolean; gitBranch?: string };
    };
    assert.equal(directOut.ok, true);
    assert.equal(directOut.created, true);
    assert.match(directOut.issueId, /^I\d+$/);
    assert.ok(directOut.inboxSeq > 0);
    assert.equal(directOut.workspace.workDir, repoB);
    assert.equal(directOut.workspace.cwd, fs.realpathSync(repoBSubdir));
    assert.equal(directOut.workspace.relativeCwd, 'packages/api');
    assert.equal(directOut.workspace.isGitRepo, true);
    assert.equal(directOut.workspace.gitBranch, 'feature/multi-repo');

    // Global settings.json workspaceDir must remain untouched (still repoA).
    const settingsAfter = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8')) as {
      workspaceDir?: string;
    };
    assert.equal(settingsAfter.workspaceDir, repoA);

    // 2. Parallel submission in repoA via explicit `leaf run` with --cwd, --priority, --title.
    const runRes = await spawnBinAsync(
      BIN_LEAF,
      ['run', 'fix unit test flake', '--cwd', repoA, '--priority', 'high', '--title', 'Repo A CI', '--data-dir', dataDir, '--json'],
      { cwd: repoB, env: cliEnv },
    );
    assert.equal(runRes.status, 0, `stderr=${runRes.stderr}\nstdout=${runRes.stdout}`);
    const runOut = JSON.parse(runRes.stdout) as {
      ok: boolean;
      issueId: string;
      title: string;
      priority: number;
      workspace: { workDir: string; gitBranch?: string };
    };
    assert.equal(runOut.ok, true);
    assert.notEqual(runOut.issueId, directOut.issueId);
    assert.equal(runOut.title, 'Repo A CI');
    assert.equal(runOut.priority, 1);
    assert.equal(runOut.workspace.workDir, repoA);
    assert.equal(runOut.workspace.gitBranch, 'main');

    // 3. `ctx show <issueId>` surfaces the bound workspace path in human output and meta in JSON.
    const showRes = await spawnBinAsync(
      BIN_CTX,
      ['show', directOut.issueId, '--data-dir', dataDir],
      { cwd: repoA, env: cliEnv },
    );
    assert.equal(showRes.status, 0, showRes.stderr);
    assert.ok(showRes.stdout.includes(`workspace=${repoB}`), showRes.stdout);

    // 4. `ctx delegate --issue <repoBIssue> --worktree` executed from repoA (without --work-dir)
    // automatically provisions the worktree from repoB!
    const delegateRes = await spawnBinAsync(
      BIN_CTX,
      [
        'delegate',
        'auto',
        '--issue',
        directOut.issueId,
        '--worktree',
        '--name',
        'repo-b-worker',
        '--data-dir',
        dataDir,
        '--json',
        '-m',
        'Investigate build failure in repo B',
      ],
      { cwd: repoA, env: cliEnv },
    );
    assert.equal(delegateRes.status, 0, `stderr=${delegateRes.stderr}\nstdout=${delegateRes.stdout}`);
    const delegateOut = JSON.parse(delegateRes.stdout) as { id: string; workDir: string };
    const worktreeCommonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: delegateOut.workDir,
      env: { PATH: process.env.PATH ?? '', HOME: homeDir },
      encoding: 'utf8',
    }).trim();
    const resolvedCommonDir = fs.realpathSync(path.resolve(delegateOut.workDir, worktreeCommonDir));
    assert.equal(resolvedCommonDir, fs.realpathSync(path.join(repoB, '.git')));

    // 5. `--follow` streams reply and closes cleanly when the issue finishes.
    let followStdout = '';
    const followPromise = runLeafTaskCli(
      ['--issue', directOut.issueId, '--follow', '--timeout-ms', '10000', '--data-dir', dataDir, '--json', 'ping status'],
      {
        cwd: repoB,
        env: cliEnv,
        stdout: (c) => {
          followStdout += c;
        },
        stderr: () => {},
      },
    );
    // Close the issue via Gateway API shortly after follow starts.
    await new Promise((r) => setTimeout(r, 250));
    const closeRes = await fetch(`${directOut.gatewayUrl}/api/issues/${encodeURIComponent(directOut.issueId)}/close`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ summary: 'Build fixed cleanly.' }),
    });
    assert.equal(closeRes.status, 200);
    const followExit = await followPromise;
    assert.equal(followExit, 0, followStdout);
    const events = followStdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { event?: string; status?: string });
    assert.ok(events.some((e) => e.event === 'task.submitted'));
    assert.ok(events.some((e) => e.event === 'issue.status' && e.status === 'done'));

    // 6. Fail-closed usage checks: unknown help stays exit 2; offline data-dir gives actionable `leaf up` error (exit 1).
    const unknownHelp = spawnSync(process.execPath, [BIN_LEAF, 'init', '--help'], {
      cwd: repoB,
      env: cliEnv,
      encoding: 'utf8',
    });
    assert.equal(unknownHelp.status, 2);

    const stoppedDir = path.join(tmpDir, 'stopped-data');
    fs.mkdirSync(stoppedDir, { recursive: true });
    const offlineTask = spawnSync(
      process.execPath,
      [BIN_LEAF, 'check tests', '--data-dir', stoppedDir, '--json'],
      { cwd: repoB, env: cliEnv, encoding: 'utf8' },
    );
    assert.equal(offlineTask.status, 1);
    assert.match(offlineTask.stderr, /leaf up/);
    assert.doesNotMatch(offlineTask.stderr, /Unknown command/);
  });
});

describe('Unified leaf doctor & leaf node doctor truth + CLI/env contract', () => {
  it('leaf doctor and leaf node doctor agree on CLI discovery, auth status, and canonical login hints on the same host', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-doctor-parity-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const homeDir = path.join(tmpDir, 'home');
    const binDir = path.join(tmpDir, 'bin');
    const dataDir = path.join(tmpDir, 'data');
    fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(homeDir, '.codex', 'auth.json'),
      JSON.stringify({ tokens: { access_token: 'stub-token' } }),
      { mode: 0o600 },
    );

    writeFakeCli(
      binDir,
      'codex',
      'if [ "$1" = "--version" ]; then echo "codex 0.11.0"; exit 0; fi\nif [ "$1" = "login" ] && [ "$2" = "status" ]; then echo "Logged in"; exit 0; fi\nexit 0',
    );
    writeFakeCli(
      binDir,
      'agy',
      'if [ "$1" = "--version" ]; then echo "agy 1.2.0"; exit 0; fi\necho "Not logged in" >&2; exit 1',
    );
    writeFakeCli(
      binDir,
      'devin',
      'if [ "$1" = "--version" ]; then echo "devin 1.0.0"; exit 0; fi\necho "Not logged in" >&2; exit 1',
    );
    writeFakeCli(
      binDir,
      'opencode',
      'if [ "$1" = "--version" ]; then echo "opencode 0.9.0"; exit 0; fi\necho "Not logged in" >&2; exit 1',
    );

    const env = makeCleanEnv(homeDir, {
      PATH: [binDir, '/usr/bin', '/bin'].join(path.delimiter),
      LEAF_SCAN_SKIP_SYSTEM_DIRS: '1',
      LEAF_SKIP_SHELL_ENV_HYDRATION: '1',
    });
    const offlineFetch = (async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;

    const topDoctor: LeafDoctorReport = await runLeafDoctor({
      dataDir,
      homeDir,
      env,
      skipLocalModels: true,
      fetchFn: offlineFetch,
    });

    // Retired fields must not appear in leaf doctor JSON.
    assert.equal(Object.hasOwn(topDoctor.runtimes.configured, 'projectRuntime'), false);
    for (const lm of topDoctor.runtimes.localModels) {
      assert.equal(Object.hasOwn(lm, 'tier'), false);
    }

    let nodeDoctorOut = '';
    const nodeCode = await runLeafNodeCli(['doctor', '--data-dir', dataDir, '--json'], {
      env,
      homeDir,
      fetchImpl: offlineFetch,
      stdout: (c) => {
        nodeDoctorOut += c;
      },
      stderr: () => {},
    });
    assert.ok(nodeCode === 10 || nodeCode === 12, `unexpected exit code ${nodeCode}: ${nodeDoctorOut}`);
    const nodeReport = JSON.parse(nodeDoctorOut) as DoctorReport;

    const topFoundIds = topDoctor.runtimes.clis.filter((c) => c.found).map((c) => c.id).sort();
    const nodeCliIds = nodeReport.candidates.filter((c) => c.kind === 'cli').map((c) => c.runtimeId).sort();
    assert.deepEqual(nodeCliIds, topFoundIds);
    assert.deepEqual(nodeCliIds, ['agy', 'codex', 'devin', 'opencode']);

    const codexNode = nodeReport.candidates.find((c) => c.runtimeId === 'codex');
    assert.equal(codexNode?.state, 'unverified');
    assert.equal(codexNode?.authenticated, true);

    const agyNode = nodeReport.candidates.find((c) => c.runtimeId === 'agy');
    assert.equal(agyNode?.state, 'needs_sign_in');
    assert.match(agyNode?.nextAction ?? '', /agy acp --login/);

    const devinNode = nodeReport.candidates.find((c) => c.runtimeId === 'devin');
    assert.equal(devinNode?.state, 'needs_sign_in');
    assert.match(devinNode?.nextAction ?? '', /devin auth login/);

    const opencodeNode = nodeReport.candidates.find((c) => c.runtimeId === 'opencode');
    assert.equal(opencodeNode?.state, 'needs_sign_in');
    assert.match(opencodeNode?.nextAction ?? '', /opencode auth login/);
  });

  it('fails fast with exit 1 instead of returning ok:true when Gateway reports no configured execution backend', async () => {
    const calledPaths: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const pathname = new URL(String(input)).pathname;
      calledPaths.push(pathname);
      if (pathname === '/api/onboarding/status') {
        return new Response(
          JSON.stringify({
            ok: true,
            configured: false,
            onboardingCompleted: false,
            configuredRuntimeCount: 0,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`should not submit when unconfigured: ${pathname}`);
    };

    const stdoutJson: string[] = [];
    const stderrJson: string[] = [];
    const exitJson = await runLeafTaskCli(
      ['hello from fresh up', '--gateway-url', 'http://127.0.0.1:17820', '--json'],
      { fetchImpl, stdout: (c) => stdoutJson.push(c), stderr: (c) => stderrJson.push(c) },
    );
    assert.equal(exitJson, 1);
    assert.equal(stdoutJson.join(''), '');
    assert.deepEqual(calledPaths, ['/api/onboarding/status']);
    const errPayload = JSON.parse(stderrJson.join('')) as { error?: string };
    assert.match(errPayload.error ?? '', /leaf setup/i);
    assert.match(errPayload.error ?? '', /http:\/\/127\.0\.0\.1:17820/);
  });

  it('supports `ctx --version` and `ctx -V` matching `leaf --version` without requiring a state database', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-ctx-version-'));
    try {
      const env = makeCleanEnv(tmpDir);
      const leafVer = spawnSync(process.execPath, [BIN_LEAF, '--version'], { env, encoding: 'utf8' });
      assert.equal(leafVer.status, 0, leafVer.stderr);
      const semverMatch = leafVer.stdout.trim().match(/^leaf (v\S+)$/);
      assert.ok(semverMatch, `unexpected leaf --version output: ${leafVer.stdout}`);
      const expectedVersion = semverMatch[1]!;

      for (const flag of ['--version', '-V']) {
        const ctxVer = spawnSync(process.execPath, [BIN_CTX, flag], { env, encoding: 'utf8' });
        assert.equal(ctxVer.status, 0, `ctx ${flag} stderr=${ctxVer.stderr}`);
        assert.equal(ctxVer.stdout.trim(), `ctx ${expectedVersion}`);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('provides focused `leaf up --help` / `leaf run --help`, aligns `leaf node --help` runtimes, and documents canonical LEAF_* env contract in docs/self-hosting.md', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-help-contract-'));
    try {
      const env = makeCleanEnv(tmpDir);
      const upHelp = spawnSync(process.execPath, [BIN_LEAF, 'up', '--help'], { env, encoding: 'utf8' });
      assert.equal(upHelp.status, 0, upHelp.stderr);
      assert.match(upHelp.stdout, /^leaf up — Launch the Leaf Agent/);
      assert.match(upHelp.stdout, /--process-model/);
      assert.doesNotMatch(upHelp.stdout, /leaf uninstall/);

      const runHelp = spawnSync(process.execPath, [BIN_LEAF, 'run', '--help'], { env, encoding: 'utf8' });
      assert.equal(runHelp.status, 0, runHelp.stderr);
      assert.match(runHelp.stdout, /^leaf run — Submit a task directly/);
      assert.match(runHelp.stdout, /--cwd <dir>/);
      assert.match(runHelp.stdout, /--follow/);
      assert.match(runHelp.stdout, /--until-reply/);

      const nodeHelp = spawnSync(process.execPath, [BIN_LEAF, 'node', '--help'], { env, encoding: 'utf8' });
      assert.equal(nodeHelp.status, 0, nodeHelp.stderr);
      assert.match(nodeHelp.stdout, /claude, codex, agy, opencode, devin, kimi, pi, ollama, lmstudio/);
      assert.doesNotMatch(nodeHelp.stdout, /claude, codex, gemini, agy/);

      const selfHostingDoc = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'self-hosting.md'), 'utf8');
      assert.match(selfHostingDoc, /## Configuration precedence and files/);
      assert.match(selfHostingDoc, /## Environment variables \(`LEAF_\*`\)/);
      for (const canonicalKey of [
        'LEAF_DATA_DIR',
        'LEAF_KERNEL_SOCK',
        'LEAF_GATEWAY_URL',
        'LEAF_AUTH_PASSPHRASE',
        'LEAF_SANDBOX_MODE',
        'LEAF_SKIP_SHELL_ENV_HYDRATION',
        'LEAF_CONTROL_PLANE_URL',
      ]) {
        assert.ok(selfHostingDoc.includes(canonicalKey), `docs/self-hosting.md missing ${canonicalKey}`);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports `--until-reply` exiting 0 on first non-user reply while still failing fast on terminal failure replies', async () => {
    let poll = 0;
    let mode: 'reply_ok' | 'terminal_fail' = 'reply_ok';
    const fetchImpl: typeof fetch = async (input, init) => {
      const pathname = new URL(String(input)).pathname;
      if (pathname === '/api/onboarding/status') {
        return new Response(
          JSON.stringify({ ok: true, configured: false, runtimeConfigured: true, configuredRuntimeCount: 0 }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (pathname.endsWith('/say') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({ ok: true, seq: 6, input: { seq: 5, targetActorId: 'root' } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (pathname.endsWith('/api/issues/smoke-test')) {
        poll += 1;
        if (mode === 'reply_ok') {
          const replies = poll === 1
            ? [{ seq: 6, from: 'user', kind: 'issue_say', text: 'Reply OK only' }]
            : [
                { seq: 6, from: 'user', kind: 'issue_say', text: 'Reply OK only' },
                { seq: 7, from: 'root', kind: 'issue_say', text: 'OK' },
              ];
          return new Response(
            JSON.stringify({ status: 'doing', replies }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            status: 'doing',
            replies: [
              {
                seq: 7,
                from: 'root',
                kind: 'alert',
                text: 'auth failed',
                payload: { tag: 'auth_required', terminalFailure: true },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (pathname === '/api/agents') {
        return new Response(JSON.stringify({ agents: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (pathname === '/api/agents/root/interrupt') {
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`unexpected request ${pathname}`);
    };

    const okOut: string[] = [];
    const okCode = await runLeafTaskCli(
      ['--issue', 'smoke-test', '--follow', '--until-reply', '--timeout-ms', '5000', '--gateway-url', 'http://leaf.test', '--json', 'Reply OK only'],
      { fetchImpl, stdout: (c) => okOut.push(c), stderr: () => {} },
    );
    assert.equal(okCode, 0);
    assert.equal(poll, 2, 'must ignore user echo on poll 1 and stop on first agent reply on poll 2');
    assert.match(okOut.join(''), /"event":"issue\.reply".*"text":"OK"/);
    assert.doesNotMatch(okOut.join(''), /"event":"follow\.timeout"/);

    mode = 'terminal_fail';
    const failOut: string[] = [];
    const failCode = await runLeafTaskCli(
      ['--issue', 'smoke-test', '--until-reply', '--timeout-ms', '5000', '--gateway-url', 'http://leaf.test', '--json', 'Reply OK only'],
      { fetchImpl, stdout: (c) => failOut.push(c), stderr: () => {} },
    );
    assert.equal(failCode, 1);
    assert.match(failOut.join(''), /"event":"follow\.failed"/);
  });

  it('allows `leaf run --follow --until-reply` after `leaf setup --runtime api --provider custom` without `--workspace`', { timeout: 45_000 }, async (t) => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-setup-noworkspace-run-')));
    const home = path.join(dir, 'home');
    const dataDir = path.join(dir, 'data');
    const proj = initGitRepo(path.join(dir, 'proj'), 'main');
    fs.mkdirSync(home, { recursive: true });
    const env = makeCleanEnv(home, {
      LEAF_SKIP_SHELL_ENV_HYDRATION: '1',
      LEAF_CONSOLE_DIST_DIR: 'none',
      LEAF_DATA_DIR: dataDir,
      CUSTOM_KEY: 'test-custom-env-key',
    });
    const provider = createServer(async (req, res) => {
      if (req.url?.endsWith('/models')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'my-model-id' }] }));
        return;
      }
      for await (const _chunk of req) { /* drain */ }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        'data: ' +
          JSON.stringify({
            choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
          }) +
          '\n\ndata: [DONE]\n\n',
      );
    });
    await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
    t.after(() => {
      provider.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const addr = provider.address();
    assert.ok(addr && typeof addr === 'object');

    // Exact README custom API setup run from $HOME without --workspace (no workspace auto-bound).
    const setupRes = await spawnBinAsync(
      BIN_LEAF,
      [
        'setup', '--runtime', 'api', '--provider', 'custom',
        '--base-url', `http://127.0.0.1:${addr.port}/v1`,
        '--model', 'my-model-id',
        '--api-key-env', 'CUSTOM_KEY',
        '--api-mode', 'chat',
        '--data-dir', dataDir,
        '--skip-local-models',
        '--json',
      ],
      { cwd: home, env },
    );
    assert.equal(setupRes.status, 0, `stderr=${setupRes.stderr}\nstdout=${setupRes.stdout}`);

    const stack = await startLeafStack(
      { mode: 'local', processModel: 'inline', dataDir, gatewayHost: '127.0.0.1', gatewayPort: 0, runnerCount: 1 },
      env,
    );
    try {
      const statusRes = await fetch(`${stack.ready.gateway.url}/api/onboarding/status`);
      assert.equal(statusRes.status, 200);
      const statusBody = (await statusRes.json()) as {
        configured: boolean;
        onboardingCompleted: boolean;
        configuredRuntimeCount: number;
        runtimeConfigured: boolean;
      };
      assert.equal(statusBody.configured, false);
      assert.equal(statusBody.onboardingCompleted, false);
      assert.equal(statusBody.configuredRuntimeCount, 0);
      assert.equal(statusBody.runtimeConfigured, true);

      const runRes = await spawnBinAsync(
        BIN_LEAF,
        ['run', 'Reply OK only', '--follow', '--until-reply', '--timeout-ms', '20000', '--data-dir', dataDir, '--json'],
        { cwd: proj, env },
      );
      assert.equal(runRes.status, 0, `stderr=${runRes.stderr}\nstdout=${runRes.stdout}`);
      assert.match(runRes.stdout, /"event":"issue\.reply".*"text":"OK"/);
      assert.doesNotMatch(runRes.stdout, /"event":"follow\.timeout"/);
    } finally {
      await stack.stop('TEST_CLEANUP');
    }
  });
});
