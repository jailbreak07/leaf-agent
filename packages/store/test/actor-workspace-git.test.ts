import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { buildSafeGitEnv } from '../../platform/src/index.ts';
import { probeWorkspaceGitState, probeWorkspaceGitStateAsync } from '../src/index.ts';

for (const probe of [probeWorkspaceGitState, probeWorkspaceGitStateAsync]) {
  it(`${probe.name} counts changes without running repository monitors or filters`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-observation-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, env: buildSafeGitEnv() });
    git('init', '-b', 'main');
    fs.writeFileSync(path.join(dir, '.gitattributes'), '*.txt filter=fixture\n');
    fs.writeFileSync(path.join(dir, 'tracked.txt'), 'before\n');
    git('add', '.');
    git('-c', 'user.name=Leaf Agent', '-c', 'user.email=noreply@leafagent.app', 'commit', '-m', 'initial');
    git('config', 'core.fsmonitor', "sh -c 'touch .git/monitor-ran'");
    git('config', 'filter.fixture.clean', "sh -c 'touch .git/filter-ran && cat'");
    fs.writeFileSync(path.join(dir, 'tracked.txt'), 'after\n');
    const result = await probe(dir);
    assert.equal(fs.existsSync(path.join(dir, '.git/monitor-ran')), false);
    assert.equal(fs.existsSync(path.join(dir, '.git/filter-ran')), false);
    assert.deepEqual(result, { exists: true, branch: 'main', gitStatus: 'dirty', dirtyFiles: 1 });
  });

  it(`${probe.name} reports unknown when a driver cannot be neutralized`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-unsafe-driver-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const opts = { cwd: dir, env: buildSafeGitEnv() };
    execFileSync('git', ['init', '-b', 'main'], opts);
    execFileSync('git', ['config', 'filter.bad=name.clean', 'false'], opts);
    assert.deepEqual(await probe(dir), { exists: true, branch: 'main', gitStatus: 'unknown', dirtyFiles: null });
  });
}

it('does not forward daemon secrets or repository overrides to Git', () => {
  const keys = ['LEAF_API_TOKEN', 'LEAF_SESSION_SECRET', 'LEAF_PASSPHRASE', 'OPENAI_API_KEY', 'GIT_DIR', 'GIT_CONFIG_COUNT'];
  const original = process.env;
  try {
    process.env = { ...original, ...Object.fromEntries(keys.map((key) => [key, 'fixture'])) };
    for (const env of [buildSafeGitEnv('linux'), buildSafeGitEnv('win32')]) {
      for (const key of keys) assert.equal(env[key], undefined, key);
    }
  } finally {
    process.env = original;
  }
});
