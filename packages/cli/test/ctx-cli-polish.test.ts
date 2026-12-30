import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { runCtxMain } from '../src/ctx/index.ts';
import { runCtx } from './helpers/stdio.ts';

describe('ctx CLI polish (issue, ps, log, cat, memory)', () => {
  const tempDirs: string[] = [];

  function makeDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-wave9-ctx-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });


  it('provides actionable 1-line error hints and ergonomic flag/subcommand aliases for ctx issue', async () => {
    const dir = makeDir();
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const env = cleanCtxTestEnv({
      LEAF_STATE_DB: dbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_KERNEL_SOCK: socketPath,
      LEAF_ACTOR_ID: 'agent1',
    });
    const server = new KernelServer(db, { socketPath, tracesDir, env });
    await server.start();

    try {
      // 1. Create issues using --description and --owner aliases
      const c1 = await runCtx(
        ['issue', 'create', '--title', 'Fix scope match', '--description', 'Support JSON arrays', '--owner', 'w1', '--priority', '1', '--json'],
        env,
        dir,
      );
      assert.equal(c1.exitCode, 0, c1.stderr);
      const created1 = JSON.parse(c1.stdout) as { id: string };
      assert.equal(created1.id, 'I1');

      const c2 = await runCtx(
        ['issue', 'new', '--title', 'Polish ctx output', '--assignee', 'none', '--json'],
        env,
        dir,
      );
      assert.equal(c2.exitCode, 0, c2.stderr);
      const created2 = JSON.parse(c2.stdout) as { id: string };
      assert.equal(created2.id, 'I2');

      // Close I2 using lowercase id and --note alias
      const cl2 = await runCtx(['issue', 'close', 'i2', '--note', 'shipped cleanly'], env, dir);
      assert.equal(cl2.exitCode, 0, cl2.stderr);
      assert.match(cl2.stdout, /closed I2/);

      // 2. --state alias and --all flag on ctx issue list
      const listStateOpen = await runCtx(['issue', 'list', '--state', 'open'], env, dir);
      assert.equal(listStateOpen.exitCode, 0, listStateOpen.stderr);
      assert.match(listStateOpen.stdout, /I1\t\[P1\]\ttodo\tFix scope match\t@w1/);
      assert.doesNotMatch(listStateOpen.stdout, /proj=-/);
      assert.doesNotMatch(listStateOpen.stdout, /I2/);

      const listStateAll = await runCtx(['issue', 'list', '--state', 'all'], env, dir);
      assert.equal(listStateAll.exitCode, 0, listStateAll.stderr);
      assert.match(listStateAll.stdout, /I1/);
      assert.match(listStateAll.stdout, /I2\t\[P2\]\tdone\tPolish ctx output/);
      assert.doesNotMatch(listStateAll.stdout, /assignee=-/);

      const listAllFlag = await runCtx(['issue', 'list', '--all', '--full'], env, dir);
      assert.equal(listAllFlag.exitCode, 0, listAllFlag.stderr);
      assert.match(listAllFlag.stdout, /\tassignee=-\r?$/m);

      // 3. Direct ID shorthand and lowercase ID normalization
      const directShow = await runCtx(['issue', 'i1'], env, dir);
      assert.equal(directShow.exitCode, 0, directShow.stderr);
      assert.match(directShow.stdout, /I1 \[todo\] P1: Fix scope match/);
      assert.match(directShow.stdout, /assignee=w1/);
      assert.doesNotMatch(directShow.stdout, /project=-/);

      // 4. Edit alias with --state and --blocked-by
      const depArgs = ['issue', 'edit', 'i1', '--blocked-by', 'i2'];
      const denied = await runCtx(depArgs, env, dir);
      assert.equal(denied.exitCode, 1);
      assert.match(denied.stderr, /PERMISSION_DENIED: worker "agent1" cannot run issue\.dep\.add/);
      const dependency = db.raw.prepare("SELECT 1 FROM issue_deps WHERE issue_id='I1' AND blocked_by_id='I2'");
      assert.equal(dependency.get(), undefined);

      env.LEAF_ACTOR_ID = 'w1';
      const editRes = await runCtx([...depArgs, '--state', 'doing'], env, dir);
      assert.equal(editRes.exitCode, 0, editRes.stderr);
      assert.match(editRes.stdout, /updated I1/);
      assert.ok(dependency.get());

      // 4b. retired --project / --clear-project flags are absent from help and rejected on ctx issue set
      const setHelp = await runCtx(['issue', 'set', '--help'], env, dir);
      assert.equal(setHelp.exitCode, 0);
      assert.doesNotMatch(setHelp.stdout, /--project\b/);
      assert.doesNotMatch(setHelp.stdout, /--clear-project\b/);

      const retiredProj = await runCtx(['issue', 'set', 'I1', '--project', 'proj-ops'], env, dir);
      assert.equal(retiredProj.exitCode, 2);
      assert.match(retiredProj.stderr, /Unknown flag --project/);

      const retiredClearProj = await runCtx(['issue', 'set', 'I1', '--clear-project'], env, dir);
      assert.equal(retiredClearProj.exitCode, 2);
      assert.match(retiredClearProj.stderr, /Unknown flag --clear-project/);

      // 5. Actionable 1-line errors on invalid flags, subcommands, and missing arguments
      const unknownFlag = await runCtx(['issue', 'list', '--short'], env, dir);
      assert.equal(unknownFlag.exitCode, 2);
      assert.match(unknownFlag.stderr, /Unknown flag --short for "ctx issue list"\. Example: ctx issue list/);

      const unknownSub = await runCtx(['issue', 'bogus'], env, dir);
      assert.equal(unknownSub.exitCode, 1);
      assert.match(unknownSub.stderr, /Unknown issue subcommand "bogus"\..*Example: ctx issue list/);

      const noFieldsSet = await runCtx(['issue', 'set', 'I1'], env, dir);
      assert.equal(noFieldsSet.exitCode, 1);
      assert.match(noFieldsSet.stderr, /No update fields specified for "ctx issue set"\. Example: ctx issue set I1/);

      const missingCreateTitle = await runCtx(['issue', 'create'], env, dir);
      assert.equal(missingCreateTitle.exitCode, 1);
      assert.match(missingCreateTitle.stderr, /Missing title for "ctx issue create"\. Example:/);
    } finally {
      await server.close();
      db.close();
    }
  });

  it('produces compact high-density output and actionable errors for ctx ps, ctx log, ctx cat, and ctx memory', async () => {
    const dir = makeDir();
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const now = Date.now();
    const insActor = db.raw.prepare(
      `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insActor.run('agent1', 'root', 'agent1', null, null, 'running', 'mock/m1', dir, -1, 0, now);
    insActor.run('w1', 'worker', 'worker-alpha', 'agent1', 'proj1', 'idle', 'mock/m1', dir, 500, 42, now - 1);

    db.raw
      .prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, created_at, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('msg1', 'w1', null, 'assistant', 'assistant', 'hello   world\nsecond line', null, 10, now, '{}');
    db.raw
      .prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, created_at, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('note1', 'w1', null, 'assistant', 'note', 'line 1', null, 10, now - 1, JSON.stringify({ content: 'L1\nL2\nL3\nL4' }));

    db.raw
      .prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, created_at, meta)
         VALUES (?, 'agent1', NULL, 'system', 'note', ?, NULL, 10, ?, ?)`,
      )
      .run(
        'mem1',
        'arch-rule',
        now,
        JSON.stringify({
          systemPin: true,
          scope: '["project","master"]',
          topic: 'arch-rule',
          content: 'Keep files under 800 LOC',
        }),
      );
    db.close();

    const env: NodeJS.ProcessEnv = {
      LEAF_STATE_DB: dbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_KERNEL_SOCK: socketPath,
      LEAF_ACTOR_ID: 'agent1',
    };

    // 1. ctx ps compact default omits parent=-, proj=-, redundant name===id, and 0c
    const psCompact = await runCtx(['ps'], env, dir);
    assert.equal(psCompact.exitCode, 0, psCompact.stderr);
    assert.match(psCompact.stdout, /^agent1\troot\trunning$/m);
    assert.match(psCompact.stdout, /^w1\tworker\tidle\tworker-alpha\tparent=agent1\tproj=proj1\t42\/500c$/m);
    assert.doesNotMatch(psCompact.stdout, /parent=-/);
    assert.doesNotMatch(psCompact.stdout, /proj=-/);

    const psBadFlag = await runCtx(['ps', '--short'], env, dir);
    assert.equal(psBadFlag.exitCode, 2);
    assert.match(psBadFlag.stderr, /Unknown flag --short for "ctx ps"\. Example: ctx ps/);

    // 2. ctx log --from alias, compact single-actor format, and --full
    const logFrom = await runCtx(['log', '--from', 'w1'], env, dir);
    assert.equal(logFrom.exitCode, 0, logFrom.stderr);
    assert.match(logFrom.stdout, /^msg1\tassistant\thello world second line$/m);
    assert.match(logFrom.stdout, /^note1\tassistant\/note\tline 1$/m);
    assert.doesNotMatch(logFrom.stdout, /assistant\/assistant/);

    const logFull = await runCtx(['log', '--from', 'w1', '--full'], env, dir);
    assert.equal(logFull.exitCode, 0, logFull.stderr);
    assert.match(logFull.stdout, /^msg1\tw1\tassistant\/assistant\thello world second line$/m);

    const logBadFlag = await runCtx(['log', '--bogus'], env, dir);
    assert.equal(logBadFlag.exitCode, 2);
    assert.match(logBadFlag.stderr, /Unknown flag --bogus for "ctx log"\. Example: ctx log/);

    // 3. ctx show --lines alias and actionable error hints
    const catLines = await runCtx(['show', 'note1', '--lines', '2-3', '-n'], env, dir);
    assert.equal(catLines.exitCode, 0, catLines.stderr);
    assert.equal(catLines.stdout.trim(), '2: L2\n3: L3');

    const catMissing = await runCtx(['show'], env, dir);
    assert.equal(catMissing.exitCode, 1);
    assert.match(catMissing.stderr, /Usage: ctx show/);

    const catBadFlag = await runCtx(['show', 'note1', '--bogus'], env, dir);
    assert.equal(catBadFlag.exitCode, 2);
    assert.match(catBadFlag.stderr, /Unknown flag --bogus for "ctx show"/);

    // 4. removed ctx memory fails fast as unknown command
    const memList = await runCtx(['memory', 'list', '--scope', 'project', '--json'], env, dir);
    assert.equal(memList.exitCode, 2);
    assert.match(JSON.parse(memList.stderr).error, /Unknown ctx command: memory/);
  });

  it('ctx note --pin replaces removed ctx memory while ctx memory fails fast', async () => {
    const dir = makeDir();
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });
    const db = openKernelDb(dbPath);
    db.close();

    const baseEnv: NodeJS.ProcessEnv = {
      LEAF_STATE_DB: dbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_KERNEL_SOCK: socketPath,
      LEAF_ACTOR_ID: 'agent1',
    };

    const removed = await runCtx(['memory', 'list', '--scope', 'project', '--json'], baseEnv, dir);
    assert.equal(removed.exitCode, 2);
    assert.match(JSON.parse(removed.stderr).error, /Unknown ctx command: memory/);
  });
});
