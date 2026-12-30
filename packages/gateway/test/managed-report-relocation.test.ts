import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { openKernelDb } from '../../kernel/src/index.ts';
import {
  coordinatorIssueDirectory, ensureIssueDeliverablesDirSync, managedReportWorkspace, resolveDefaultLocalDataDir,
} from '../../platform/src/index.ts';
import { REPORT_WORKSPACE_KEY } from '../../store/src/index.ts';
import { fetchJson, postJson } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';
import { makeHomeEnv, makeTmpDir } from './helpers/tmp.ts';

const report = 'deliverables/I1/report.html';
const css = 'deliverables/I1/theme.css';
const html = '<link rel="stylesheet" href="theme.css"><p>搬迁前的报告</p>';
const style = 'p { color: green }';
const cli = path.resolve(import.meta.dirname, '../../cli/bin/leaf.mjs');

function leaf(env: NodeJS.ProcessEnv, ...args: string[]) {
  return JSON.parse(execFileSync(process.execPath, ['--conditions=@leaf/source', cli, ...args], {
    env: { ...env, LEAF_CTX_USE_SRC: '1' }, encoding: 'utf8',
  }));
}

for (const legacy of [true, false]) {
  const scenario = legacy ? 'in-place upgrade then custom data directory move'
    : process.platform === 'win32' ? 'data directory rename' : 'default data directory move to XDG';
  test(`Git reports survive ${scenario} and uninstall of the empty replacement`, async t => {
    const home = fs.realpathSync(makeTmpDir('leaf-move-'));
    const env = makeHomeEnv(home, { USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home });
    const custom = legacy || process.platform === 'win32';
    const before = custom ? { ...env, LEAF_DATA_DIR: path.join(home, 'old') } : env;
    const after = custom ? { ...env, LEAF_DATA_DIR: path.join(home, 'new') } : { ...env, XDG_DATA_HOME: path.join(home, 'xdg') };
    const original = resolveDefaultLocalDataDir({ env: before });
    const moved = resolveDefaultLocalDataDir({ env: after });
    const dbPath = path.join(original, 'state.db');
    const repo = path.join(home, 'project');
    const other = path.join(home, 'other');
    for (const dir of [repo, other]) execFileSync('git', ['init', '-q', dir], { env });
    const start = (runtime: NodeJS.ProcessEnv) => {
      const dir = resolveDefaultLocalDataDir({ env: runtime });
      return startGatewayStack({
        dir, kernelOptions: { env: runtime },
        gatewayOptions: { env: runtime, requireAuth: false, policyFilePath: path.join(dir, 'policy.json') },
      });
    };
    const setup = (dir: string, workspace: string) => {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ workspaceDir: workspace }));
      const db = openKernelDb(path.join(dir, 'state.db'), { env: before });
      db.raw.prepare("INSERT INTO actors(id,kind,name,work_dir,updated_at) VALUES ('root','root','Root',?,1)").run(workspace);
      return db;
    };
    let stack: Awaited<ReturnType<typeof startGatewayStack>> | undefined;
    t.after(async () => {
      await stack?.cleanup();
      fs.rmSync(home, { recursive: true, force: true });
    });

    const seed = setup(original, repo);
    const oldHash = createHash('sha256').update(fs.realpathSync(dbPath)).digest('hex').slice(0, 16);
    const oldBucket = path.join(home, 'LeafAgent-Reports', oldHash);
    seed.close();
    const workspace = legacy ? oldBucket : managedReportWorkspace(dbPath, before, 'ensure')!;
    if (legacy) fs.mkdirSync(workspace, { recursive: true });
    const issueDir = legacy ? path.join(workspace, 'deliverables', 'I1')
      : coordinatorIssueDirectory(repo, 'I1', dbPath, before, true)!;
    assert.equal(ensureIssueDeliverablesDirSync(issueDir), issueDir);
    fs.writeFileSync(path.join(workspace, report), html);
    fs.writeFileSync(path.join(workspace, css), style);
    stack = await start(before);
    const created = await postJson(stack.baseUrl + '/api/issues', {
      id: 'I1', num: 1, title: 'Report', assignee_id: 'root', body: `![[${report}|Report]]`,
    });
    assert.ok(created.status < 300, created.raw);
    if (legacy) {
      // Start the upgrade with the indexed issue and the unmarked path-hash
      // bucket that predate durable identities.
      stack.db.raw.prepare('DELETE FROM kernel_meta WHERE key=?').run(REPORT_WORKSPACE_KEY);
      await stack.cleanup();
      fs.unlinkSync(dbPath + '-reports');
      stack = await start(before);
    }

    const check = async (runtime: NodeJS.ProcessEnv) => {
      const { baseUrl, db, dbPath } = stack!;
      assert.equal(db.reportWorkspace(), workspace);
      assert.equal(coordinatorIssueDirectory(repo, 'I1', dbPath, runtime), issueDir);
      const list = await fetchJson<{ items: { path: string }[] }>(baseUrl + '/api/artifacts');
      assert.equal(list.status, 200);
      assert.deepEqual(list.body.items.map(item => item.path), [report]);
      const url = baseUrl + '/api/deliverables/' + encodeURIComponent(report) + '/1';
      for (const request of [url, baseUrl + '/api/work-file?path=' + encodeURIComponent(report)]) {
        const view = await fetchJson(request);
        assert.equal(view.status, 200, view.raw);
        assert.equal(view.body.text, html);
      }
      const page = await fetchJson(url + '/page');
      assert.equal(page.status, 200);
      assert.ok(page.raw.includes(html));
      const base = /<base href="([^"]+\/page\/[^/"]+\/)">/.exec(page.raw)?.[1];
      assert.ok(base);
      const asset = await fetch(baseUrl + base + 'theme.css');
      assert.equal(asset.status, 200);
      assert.equal(await asset.text(), style);
      const backup = leaf(runtime, 'export', '--include-attachments');
      assert.equal(backup.attachmentsComplete, true);
      assert.deepEqual(Object.fromEntries(backup.reportFiles.map((f: { path: string; base64: string }) =>
        [f.path, Buffer.from(f.base64, 'base64').toString()])), { [report]: html, [css]: style });
    };
    await check(before);
    await stack.cleanup();
    fs.mkdirSync(path.dirname(moved), { recursive: true });
    if (legacy) {
      // Cross-volume moves also replace the database inode.
      fs.cpSync(original, moved, { recursive: true });
      fs.rmSync(original, { recursive: true });
    } else fs.renameSync(original, moved);
    stack = await start(after);
    await check(after);

    // The replacement must ignore both a migrated bucket with a marker
    // and an orphan from an installation that never ran the upgrade.
    if (!legacy) {
      fs.mkdirSync(path.dirname(path.join(oldBucket, report)), { recursive: true });
      fs.writeFileSync(path.join(oldBucket, report), 'orphan');
    }
    setup(original, other).close();
    const fresh = managedReportWorkspace(dbPath, before);
    assert.ok(fresh && fresh !== workspace && fresh !== oldBucket);
    // A stale projection left behind after copying the data must not grant
    // the replacement kernel, backup or uninstall access to the moved tree.
    fs.copyFileSync(path.join(moved, 'state.db-reports'), dbPath + '-reports');
    assert.equal(managedReportWorkspace(dbPath, before, 'ensure'), null);
    const empty = leaf(before, 'export', '--include-attachments');
    assert.deepEqual(empty.issues, []);
    assert.deepEqual(empty.reportFiles, []);
    assert.equal(leaf(before, 'uninstall', '--dry-run', '--json').reportWorkspace, null);
    const uninstall = leaf(before, 'uninstall', '--apply', '--json');
    assert.equal(uninstall.removed.dataDir, true);
    assert.equal(uninstall.removed.reportWorkspace, false);
    assert.equal(fs.readFileSync(path.join(workspace, report), 'utf8'), html);
    if (!legacy) assert.deepEqual(fs.readdirSync(oldBucket), ['deliverables']);
    await check(after);
  });
}

test('unfinished ownership migration resumes once and never reclaims an unmarked report tree', t => {
  const home = fs.realpathSync(makeTmpDir('leaf-claim-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const data = path.join(home, 'data');
  const env = makeHomeEnv(home, { LEAF_DATA_DIR: data, TMPDIR: home, TEMP: home, TMP: home });
  const file = path.join(data, 'state.db');
  const open = () => openKernelDb(file, { env });
  const seed = open();
  const id = seed.raw.prepare('SELECT val FROM kernel_meta WHERE key=?').get(REPORT_WORKSPACE_KEY)!.val as string;
  const workspace = managedReportWorkspace(file, env)!;
  fs.mkdirSync(path.dirname(path.join(workspace, report)), { recursive: true });
  fs.writeFileSync(path.join(workspace, report), html);
  const pending = (db: typeof seed) => {
    db.raw.prepare('UPDATE kernel_meta SET val=? WHERE key=?').run('pending:' + id, REPORT_WORKSPACE_KEY);
    db.close();
    fs.unlinkSync(file + '-reports');
  };
  pending(seed);
  assert.deepEqual(leaf(env, 'export', '--include-attachments').reportFiles, []);
  const recovered = open();
  assert.equal(recovered.reportWorkspace(), workspace);
  // The same pending commit must also finish if marker creation already succeeded.
  pending(recovered);
  const reopened = open();
  assert.equal(reopened.reportWorkspace(), workspace);
  reopened.close();
  const marker = fs.readdirSync(workspace).find(name => name.startsWith('.leaf-owner-'))!;
  const wrongMarker = path.join(workspace, '.leaf-owner-' + '0'.repeat(32));
  fs.renameSync(path.join(workspace, marker), wrongMarker);
  assert.equal(managedReportWorkspace(file, env, 'ensure'), null);
  assert.deepEqual(leaf(env, 'export', '--include-attachments').reportFiles, []);
  assert.equal(leaf(env, 'uninstall', '--dry-run', '--json').reportWorkspace, null);
  fs.unlinkSync(wrongMarker);
  const unowned = open();
  assert.equal(unowned.reportWorkspace(), null);
  unowned.close();
  assert.equal(managedReportWorkspace(file, env, 'ensure'), null);
  assert.deepEqual(leaf(env, 'export', '--include-attachments').reportFiles, []);
  assert.equal(leaf(env, 'uninstall', '--apply', '--json').removed.reportWorkspace, false);
  assert.equal(fs.readFileSync(path.join(workspace, report), 'utf8'), html);
});
