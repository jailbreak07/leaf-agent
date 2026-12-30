import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, it, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createSandboxDriver, createWorkerCapabilityProxy, runPost } from '../../execd/src/index.ts';
import { GatewayRoStore, GatewayServer } from '../../gateway/src/index.ts';
import { KernelClient } from '../../kernel/src/index.ts';
import { ctxBodyExample, resolveShellCommand } from '../../platform/src/index.ts';
import { queryIssueDetail, queryOwnerLeftRail } from '../../store/src/index.ts';
import { cmdIssue } from '../src/ctx/commands/issue.ts';
import { cmdPost } from '../src/ctx/commands/work.ts';
import type { CtxEnv } from '../src/ctx/env.ts';
import { runCtxMain } from '../src/ctx/index.ts';
import { KernelClient as CtxKernelClient } from '../src/ctx/kernel-client.ts';
import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';
import { startCtxKernel } from './helpers/kernel.ts';
import { captureStdio } from './helpers/stdio.ts';
import { createTempDirTracker } from './helpers/tmp.ts';

const CTX_ENTRY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/ctx/index.ts');

const TRICKY_MARKDOWN = [
  '## Shell-Hostile Payload (`I3529`)',
  '',
  '- Inline backticks: `echo $(whoami)` and `ctx post --to user`',
  '- Shell vars & substitutions: $HOME ${USER} $(uname -s) `id -u`',
  '- Literal host strings: example-core /var/lib/leaf/cutover/current/agy-homes/acct-alpha/agent208',
  `- Quotes: "double $HOME \\"nested\\"" and 'single \`backtick\` $VAR'`,
  '',
  '```bash',
  '#!/usr/bin/env bash',
  'msg="hello $USER $(date +%s)"',
  'echo "$msg" `pwd`',
  '```',
  '',
].join('\n');

function runShellBody(
  args: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const windows = process.platform === 'win32';
    const example = ctxBodyExample();
    const body = /^issue (create|close) /.test(args) ? example.body : example.requiredBody;
    const command = `"${process.execPath}" "${CTX_ENTRY}" ${args} --json ${body}`;
    if (windows) fs.writeFileSync(path.join(cwd, 'body.txt'), TRICKY_MARKDOWN, 'utf8');
    const shell = resolveShellCommand(windows ? command : `${command}\n${TRICKY_MARKDOWN}EOF`, {
      shell: windows ? 'cmd.exe' : '/bin/bash',
    });
    const child = spawn(shell.bin, shell.args, {
      windowsVerbatimArguments: shell.windowsVerbatimArguments,
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ exitCode: code ?? 1, stdout, stderr }));
  });
}

function makeCtxEnv(k: { dir: string; dbPath: string; tracesDir: string; sockPath: string }, actorId: string, sockPath = k.sockPath): CtxEnv {
  return { cwd: k.dir, stateDbPath: k.dbPath, tracesDir: k.tracesDir, socketPath: sockPath, actorId, rawEnv: {} };
}

describe('ctx post & ctx issue say CLI contracts (body input, waits/handoff, terminal fan-out, idempotency, zero-duplicate comments, time validation)', () => {
  const tmp = createTempDirTracker('leaf-ctx-post-say-');
  afterEach(() => tmp.cleanup());

  async function startStandardKernel(prefix: string, actors: Array<Record<string, unknown>>) {
    const dir = tmp.makeDir(prefix);
    const workDir = path.join(dir, 'repo');
    fs.mkdirSync(workDir, { recursive: true });
    const k = await startCtxKernel({
      dir,
      serverOptions: { groupCommitMs: 2 },
      actors: actors.map((a) => ({ workDir, status: 'idle', ...a })),
    });
    return { ...k, workDir };
  }

  // ── Stdin / --file body input ──

  it('preserves backticks, $VAR, $(cmd), quotes, and fenced code blocks verbatim across all ctx write commands (in-process & native shell)', async () => {
    const k = await startStandardKernel('leaf-i3529-', [
      { id: 'root', kind: 'root', name: 'Master' },
      { id: 'w1', kind: 'worker', name: 'Worker1' },
      { id: 'w2', kind: 'worker', name: 'Worker2' },
    ]);
    const env = k.envFor('root');
    try {
      // 1. Shell body input for `ctx post` + aliases
      const shellPost = await runShellBody('post --to w2', env, k.dir);
      assert.equal(shellPost.exitCode, 0, shellPost.stderr);
      const latestPostBody = () =>
        JSON.parse(
          (k.db.raw.prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'w2' ORDER BY seq DESC LIMIT 1`).get() as { payload: string }).payload,
        ).body;
      assert.equal(latestPostBody(), TRICKY_MARKDOWN);

      const postBodyFileAlias = await runCtxMain(['post', '--to', 'w2', '--body-file', '-', '--json'], { env, cwd: k.dir, stdin: TRICKY_MARKDOWN });
      assert.equal(postBodyFileAlias.exitCode, 0, postBodyFileAlias.stderr);
      assert.equal(latestPostBody(), TRICKY_MARKDOWN);

      const postShortAlias = await runCtxMain(['post', '--to', 'w2', '-f', '-', '--json'], { env, cwd: k.dir, stdin: TRICKY_MARKDOWN });
      assert.equal(postShortAlias.exitCode, 0, postShortAlias.stderr);

      // 2. Shell body input for `ctx issue create`
      const shellCreate = await runShellBody('issue create --title "Heredoc Create"', env, k.dir);
      assert.equal(shellCreate.exitCode, 0, shellCreate.stderr);
      const createdId = (JSON.parse(shellCreate.stdout) as { id: string }).id;
      const showCreated = await runCtxMain(['issue', 'show', createdId, '--json'], { env, cwd: k.dir });
      assert.equal(showCreated.exitCode, 0, showCreated.stderr);
      assert.equal((JSON.parse(showCreated.stdout) as { body: string }).body, TRICKY_MARKDOWN);

      // 3. `ctx issue set` with `--body-file -` and `-f -`
      const updatedPayload = `${TRICKY_MARKDOWN}Updated via --body-file -\n`;
      const setBodyFile = await runCtxMain(['issue', 'set', createdId, '--body-file', '-', '--replace-body', '--json'], { env, cwd: k.dir, stdin: updatedPayload });
      assert.equal(setBodyFile.exitCode, 0, setBodyFile.stderr);
      assert.equal((JSON.parse((await runCtxMain(['issue', 'show', createdId, '--json'], { env, cwd: k.dir })).stdout) as { body: string }).body, updatedPayload);

      const setShort = await runCtxMain(['issue', 'set', createdId, '-f', '-', '--replace-body', '--json'], { env, cwd: k.dir, stdin: TRICKY_MARKDOWN });
      assert.equal(setShort.exitCode, 0, setShort.stderr);
      assert.equal((JSON.parse((await runCtxMain(['issue', 'show', createdId, '--json'], { env, cwd: k.dir })).stdout) as { body: string }).body, TRICKY_MARKDOWN);

      // 4. Shell body input for `ctx issue say` + `--body-file -` alias
      const shellSay = await runShellBody(`issue say ${createdId} --to w2`, env, k.dir);
      assert.equal(shellSay.exitCode, 0, shellSay.stderr);
      assert.equal((JSON.parse(shellSay.stdout) as { text: string }).text, TRICKY_MARKDOWN);

      const sayAlias = await runCtxMain(['issue', 'say', createdId, '--to', 'w2', '--body-file', '-', '--json'], { env, cwd: k.dir, stdin: TRICKY_MARKDOWN });
      assert.equal(sayAlias.exitCode, 0, sayAlias.stderr);
      assert.equal((JSON.parse(sayAlias.stdout) as { text: string }).text, TRICKY_MARKDOWN);

      // 5. Shell body input for `ctx issue close` + `--body-file -`
      const shellClose = await runShellBody(`issue close ${createdId}`, env, k.dir);
      assert.equal(shellClose.exitCode, 0, shellClose.stderr);
      assert.equal((JSON.parse((await runCtxMain(['issue', 'show', createdId, '--json'], { env, cwd: k.dir })).stdout) as { meta: { result: string } }).meta.result, TRICKY_MARKDOWN);

      const create2 = await runCtxMain(['issue', 'create', '--title', 'Close alias check', '--json'], { env, cwd: k.dir });
      assert.equal(create2.exitCode, 0, create2.stderr);
      const id2 = (JSON.parse(create2.stdout) as { id: string }).id;
      const closeAlias = await runCtxMain(['issue', 'close', id2, '--body-file', '-', '--json'], { env, cwd: k.dir, stdin: TRICKY_MARKDOWN });
      assert.equal(closeAlias.exitCode, 0, closeAlias.stderr);
      assert.equal((JSON.parse((await runCtxMain(['issue', 'show', id2, '--json'], { env, cwd: k.dir })).stdout) as { meta: { result: string } }).meta.result, TRICKY_MARKDOWN);

      // 6. Shell body input for `ctx note` + `--body-file -`
      const shellNote = await runShellBody('note', env, k.dir);
      assert.equal(shellNote.exitCode, 0, shellNote.stderr);
      const catNote1 = await runCtxMain(['show', (JSON.parse(shellNote.stdout) as { id: string }).id, '--all', '--json'], { env, cwd: k.dir });
      assert.equal(catNote1.exitCode, 0, catNote1.stderr);
      assert.equal((JSON.parse(catNote1.stdout) as { content: string }).content, TRICKY_MARKDOWN);

      const noteAlias = await runCtxMain(['note', '--body-file', '-', '--json'], { env, cwd: k.dir, stdin: TRICKY_MARKDOWN });
      assert.equal(noteAlias.exitCode, 0, noteAlias.stderr);
      const catNote2 = await runCtxMain(['show', (JSON.parse(noteAlias.stdout) as { id: string }).id, '--all', '--json'], { env, cwd: k.dir });
      assert.equal(catNote2.exitCode, 0, catNote2.stderr);
      assert.equal((JSON.parse(catNote2.stdout) as { content: string }).content, TRICKY_MARKDOWN);

      // 7. Shell body input for `ctx compact` + `--body-file -`
      const shellCompact = await runShellBody('compact', env, k.dir);
      assert.equal(shellCompact.exitCode, 0, shellCompact.stderr);
      const catCompact1 = await runCtxMain(['show', (JSON.parse(shellCompact.stdout) as { compactNoteId: string }).compactNoteId, '--all', '--json'], { env, cwd: k.dir });
      assert.equal(catCompact1.exitCode, 0, catCompact1.stderr);
      assert.equal((JSON.parse(catCompact1.stdout) as { content: string }).content, TRICKY_MARKDOWN.trim());

      const compactAlias = await runCtxMain(['compact', '--body-file', '-', '--json'], { env, cwd: k.dir, stdin: TRICKY_MARKDOWN });
      assert.equal(compactAlias.exitCode, 0, compactAlias.stderr);
      const catCompact2 = await runCtxMain(['show', (JSON.parse(compactAlias.stdout) as { compactNoteId: string }).compactNoteId, '--all', '--json'], { env, cwd: k.dir });
      assert.equal(catCompact2.exitCode, 0, catCompact2.stderr);
      assert.equal((JSON.parse(catCompact2.stdout) as { content: string }).content, TRICKY_MARKDOWN.trim());
    } finally {
      await k.close();
    }
  });

  it('fails closed on inline+file conflicts, missing args, unreadable paths, empty stdin, and does not hang on TTY', async () => {
    const k = await startStandardKernel('leaf-i3529-err-', [
      { id: 'w1', kind: 'worker', name: 'Worker1' },
      { id: 'w2', kind: 'worker', name: 'Worker2' },
    ]);
    const env = k.envFor('w1');
    try {
      const seed = await runCtxMain(['issue', 'create', '--title', 'Seed issue', '--json'], { env, cwd: k.dir });
      assert.equal(seed.exitCode, 0, seed.stderr);
      const issueId = (JSON.parse(seed.stdout) as { id: string }).id;

      // 1. Conflict checks
      const conflictCases: Array<{ args: string[]; stdin?: string; pattern: RegExp }> = [
        { args: ['compact', '-m', 'A', '-m', 'B'], pattern: /Duplicate compact document flag -m/i },
        { args: ['compact', '--message=A', '--message', 'B'], pattern: /Duplicate compact document flag --message/i },
        { args: ['compact', '--message', '--message=B'], pattern: /Missing value for --message/i },
        { args: ['post', '--to', 'w2', '--body', 'A', '--body=B'], pattern: /Duplicate message body flag --body/i },
        { args: ['post', '--to', 'w2', '--body', 'inline', '--file', '-'], stdin: 'from stdin', pattern: /Cannot combine --file with --body/i },
        { args: ['post', '--to', 'w2', '-m', 'inline', '--body-file', '-'], stdin: 'from stdin', pattern: /Cannot combine --body-file with -m/i },
        { args: ['post', '--to', 'w2', 'positional body', '--file', '-'], stdin: 'from stdin', pattern: /Cannot combine --file with positional text/i },
        { args: ['post', '--to', 'w2', '--file', '-', '--body-file', '-'], stdin: 'from stdin', pattern: /Conflicting file flags/i },
        { args: ['issue', 'create', '--title', 'T', '--body', 'inline', '--file', '-'], stdin: 'from stdin', pattern: /Cannot combine --file with --body/i },
        { args: ['issue', 'set', issueId, '--body', 'inline', '--body-file', '-'], stdin: 'from stdin', pattern: /Cannot combine --body-file with --body/i },
        { args: ['issue', 'say', issueId, 'positional say', '--file', '-'], stdin: 'from stdin', pattern: /Cannot combine --file with positional text/i },
        { args: ['issue', 'say', issueId, '-m', 'inline say', '--body-file', '-'], stdin: 'from stdin', pattern: /Cannot combine --body-file with -m/i },
        { args: ['issue', 'close', issueId, '--result', 'done', '--file', '-'], stdin: 'from stdin', pattern: /Cannot combine --file with --result/i },
        { args: ['note', '-m', 'inline note', '--file', '-'], stdin: 'from stdin', pattern: /Cannot combine --file with -m/i },
        { args: ['note', 'positional note', '-f', '-'], stdin: 'from stdin', pattern: /Cannot combine -f with positional text/i },
        { args: ['compact', '-m', 'inline compact', '--file', '-'], stdin: 'from stdin', pattern: /Cannot combine --file with -m/i },
        { args: ['compact', 'positional compact', '--body-file', '-'], stdin: 'from stdin', pattern: /Cannot combine --body-file with positional text/i },
      ];
      for (const tc of conflictCases) {
        const res = await runCtxMain(tc.args, { env, cwd: k.dir, stdin: tc.stdin });
        assert.notEqual(res.exitCode, 0, `expected failure for ${tc.args.join(' ')}`);
        assert.match(res.stderr, tc.pattern, `stderr mismatch for ${tc.args.join(' ')}: ${res.stderr}`);
      }

      // 2. Missing path argument
      for (const args of [
        ['post', '--to', 'w2', '--file'],
        ['post', '--to', 'w2', '--file', '--json'],
        ['post', '--to', 'w2', '--file='],
        ['issue', 'create', '--title', 'T', '--body-file'],
        ['issue', 'set', issueId, '--file', '   '],
        ['issue', 'say', issueId, '--file'],
        ['issue', 'close', issueId, '--body-file='],
        ['note', '--file'],
        ['note', '-f'],
        ['compact', '--file'],
      ]) {
        const res = await runCtxMain(args, { env, cwd: k.dir, stdin: 'unused' });
        assert.notEqual(res.exitCode, 0, `expected missing-arg failure for ${args.join(' ')}`);
        assert.match(res.stderr, /Missing path for/i);
      }

      const payload = '正文 🎯\r\n' + TRICKY_MARKDOWN;
      const expectedNormalized = payload.replaceAll('\r\n', '\n');
      const bodyPath = path.join(k.dir, '带 空格.txt');
      fs.writeFileSync(bodyPath, payload, 'utf8');
      for (const file of [bodyPath, path.basename(bodyPath), '-']) {
        const note = await runCtxMain(['note', '--file', file, '--json'], { env, cwd: k.dir, stdin: file === '-' ? payload : undefined });
        assert.equal(note.exitCode, 0, note.stderr);
        const cat = await runCtxMain(['show', JSON.parse(note.stdout).id, '--all', '--json'], { env, cwd: k.dir });
        assert.equal(cat.exitCode, 0, cat.stderr);
        assert.equal(JSON.parse(cat.stdout).content, expectedNormalized);
      }

      // 3. Unreadable file path
      const missingPath = path.join(k.dir, 'does-not-exist.md');
      for (const args of [
        ['post', '--to', 'w2', '--file', missingPath],
        ['issue', 'create', '--title', 'T', '--file', missingPath],
        ['issue', 'set', issueId, '--body-file', missingPath],
        ['issue', 'say', issueId, '--file', missingPath],
        ['issue', 'close', issueId, '--file', missingPath],
        ['note', '--file', missingPath],
        ['compact', '--file', missingPath],
      ]) {
        const res = await runCtxMain(args, { env, cwd: k.dir });
        assert.notEqual(res.exitCode, 0);
        assert.match(res.stderr, /Failed to read/i);
      }

      // 4. Empty / whitespace-only stdin fails closed on all 7 commands
      for (const args of [
        ['post', '--to', 'w2', '--file', '-'],
        ['issue', 'create', '--title', 'EmptyStdin', '--file', '-'],
        ['issue', 'set', issueId, '--file', '-'],
        ['issue', 'say', issueId, '--file', '-'],
        ['issue', 'close', issueId, '--file', '-'],
        ['note', '--file', '-'],
        ['compact', '--file', '-'],
      ]) {
        const res = await runCtxMain(args, { env, cwd: k.dir, stdin: '   \n\t\n' });
        assert.notEqual(res.exitCode, 0);
      }
      assert.notEqual((await runCtxMain(['compact', '--file', '-'], { env, cwd: k.dir, stdin: '\n---\n' })).exitCode, 0);

      // 5. Does NOT hang when stdin is a TTY or open non-TTY pipe
      const origStdinDesc = Object.getOwnPropertyDescriptor(process, 'stdin');
      const hangingTty = new Readable({ read() {} }) as Readable & { isTTY: boolean };
      hangingTty.isTTY = true;
      Object.defineProperty(process, 'stdin', { value: hangingTty, configurable: true });
      try {
        const postTty = await runCtxMain(['post', '--to', 'w2'], { env, cwd: k.dir });
        assert.notEqual(postTty.exitCode, 0);
        assert.match(postTty.stderr, /empty message body/i);
        assert.notEqual((await runCtxMain(['note'], { env, cwd: k.dir })).exitCode, 0);
        assert.notEqual((await runCtxMain(['compact'], { env, cwd: k.dir })).exitCode, 0);
        assert.equal((await runCtxMain(['issue', 'create', '--title', 'NoBodyOnTTY', '--json'], { env, cwd: k.dir })).exitCode, 0);

        hangingTty.isTTY = false;
        hangingTty._read = () => hangingTty.destroy(new Error('unexpected stdin read'));
        for (const args of [
          ['issue', 'create', '--title', 'NoBodyOnPipe'],
          ['issue', 'set', issueId, '--title', 'Renamed'],
          ['issue', 'close', issueId],
        ]) {
          const result = await runCtxMain(args, { env, cwd: k.dir });
          assert.equal(result.exitCode, 0, result.stderr);
        }
      } finally {
        if (origStdinDesc) Object.defineProperty(process, 'stdin', origStdinDesc);
      }

      // 6. Help documents the host shell syntax
      for (const helpArgs of [
        ['--help'], ['post', '--help'], ['issue', '--help'], ['issue', 'create', '--help'],
        ['issue', 'set', '--help'], ['issue', 'say', '--help'], ['issue', 'close', '--help'],
        ['note', '--help'], ['compact', '--help'],
      ]) {
        const res = await runCtxMain(helpArgs, { env, cwd: k.dir });
        assert.equal(res.exitCode, 0, res.stderr);
        assert.match(res.stdout, /--file <path\|->/);
        if (process.platform === 'win32') {
          assert.doesNotMatch(res.stdout, /<</);
          assert.match(res.stdout, /--file "body.txt"/);
        } else {
          assert.match(res.stdout, /<<'EOF'/);
        }
        if (helpArgs[0] === 'post') {
          assert.match(res.stdout, /Valid --when examples:/);
          assert.match(res.stdout, /"in 30m"/);
          assert.match(res.stdout, /"every 2h"/);
        }
      }
    } finally {
      await k.close();
    }
  });

  // ── Bare --waits & --handoff parent/none ──

  it('ctx post --waits accepts bare actorId and bare issue ID identically to ctx wait', async () => {
    const k = await startStandardKernel('leaf-i3575-b2-', [
      { id: 'agent1', kind: 'root', name: 'Root' },
      { id: 'del-sim-1234', kind: 'worker', name: 'Worker', parentId: 'agent1', status: 'running' },
    ]);
    try {
      const ctxEnv = makeCtxEnv(k, 'agent1');
      const resActor = await captureStdio(() =>
        cmdPost(['--to', 'del-sim-1234', '--waits', 'del-sim-1234', '--next', 'review output', '-m', 'ping', '--json'], ctxEnv),
      );
      assert.equal(resActor.code, 0);
      assert.ok((JSON.parse(resActor.stdout) as { wait: { id: string } | null }).wait?.id);

      const resIssue = await captureStdio(() =>
        cmdPost(['--waits', 'I3575', '--next', 'follow up', '--json'], ctxEnv),
      );
      assert.equal(resIssue.code, 0);
      assert.ok((JSON.parse(resIssue.stdout) as { wait: { id: string } | null }).wait?.id);

      const waits = k.db.raw
        .prepare(`SELECT wait_kind, target_id, next_hint FROM actor_waits WHERE actor_id = 'agent1' ORDER BY created_at ASC`)
        .all() as Array<{ wait_kind: string; target_id: string | null; next_hint: string }>;
      assert.equal(waits.length, 2);
      assert.deepEqual({ ...waits[0] }, { wait_kind: 'agent', target_id: 'del-sim-1234', next_hint: 'review output' });
      assert.deepEqual({ ...waits[1] }, { wait_kind: 'issue', target_id: 'I3575', next_hint: 'follow up' });
    } finally {
      await k.close();
    }
  });

  it('worker ctx issue say --handoff parent resolves issues.assignee_id to real parent actor ID (never literal "parent")', async () => {
    const k = await startStandardKernel('leaf-i3575-b3-', [
      { id: 'agent1', kind: 'root', name: 'Root' },
      { id: 'proj-alpha', kind: 'worker', name: 'Alpha', parentId: 'agent1', projectId: 'proj-alpha' },
      { id: 'w-alpha-1', kind: 'worker', name: 'Worker1', parentId: 'proj-alpha', projectId: 'proj-alpha', status: 'running' },
    ]);
    try {
      const created = (await k.client.request({
        op: 'issue.create',
        issue: { title: 'Worker task', status: 'doing', assigneeId: 'w-alpha-1', createdBy: 'proj-alpha', projectId: 'proj-alpha' },
      })) as { id: string };

      const workerEnv = makeCtxEnv(k, 'w-alpha-1');
      await assert.rejects(
        () => cmdIssue(['say', created.id, 'Retired signal', '--to', 'parent', '--quiet'], workerEnv),
        /Unknown flag --quiet/,
      );

      const sayRes = await captureStdio(() =>
        cmdIssue(['say', created.id, 'Ready for review', '--handoff', 'parent', '--json'], workerEnv),
      );
      assert.equal(sayRes.code, 0);
      assert.deepEqual((JSON.parse(sayRes.stdout) as { targets: string[] }).targets, ['proj-alpha']);

      const row = k.db.raw.prepare(`SELECT assignee_id FROM issues WHERE id = ?`).get(created.id) as { assignee_id: string | null };
      assert.equal(row.assignee_id, 'proj-alpha');
      assert.notEqual(row.assignee_id, 'parent');

      await assert.rejects(
        () => cmdIssue(['say', created.id, 'No parent', '--handoff', 'parent'], makeCtxEnv(k, 'agent1')),
        /has no parent/,
      );
    } finally {
      await k.close();
    }
  });

  it('ctx issue say --handoff none (without --to) clears assignee_id and never posts to literal "none" (coordinator & worker behind WorkerCapabilityProxy)', async () => {
    const k = await startStandardKernel('leaf-i3575-r3-', [
      { id: 'agent1', kind: 'root', name: 'Root' },
      { id: 'proj-alpha', kind: 'worker', name: 'Alpha', parentId: 'agent1', projectId: 'proj-alpha' },
      { id: 'w-alpha-1', kind: 'worker', name: 'Worker1', parentId: 'proj-alpha', projectId: 'proj-alpha', status: 'running' },
    ]);
    const proxyDir = path.join(k.dir, 'proxy');
    fs.mkdirSync(proxyDir, { recursive: true });
    const workerProxy = createWorkerCapabilityProxy({
      upstreamSocketPath: k.sockPath,
      actorId: 'w-alpha-1',
      actorKind: 'worker',
      parentId: 'proj-alpha',
      projectId: 'proj-alpha',
      socketDir: proxyDir,
    });
    try {
      const proxySock = await workerProxy.start();

      const coordIssue = (await k.client.request({
        op: 'issue.create',
        issue: { title: 'Coord pool release', status: 'todo', assigneeId: 'proj-alpha', createdBy: 'agent1', projectId: 'proj-alpha' },
      })) as { id: string };
      const coordRes = await captureStdio(() =>
        cmdIssue(['say', coordIssue.id, 'Releasing back to pool', '--handoff', 'none', '--json'], makeCtxEnv(k, 'proj-alpha')),
      );
      assert.equal(coordRes.code, 0);
      const coordParsed = JSON.parse(coordRes.stdout) as { targets: string[] };
      assert.equal(coordParsed.targets.includes('none'), false);
      assert.deepEqual(coordParsed.targets, ['agent1']);
      assert.equal((k.db.raw.prepare(`SELECT assignee_id FROM issues WHERE id = ?`).get(coordIssue.id) as { assignee_id: string | null }).assignee_id, null);

      const workerIssue = (await k.client.request({
        op: 'issue.create',
        issue: { title: 'Worker pool release', status: 'todo', assigneeId: 'w-alpha-1', createdBy: 'proj-alpha', projectId: 'proj-alpha' },
      })) as { id: string };
      const workerRes = await captureStdio(() =>
        cmdIssue(['say', workerIssue.id, 'Releasing to pool from worker', '--handoff', 'none', '--json'], makeCtxEnv(k, 'w-alpha-1', proxySock)),
      );
      assert.equal(workerRes.code, 0);
      const workerParsed = JSON.parse(workerRes.stdout) as { targets: string[] };
      assert.equal(workerParsed.targets.includes('none'), false);
      assert.deepEqual(workerParsed.targets, ['proj-alpha']);
      assert.equal((k.db.raw.prepare(`SELECT assignee_id FROM issues WHERE id = ?`).get(workerIssue.id) as { assignee_id: string | null }).assignee_id, null);
    } finally {
      await workerProxy.close().catch(() => {});
      await k.close();
    }
  });

  // ── Terminal fan-out & runPost urgency validation ──

  it('skips terminal created_by/participants on implicit ctx issue say, falls back to root when all implicit targets are terminal, and fails loud on explicit --to / --handoff to terminal actors', async () => {
    const k = await startStandardKernel('leaf-i3584-', [
      { id: 'root', kind: 'root', name: 'Master' },
      { id: 'agent-sender', kind: 'worker', projectId: 'proj-live', name: 'Sender' },
      { id: 'proj-live', kind: 'worker', name: 'LiveProj' },
      { id: 'del-closed', kind: 'worker', name: 'ClosedCreator', status: 'closed' },
      { id: 'del-killed', kind: 'worker', name: 'KilledPart', status: 'killed' },
      { id: 'proj-exited', kind: 'worker', name: 'ExitedProj', status: 'exited' },
    ]);
    const env = k.envFor('agent-sender');
    const countInbox = (actorId: string) =>
      (k.db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = ?`).get(actorId) as { c: number }).c;

    try {
      await k.client.request({
        op: 'issue.create',
        issue: { id: 'I901', num: 901, title: 'Has dead creator and participant', projectId: 'proj-live', assigneeId: 'proj-live', createdBy: 'del-closed', participants: ['del-killed', 'proj-live'] },
      });
      const sayMixed = await runCtxMain(['issue', 'say', 'I901', 'progress update', '--json'], { env, cwd: k.workDir });
      assert.equal(sayMixed.exitCode, 0, sayMixed.stderr);
      assert.deepEqual((JSON.parse(sayMixed.stdout) as { targets: string[] }).targets, ['proj-live']);

      await k.client.request({
        op: 'issue.create',
        issue: { id: 'I902', num: 902, title: 'All implicit targets dead', projectId: 'proj-exited', assigneeId: 'del-closed', createdBy: 'del-closed', participants: ['del-killed'] },
      });
      const sayAllDead = await runCtxMain(['issue', 'say', 'I902', 'orphan comment', '--json'], { env, cwd: k.workDir });
      assert.equal(sayAllDead.exitCode, 0, sayAllDead.stderr);
      assert.deepEqual((JSON.parse(sayAllDead.stdout) as { targets: string[] }).targets, ['root']);

      // Explicit --to / --handoff to terminal actors fail loud without mutating assignee
      const sayExplicitDeadTo = await runCtxMain(['issue', 'say', 'I901', 'direct to dead', '--to', 'del-closed'], { env, cwd: k.workDir });
      assert.notEqual(sayExplicitDeadTo.exitCode, 0);
      assert.match(sayExplicitDeadTo.stderr, /terminal actor|FAILED_PRECONDITION/i);

      const sayExplicitDeadHandoff = await runCtxMain(['issue', 'say', 'I901', 'handoff to dead', '--handoff', 'del-killed'], { env, cwd: k.workDir });
      assert.notEqual(sayExplicitDeadHandoff.exitCode, 0);
      assert.match(sayExplicitDeadHandoff.stderr, /terminal actor|FAILED_PRECONDITION/i);
      assert.equal((await k.client.request<{ assigneeId: string | null }>({ op: 'issue.get', issueId: 'I901' })).assigneeId, 'proj-live');

      await k.client.request({ op: 'actor.upsert', actor: { id: 'proj-live-2', kind: 'worker', name: 'LiveProj2', status: 'idle', workDir: k.workDir } });
      const live2Before = countInbox('proj-live-2');
      const deadBefore = countInbox('del-closed');
      const sayLiveToDeadHandoff = await runCtxMain(['issue', 'say', 'I901', 'mixed live to + dead handoff', '--to', 'proj-live-2', '--handoff', 'del-closed'], { env, cwd: k.workDir });
      assert.notEqual(sayLiveToDeadHandoff.exitCode, 0);
      assert.match(sayLiveToDeadHandoff.stderr, /terminal actor|FAILED_PRECONDITION/i);
      assert.equal(countInbox('proj-live-2'), live2Before);
      assert.equal(countInbox('del-closed'), deadBefore);
      assert.equal((await k.client.request<{ assigneeId: string | null }>({ op: 'issue.get', issueId: 'I901' })).assigneeId, 'proj-live');

      const beforeParticipants = (await k.client.request<{ participants: string[] }>({ op: 'issue.get', issueId: 'I901' })).participants;
      const sayDeadToLiveHandoff = await runCtxMain(['issue', 'say', 'I901', 'dead to + live handoff', '--to', 'del-closed', '--handoff', 'proj-live-2', '--cc', 'proj-live-2'], { env, cwd: k.workDir });
      assert.notEqual(sayDeadToLiveHandoff.exitCode, 0);
      assert.match(sayDeadToLiveHandoff.stderr, /terminal actor|FAILED_PRECONDITION/i);
      const afterDeadToLive = await k.client.request<{ assigneeId: string | null; participants: string[] }>({ op: 'issue.get', issueId: 'I901' });
      assert.equal(afterDeadToLive.assigneeId, 'proj-live');
      assert.deepEqual(afterDeadToLive.participants, beforeParticipants);

      const sayDeadToNoneHandoff = await runCtxMain(['issue', 'say', 'I901', 'dead to + handoff none', '--to', 'del-closed', '--handoff', 'none'], { env, cwd: k.workDir });
      assert.notEqual(sayDeadToNoneHandoff.exitCode, 0);
      assert.equal((await k.client.request<{ assigneeId: string | null }>({ op: 'issue.get', issueId: 'I901' })).assigneeId, 'proj-live');

      const sayDeadProjNameHandoff = await runCtxMain(['issue', 'say', 'I901', 'handoff by retired project name', '--handoff', 'ExitedProj'], { env, cwd: k.workDir });
      assert.notEqual(sayDeadProjNameHandoff.exitCode, 0);
      assert.match(sayDeadProjNameHandoff.stderr, /ACTOR_NOT_FOUND/i);

      const sayDeadActorIdHandoff = await runCtxMain(['issue', 'say', 'I901', 'handoff by dead actor id', '--handoff', 'proj-exited'], { env, cwd: k.workDir });
      assert.notEqual(sayDeadActorIdHandoff.exitCode, 0);
      assert.match(sayDeadActorIdHandoff.stderr, /terminal actor|FAILED_PRECONDITION/i);
      assert.equal((await k.client.request<{ assigneeId: string | null }>({ op: 'issue.get', issueId: 'I901' })).assigneeId, 'proj-live');

      // Sole caller --needs-reply
      await k.client.request({
        op: 'issue.create',
        issue: { id: 'I903', num: 903, title: 'Sole caller hands off to user', assigneeId: 'root', createdBy: 'root', participants: ['root'] },
      });
      const userInboxBefore = countInbox('user');
      const sayHandoffUser = await runCtxMain(['issue', 'say', 'I903', 'Ready for your decision', '--needs-reply', '--json'], { env: k.envFor('root'), cwd: k.workDir });
      assert.equal(sayHandoffUser.exitCode, 0, sayHandoffUser.stderr);
      assert.deepEqual((JSON.parse(sayHandoffUser.stdout) as { targets: string[] }).targets, ['user']);
      assert.equal(countInbox('user'), userInboxBefore + 1);
      assert.equal((await k.client.request<{ assigneeId: string | null }>({ op: 'issue.get', issueId: 'I903' })).assigneeId, 'root');

      // --to parent --handoff parent & alias deduplication
      await k.client.request({
        op: 'actor.upsert',
        actor: { id: 'w-child-live', kind: 'worker', name: 'ChildLive', parentId: 'proj-live', projectId: 'proj-live', status: 'idle', workDir: k.workDir },
      });
      await k.client.request({ op: 'issue.create', callerActorId: 'root', issue: { id: 'I904', title: 'Internal', assigneeId: 'w-child-live' } });
      const childEnv = k.envFor('w-child-live');

      const projLiveBeforeParent = countInbox('proj-live');
      const sayParentBoth = await runCtxMain(['issue', 'say', 'I904', 'done', '--to', 'parent', '--handoff', 'parent', '--json'], { env: childEnv, cwd: k.workDir });
      assert.equal(sayParentBoth.exitCode, 0, sayParentBoth.stderr);
      assert.deepEqual(JSON.parse(sayParentBoth.stdout).targets, ['proj-live']);
      assert.equal(countInbox('proj-live'), projLiveBeforeParent + 1);

      await k.client.request({ op: 'issue.update', callerActorId: 'root', issue: { id: 'I904', assigneeId: 'w-child-live' } });
      const projLiveBeforeAlias1 = countInbox('proj-live');
      const sayAliasBoth = await runCtxMain(['issue', 'say', 'I904', 'alias both', '--to', 'proj-live', '--handoff', 'proj-live', '--json'], { env: childEnv, cwd: k.workDir });
      assert.equal(sayAliasBoth.exitCode, 0, sayAliasBoth.stderr);
      assert.deepEqual(JSON.parse(sayAliasBoth.stdout).targets, ['proj-live']);
      assert.equal(countInbox('proj-live'), projLiveBeforeAlias1 + 1);

      const projLiveBeforeAlias2 = countInbox('proj-live');
      const sayAliasHandoffOnly = await runCtxMain(['issue', 'say', 'I904', 'alias handoff only', '--handoff', 'proj-live', '--json'], { env: k.envFor('root'), cwd: k.workDir });
      assert.equal(sayAliasHandoffOnly.exitCode, 0, sayAliasHandoffOnly.stderr);
      const aliasHandoffTargets = (JSON.parse(sayAliasHandoffOnly.stdout) as { targets: string[] }).targets;
      assert.equal(aliasHandoffTargets.filter((t) => t === 'proj-live').length, 1);
      assert.deepEqual(aliasHandoffTargets.sort(), ['proj-live']);
      assert.equal(countInbox('proj-live'), projLiveBeforeAlias2 + 1);

      // Dead root & root alias deduplication
      await k.client.request({ op: 'actor.kill', actorId: 'root', reason: 'test_dead_root' });
      const sayDeadRoot = await runCtxMain(['issue', 'say', 'I904', 'to dead root', '--to', 'root'], { env: childEnv, cwd: k.workDir });
      assert.notEqual(sayDeadRoot.exitCode, 0);
      assert.match(sayDeadRoot.stderr, /terminal actor|FAILED_PRECONDITION/i);

      k.db.raw.prepare(`DELETE FROM actors WHERE id = 'root'`).run();
      await k.client.request({ op: 'actor.upsert', actor: { id: 'agent-root-real', kind: 'root', name: 'MasterReal', status: 'idle', workDir: k.workDir } });
      const realRootBefore = countInbox('agent-root-real');
      const sayRootAlias = await runCtxMain(['issue', 'say', 'I904', 'root alias', '--to', 'root', '--handoff', 'agent-root-real', '--json'], { env: k.envFor('proj-live'), cwd: k.workDir });
      assert.equal(sayRootAlias.exitCode, 0, sayRootAlias.stderr);
      assert.deepEqual(JSON.parse(sayRootAlias.stdout).targets, ['agent-root-real']);
      assert.equal(countInbox('agent-root-real'), realRootBefore + 1);

      // Dead parent fails loud with zero mutation
      await k.client.request({
        op: 'actor.upsert',
        actor: { id: 'w-child-dead-parent', kind: 'worker', name: 'OrphanChild', parentId: 'proj-exited', projectId: 'proj-exited', status: 'idle', workDir: k.workDir },
      });
      const sayDeadParent = await runCtxMain(['issue', 'say', 'I904', 'to dead parent', '--to', 'parent', '--handoff', 'proj-live-2'], { env: k.envFor('w-child-dead-parent'), cwd: k.workDir });
      assert.notEqual(sayDeadParent.exitCode, 0);
      assert.match(sayDeadParent.stderr, /terminal actor|FAILED_PRECONDITION/i);
      assert.equal((await k.client.request<{ assigneeId: string | null }>({ op: 'issue.get', issueId: 'I904' })).assigneeId, 'agent-root-real');

      // --to A --handoff B delivers only to A while updating assignee to B
      const liveABefore = countInbox('proj-live');
      const liveBBefore = countInbox('proj-live-2');
      const sayToAHandoffB = await runCtxMain(['issue', 'say', 'I904', 'notify A, assign B', '--to', 'proj-live', '--handoff', 'proj-live-2', '--json'], { env: k.envFor('agent-root-real'), cwd: k.workDir });
      assert.equal(sayToAHandoffB.exitCode, 0, sayToAHandoffB.stderr);
      assert.deepEqual(JSON.parse(sayToAHandoffB.stdout).targets, ['proj-live']);
      assert.equal(countInbox('proj-live'), liveABefore + 1);
      assert.equal(countInbox('proj-live-2'), liveBBefore);
      assert.equal((await k.client.request<{ assigneeId: string | null }>({ op: 'issue.get', issueId: 'I904' })).assigneeId, 'proj-live-2');
    } finally {
      await k.close();
    }
  });

  it('validates args.read urgency in exec-tools runPost (accepting canonical urgencies and rejecting retired "later" and unknown urgencies)', () => {
    const ctx = {
      actorId: 'w-1',
      parentId: 'proj-1',
      sandbox: createSandboxDriver({ mode: 'local' }),
      cwd: '/tmp',
      worktreeRoot: '/tmp',
      writeScope: ['/tmp'],
    };

    const okNext = runPost({ to: 'proj-1', body: 'hi', read: 'next' }, ctx);
    assert.equal(okNext.isError, false);
    assert.equal(okNext.outboundInbox?.[0]?.readUrgency, 'next');

    const badLater = runPost({ to: 'proj-1', body: 'hi', read: 'later' }, ctx);
    assert.equal(badLater.isError, true);
    assert.match(badLater.text, /invalid "read" urgency/i);

    const okNow = runPost({ to: 'proj-1', body: 'hi', read: 'now' }, ctx);
    assert.equal(okNow.isError, false);
    assert.equal(okNow.outboundInbox?.[0]?.readUrgency, 'now');

    const badUrgency = runPost({ to: 'proj-1', body: 'hi', read: 'super_urgent' }, ctx);
    assert.equal(badUrgency.isError, true);
    assert.match(badUrgency.text, /invalid "read" urgency/i);

    for (const badVal of [123, true, { urgency: 'now' }, ['now']]) {
      const res = runPost({ to: 'proj-1', body: 'hi', read: badVal }, ctx);
      assert.equal(res.isError, true);
      assert.match(res.text, /invalid "read" urgency/i);
    }
  });

  // ── Idempotency key replay ──

  it('deduplicates ctx post --idempotency-key replays even after inbox drain and enforces CLI flag hygiene', async () => {
    const k = await startStandardKernel('leaf-i3748-post-', [
      { id: 'agent1', kind: 'root', name: 'Master' },
      { id: 'worker-1', kind: 'worker', name: 'Worker1', parentId: 'agent1' },
    ]);
    const env = k.envFor('agent1');
    try {
      const first = await runCtxMain(['post', '--to', 'user', '--idempotency-key', 'turn1-user-reply', 'Main chat reply text', '--json'], { env, cwd: k.workDir });
      assert.equal(first.exitCode, 0, first.stderr);
      const firstJson = JSON.parse(first.stdout) as { posted: { targetActorId: string; inboxSeq: number; syncSeq: number } };
      assert.equal(firstJson.posted.targetActorId, 'user');
      assert.ok(firstJson.posted.inboxSeq > 0);

      const row1 = k.db.raw.prepare(`SELECT seq, dedup_key, payload FROM inbox WHERE seq = ?`).get(firstJson.posted.inboxSeq) as { dedup_key: string; payload: string };
      assert.equal(row1.dedup_key, 'cmid:turn1-user-reply');
      assert.equal((JSON.parse(row1.payload) as { body?: string }).body, 'Main chat reply text');

      k.db.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE seq = ?`).run(Date.now(), firstJson.posted.inboxSeq);

      const replay = await runCtxMain(['post', '--to', 'user', '--idempotency-key', 'turn1-user-reply', 'Main chat reply text', '--json'], { env, cwd: k.workDir });
      assert.equal(replay.exitCode, 0, replay.stderr);
      assert.equal((JSON.parse(replay.stdout) as { posted: { inboxSeq: number } }).posted.inboxSeq, firstJson.posted.inboxSeq);
      assert.equal((k.db.raw.prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE target_actor_id = 'user'`).get() as { cnt: number }).cnt, 1);

      const multi1 = await runCtxMain(['post', '--to', 'user,worker-1', '--idempotency-key=turn1-broadcast', '--body', 'Multi target msg', '--json'], { env, cwd: k.workDir });
      assert.equal(multi1.exitCode, 0, multi1.stderr);
      const multi1Posts = (JSON.parse(multi1.stdout) as { posts: Array<{ targetActorId: string; inboxSeq: number }> }).posts;
      assert.equal(multi1Posts.length, 2);

      const multi2 = await runCtxMain(['post', '--to', 'user,worker-1', '--idempotency-key=turn1-broadcast', '--body', 'Multi target msg', '--json'], { env, cwd: k.workDir });
      assert.equal(multi2.exitCode, 0, multi2.stderr);
      assert.deepEqual(
        (JSON.parse(multi2.stdout) as { posts: Array<{ targetActorId: string; inboxSeq: number }> }).posts.map((p) => [p.targetActorId, p.inboxSeq]),
        multi1Posts.map((p) => [p.targetActorId, p.inboxSeq]),
      );

      const conflict = await runCtxMain(['post', '--to', 'user', '--key', 'k1', '--idempotency-key', 'ik1', 'hello'], { env, cwd: k.workDir });
      assert.notEqual(conflict.exitCode, 0);
      assert.match(conflict.stderr, /Cannot combine --key and --idempotency-key/i);

      const missingVal = await runCtxMain(['post', '--to', 'user', '--idempotency-key', '--end', 'hello'], { env, cwd: k.workDir });
      assert.notEqual(missingVal.exitCode, 0);
      assert.match(missingVal.stderr, /Missing value for --idempotency-key/i);

      const waitsOnlyWithIdem = await runCtxMain(['post', '--waits', 'bg:123', '--idempotency-key', 'ik-wait'], { env, cwd: k.workDir });
      assert.notEqual(waitsOnlyWithIdem.exitCode, 0);
      assert.match(waitsOnlyWithIdem.stderr, /--idempotency-key.*require --to/i);
    } finally {
      await k.close();
    }
  });

  it('deduplicates ctx issue say --idempotency-key replays across multi-target fanout, post-drain replay, and --needs-reply', async () => {
    const k = await startStandardKernel('leaf-i3748-say-', [
      { id: 'agent1', kind: 'root', name: 'Master' },
      { id: 'worker-1', kind: 'worker', name: 'Worker1', parentId: 'agent1' },
    ]);
    const env = k.envFor('agent1');
    try {
      await k.client.request({
        op: 'issue.create',
        issue: { id: 'I3748', num: 3748, title: 'Crash replay idempotency test', createdBy: 'user', assigneeId: 'worker-1' },
      });

      const say1 = await runCtxMain(['issue', 'say', 'I3748', 'Progress verified cleanly', '--idempotency-key', 'say-replay-1', '--json'], { env, cwd: k.workDir });
      assert.equal(say1.exitCode, 0, say1.stderr);
      const say1Delivered = (JSON.parse(say1.stdout) as { delivered: Array<{ targetActorId: string; inboxSeq: number }> }).delivered;
      assert.equal(say1Delivered.length, 2);

      k.db.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE ref_id = 'I3748' AND kind = 'issue_say'`).run(Date.now());

      const say2 = await runCtxMain(['issue', 'say', 'I3748', 'Progress verified cleanly', '--idempotency-key', 'say-replay-1', '--json'], { env, cwd: k.workDir });
      assert.equal(say2.exitCode, 0, say2.stderr);
      assert.deepEqual(
        (JSON.parse(say2.stdout) as { delivered: Array<{ targetActorId: string; inboxSeq: number }> }).delivered.map((d) => [d.targetActorId, d.inboxSeq]),
        say1Delivered.map((d) => [d.targetActorId, d.inboxSeq]),
      );

      const allSayRows = k.db.raw
        .prepare(`SELECT seq, target_actor_id, dedup_key FROM inbox WHERE ref_id = 'I3748' AND kind = 'issue_say' ORDER BY seq ASC`)
        .all() as Array<{ dedup_key: string }>;
      assert.equal(allSayRows.length, 2);
      assert.ok(allSayRows.every((r) => r.dedup_key === 'cmid:say-replay-1'));
      assert.equal(queryIssueDetail(k.db.raw, 'I3748', 20)!.replies.length, 1);

      const req1 = await runCtxMain(['issue', 'say', 'I3748', 'Approve rollout?', '--needs-reply', '--idempotency-key', 'say-q-1', '--json'], { env, cwd: k.workDir });
      assert.equal(req1.exitCode, 0, req1.stderr);
      const req2 = await runCtxMain(['issue', 'say', 'I3748', 'Approve rollout?', '--needs-reply', '--idempotency-key', 'say-q-1', '--json'], { env, cwd: k.workDir });
      assert.equal(req2.exitCode, 0, req2.stderr);
      const rail = queryOwnerLeftRail(k.db.raw);
      assert.equal(rail.pending.length, 1);
      assert.equal(rail.pending[0]!.openRequests.length, 1);
      assert.equal(rail.pending[0]!.openRequests[0]!.requestRef, 'Q1');

      const missingKey = await runCtxMain(['issue', 'say', 'I3748', '--idempotency-key', '--needs-reply', 'hello'], { env, cwd: k.workDir });
      assert.notEqual(missingKey.exitCode, 0);
      assert.match(missingKey.stderr, /Missing value for --idempotency-key/i);
    } finally {
      await k.close();
    }
  });

  // ── Zero duplicate comments, Condition B auto-resolve, & no self-CC ──

  it('marks secondary fanout copies with cc: true and renders exactly 1 comment in ctx show, Gateway detail, and Gateway replies', async () => {
    const k = await startStandardKernel('leaf-i3750-cc-', [
      { id: 'agent1', kind: 'root', name: 'Master' },
      { id: 'worker-1', kind: 'worker', name: 'Worker1', parentId: 'agent1' },
      { id: 'worker-2', kind: 'worker', name: 'Worker2', parentId: 'agent1' },
    ]);
    const gateway = new GatewayServer({ host: '127.0.0.1', port: 0, stateDbPath: k.dbPath, tracesDir: k.tracesDir, socketPath: k.sockPath, env: cleanCtxTestEnv({ LEAF_DATA_DIR: k.dir }) });
    const gwAddr = await gateway.start();
    const roStore = new GatewayRoStore({ dbPath: k.dbPath, tracesDir: k.tracesDir });

    const listInboxRowsForText = (issueId: string, text: string) =>
      k.db.raw
        .prepare(`SELECT seq, target_actor_id, sender_id, payload FROM inbox WHERE ref_id = ? AND kind = 'issue_say' AND json_extract(payload, '$.text') = ? ORDER BY seq ASC`)
        .all(issueId, text) as Array<{ target_actor_id: string; payload: string }>;

    try {
      // Case 1: Root without --to on user-created, worker-1-assigned issue
      await k.client.request({ op: 'issue.create', issue: { id: 'I3761', num: 3761, title: 'Implicit fanout user + worker-1', createdBy: 'user', assigneeId: 'worker-1' } });
      assert.equal((await runCtxMain(['issue', 'say', 'I3761', 'Root implicit update', '--json'], { env: k.envFor('agent1'), cwd: k.workDir })).exitCode, 0);
      const rows1 = listInboxRowsForText('I3761', 'Root implicit update');
      assert.equal(rows1.length, 2);
      assert.notEqual(JSON.parse(rows1.find((r) => r.target_actor_id === 'user')!.payload).cc, true);
      assert.equal(JSON.parse(rows1.find((r) => r.target_actor_id === 'worker-1')!.payload).cc, true);
      assert.equal(queryIssueDetail(k.db.raw, 'I3761', 20)!.replies.length, 1);
      assert.equal(queryIssueDetail(k.db.raw, 'I3761', 20)!.replies[0]!.text, 'Root implicit update');
      assert.equal(roStore.getIssueDetail('I3761')!.replies.length, 1);

      // Case 2: Root without --to on multi-agent issue
      await k.client.request({ op: 'issue.create', issue: { id: 'I3762', num: 3762, title: 'Root implicit multi-actor', createdBy: 'agent1', assigneeId: 'worker-2', participants: ['worker-1'] } });
      assert.equal((await runCtxMain(['issue', 'say', 'I3762', 'Root multi-agent comment', '--json'], { env: k.envFor('agent1'), cwd: k.workDir })).exitCode, 0);
      const rows2 = listInboxRowsForText('I3762', 'Root multi-agent comment');
      assert.equal(rows2.length, 2);
      assert.equal(rows2.filter((r) => JSON.parse(r.payload).cc === true).length, 1);
      assert.equal(queryIssueDetail(k.db.raw, 'I3762', 20)!.replies.length, 1);

      // Case 3: Root --needs-reply on worker-1-assigned issue
      await k.client.request({ op: 'issue.create', issue: { id: 'I3763', num: 3763, title: 'Handoff to user', createdBy: 'agent1', assigneeId: 'worker-1' } });
      assert.equal((await runCtxMain(['issue', 'say', 'I3763', 'Please review and decide', '--needs-reply', '--json'], { env: k.envFor('agent1'), cwd: k.workDir })).exitCode, 0);
      const rows3 = listInboxRowsForText('I3763', 'Please review and decide');
      assert.equal(rows3.length, 2);
      assert.notEqual(JSON.parse(rows3.find((r) => r.target_actor_id === 'user')!.payload).cc, true);
      assert.equal(JSON.parse(rows3.find((r) => r.target_actor_id === 'worker-1')!.payload).cc, true);
      assert.equal(queryIssueDetail(k.db.raw, 'I3763', 20)!.replies.length, 1);
      assert.equal(roStore.getIssueDetail('I3763')!.replies.length, 1);

      // Case 4: Root --handoff worker-2 on user-created issue
      await k.client.request({ op: 'issue.create', issue: { id: 'I3764', num: 3764, title: 'Handoff to worker-2', createdBy: 'user', assigneeId: 'agent1' } });
      assert.equal((await runCtxMain(['issue', 'say', 'I3764', 'Handing off to worker-2', '--handoff', 'worker-2', '--json'], { env: k.envFor('agent1'), cwd: k.workDir })).exitCode, 0);
      const rows4 = listInboxRowsForText('I3764', 'Handing off to worker-2');
      assert.equal(rows4.length, 2);
      assert.notEqual(JSON.parse(rows4.find((r) => r.target_actor_id === 'user')!.payload).cc, true);
      assert.equal(JSON.parse(rows4.find((r) => r.target_actor_id === 'worker-2')!.payload).cc, true);
      assert.equal(queryIssueDetail(k.db.raw, 'I3764', 20)!.replies.length, 1);
      assert.equal(roStore.getIssueDetail('I3764')!.replies.length, 1);

      // Case 5: Root --to agent1 --needs-reply (routes to user primary + agent1 CC)
      await k.client.request({ op: 'issue.create', issue: { id: 'I3765', num: 3765, title: 'Explicit actor + needs-reply', createdBy: 'agent1', assigneeId: 'agent1' } });
      assert.equal((await runCtxMain(['issue', 'say', 'I3765', 'Ping agent1 and ask owner', '--to', 'agent1', '--needs-reply', '--json'], { env: k.envFor('agent1'), cwd: k.workDir })).exitCode, 0);
      const rows5 = listInboxRowsForText('I3765', 'Ping agent1 and ask owner');
      assert.equal(rows5.length, 2);
      assert.notEqual(JSON.parse(rows5.find((r) => r.target_actor_id === 'user')!.payload).cc, true);
      assert.equal(JSON.parse(rows5.find((r) => r.target_actor_id === 'agent1')!.payload).cc, true);
      assert.equal(queryIssueDetail(k.db.raw, 'I3765', 20)!.replies.length, 1);
      assert.equal(roStore.getIssueDetail('I3765')!.replies.length, 1);

      // Case 6: Single explicit targets
      await k.client.request({ op: 'issue.create', issue: { id: 'I3766', num: 3766, title: 'Single explicit targets', createdBy: 'user', assigneeId: 'agent1' } });
      assert.equal((await runCtxMain(['issue', 'say', 'I3766', 'Direct to user', '--to', 'user', '--json'], { env: k.envFor('agent1'), cwd: k.workDir })).exitCode, 0);
      assert.equal((await runCtxMain(['issue', 'say', 'I3766', 'Direct to agent1', '--to', 'agent1', '--json'], { env: k.envFor('worker-1'), cwd: k.workDir })).exitCode, 0);
      assert.equal(listInboxRowsForText('I3766', 'Direct to user').length, 1);
      assert.equal(listInboxRowsForText('I3766', 'Direct to agent1').length, 1);
      assert.equal(queryIssueDetail(k.db.raw, 'I3766', 20)!.replies.length, 2);
      assert.equal(roStore.getIssueDetail('I3766')!.replies.length, 1);

      // Case 7: Gateway POST /api/issues/:id/say cc dedup
      await k.client.request({ op: 'issue.create', issue: { id: 'I3767', num: 3767, title: 'Gateway owner say cc dedup', createdBy: 'user', assigneeId: 'worker-1' } });
      const gwSay = await fetch(`${gwAddr.url}/api/issues/I3767/say`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Owner reply via Console' }),
      });
      assert.equal(gwSay.status, 200);
      assert.equal(queryIssueDetail(k.db.raw, 'I3767', 20)!.replies.length, 1);
      assert.equal(roStore.getIssueDetail('I3767')!.replies.length, 1);
    } finally {
      roStore.close();
      await gateway.close();
      await k.close();
    }
  });

  it('Coordinator ctx issue say --handoff <non-user> and ctx issue set --assignee <non-user> auto-resolve open owner_requests as obsolete while preserving --needs-reply, --notify, and future requests', async () => {
    const k = await startStandardKernel('leaf-i3750-condb-', [
      { id: 'agent1', kind: 'root', name: 'Master' },
      { id: 'worker-1', kind: 'worker', name: 'Worker1', parentId: 'agent1' },
    ]);
    const rootEnv = k.envFor('agent1');
    try {
      await k.client.request({ op: 'issue.create', issue: { id: 'I3770', num: 3770, title: 'Condition B handoff & reassign auto-resolve', createdBy: 'agent1', assigneeId: 'worker-1' } });

      assert.equal((await runCtxMain(['issue', 'say', 'I3770', 'Q1: Should we proceed with rollout?', '--needs-reply', '--json'], { env: rootEnv, cwd: k.workDir })).exitCode, 0);

      const q2Future = await k.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: 'I3770', needsReply: true, deliverAt: Date.now() + 60_000, payload: { issueId: 'I3770', text: 'Q2: Future check' } },
      });

      let rail = queryOwnerLeftRail(k.db.raw);
      assert.equal(rail.pending.find((i) => i.id === 'I3770')?.openRequestCount, 1);
      const q1Seq = rail.pending.find((i) => i.id === 'I3770')!.openRequests[0]!.inboxSeq;

      await k.client.request({ op: 'issue.owner_state', state: { issueId: 'I3770', lastReadSeq: q1Seq } });
      assert.equal(queryOwnerLeftRail(k.db.raw).pending.find((i) => i.id === 'I3770')?.attentionKind, 'needs_reply');

      // Handoff takeover with --to user resolves Q1 as obsolete, preserves future Q2, and sets owner_signal='notify'
      assert.equal((await runCtxMain(['issue', 'say', 'I3770', 'Taking back to agent1 to execute', '--to', 'user', '--handoff', 'agent1', '--json'], { env: rootEnv, cwd: k.workDir })).exitCode, 0);
      const q1Row = k.db.raw.prepare(`SELECT resolved_at, resolved_reason FROM owner_requests WHERE inbox_seq = ?`).get(q1Seq) as { resolved_at: number | null; resolved_reason: string | null };
      assert.ok(q1Row.resolved_at && q1Row.resolved_at > 0);
      assert.equal(q1Row.resolved_reason, 'obsolete');
      assert.equal((k.db.raw.prepare(`SELECT resolved_at FROM owner_requests WHERE inbox_seq = ?`).get(q2Future.inboxSeq) as { resolved_at: number | null }).resolved_at, null);

      const sigAfterHandoff = k.db.raw.prepare(`SELECT owner_signal, assignee_id FROM issues WHERE id = 'I3770'`).get() as { owner_signal: string; assignee_id: string };
      assert.equal(sigAfterHandoff.assignee_id, 'agent1');
      assert.equal(sigAfterHandoff.owner_signal, 'notify');

      rail = queryOwnerLeftRail(k.db.raw);
      const afterHandoffItem = rail.pending.find((i) => i.id === 'I3770')!;
      assert.equal(afterHandoffItem.openRequestCount, 0);
      assert.equal(afterHandoffItem.attentionKind, 'unread');
      await k.client.request({ op: 'issue.owner_state', state: { issueId: 'I3770', lastReadSeq: afterHandoffItem.latestVisibleSeq } });
      rail = queryOwnerLeftRail(k.db.raw);
      assert.equal(rail.pending.filter((i) => i.id === 'I3770').length, 0);
      assert.equal(rail.recent.filter((i) => i.id === 'I3770').length, 1);

      // AI-to-worker handoff clears owner_signal='quiet' and drops immediately to Recent
      assert.equal((await runCtxMain(['issue', 'say', 'I3770', 'Q3: Confirm build target?', '--needs-reply', '--json'], { env: rootEnv, cwd: k.workDir })).exitCode, 0);
      const q2bSeq = queryOwnerLeftRail(k.db.raw).pending.find((i) => i.id === 'I3770')!.openRequests[0]!.inboxSeq;
      await k.client.request({ op: 'issue.owner_state', state: { issueId: 'I3770', lastReadSeq: q2bSeq } });
      assert.equal((await runCtxMain(['issue', 'say', 'I3770', 'Handing off to worker-1', '--handoff', 'worker-1', '--json'], { env: rootEnv, cwd: k.workDir })).exitCode, 0);
      const q2bAfter = k.db.raw.prepare(`SELECT resolved_at, resolved_reason FROM owner_requests WHERE inbox_seq = ?`).get(q2bSeq) as { resolved_at: number | null; resolved_reason: string | null };
      assert.ok(q2bAfter.resolved_at && q2bAfter.resolved_at > 0);
      assert.equal(q2bAfter.resolved_reason, 'obsolete');
      assert.deepEqual(
        { ...(k.db.raw.prepare(`SELECT owner_signal, assignee_id FROM issues WHERE id = 'I3770'`).get() as { owner_signal: string; assignee_id: string }) },
        { owner_signal: 'quiet', assignee_id: 'worker-1' },
      );
      rail = queryOwnerLeftRail(k.db.raw);
      assert.equal(rail.pending.filter((i) => i.id === 'I3770').length, 0);
      assert.equal(rail.recent.filter((i) => i.id === 'I3770').length, 1);

      // Non-platform worker cannot trigger Condition B; actual reassignment resolves Q4
      assert.equal((await runCtxMain(['issue', 'say', 'I3770', 'Q4: Need decision on migration window', '--needs-reply', '--json'], { env: rootEnv, cwd: k.workDir })).exitCode, 0);
      const q3Seq = queryOwnerLeftRail(k.db.raw).pending.find((i) => i.id === 'I3770')!.openRequests[0]!.inboxSeq;

      await assert.rejects(k.client.request({ op: 'issue.update', callerActorId: 'worker-1', issue: { id: 'I3770', assigneeId: 'worker-1' } }), /PERMISSION_DENIED.*Owner-exposed/);
      assert.equal((k.db.raw.prepare(`SELECT resolved_at FROM owner_requests WHERE inbox_seq = ?`).get(q3Seq) as { resolved_at: number | null }).resolved_at, null);

      await k.client.request({ op: 'issue.owner_state', state: { issueId: 'I3770', lastReadSeq: q3Seq } });
      assert.equal((await runCtxMain(['issue', 'set', 'I3770', '--assignee', 'worker-1', '--json'], { env: rootEnv, cwd: k.workDir })).exitCode, 0);
      assert.equal(queryOwnerLeftRail(k.db.raw).pending.find((i) => i.id === 'I3770')?.openRequestCount, 1);

      await k.client.request({ op: 'issue.update', callerActorId: 'agent1', issue: { id: 'I3770', assigneeId: 'agent1' } });
      const q3AfterSet = k.db.raw.prepare(`SELECT resolved_at, resolved_reason FROM owner_requests WHERE inbox_seq = ?`).get(q3Seq) as { resolved_at: number | null; resolved_reason: string | null };
      assert.ok(q3AfterSet.resolved_at && q3AfterSet.resolved_at > 0);
      assert.equal(q3AfterSet.resolved_reason, 'obsolete');
      assert.deepEqual(
        { ...(k.db.raw.prepare(`SELECT owner_signal, assignee_id FROM issues WHERE id = 'I3770'`).get() as { owner_signal: string; assignee_id: string }) },
        { owner_signal: 'quiet', assignee_id: 'agent1' },
      );

      // --handoff <non-user> --needs-reply preserves new Q5 open
      assert.equal((await runCtxMain(['issue', 'say', 'I3770', 'Q5: Confirm scope while worker-1 prepares', '--handoff', 'worker-1', '--needs-reply', '--json'], { env: rootEnv, cwd: k.workDir })).exitCode, 0);
      const pendingQ5 = queryOwnerLeftRail(k.db.raw).pending.find((i) => i.id === 'I3770')!;
      assert.equal(pendingQ5.openRequestCount, 1);
      assert.equal(pendingQ5.openRequests[0]!.requestRef, 'Q5');
      const q5Seq = pendingQ5.openRequests[0]!.inboxSeq;
      assert.equal((k.db.raw.prepare(`SELECT owner_signal FROM issues WHERE id = 'I3770'`).get() as { owner_signal: string }).owner_signal, 'needs_decision');

      // --handoff <non-user> --to user resolves Q5 & sets owner_signal='notify'
      assert.equal((await runCtxMain(['issue', 'say', 'I3770', 'FYI taking over with progress update', '--handoff', 'agent1', '--to', 'user', '--json'], { env: rootEnv, cwd: k.workDir })).exitCode, 0);
      const q5After = k.db.raw.prepare(`SELECT resolved_at, resolved_reason FROM owner_requests WHERE inbox_seq = ?`).get(q5Seq) as { resolved_at: number | null; resolved_reason: string | null };
      assert.ok(q5After.resolved_at && q5After.resolved_at > 0);
      assert.equal(q5After.resolved_reason, 'obsolete');
      assert.equal((k.db.raw.prepare(`SELECT owner_signal FROM issues WHERE id = 'I3770'`).get() as { owner_signal: string }).owner_signal, 'notify');
    } finally {
      await k.close();
    }
  });

  it('ctx issue say with --to user / --needs-reply on caller-owned issue delivers ONLY to user and NEVER self-CCs or self-wakes caller', async () => {
    const k = await startStandardKernel('leaf-i3725-', [
      { id: 'agent1', kind: 'root', name: 'Master' },
      { id: 'worker-1', kind: 'worker', name: 'Worker1', parentId: 'agent1' },
    ]);
    const countInboxForActor = (issueId: string, actorId: string) =>
      (k.db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox WHERE ref_id = ? AND kind = 'issue_say' AND target_actor_id = ?`).get(issueId, actorId) as { c: number }).c;

    try {
      await k.client.request({ op: 'issue.create', issue: { id: 'I3725', num: 3725, title: 'Self-owned root issue', createdBy: 'agent1', assigneeId: 'agent1', participants: ['agent1'] } });
      await k.client.request({ op: 'issue.create', issue: { id: 'I3726', num: 3726, title: 'Self-owned worker issue', createdBy: 'worker-1', assigneeId: 'worker-1' } });
      await k.client.request({ op: 'issue.create', issue: { id: 'I3727', num: 3727, title: 'Root + worker participant issue', createdBy: 'agent1', assigneeId: 'agent1', participants: ['worker-1'] } });

      const rNotify = await runCtxMain(['issue', 'say', 'I3725', 'Progress update via --to user', '--to', 'user', '--json'], { env: k.envFor('agent1'), cwd: k.workDir });
      assert.equal(rNotify.exitCode, 0, rNotify.stderr);
      assert.deepEqual(JSON.parse(rNotify.stdout).targets, ['user']);
      assert.equal(countInboxForActor('I3725', 'user'), 1);
      assert.equal(countInboxForActor('I3725', 'agent1'), 0);

      const rNeedsReply = await runCtxMain(['issue', 'say', 'I3725', 'Need your decision on Q1', '--needs-reply', '--json'], { env: k.envFor('agent1'), cwd: k.workDir });
      assert.equal(rNeedsReply.exitCode, 0, rNeedsReply.stderr);
      assert.deepEqual(JSON.parse(rNeedsReply.stdout).targets, ['user']);
      assert.equal(countInboxForActor('I3725', 'user'), 2);
      assert.equal(countInboxForActor('I3725', 'agent1'), 0);
      assert.equal(queryOwnerLeftRail(k.db.raw).pending.find((i) => i.id === 'I3725')?.openRequestCount, 1);

      const rWorkerNeedsReply = await runCtxMain(['issue', 'say', 'I3726', 'Worker ask', '--needs-reply', '--json'], { env: k.envFor('worker-1'), cwd: k.workDir });
      assert.notEqual(rWorkerNeedsReply.exitCode, 0);
      assert.match(rWorkerNeedsReply.stderr, /PERMISSION_DENIED/);
      assert.equal(countInboxForActor('I3726', 'user'), 0);
      assert.equal(countInboxForActor('I3726', 'worker-1'), 0);

      const rMultiNeedsReply = await runCtxMain(['issue', 'say', 'I3727', 'Shared update', '--needs-reply', '--json'], { env: k.envFor('agent1'), cwd: k.workDir });
      assert.equal(rMultiNeedsReply.exitCode, 0, rMultiNeedsReply.stderr);
      assert.deepEqual(JSON.parse(rMultiNeedsReply.stdout).targets, ['user', 'worker-1']);
      assert.equal(countInboxForActor('I3727', 'agent1'), 0);

      const rPlain = await runCtxMain(['issue', 'say', 'I3725', 'Internal checkpoint note', '--json'], { env: k.envFor('agent1'), cwd: k.workDir });
      assert.equal(rPlain.exitCode, 0, rPlain.stderr);
      assert.deepEqual(JSON.parse(rPlain.stdout).targets, ['agent1']);
      assert.equal(countInboxForActor('I3725', 'agent1'), 1);
    } finally {
      await k.close();
    }
  });

  // ── Time / wait / partial failure validation ──

  const mockPostEnv: CtxEnv = { cwd: process.cwd(), stateDbPath: '', tracesDir: '', socketPath: '', actorId: 'agent1', rawEnv: {} };
  const mockPost = (...args: string[]) => cmdPost(['--to', 'agent2,agent3', '--body', 'test', ...args], mockPostEnv);

  function recordPostRequests(t: TestContext, failAt?: number) {
    type Request = { op: string; message?: { targetActorId: string; deliverAt?: number }; wait?: { untilAt: number } };
    const requests: Request[] = [];
    t.mock.method(CtxKernelClient.prototype, 'connect', async () => {});
    t.mock.method(CtxKernelClient.prototype, 'close', async () => {});
    t.mock.method(CtxKernelClient.prototype, 'request', async (request: Request) => {
      requests.push(request);
      if (requests.length === failAt) throw new Error('connection lost');
      return { inboxSeq: 1, syncSeq: 1, id: 'wait1', status: 'pending', seq: 1 };
    });
    return requests;
  }

  it('invalid waits never post to any recipient, corrected retry sends once each', async (t) => {
    const requests = recordPostRequests(t);
    for (const spec of ['until:25:00', 'until:2027-02-29', 'issue:', 'agent:']) {
      await assert.rejects(mockPost('--waits', spec), /Invalid clock|Unsupported time|Missing/);
    }
    assert.equal(requests.length, 0);
    assert.equal(await mockPost('--waits', 'until:09:00'), 0);
    assert.deepEqual(requests.map((r) => r.op), ['inbox.post', 'inbox.post', 'wait.register']);
    assert.deepEqual(requests.slice(0, 2).map((r) => r.message?.targetActorId), ['agent2', 'agent3']);
    assert.equal(new Date(requests[2].wait!.untilAt).getHours(), 9);
  });

  it('ctx post validates timestamps and dates before dispatch', async (t) => {
    const requests = recordPostRequests(t);
    for (const when of ['123', '18000000000', '2027-02-29 09:00', '2027-04-31T09:00Z']) {
      await assert.rejects(mockPost('--when', when), /Unsupported time/);
      await assert.rejects(mockPost('--when', when + ' every 1h'), /Unsupported time/);
    }
    assert.equal(requests.length, 0);
    for (const when of ['1800000000', '1800000000000', '2028-02-29 09:00', '2027-04-30T23:00-05:00']) {
      assert.equal(await mockPost('--when', when), 0);
      const expected = when.startsWith('180') ? 1800000000000 : Date.parse(when);
      assert.deepEqual(requests.splice(0).map((r) => r.message?.deliverAt), [expected, expected]);
    }
  });

  it('partial post failures identify confirmed, failed and unattempted recipients', async (t) => {
    const requests = recordPostRequests(t, 2);
    await assert.rejects(
      cmdPost(['--to', 'a,b,c', '-m', 'batch'], mockPostEnv),
      /Already posted: a:inboxSeq=1\. Failed: b\. Not attempted: c\. connection lost/,
    );
    assert.equal(requests.length, 2);
  });

  // ── Idempotent handoff & needs-reply replay isolation ──

  it('replaying ctx issue say --idempotency-key with --handoff / --needs-reply / --cc never reverts later reassignments, obsoletes newer Q1, mints body-as-Q2, or leaks to new implicit targets', async () => {
    const k = await startStandardKernel('leaf-i4824-say-idem-', [
      { id: 'agent1', kind: 'root', name: 'Master' },
      { id: 'alpha', kind: 'worker', name: 'Alpha', parentId: 'agent1' },
      { id: 'bravo', kind: 'worker', name: 'Bravo', parentId: 'agent1' },
      { id: 'gamma', kind: 'worker', name: 'Gamma', parentId: 'agent1' },
    ]);
    const rootEnv = k.envFor('agent1');
    const rootAliasEnv = k.envFor('root');

    const proxyDir = path.join(k.dir, 'proxy');
    fs.mkdirSync(proxyDir, { recursive: true });
    const bravoProxy = createWorkerCapabilityProxy({
      upstreamSocketPath: k.sockPath,
      actorId: 'bravo',
      actorKind: 'worker',
      parentId: 'agent1',
      socketDir: proxyDir,
    });

    try {
      const bravoProxySock = await bravoProxy.start();

      // 1. Forward scenario: --to alpha --handoff alpha --idempotency-key prepare-1,
      //    then reassign to bravo + open Q1 (and even kill alpha + drain inbox), then replay prepare-1.
      await k.client.request({
        op: 'issue.create',
        issue: {
          id: 'I4824A',
          num: 48241,
          title: 'Forward handoff idempotency',
          body: 'Overview body that must never be turned into a question',
          createdBy: 'agent1',
          assigneeId: 'agent1',
        },
      });

      const prep1 = await runCtxMain(
        ['issue', 'say', 'I4824A', 'Prepare alpha worktree', '--to', 'alpha', '--handoff', 'alpha', '--idempotency-key', 'prepare-1', '--json'],
        { env: rootEnv, cwd: k.workDir },
      );
      assert.equal(prep1.exitCode, 0, prep1.stderr);
      const prep1Out = JSON.parse(prep1.stdout) as {
        targets: string[];
        delivered: Array<{ targetActorId: string; inboxSeq: number; syncSeq: number }>;
      };
      assert.deepEqual(prep1Out.targets, ['alpha']);
      const prep1Seq = prep1Out.delivered[0]!.inboxSeq;
      assert.equal(
        (k.db.raw.prepare(`SELECT assignee_id FROM issues WHERE id = 'I4824A'`).get() as { assignee_id: string }).assignee_id,
        'alpha',
      );

      // Subsequent reassignment to bravo + new Owner question Q1
      assert.equal(
        (await runCtxMain(['issue', 'set', 'I4824A', '--assignee', 'bravo', '--json'], { env: rootEnv, cwd: k.workDir })).exitCode,
        0,
      );
      const askQ1 = await runCtxMain(
        ['issue', 'say', 'I4824A', 'Q1: Approve bravo rollout?', '--needs-reply', '--json'],
        { env: rootEnv, cwd: k.workDir },
      );
      assert.equal(askQ1.exitCode, 0, askQ1.stderr);
      const q1RowsBefore = k.db.raw
        .prepare(`SELECT inbox_seq, request_num, summary, resolved_at FROM owner_requests WHERE issue_id = 'I4824A' ORDER BY request_num ASC`)
        .all() as Array<{ inbox_seq: number; request_num: number; summary: string; resolved_at: number | null }>;
      assert.equal(q1RowsBefore.length, 1);
      assert.equal(q1RowsBefore[0]!.resolved_at, null);

      // Drain original inbox row and terminate alpha to prove replay still deduplicates cleanly
      k.db.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE seq = ?`).run(Date.now(), prep1Seq);
      await k.client.request({ op: 'actor.kill', actorId: 'alpha', reason: 'alpha_finished' });

      const prepReplay = await runCtxMain(
        ['issue', 'say', 'I4824A', 'Prepare alpha worktree', '--to', 'alpha', '--handoff', 'alpha', '--idempotency-key', 'prepare-1', '--json'],
        { env: rootAliasEnv, cwd: k.workDir },
      );
      assert.equal(prepReplay.exitCode, 0, prepReplay.stderr);
      const prepReplayOut = JSON.parse(prepReplay.stdout) as typeof prep1Out;
      assert.deepEqual(prepReplayOut.targets, ['alpha']);
      assert.equal(prepReplayOut.delivered[0]!.inboxSeq, prep1Seq);

      const afterForwardReplay = k.db.raw
        .prepare(`SELECT assignee_id, owner_signal FROM issues WHERE id = 'I4824A'`)
        .get() as { assignee_id: string | null; owner_signal: string | null };
      assert.equal(afterForwardReplay.assignee_id, 'bravo', 'handoff replay must not revert assignee from bravo back to alpha');
      assert.equal(afterForwardReplay.owner_signal, 'needs_decision', 'handoff replay must preserve needs_decision signal');

      const q1RowsAfter = k.db.raw
        .prepare(`SELECT inbox_seq, request_num, summary, resolved_at, resolved_reason FROM owner_requests WHERE issue_id = 'I4824A' ORDER BY request_num ASC`)
        .all() as Array<{ inbox_seq: number; request_num: number; summary: string; resolved_at: number | null; resolved_reason: string | null }>;
      assert.equal(q1RowsAfter.length, 1);
      assert.equal(q1RowsAfter[0]!.resolved_at, null, 'handoff replay must not obsolete Q1');
      assert.equal(queryIssueDetail(k.db.raw, 'I4824A', 20)!.replies.length, 2);

      // Reusing the same idempotency key with a conflicting --handoff target must fail closed with CONFLICT
      const badHandoffReuse = await runCtxMain(
        ['issue', 'say', 'I4824A', 'Conflicting handoff', '--to', 'gamma', '--handoff', 'gamma', '--idempotency-key', 'prepare-1', '--json'],
        { env: rootEnv, cwd: k.workDir },
      );
      assert.notEqual(badHandoffReuse.exitCode, 0);
      assert.match(badHandoffReuse.stderr, /CONFLICT|already used/i);
      assert.equal(
        (k.db.raw.prepare(`SELECT assignee_id FROM issues WHERE id = 'I4824A'`).get() as { assignee_id: string }).assignee_id,
        'bravo',
      );

      // 2. Reverse scenario: --needs-reply --handoff on an Owner-created issue (without --to),
      //    then reassign to gamma (obsoleting Q1), then replay --needs-reply --handoff (and again after close).
      await k.client.request({ op: 'actor.upsert', actor: { id: 'alpha-2', kind: 'worker', name: 'Alpha2', parentId: 'agent1', status: 'idle' } });
      await k.client.request({
        op: 'issue.create',
        issue: {
          id: 'I4824B',
          num: 48242,
          title: 'Reverse needs-reply handoff idempotency',
          body: 'BODY-SENTINEL-NEVER-AS-QUESTION',
          createdBy: 'user',
          assigneeId: 'agent1',
        },
      });

      const rev1 = await runCtxMain(
        ['issue', 'say', 'I4824B', 'Q1: Confirm scope while alpha-2 prepares?', '--needs-reply', '--handoff', 'alpha-2', '--idempotency-key', 'handoff-q-1', '--json'],
        { env: rootEnv, cwd: k.workDir },
      );
      assert.equal(rev1.exitCode, 0, rev1.stderr);
      const rev1Out = JSON.parse(rev1.stdout) as {
        targets: string[];
        needsReply?: boolean;
        delivered: Array<{ targetActorId: string; inboxSeq: number }>;
      };
      assert.equal(rev1Out.needsReply, true);

      // First run on createdBy='user' must create ONLY Q1 with the comment text (never Q1=body + Q2=comment)
      const revReqs1 = k.db.raw
        .prepare(`SELECT request_num, summary, resolved_at FROM owner_requests WHERE issue_id = 'I4824B' ORDER BY request_num ASC`)
        .all() as Array<{ request_num: number; summary: string; resolved_at: number | null }>;
      assert.equal(revReqs1.length, 1);
      assert.equal(revReqs1[0]!.summary, 'Q1: Confirm scope while alpha-2 prepares?');
      assert.equal(revReqs1[0]!.resolved_at, null);

      // Reassign to gamma -> obsoletes Q1 and clears owner_signal to 'quiet'
      assert.equal(
        (await runCtxMain(['issue', 'say', 'I4824B', 'Handing off to gamma instead', '--to', 'gamma', '--handoff', 'gamma', '--json'], { env: rootEnv, cwd: k.workDir })).exitCode,
        0,
      );
      assert.deepEqual(
        { ...(k.db.raw.prepare(`SELECT assignee_id, owner_signal FROM issues WHERE id = 'I4824B'`).get() as { assignee_id: string; owner_signal: string }) },
        { assignee_id: 'gamma', owner_signal: 'quiet' },
      );

      // Replay --needs-reply --handoff with handoff-q-1
      const revReplay = await runCtxMain(
        ['issue', 'say', 'I4824B', 'Q1: Confirm scope while alpha-2 prepares?', '--needs-reply', '--handoff', 'alpha-2', '--idempotency-key', 'handoff-q-1', '--json'],
        { env: rootEnv, cwd: k.workDir },
      );
      assert.equal(revReplay.exitCode, 0, revReplay.stderr);
      const revReplayOut = JSON.parse(revReplay.stdout) as typeof rev1Out;
      assert.equal(revReplayOut.needsReply, true);
      assert.deepEqual(
        revReplayOut.delivered.map((d) => [d.targetActorId, d.inboxSeq]),
        rev1Out.delivered.map((d) => [d.targetActorId, d.inboxSeq]),
      );

      const afterRevReplay = k.db.raw
        .prepare(`SELECT assignee_id, owner_signal FROM issues WHERE id = 'I4824B'`)
        .get() as { assignee_id: string | null; owner_signal: string | null };
      assert.equal(afterRevReplay.assignee_id, 'gamma', 'reverse replay must not revert assignee to alpha-2');
      assert.equal(afterRevReplay.owner_signal, 'quiet', 'reverse replay must not revive needs_decision');

      const revReqsAfter = k.db.raw
        .prepare(`SELECT request_num, summary, resolved_at, resolved_reason FROM owner_requests WHERE issue_id = 'I4824B' ORDER BY request_num ASC`)
        .all() as Array<{ request_num: number; summary: string; resolved_at: number | null; resolved_reason: string | null }>;
      assert.equal(revReqsAfter.length, 1, 'reverse replay must NEVER mint a bogus Q2 from the issue body');
      assert.equal(revReqsAfter[0]!.resolved_reason, 'obsolete');

      // Replay after issue close still succeeds as a pure idempotent no-op
      assert.equal(
        (await runCtxMain(['issue', 'close', 'I4824B', '--summary', 'Completed cleanly', '--json'], { env: rootEnv, cwd: k.workDir })).exitCode,
        0,
      );
      const revReplayClosed = await runCtxMain(
        ['issue', 'say', 'I4824B', 'Q1: Confirm scope while alpha-2 prepares?', '--needs-reply', '--handoff', 'alpha-2', '--idempotency-key', 'handoff-q-1', '--json'],
        { env: rootEnv, cwd: k.workDir },
      );
      assert.equal(revReplayClosed.exitCode, 0, revReplayClosed.stderr);
      assert.equal(
        (k.db.raw.prepare(`SELECT status, assignee_id FROM issues WHERE id = 'I4824B'`).get() as { status: string; assignee_id: string }).assignee_id,
        'gamma',
      );

      // 3. Implicit target & --cc participant drift + Worker behind WorkerCapabilityProxy (local & proxy-only)
      await k.client.request({
        op: 'issue.create',
        issue: { id: 'I4824C', num: 48243, title: 'Implicit drift & worker proxy replay', createdBy: 'agent1', assigneeId: 'bravo' },
      });
      const bravoInboxBefore = (k.db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'bravo'`).get() as { c: number }).c;
      const gammaInboxBefore = (k.db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'gamma'`).get() as { c: number }).c;

      const imp1 = await runCtxMain(
        ['issue', 'say', 'I4824C', 'Check logs please', '--cc', 'bravo', '--idempotency-key', 'imp-cc-1', '--json'],
        { env: rootAliasEnv, cwd: k.workDir },
      );
      assert.equal(imp1.exitCode, 0, imp1.stderr);
      assert.equal((k.db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'bravo'`).get() as { c: number }).c, bravoInboxBefore + 1);

      // Reassign I4824C to gamma and remove bravo from participants, then replay imp-cc-1
      assert.equal(
        (await runCtxMain(['issue', 'set', 'I4824C', '--assignee', 'gamma', '--remove-participant', 'bravo', '--json'], { env: rootEnv, cwd: k.workDir })).exitCode,
        0,
      );
      const impReplay = await runCtxMain(
        ['issue', 'say', 'I4824C', 'Check logs please', '--cc', 'bravo', '--idempotency-key', 'imp-cc-1', '--json'],
        { env: rootAliasEnv, cwd: k.workDir },
      );
      assert.equal(impReplay.exitCode, 0, impReplay.stderr);
      assert.deepEqual(JSON.parse(impReplay.stdout).targets, ['bravo']);
      assert.equal((k.db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'gamma'`).get() as { c: number }).c, gammaInboxBefore, 'replay must not leak message to later assignee gamma');
      assert.deepEqual(
        (await k.client.request<{ participants: string[] }>({ op: 'issue.show', callerActorId: 'agent1', issueId: 'I4824C', commentsLimit: 1 })).participants,
        [],
        'replay must not re-add participant removed after initial say',
      );

      // Tacking --handoff onto an existing non-handoff idempotency key must reject with CONFLICT
      const tackHandoff = await runCtxMain(
        ['issue', 'say', 'I4824C', 'Check logs please', '--to', 'bravo', '--handoff', 'bravo', '--idempotency-key', 'imp-cc-1', '--json'],
        { env: rootEnv, cwd: k.workDir },
      );
      assert.notEqual(tackHandoff.exitCode, 0);
      assert.match(tackHandoff.stderr, /CONFLICT|already used/i);
      assert.equal(
        (k.db.raw.prepare(`SELECT assignee_id FROM issues WHERE id = 'I4824C'`).get() as { assignee_id: string }).assignee_id,
        'gamma',
      );

      // Worker behind WorkerCapabilityProxy (including unreadable local state.db proxy fallback)
      await k.client.request({
        op: 'issue.create',
        issue: { id: 'I4824W', num: 48244, title: 'Worker proxy handoff replay', createdBy: 'bravo', assigneeId: 'bravo' },
      });
      const remoteBravoEnv: NodeJS.ProcessEnv = {
        ...k.envFor('bravo'),
        LEAF_CTX_PROXY_SOCK: bravoProxySock,
        LEAF_STATE_DB: path.join(k.dir, 'nonexistent-remote-dir', 'state.db'),
      };
      delete remoteBravoEnv.LEAF_KERNEL_SOCK;
      delete remoteBravoEnv.LEAF_KERNEL_SOCKET;
      delete remoteBravoEnv.LEAF_DATA_DIR;

      const wSay1 = await runCtxMain(
        ['issue', 'say', 'I4824W', 'Ready for parent review', '--to', 'parent', '--handoff', 'parent', '--idempotency-key', 'w-handoff-1', '--json'],
        { env: remoteBravoEnv, cwd: k.workDir },
      );
      assert.equal(wSay1.exitCode, 0, wSay1.stderr);
      const wSay1Seq = (JSON.parse(wSay1.stdout) as { delivered: Array<{ inboxSeq: number }> }).delivered[0]!.inboxSeq;
      assert.equal(
        (k.db.raw.prepare(`SELECT assignee_id FROM issues WHERE id = 'I4824W'`).get() as { assignee_id: string }).assignee_id,
        'agent1',
      );

      // Parent reassigns I4824W to gamma and exposes it via --needs-reply
      assert.equal(
        (await runCtxMain(['issue', 'say', 'I4824W', 'Ask Owner while gamma checks', '--handoff', 'gamma', '--needs-reply', '--json'], { env: rootEnv, cwd: k.workDir })).exitCode,
        0,
      );

      // Worker replays w-handoff-1 over proxy-only connection -> succeeds cleanly without reverting assignee or failing PERMISSION_DENIED
      const wSayReplay = await runCtxMain(
        ['issue', 'say', 'I4824W', 'Ready for parent review', '--to', 'parent', '--handoff', 'parent', '--idempotency-key', 'w-handoff-1', '--json'],
        { env: remoteBravoEnv, cwd: k.workDir },
      );
      assert.equal(wSayReplay.exitCode, 0, wSayReplay.stderr);
      assert.equal((JSON.parse(wSayReplay.stdout) as { delivered: Array<{ inboxSeq: number }> }).delivered[0]!.inboxSeq, wSay1Seq);
      assert.equal(
        (k.db.raw.prepare(`SELECT assignee_id FROM issues WHERE id = 'I4824W'`).get() as { assignee_id: string }).assignee_id,
        'gamma',
      );

      // Unauthorized worker handoff that failed PERMISSION_DENIED on Run 1 must STILL fail PERMISSION_DENIED on Run 2
      const sneaky1 = await runCtxMain(
        ['issue', 'say', 'I4824A', 'Unauthorized handoff attempt', '--to', 'parent', '--handoff', 'parent', '--idempotency-key', 'sneaky-1', '--json'],
        { env: remoteBravoEnv, cwd: k.workDir },
      );
      assert.notEqual(sneaky1.exitCode, 0);
      assert.match(sneaky1.stderr, /PERMISSION_DENIED/);
      const sneaky2 = await runCtxMain(
        ['issue', 'say', 'I4824A', 'Unauthorized handoff attempt', '--to', 'parent', '--handoff', 'parent', '--idempotency-key', 'sneaky-1', '--json'],
        { env: remoteBravoEnv, cwd: k.workDir },
      );
      assert.notEqual(sneaky2.exitCode, 0);
      assert.match(sneaky2.stderr, /PERMISSION_DENIED/);
      assert.equal(
        (k.db.raw.prepare(`SELECT assignee_id FROM issues WHERE id = 'I4824A'`).get() as { assignee_id: string }).assignee_id,
        'bravo',
      );

      assert.equal(k.db.raw.prepare("SELECT seq FROM inbox WHERE dedup_key = 'cmid:sneaky-1'").get(), undefined);

      // Reusing a committed worker idempotency key over WorkerCapabilityProxy with tampered issue fields rejects with CONFLICT
      const proxyClient = new KernelClient(bravoProxySock, { env: cleanCtxTestEnv() });
      await proxyClient.connect();
      try {
        await assert.rejects(
          () =>
            proxyClient.request({
              op: 'issue.update',
              issue: {
                id: 'I4824W',
                title: 'Tampered over proxy',
                assigneeId: 'parent',
                idempotencyKey: 'issue_say:I4824W:w-handoff-1',
              },
            }),
          (err: { code?: string }) => err.code === 'CONFLICT',
        );
      } finally {
        await proxyClient.close();
      }
      assert.equal(
        (k.db.raw.prepare(`SELECT title FROM issues WHERE id = 'I4824W'`).get() as { title: string }).title,
        'Worker proxy handoff replay',
      );
    } finally {
      await bravoProxy.close().catch(() => {});
      await k.close();
    }
  });

  it('denied or failed handoff rolls back every copy, request, signal and assignment', async () => {
    const k = await startStandardKernel('leaf-atomic-', [
      { id: 'agent1', kind: 'root', name: 'Master' },
      { id: 'alpha', kind: 'worker', parentId: 'agent1', name: 'Alpha' },
    ]);
    try {
      await k.client.request({ op: 'issue.create', issue: {
        id: 'I99', num: 99, title: 'Protected', assigneeId: 'agent1', exposeToOwner: true,
      } });
      const rejected = await runCtxMain(['issue', 'say', 'I99', '--to', 'parent', '--handoff', 'alpha', '-m', 'Take over'],
        { env: k.envFor('alpha'), cwd: k.workDir });
      assert.match(rejected.stderr, /PERMISSION_DENIED.*Owner-exposed/);
      assert.equal(rejected.exitCode, 1);
      assert.equal(k.db.raw.prepare("SELECT seq FROM inbox WHERE ref_id='I99'").get(), undefined);

      k.db.raw.exec(`CREATE TRIGGER fail_assignment BEFORE UPDATE OF assignee_id ON issues
        WHEN NEW.id='I99' AND NEW.assignee_id='alpha' BEGIN SELECT RAISE(ABORT, 'assignment fault'); END`);
      const before = k.db.getLatestSyncSeq();
      const args = ['issue', 'say', 'I99', '--handoff', 'alpha', '--needs-reply', '--idempotency-key', 'atomic', '-m', 'Review'];
      const opts = { env: k.envFor('agent1'), cwd: k.workDir };
      const failed = await runCtxMain(args, opts);
      assert.match(failed.stderr, /assignment fault/);
      assert.equal(k.db.getLatestSyncSeq(), before);
      assert.equal(k.db.raw.prepare("SELECT seq FROM inbox WHERE ref_id='I99'").get(), undefined);
      assert.equal(k.db.raw.prepare("SELECT 1 FROM owner_requests WHERE issue_id='I99'").get(), undefined);
      assert.equal(k.db.raw.prepare("SELECT 1 FROM issues WHERE id='I99' AND assignee_id='agent1'").get() != null, true);
      k.db.raw.exec('DROP TRIGGER fail_assignment');
      const retry = await runCtxMain(args, opts);
      assert.equal(retry.exitCode, 0, retry.stderr);
      assert.equal(k.db.raw.prepare("SELECT seq FROM inbox WHERE ref_id='I99'").all().length, 2);
      assert.equal(k.db.raw.prepare("SELECT 1 FROM owner_requests WHERE issue_id='I99'").all().length, 1);
    } finally {
      await k.close();
    }
  });

  it('interleaved participant additions and metadata edits survive CLI set, say and close', async t => {
    const k = await startStandardKernel('leaf-delta-', [{ id: 'agent1', kind: 'root', name: 'Master' }]);
    try {
      const opts = { env: k.envFor('agent1'), cwd: k.workDir };
      await k.client.request({ op: 'issue.create', issue: { id: 'I99', num: 99, title: 'Concurrent', participants: ['old'] } });
      const request = CtxKernelClient.prototype.request;
      let i = 0;
      t.mock.method(CtxKernelClient.prototype, 'request', async function (this: CtxKernelClient, payload: Parameters<typeof request>[0]) {
        if (payload.op === 'issue.update' || payload.op === 'inbox.post') {
          i++;
          await k.client.request({ op: 'issue.update', issue: {
            id: 'I99', addParticipants: ['other-' + i], metaPatch: { ['other' + i]: i },
          } });
        }
        return request.call(this, payload);
      });
      for (const args of [
        ['set', 'I99', '--add-participant', 'one', '--remove-participant', 'old'],
        ['say', 'I99', '--to', 'agent1', '--cc', 'two', 'hi'],
        ['close', 'I99', '--summary', 'done'],
      ]) {
        const r = await runCtxMain(['issue', ...args], opts);
        assert.equal(r.exitCode, 0, r.stderr);
      }
      assert.equal(i, 3);
      const row = k.db.raw.prepare("SELECT participants,meta FROM issues WHERE id='I99'").get() as { participants: string; meta: string };
      assert.deepEqual(JSON.parse(row.participants), ['other-1', 'one', 'other-2', 'two', 'other-3']);
      assert.equal(JSON.parse(row.meta).other3, 3);
      assert.equal(JSON.parse(row.meta).closeReason, 'completed');
    } finally {
      await k.close();
    }
  });

  it('repairs a legacy split handoff after an upgrade, then deduplicates replay', async () => {
    const k = await startStandardKernel('leaf-i4824-crash-', [
      { id: 'agent1', kind: 'root', name: 'Master' },
      { id: 'alpha', kind: 'worker', name: 'Alpha', parentId: 'agent1' },
      { id: 'bravo', kind: 'worker', name: 'Bravo', parentId: 'agent1' },
    ]);
    const rootEnv = k.envFor('agent1');
    try {
      await k.client.request({
        op: 'issue.create',
        issue: { id: 'I4824K', num: 48245, title: 'Mid-say crash recovery', createdBy: 'agent1', assigneeId: 'agent1' },
      });

      // Model a database left by an older CLI that crashed between the two writes.
      await k.client.request({ op: 'inbox.post', message: {
        targetActorId: 'alpha', senderId: 'agent1', kind: 'issue_say', refId: 'I4824K',
        clientMutationId: 'crash-key-1', payload: { issueId: 'I4824K', text: 'Handoff to alpha', handoffTo: 'alpha' },
      } });

      // inbox.post committed, issue.update did NOT yet run
      assert.equal(
        (k.db.raw.prepare(`SELECT assignee_id FROM issues WHERE id = 'I4824K'`).get() as { assignee_id: string }).assignee_id,
        'agent1',
      );
      assert.equal(
        (k.db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox WHERE ref_id = 'I4824K' AND kind = 'issue_say'`).get() as { c: number }).c,
        1,
      );

      // Immediate retry completes the missing handoff without duplicating the inbox message
      const attempt2 = await runCtxMain(
        ['issue', 'say', 'I4824K', 'Handoff to alpha', '--to', 'alpha', '--handoff', 'alpha', '--idempotency-key', 'crash-key-1', '--json'],
        { env: rootEnv, cwd: k.workDir },
      );
      assert.equal(attempt2.exitCode, 0, attempt2.stderr);
      assert.equal(
        (k.db.raw.prepare(`SELECT assignee_id FROM issues WHERE id = 'I4824K'`).get() as { assignee_id: string }).assignee_id,
        'alpha',
      );
      assert.equal(
        (k.db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox WHERE ref_id = 'I4824K' AND kind = 'issue_say'`).get() as { c: number }).c,
        1,
      );

      // Subsequent reassignment to bravo followed by a 3rd replay must now be a pure no-op
      assert.equal(
        (await runCtxMain(['issue', 'set', 'I4824K', '--assignee', 'bravo', '--json'], { env: rootEnv, cwd: k.workDir })).exitCode,
        0,
      );
      const attempt3 = await runCtxMain(
        ['issue', 'say', 'I4824K', 'Handoff to alpha', '--to', 'alpha', '--handoff', 'alpha', '--idempotency-key', 'crash-key-1', '--json'],
        { env: rootEnv, cwd: k.workDir },
      );
      assert.equal(attempt3.exitCode, 0, attempt3.stderr);
      assert.equal(
        (k.db.raw.prepare(`SELECT assignee_id FROM issues WHERE id = 'I4824K'`).get() as { assignee_id: string }).assignee_id,
        'bravo',
      );
    } finally {
      await k.close();
    }
  });

  it('ctx issue say & ctx post expose deduplicated: true and stored text on exact --idempotency-key replay, and fail closed with CONFLICT on mismatched body, target, ref, kind, --needs-reply, or --end (local DB & WorkerCapabilityProxy)', async () => {
    const k = await startStandardKernel('leaf-i5391-cli-', [
      { id: 'agent1', kind: 'root', name: 'Master' },
      { id: 'w1', kind: 'worker', name: 'Worker1', parentId: 'agent1' },
      { id: 'w2', kind: 'worker', name: 'Worker2', parentId: 'agent1' },
    ]);
    const rootEnv = k.envFor('agent1');
    const proxyDir = path.join(k.dir, 'proxy-i5391');
    fs.mkdirSync(proxyDir, { recursive: true });
    const w1Proxy = createWorkerCapabilityProxy({
      upstreamSocketPath: k.sockPath,
      actorId: 'w1',
      actorKind: 'worker',
      parentId: 'agent1',
      socketDir: proxyDir,
    });

    try {
      const w1ProxySock = await w1Proxy.start();
      await k.client.request({
        op: 'issue.create',
        issue: { id: 'I5391A', num: 53911, title: 'Idempotency payload conflict A', createdBy: 'agent1', assigneeId: 'w1' },
      });
      await k.client.request({
        op: 'issue.create',
        issue: { id: 'I5391B', num: 53912, title: 'Idempotency payload conflict B', createdBy: 'agent1', assigneeId: 'w1' },
      });

      // 1. ctx issue say: exact replay vs mismatched body/flags/issue/kind
      const say1 = await runCtxMain(
        ['issue', 'say', 'I5391A', '--to', 'w1', '--idempotency-key', 'say-k1', '-m', 'Comment A', '--json'],
        { env: rootEnv, cwd: k.workDir },
      );
      assert.equal(say1.exitCode, 0, say1.stderr);
      const say1Out = JSON.parse(say1.stdout) as {
        id: string;
        text: string;
        deduplicated?: boolean;
        delivered: Array<{ inboxSeq: number; targetActorId: string; deduplicated?: boolean }>;
      };
      assert.equal(say1Out.text, 'Comment A');
      assert.equal(say1Out.deduplicated, undefined);
      assert.equal(say1Out.delivered[0]!.deduplicated, undefined);

      const sayReplay = await runCtxMain(
        ['issue', 'say', 'I5391A', '--to', 'w1', '--idempotency-key', 'say-k1', '-m', 'Comment A', '--json'],
        { env: rootEnv, cwd: k.workDir },
      );
      assert.equal(sayReplay.exitCode, 0, sayReplay.stderr);
      const sayReplayOut = JSON.parse(sayReplay.stdout) as typeof say1Out;
      assert.equal(sayReplayOut.text, 'Comment A');
      assert.equal(sayReplayOut.deduplicated, true);
      assert.equal(sayReplayOut.delivered[0]!.deduplicated, true);
      assert.equal(sayReplayOut.delivered[0]!.inboxSeq, say1Out.delivered[0]!.inboxSeq);

      const sayDiffBody = await runCtxMain(
        ['issue', 'say', 'I5391A', '--to', 'w1', '--idempotency-key', 'say-k1', '-m', 'Comment B DIFFERENT', '--json'],
        { env: rootEnv, cwd: k.workDir },
      );
      assert.notEqual(sayDiffBody.exitCode, 0);
      assert.equal(sayDiffBody.stdout, '');
      assert.match(sayDiffBody.stderr, /CONFLICT.*different message/i);
      assert.doesNotMatch(sayDiffBody.stderr, /"text":"Comment B DIFFERENT"/);

      const storedReplies = queryIssueDetail(k.db.raw, 'I5391A', 20)!.replies;
      assert.equal(storedReplies.length, 1);
      assert.equal(storedReplies[0]!.text, 'Comment A');

      for (const conflictArgs of [
        ['issue', 'say', 'I5391A', '--to', 'user', '--needs-reply', '--idempotency-key', 'say-k1', '-m', 'Comment A', '--json'],
        ['issue', 'say', 'I5391B', '--to', 'w1', '--idempotency-key', 'say-k1', '-m', 'Comment A', '--json'],
        ['post', '--to', 'w1', '--idempotency-key', 'say-k1', '-m', 'Comment A', '--json'],
      ]) {
        const rej = await runCtxMain(conflictArgs, { env: rootEnv, cwd: k.workDir });
        assert.notEqual(rej.exitCode, 0, `expected CONFLICT for ${conflictArgs.join(' ')}`);
        assert.match(rej.stderr, /CONFLICT/i);
      }

      // 2. ctx post: exact replay (single + multi-target after target exit) vs mismatched body/target/ref/end
      const post1 = await runCtxMain(
        ['post', '--to', 'w1', '--idempotency-key', 'post-k1', '-m', 'Payload A', '--json'],
        { env: rootEnv, cwd: k.workDir },
      );
      assert.equal(post1.exitCode, 0, post1.stderr);
      const post1Out = JSON.parse(post1.stdout) as {
        deduplicated?: boolean;
        posted: { targetActorId: string; inboxSeq: number; deduplicated?: boolean };
        posts: Array<{ targetActorId: string; inboxSeq: number; deduplicated?: boolean }>;
      };
      assert.equal(post1Out.deduplicated, undefined);
      assert.equal(post1Out.posted.deduplicated, undefined);

      const postReplay = await runCtxMain(
        ['post', '--to', 'w1', '--idempotency-key', 'post-k1', '-m', 'Payload A', '--json'],
        { env: rootEnv, cwd: k.workDir },
      );
      assert.equal(postReplay.exitCode, 0, postReplay.stderr);
      const postReplayOut = JSON.parse(postReplay.stdout) as typeof post1Out;
      assert.equal(postReplayOut.deduplicated, true);
      assert.equal(postReplayOut.posted.deduplicated, true);
      assert.equal(postReplayOut.posts[0]!.deduplicated, true);
      assert.equal(postReplayOut.posted.inboxSeq, post1Out.posted.inboxSeq);

      const inboxCountBeforeConflicts = (k.db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox`).get() as { c: number }).c;
      for (const conflictArgs of [
        ['post', '--to', 'w1', '--idempotency-key', 'post-k1', '-m', 'Payload B DIFFERENT', '--json'],
        ['post', '--to', 'w2', '--idempotency-key', 'post-k1', '-m', 'Payload A', '--json'],
        ['post', '--to', 'w1,w2', '--idempotency-key', 'post-k1', '-m', 'Payload A', '--json'],
        ['post', '--to', 'w1', '--ref', 'I5391A', '--idempotency-key', 'post-k1', '-m', 'Payload A', '--json'],
        ['post', '--to', 'w1', '--end', '--idempotency-key', 'post-k1', '-m', 'Payload A', '--json'],
        ['post', '--to', 'w1', '--reply-to', `inbox:${say1Out.delivered[0]!.inboxSeq}`, '--idempotency-key', 'post-k1', '-m', 'Payload A', '--json'],
        ['issue', 'say', 'I5391A', '--to', 'w1', '--idempotency-key', 'post-k1', '-m', 'Payload A', '--json'],
      ]) {
        const rej = await runCtxMain(conflictArgs, { env: rootEnv, cwd: k.workDir });
        assert.notEqual(rej.exitCode, 0, `expected CONFLICT for ${conflictArgs.join(' ')}`);
        assert.match(rej.stderr, /CONFLICT/i);
      }
      assert.equal((k.db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox`).get() as { c: number }).c, inboxCountBeforeConflicts);
      const post1Payload = JSON.parse(
        (k.db.raw.prepare(`SELECT payload FROM inbox WHERE seq = ?`).get(post1Out.posted.inboxSeq) as { payload: string }).payload,
      ) as { body: string };
      assert.equal(post1Payload.body, 'Payload A');

      // Multi-target post replay succeeds even after one recipient becomes terminal
      const multi1 = await runCtxMain(
        ['post', '--to', 'user,w2', '--idempotency-key', 'post-multi-k1', '-m', 'Multi payload A', '--json'],
        { env: rootEnv, cwd: k.workDir },
      );
      assert.equal(multi1.exitCode, 0, multi1.stderr);
      await k.client.request({ op: 'actor.kill', actorId: 'w2', reason: 'done' });
      const multiReplay = await runCtxMain(
        ['post', '--to', 'user,w2', '--idempotency-key', 'post-multi-k1', '-m', 'Multi payload A', '--json'],
        { env: rootEnv, cwd: k.workDir },
      );
      assert.equal(multiReplay.exitCode, 0, multiReplay.stderr);
      const multiReplayOut = JSON.parse(multiReplay.stdout) as typeof post1Out;
      assert.equal(multiReplayOut.deduplicated, true);
      assert.ok(multiReplayOut.posts.every((p) => p.deduplicated === true));

      // 3. Worker behind WorkerCapabilityProxy (no local state.db) + --end unread-prefix normalization
      const remoteW1Env: NodeJS.ProcessEnv = {
        ...k.envFor('w1'),
        LEAF_CTX_PROXY_SOCK: w1ProxySock,
        LEAF_STATE_DB: path.join(k.dir, 'missing-remote-dir', 'state.db'),
      };
      delete remoteW1Env.LEAF_KERNEL_SOCK;
      delete remoteW1Env.LEAF_KERNEL_SOCKET;
      delete remoteW1Env.LEAF_DATA_DIR;

      const wSay1 = await runCtxMain(
        ['issue', 'say', 'I5391A', '--to', 'parent', '--idempotency-key', 'w1-say-k1', '-m', 'Worker note A', '--json'],
        { env: remoteW1Env, cwd: k.workDir },
      );
      assert.equal(wSay1.exitCode, 0, wSay1.stderr);
      const wSayReplay = await runCtxMain(
        ['issue', 'say', 'I5391A', '--to', 'parent', '--idempotency-key', 'w1-say-k1', '-m', 'Worker note A', '--json'],
        { env: remoteW1Env, cwd: k.workDir },
      );
      assert.equal(wSayReplay.exitCode, 0, wSayReplay.stderr);
      assert.equal((JSON.parse(wSayReplay.stdout) as { deduplicated?: boolean; text: string }).deduplicated, true);
      assert.equal((JSON.parse(wSayReplay.stdout) as { text: string }).text, 'Worker note A');

      const wSayConflict = await runCtxMain(
        ['issue', 'say', 'I5391A', '--to', 'parent', '--idempotency-key', 'w1-say-k1', '-m', 'Worker note B', '--json'],
        { env: remoteW1Env, cwd: k.workDir },
      );
      assert.notEqual(wSayConflict.exitCode, 0);
      assert.match(wSayConflict.stderr, /CONFLICT/i);

      // Leave an undrained inbox message for w1 so --end prepends the unread system notice in DB, then verify replay & conflict
      const wEnd1 = await runCtxMain(
        ['post', '--to', 'parent', '--end', '--idempotency-key', 'w1-end-k1', '-m', 'Worker final A', '--json'],
        { env: remoteW1Env, cwd: k.workDir },
      );
      assert.equal(wEnd1.exitCode, 0, wEnd1.stderr);
      const wEndReplay = await runCtxMain(
        ['post', '--to', 'parent', '--end', '--idempotency-key', 'w1-end-k1', '-m', 'Worker final A', '--json'],
        { env: remoteW1Env, cwd: k.workDir },
      );
      assert.equal(wEndReplay.exitCode, 0, wEndReplay.stderr);
      assert.equal((JSON.parse(wEndReplay.stdout) as { deduplicated?: boolean }).deduplicated, true);

      const wEndConflict = await runCtxMain(
        ['post', '--to', 'parent', '--end', '--idempotency-key', 'w1-end-k1', '-m', 'Worker final B', '--json'],
        { env: remoteW1Env, cwd: k.workDir },
      );
      assert.notEqual(wEndConflict.exitCode, 0);
      assert.match(wEndConflict.stderr, /CONFLICT/i);

      const wCrossKind = await runCtxMain(
        ['issue', 'say', 'I5391A', '--to', 'parent', '--idempotency-key', 'w1-end-k1', '-m', 'Worker final A', '--json'],
        { env: remoteW1Env, cwd: k.workDir },
      );
      assert.notEqual(wCrossKind.exitCode, 0);
      assert.match(wCrossKind.stderr, /CONFLICT/i);
    } finally {
      await w1Proxy.close().catch(() => {});
      await k.close();
    }
  });

  it('ctx post --to <worker> --ref <issueId> surfaces skipped-binding metadata and warnings without altering issue transition gates', async () => {
    const k = await startStandardKernel('leaf-worker-ref-bind-', [
      { id: 'agent1', kind: 'root', name: 'Master' },
      { id: 'w1', kind: 'worker', name: 'Worker1', parentId: 'agent1', status: 'idle', issueId: 'I11' },
      { id: 'w-held', kind: 'worker', name: 'HeldWorker', parentId: 'agent1', status: 'held' },
    ]);
    const rootEnv = k.envFor('agent1');
    try {
      await k.client.request({
        op: 'issue.create',
        issue: { id: 'I11', num: 11, title: 'Primary task', status: 'doing', createdBy: 'agent1', assigneeId: 'agent1' },
      });
      await k.client.request({
        op: 'issue.create',
        issue: { id: 'I12', num: 12, title: 'Secondary open task', status: 'todo', createdBy: 'agent1' },
      });
      await k.client.request({
        op: 'issue.create',
        issue: { id: 'I13', num: 13, title: 'Pending decision task', status: 'todo', createdBy: 'agent1' },
      });
      await k.client.request({
        op: 'issue.create',
        issue: { id: 'I14', num: 14, title: 'Closed task', status: 'done', createdBy: 'agent1' },
      });
      await k.client.request({
        op: 'issue.create',
        issue: { id: 'I15', num: 15, title: 'Task for held worker', status: 'todo', createdBy: 'agent1' },
      });
      k.db.raw.prepare(`INSERT OR IGNORE INTO actor_issues (actor_id, issue_id, created_at) VALUES ('w1', 'I11', ?)`).run(Date.now());
      k.db.raw.prepare(`UPDATE issues SET owner_signal = 'needs_decision' WHERE id = 'I13'`).run();

      // 1. Open delegatable secondary issue binds and promotes cleanly with zero warnings
      const okBind = await runCtxMain(
        ['post', '--to', 'w1', '--ref', 'I12', '-m', 'Write I12 report', '--json'],
        { env: rootEnv, cwd: k.workDir },
      );
      assert.equal(okBind.exitCode, 0, okBind.stderr);
      const okJson = JSON.parse(okBind.stdout) as {
        posted: {
          inboxSeq: number;
          issueBinding?: {
            boundIssueIds: string[];
            promotedIssueIds: string[];
            skipped: Array<{ issueId: string; reason: string; status?: string }>;
          };
        };
        warnings?: string[];
      };
      assert.deepEqual(okJson.posted.issueBinding, {
        boundIssueIds: ['I12'],
        promotedIssueIds: ['I12'],
        skipped: [],
      });
      assert.equal(okJson.warnings, undefined);
      assert.equal(
        (k.db.raw.prepare(`SELECT status FROM issues WHERE id = 'I12'`).get() as { status: string }).status,
        'doing',
      );
      assert.ok(
        k.db.raw.prepare(`SELECT 1 FROM actor_issues WHERE actor_id = 'w1' AND issue_id = 'I12'`).get(),
      );

      // 2. needs_decision issue delivers message without binding/promoting and surfaces warning + skipped receipt
      const skippedNd = await runCtxMain(
        ['post', '--to', 'w1', '--ref', 'I13', '-m', 'Write I13 report', '--json'],
        { env: rootEnv, cwd: k.workDir },
      );
      assert.equal(skippedNd.exitCode, 0, skippedNd.stderr);
      const ndJson = JSON.parse(skippedNd.stdout) as typeof okJson;
      assert.deepEqual(ndJson.posted.issueBinding, {
        boundIssueIds: [],
        promotedIssueIds: [],
        skipped: [{ issueId: 'I13', reason: 'needs_decision', status: 'todo' }],
      });
      assert.equal(ndJson.warnings?.length, 1);
      assert.match(ndJson.warnings![0]!, /--ref I13 was not bound to w1 .*reason=needs_decision, status=todo/);
      assert.equal(
        (k.db.raw.prepare(`SELECT status FROM issues WHERE id = 'I13'`).get() as { status: string }).status,
        'todo',
      );
      assert.equal(
        k.db.raw.prepare(`SELECT 1 FROM actor_issues WHERE actor_id = 'w1' AND issue_id = 'I13'`).get(),
        undefined,
      );
      assert.ok(
        k.db.raw.prepare(`SELECT 1 FROM inbox WHERE seq = ? AND target_actor_id = 'w1' AND ref_id = 'I13'`).get(ndJson.posted.inboxSeq),
      );

      // 3. Human-readable CLI output prints warning line for skipped binding
      const skippedText = await runCtxMain(
        ['post', '--to', 'w1', '--ref', 'I13', '-m', 'Follow-up text'],
        { env: rootEnv, cwd: k.workDir },
      );
      assert.equal(skippedText.exitCode, 0, skippedText.stderr);
      assert.match(skippedText.stdout, /posted inboxSeq=\d+/);
      assert.match(skippedText.stdout, /warning: --ref I13 was not bound to w1 .*reason=needs_decision/);

      // 4. Closed & missing issue refs surface issue_closed / issue_not_found without binding
      const closedRes = await runCtxMain(
        ['post', '--to', 'w1', '--ref', 'I14', '-m', 'Note on closed', '--json'],
        { env: rootEnv, cwd: k.workDir },
      );
      assert.equal(closedRes.exitCode, 0, closedRes.stderr);
      const closedJson = JSON.parse(closedRes.stdout) as typeof okJson;
      assert.deepEqual(closedJson.posted.issueBinding?.skipped, [
        { issueId: 'I14', reason: 'issue_closed', status: 'done' },
      ]);
      assert.match(closedJson.warnings?.[0] ?? '', /reason=issue_closed, status=done/);

      const missingRes = await runCtxMain(
        ['post', '--to', 'w1', '--ref', 'I999', '-m', 'Note on missing', '--json'],
        { env: rootEnv, cwd: k.workDir },
      );
      assert.equal(missingRes.exitCode, 0, missingRes.stderr);
      const missingJson = JSON.parse(missingRes.stdout) as typeof okJson;
      assert.deepEqual(missingJson.posted.issueBinding?.skipped, [
        { issueId: 'I999', reason: 'issue_not_found' },
      ]);
      assert.match(missingJson.warnings?.[0] ?? '', /reason=issue_not_found/);

      // 5. Messaging an already-bound issue that later entered needs_decision must not warn
      k.db.raw.prepare(`UPDATE issues SET owner_signal = 'needs_decision' WHERE id = 'I11'`).run();
      const alreadyBound = await runCtxMain(
        ['post', '--to', 'w1', '--ref', 'I11', '-m', 'Check existing bound issue', '--json'],
        { env: rootEnv, cwd: k.workDir },
      );
      assert.equal(alreadyBound.exitCode, 0, alreadyBound.stderr);
      const alreadyJson = JSON.parse(alreadyBound.stdout) as typeof okJson;
      assert.deepEqual(alreadyJson.posted.issueBinding, {
        boundIssueIds: ['I11'],
        promotedIssueIds: [],
        skipped: [],
      });
      assert.equal(alreadyJson.warnings, undefined);

      // 6. Posting --ref to a held worker surfaces worker_not_eligible without binding/promoting
      const heldRes = await runCtxMain(
        ['post', '--to', 'w-held', '--ref', 'I15', '-m', 'Queued for held worker', '--json'],
        { env: rootEnv, cwd: k.workDir },
      );
      assert.equal(heldRes.exitCode, 0, heldRes.stderr);
      const heldJson = JSON.parse(heldRes.stdout) as typeof okJson;
      assert.deepEqual(heldJson.posted.issueBinding?.skipped, [
        { issueId: 'I15', reason: 'worker_not_eligible', status: 'held' },
      ]);
      assert.match(heldJson.warnings?.[0] ?? '', /reason=worker_not_eligible, worker status=held/);
      assert.equal(
        (k.db.raw.prepare(`SELECT status FROM issues WHERE id = 'I15'`).get() as { status: string }).status,
        'todo',
      );
    } finally {
      await k.close();
    }
  });
});
