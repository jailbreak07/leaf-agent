import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveDefaultRootWorkDir, startKernel } from '../src/index.ts';
import { makeTmpDir } from './helpers.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

describe('resolveDefaultRootWorkDir and cold-start root workspace binding', () => {
  it('binds fresh root actor to launched Git or project directory while excluding Leaf runtime root, home, tmpdir, and non-project dirs', async () => {
    const tmp = makeTmpDir('leaf-launch-project-root-');
    try {
      const homeDir = path.join(tmp, 'home');
      const dataDir = path.join(tmp, 'data');
      const settingsPath = path.join(dataDir, 'settings.json');
      const gitRepo = path.join(homeDir, 'projects', 'my-git-app');
      const gitSubdir = path.join(gitRepo, 'packages', 'web');
      const worktreeRepo = path.join(homeDir, 'projects', 'worktree-app');
      const cargoProject = path.join(homeDir, 'projects', 'rust-service');
      const emptyDir = path.join(homeDir, 'projects', 'plain-empty');
      const savedDir = path.join(homeDir, 'projects', 'saved-settings-ws');
      const envOverrideDir = path.join(homeDir, 'projects', 'env-override-ws');

      fs.mkdirSync(path.join(gitRepo, '.git'), { recursive: true });
      fs.mkdirSync(gitSubdir, { recursive: true });
      fs.mkdirSync(worktreeRepo, { recursive: true });
      fs.writeFileSync(path.join(worktreeRepo, '.git'), 'gitdir: /tmp/fake-gitdir\n', 'utf8');
      fs.mkdirSync(cargoProject, { recursive: true });
      fs.writeFileSync(path.join(cargoProject, 'Cargo.toml'), '[package]\nname = "demo"\n', 'utf8');
      for (const d of [homeDir, dataDir, emptyDir, savedDir, envOverrideDir]) {
        fs.mkdirSync(d, { recursive: true });
      }

      // 1. Real process.cwd() inside a user Git repo (even when onboardingCompleted is already true with no workspaceDir)
      fs.writeFileSync(settingsPath, JSON.stringify({ onboardingCompleted: true, rootRuntime: 'codex-cli' }), 'utf8');
      const prevCwd = process.cwd();
      try {
        process.chdir(gitRepo);
        const resolvedFromCwd = resolveDefaultRootWorkDir({
          env: { HOME: homeDir, LEAF_DATA_DIR: dataDir },
          settingsPath,
          dataDir,
        });
        assert.equal(resolvedFromCwd, fs.realpathSync(gitRepo));

        const kernel = await startKernel(
          {
            stateDbPath: path.join(dataDir, 'state.db'),
            tracesDir: path.join(dataDir, 'traces'),
            socketPath: path.join(tmp, 'k-git.sock'),
            disableTimers: true,
            bootstrapRootActor: true,
            bootstrapDataDir: dataDir,
            bootstrapSettingsPath: settingsPath,
          },
          { HOME: homeDir, LEAF_DATA_DIR: dataDir, LEAF_TEST_FAST_SQLITE: '1' },
        );
        try {
          const root = kernel.db.raw
            .prepare(`SELECT work_dir FROM actors WHERE kind = 'root'`)
            .get() as { work_dir: string | null } | undefined;
          assert.equal(root?.work_dir, fs.realpathSync(gitRepo));
        } finally {
          await kernel.stop();
        }
      } finally {
        process.chdir(prevCwd);
      }

      // 2. Subdirectory inside Git repo, .git file worktree, and non-Git Cargo project via LEAF_LAUNCH_CWD
      for (const candidate of [gitSubdir, worktreeRepo, cargoProject]) {
        assert.equal(
          resolveDefaultRootWorkDir({
            env: { HOME: homeDir, LEAF_DATA_DIR: dataDir, LEAF_LAUNCH_CWD: candidate },
            settingsPath,
            dataDir,
          }),
          fs.realpathSync(candidate),
        );
      }

      // 3. Precedence: settings.json workspaceDir (#1) > LEAF_WORKSPACE_DIR (#2) > launch project (#3)
      assert.equal(
        resolveDefaultRootWorkDir({
          env: {
            HOME: homeDir,
            LEAF_DATA_DIR: dataDir,
            LEAF_WORKSPACE_DIR: envOverrideDir,
            LEAF_LAUNCH_CWD: gitRepo,
          },
          settingsPath,
          dataDir,
        }),
        fs.realpathSync(envOverrideDir),
      );
      fs.writeFileSync(settingsPath, JSON.stringify({ onboardingCompleted: true, workspaceDir: savedDir }), 'utf8');
      assert.equal(
        resolveDefaultRootWorkDir({
          env: {
            HOME: homeDir,
            LEAF_DATA_DIR: dataDir,
            LEAF_WORKSPACE_DIR: envOverrideDir,
            LEAF_LAUNCH_CWD: gitRepo,
          },
          settingsPath,
          dataDir,
        }),
        fs.realpathSync(savedDir),
      );

      // 4. Excludes Leaf's own runtime/install root, subdirectories of Leaf's repo, $HOME, os.tmpdir(),
      //    protected dataDir, non-project empty dir, and LEAF_ISOLATED_INSTANCE=1
      fs.writeFileSync(settingsPath, JSON.stringify({ onboardingCompleted: true }), 'utf8');
      for (const rejected of [
        REPO_ROOT,
        path.join(REPO_ROOT, 'packages', 'kernel'),
        homeDir,
        os.tmpdir(),
        dataDir,
        emptyDir,
      ]) {
        assert.equal(
          resolveDefaultRootWorkDir({
            env: { HOME: homeDir, LEAF_DATA_DIR: dataDir, LEAF_LAUNCH_CWD: rejected },
            settingsPath,
            dataDir,
          }),
          path.join(dataDir, 'workspace'),
          `expected fallback for rejected launch cwd: ${rejected}`,
        );
      }
      assert.equal(
        resolveDefaultRootWorkDir({
          env: {
            HOME: homeDir,
            LEAF_DATA_DIR: dataDir,
            LEAF_LAUNCH_CWD: gitRepo,
            LEAF_ISOLATED_INSTANCE: '1',
          },
          settingsPath,
          dataDir,
        }),
        path.join(dataDir, 'workspace'),
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('reconciles an idle data-dir fallback root to a later launched project and persists the binding', async () => {
    const tmp = makeTmpDir('leaf-launch-project-reconcile-');
    const homeDir = path.join(tmp, 'home');
    const dataDir = path.join(tmp, 'data');
    const settingsPath = path.join(dataDir, 'settings.json');
    const stateDbPath = path.join(dataDir, 'state.db');
    const socketPath = path.join(tmp, 'kernel.sock');
    const project = path.join(homeDir, 'projects', 'later-app');
    fs.mkdirSync(project, { recursive: true });
    fs.mkdirSync(path.join(project, '.git'), { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    try {
      const first = await startKernel(
        {
          stateDbPath,
          tracesDir: path.join(dataDir, 'traces'),
          socketPath,
          disableTimers: true,
          bootstrapRootActor: true,
          bootstrapDataDir: dataDir,
          bootstrapSettingsPath: settingsPath,
        },
        { HOME: homeDir, LEAF_DATA_DIR: dataDir, LEAF_TEST_FAST_SQLITE: '1', LEAF_ISOLATED_INSTANCE: '1' },
      );
      try {
        const root = first.db.raw.prepare(`SELECT status, work_dir FROM actors WHERE kind = 'root'`).get() as { status: string; work_dir: string };
        assert.equal(root.status, 'idle');
        assert.equal(root.work_dir, path.join(dataDir, 'workspace'));
      } finally {
        await first.stop();
      }

      const second = await startKernel(
        {
          stateDbPath,
          tracesDir: path.join(dataDir, 'traces'),
          socketPath,
          disableTimers: true,
          bootstrapRootActor: true,
          bootstrapDataDir: dataDir,
          bootstrapSettingsPath: settingsPath,
        },
        { HOME: homeDir, LEAF_DATA_DIR: dataDir, LEAF_LAUNCH_CWD: project, LEAF_TEST_FAST_SQLITE: '1' },
      );
      try {
        const root = second.db.raw.prepare(`SELECT work_dir FROM actors WHERE kind = 'root'`).get() as { work_dir: string };
        assert.equal(root.work_dir, fs.realpathSync(project));
        const saved = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as { workspaceDir?: string };
        assert.equal(saved.workspaceDir, fs.realpathSync(project));
      } finally {
        await second.stop();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('reconciles an idle data-dir fallback root when dataDir traverses a symlinked ancestor', async () => {
    const tmp = makeTmpDir('leaf-launch-project-sym-reconcile-');
    const physicalRoot = path.join(tmp, 'physical');
    const aliasRoot = path.join(tmp, 'alias');
    fs.mkdirSync(physicalRoot, { recursive: true });
    fs.symlinkSync(physicalRoot, aliasRoot, 'junction');
    const homeDir = path.join(aliasRoot, 'home');
    const dataDir = path.join(aliasRoot, 'data');
    const settingsPath = path.join(dataDir, 'settings.json');
    const stateDbPath = path.join(dataDir, 'state.db');
    const socketPath = path.join(tmp, 'kernel.sock');
    const project = path.join(homeDir, 'projects', 'symlinked-app');
    fs.mkdirSync(path.join(project, '.git'), { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    try {
      const first = await startKernel(
        {
          stateDbPath,
          tracesDir: path.join(dataDir, 'traces'),
          socketPath,
          disableTimers: true,
          bootstrapRootActor: true,
          bootstrapDataDir: dataDir,
          bootstrapSettingsPath: settingsPath,
        },
        { HOME: homeDir, LEAF_DATA_DIR: dataDir, LEAF_TEST_FAST_SQLITE: '1', LEAF_ISOLATED_INSTANCE: '1' },
      );
      try {
        const root = first.db.raw.prepare(`SELECT status, work_dir FROM actors WHERE kind = 'root'`).get() as { status: string; work_dir: string };
        assert.equal(root.status, 'idle');
        assert.equal(root.work_dir, path.join(dataDir, 'workspace'));
      } finally {
        await first.stop();
      }

      const second = await startKernel(
        {
          stateDbPath,
          tracesDir: path.join(dataDir, 'traces'),
          socketPath,
          disableTimers: true,
          bootstrapRootActor: true,
          bootstrapDataDir: dataDir,
          bootstrapSettingsPath: settingsPath,
        },
        { HOME: homeDir, LEAF_DATA_DIR: dataDir, LEAF_LAUNCH_CWD: project, LEAF_TEST_FAST_SQLITE: '1' },
      );
      try {
        const root = second.db.raw.prepare(`SELECT work_dir FROM actors WHERE kind = 'root'`).get() as { work_dir: string };
        assert.equal(root.work_dir, fs.realpathSync(project));
        const saved = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as { workspaceDir?: string };
        assert.equal(saved.workspaceDir, fs.realpathSync(project));
      } finally {
        await second.stop();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('leaves a symlinked settings path untouched during automatic attachment', async () => {
    const tmp = makeTmpDir('leaf-launch-project-settings-link-');
    const homeDir = path.join(tmp, 'home');
    const dataDir = path.join(tmp, 'data');
    const settingsPath = path.join(dataDir, 'settings.json');
    const settingsTarget = path.join(tmp, 'settings-target.json');
    const stateDbPath = path.join(dataDir, 'state.db');
    const socketPath = path.join(tmp, 'kernel.sock');
    const project = path.join(homeDir, 'projects', 'later-app');
    fs.mkdirSync(project, { recursive: true });
    fs.mkdirSync(path.join(project, '.git'), { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(settingsTarget, JSON.stringify({ onboardingCompleted: true }), 'utf8');
    fs.symlinkSync(settingsTarget, settingsPath);
    try {
      const first = await startKernel(
        {
          stateDbPath,
          tracesDir: path.join(dataDir, 'traces'),
          socketPath,
          disableTimers: true,
          bootstrapRootActor: true,
          bootstrapDataDir: dataDir,
          bootstrapSettingsPath: settingsPath,
        },
        { HOME: homeDir, LEAF_DATA_DIR: dataDir, LEAF_TEST_FAST_SQLITE: '1', LEAF_ISOLATED_INSTANCE: '1' },
      );
      await first.stop();

      const second = await startKernel(
        {
          stateDbPath,
          tracesDir: path.join(dataDir, 'traces'),
          socketPath,
          disableTimers: true,
          bootstrapRootActor: true,
          bootstrapDataDir: dataDir,
          bootstrapSettingsPath: settingsPath,
        },
        { HOME: homeDir, LEAF_DATA_DIR: dataDir, LEAF_LAUNCH_CWD: project, LEAF_TEST_FAST_SQLITE: '1' },
      );
      try {
        const root = second.db.raw.prepare(`SELECT work_dir FROM actors WHERE kind = 'root'`).get() as { work_dir: string };
        assert.equal(root.work_dir, path.join(dataDir, 'workspace'));
        assert.equal(fs.lstatSync(settingsPath).isSymbolicLink(), true);
        assert.equal(fs.readFileSync(settingsTarget, 'utf8'), JSON.stringify({ onboardingCompleted: true }));
      } finally {
        await second.stop();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
