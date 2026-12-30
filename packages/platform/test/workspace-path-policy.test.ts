import assert from 'node:assert/strict';
import { execFile as execFileCb, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import {
  WriteScopeViolationError,
  assertWithinWriteScope,
  assertWorkDirWithinWriteScope,
  checkCommitMergedIntoRepoTargets,
  checkForbiddenWorkspacePath,
  formatUnsafeRemoteWorkspaceRootMessage,
  hasWritableScope,
  isBareTempRootPath,
  isFilesystemRootPath,
  isForeignWindowsPathOnPosix,
  isMacosTccProtectedPath,
  isManagedWorktreePath,
  isSameOrWithinDir,
  matchUnsafeRemoteWorkspaceRoot,
  normalizePathForCompare,
  normalizeSubdirWriteScope,
  normalizeWriteScopes,
  parseStrictWorkspaceDirInput,
  readSafeConfiguredSettingsWorkspaceDir,
  resolveActorManagedWorktree,
  resolveProjectedRealpath,
  resolveSafeWorkspaceDir,
  safeRealpath,
  safeRealpathOrResolve,
  siblingLeafWorktreesDir,
  buildForbiddenWorktreeContainerDirs,
  discoverHomeXwtWorktreeContainers,
  isCommitAncestorOfRef,
  isDiscoveredWorktreeContainer,
  isSafeWorktreeContainerDir,
  listManagedLeafBranchRefs,
  listWorktreeCheckedOutBranches,
  parseWorktreeArchiveRefsOutput,
  resolveRepoMergeTargetRefs,
  validateWorkspaceDirCandidate,
  type WorkspacePathCheckOptions,
} from '../src/index.ts';
import {
  parseActorWorkspaceBindingJson,
  validateActorWorkspaceBinding,
} from '../src/workspace-binding.ts';
import { useTempDirs } from './helpers/tmp.ts';

const VALID_OID_LOWER = 'a31f9c2d4e5f60718293a4b5c6d7e8f901234567';
const VALID_OID_UPPER = VALID_OID_LOWER.toUpperCase();

describe('workspace-path-policy SSOT (@leaf/platform)', () => {
  const { makeTempDir } = useTempDirs('leaf-wpp-');
  it('normalizes paths, checks directory containment, roots, bare temp roots, and foreign Windows paths on POSIX', () => {
    assert.equal(normalizePathForCompare('/a/b///'), process.platform === 'darwin' || process.platform === 'win32' ? '/a/b' : '/a/b');
    assert.equal(normalizePathForCompare('/'), '/');

    assert.equal(isSameOrWithinDir('/tmp/example-workspace/data/sub', '/tmp/example-workspace/data'), true);
    assert.equal(isSameOrWithinDir('/tmp/example-workspace/data', '/tmp/example-workspace/data'), true);
    assert.equal(isSameOrWithinDir('/tmp/example-workspace/data-other', '/tmp/example-workspace/data'), false);

    assert.equal(isFilesystemRootPath('/'), true);
    assert.equal(isFilesystemRootPath('///'), true);
    assert.equal(isFilesystemRootPath('C:\\'), true);
    assert.equal(isFilesystemRootPath('\\\\?\\C:\\'), true);
    assert.equal(isFilesystemRootPath('/tmp/sub'), false);

    assert.equal(isBareTempRootPath('/tmp'), true);
    assert.equal(isBareTempRootPath('/var/tmp'), true);
    assert.equal(isBareTempRootPath(os.tmpdir()), true);
    assert.equal(isBareTempRootPath(path.join(os.tmpdir(), 'leaf-specific-subdir')), false);

    if (process.platform !== 'win32') {
      assert.equal(isForeignWindowsPathOnPosix('C:\\Users\\alice\\work'), true);
      assert.equal(isForeignWindowsPathOnPosix('\\\\server\\share\\dir'), true);
      assert.equal(isForeignWindowsPathOnPosix('\\\\?\\C:\\work'), true);
      assert.equal(isForeignWindowsPathOnPosix('//?/C:/work'), true);
      assert.equal(isForeignWindowsPathOnPosix('/Users/alice/work'), false);
    }
  });

  it('parseStrictWorkspaceDirInput rejects invalid types, empty, control chars, relative segments, bare ~, and foreign Windows paths on POSIX', () => {
    const fakeHome = path.join(os.tmpdir(), 'leaf-wpp-home');

    const badInputs: unknown[] = [
      null,
      123,
      '',
      '   ',
      '/tmp/ok\x00bad',
      '/tmp/ok\nbad',
      '~',
      '~/',
      '~\\',
      '~/..',
      '~/a/../b',
      '~/./a',
      'relative/path',
      '../escape',
      '/tmp/a/../b',
      '/tmp/./a',
    ];
    if (process.platform !== 'win32') {
      const relative = parseStrictWorkspaceDirInput('relative/path', fakeHome);
      assert.equal(relative.ok, false);
      assert.equal(relative.reason, '请输入完整路径，如 ~/LeafAgent');
      badInputs.push('C:\\Users\\alice\\work', '\\\\server\\share\\work', '//?/C:/work');
    }

    for (const input of badInputs) {
      const parsed = parseStrictWorkspaceDirInput(input, fakeHome);
      assert.equal(parsed.ok, false, `must reject input=${JSON.stringify(input)}`);
      assert.ok(parsed.reason.length > 0, `must include Chinese reason for ${JSON.stringify(input)}`);
    }

    const tildeRes = parseStrictWorkspaceDirInput('~/LeafAgent', fakeHome);
    assert.equal(tildeRes.ok, true);
    assert.equal(tildeRes.resolved, path.resolve(fakeHome, 'LeafAgent'));

    if (process.platform !== 'win32') {
      const absRes = parseStrictWorkspaceDirInput('/var/tmp/my-workspace', fakeHome);
      assert.equal(absRes.ok, true);
      assert.equal(absRes.resolved, '/var/tmp/my-workspace');
    }
  });

  it('enforces protectedDirs, external forbiddenSubtreeDirs (traces/uploads/attachments), exemptSubdirs, and symlink projection', () => {
    const tmp = makeTempDir('leaf-wpp-sec-');
    const fakeHome = path.join(tmp, 'home');
    const dataDir = path.join(tmp, 'data');
    const externalTracesDir = path.join(tmp, 'external-traces');
    const externalUploadsDir = path.join(tmp, 'external-uploads');
    const safeWs = path.join(tmp, 'safe-ws');
    const fallbackWs = path.join(dataDir, 'workspace');
    for (const dir of [fakeHome, dataDir, externalTracesDir, externalUploadsDir, safeWs, fallbackWs]) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const linkToTraces = path.join(tmp, 'link-to-traces');
    const danglingLink = path.join(tmp, 'dangling-link');
    const loopA = path.join(tmp, 'loop-a');
    const loopB = path.join(tmp, 'loop-b');
    fs.symlinkSync(externalTracesDir, linkToTraces);
    fs.symlinkSync('/etc/nonexistent-wpp-target', danglingLink);
    fs.symlinkSync(loopB, loopA);
    fs.symlinkSync(loopA, loopB);

    const opts: WorkspacePathCheckOptions = {
      home: fakeHome,
      protectedDirs: [dataDir],
      forbiddenSubtreeDirs: [externalTracesDir, externalUploadsDir],
      exemptSubdirs: [fallbackWs],
    };

    const projects = path.join(dataDir, 'workspaces');
    fs.mkdirSync(projects);
    for (const candidate of [projects, path.join(projects, 'project', 'src')]) {
      assert.equal(validateWorkspaceDirCandidate(candidate, opts).ok, true);
      assert.equal(validateWorkspaceDirCandidate(candidate, { ...opts, exemptSubdirs: [] }).ok, false);
    }
    const nestedState = path.join(projects, 'private');
    assert.equal(validateWorkspaceDirCandidate(path.join(nestedState, 'child'), {
      ...opts, protectedDirs: [dataDir, nestedState],
    }).ok, false);
    const linkToData = path.join(projects, 'link');
    fs.symlinkSync(dataDir, linkToData);

    for (const bad of [
      path.join(linkToData, 'state.db'),
      path.join(projects, '.ssh'),
      path.join(dataDir, 'workspaces-other'),
      path.join(dataDir, 'state.db'),
      externalTracesDir,
      path.join(externalTracesDir, 'run-1'),
      externalUploadsDir,
      tmp,
      linkToTraces,
      path.join(linkToTraces, 'child'),
      danglingLink,
      path.join(danglingLink, 'child'),
      loopA,
      path.join(loopA, 'child'),
      dataDir,
      path.join(dataDir, 'backups'),
      path.join(dataDir, 'workspace-other'),
      fakeHome,
      path.dirname(fakeHome),
      '/',
      '/etc',
      '/tmp',
      os.tmpdir(),
      path.join(fakeHome, '.ssh'),
    ]) {
      assert.equal(validateWorkspaceDirCandidate(bad, opts).ok, false, `validateWorkspaceDirCandidate must reject ${bad}`);
    }

    const danglingProj = resolveProjectedRealpath(path.join(danglingLink, 'child'));
    assert.equal(danglingProj.ok, false);
    assert.match(danglingProj.reason, /符号链接/);

    const loopProj = resolveProjectedRealpath(loopA);
    assert.equal(loopProj.ok, false);
    assert.match(loopProj.reason, /符号链接/);

    assert.equal(checkForbiddenWorkspacePath(safeWs, opts), null);
    assert.equal(validateWorkspaceDirCandidate(safeWs, opts).ok, true);
    assert.equal(validateWorkspaceDirCandidate(fallbackWs, opts).ok, true);
    assert.equal(safeRealpath(safeWs), fs.realpathSync(safeWs));
  });

  it('readSafeConfiguredSettingsWorkspaceDir differentiates read-only (gateway) vs ensureExists (kernel bootstrap) semantics', () => {
    const tmp = makeTempDir('leaf-wpp-read-');
    const fakeHome = path.join(tmp, 'home');
    const dataDir = path.join(tmp, 'data');
    const externalTraces = path.join(tmp, 'custom-traces');
    const missingWs = path.join(tmp, 'new-workspace');
    const regularFile = path.join(tmp, 'not-a-dir.txt');
    const settingsPath = path.join(dataDir, 'settings.json');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(regularFile, 'plain file\n', 'utf8');

    const opts: WorkspacePathCheckOptions = {
      home: fakeHome,
      protectedDirs: [dataDir],
      forbiddenSubtreeDirs: [externalTraces],
      exemptSubdirs: [path.join(dataDir, 'workspace')],
    };

    fs.writeFileSync(settingsPath, JSON.stringify({ workspaceDir: missingWs }), 'utf8');
    assert.equal(readSafeConfiguredSettingsWorkspaceDir(settingsPath, opts), path.resolve(missingWs));
    assert.equal(fs.existsSync(missingWs), false, 'read-only mode must NOT mkdirSync');

    const ensuredResult = readSafeConfiguredSettingsWorkspaceDir(settingsPath, opts, {
      ensureExists: true,
      resolveCanonical: true,
    });
    assert.equal(ensuredResult, fs.realpathSync(missingWs));
    assert.equal(fs.existsSync(missingWs), true, 'ensureExists mode must create directory');

    fs.writeFileSync(settingsPath, JSON.stringify({ workspaceDir: regularFile }), 'utf8');
    assert.equal(readSafeConfiguredSettingsWorkspaceDir(settingsPath, opts), null);
    assert.equal(readSafeConfiguredSettingsWorkspaceDir(settingsPath, opts, { ensureExists: true }), null);

    fs.writeFileSync(settingsPath, JSON.stringify({ workspaceDir: externalTraces }), 'utf8');
    assert.equal(readSafeConfiguredSettingsWorkspaceDir(settingsPath, opts), null);
    assert.equal(readSafeConfiguredSettingsWorkspaceDir(settingsPath, opts, { ensureExists: true }), null);
    assert.equal(fs.existsSync(externalTraces), false, 'forbidden external tracesDir must never be created');

    const symlinkSettings = path.join(tmp, 'settings-link.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ workspaceDir: missingWs }), 'utf8');
    fs.symlinkSync(settingsPath, symlinkSettings);
    assert.equal(readSafeConfiguredSettingsWorkspaceDir(symlinkSettings, opts), null);

    assert.equal(
      resolveSafeWorkspaceDir(missingWs, opts, { ensureExists: false, resolveCanonical: false }),
      path.resolve(missingWs),
    );
  });

  it('isManagedWorktreePath enforces Linux UID temp roots, ancestor protection, and ..-prefixed boundary checks', () => {
    if (process.platform === 'linux' && process.getuid) {
      const uid = process.getuid();
      for (const parent of ['/var/tmp', os.tmpdir()]) {
        const base = path.join(parent, `leaf-worktrees-${uid}`);
        assert.equal(isManagedWorktreePath(base, {}), false);
        assert.equal(isManagedWorktreePath(path.join(base, 'worker'), {}), true);
        assert.equal(isManagedWorktreePath(path.join(parent, `leaf-worktrees-${uid + 1}`, 'worker'), {}), false);
      }
    }

    const rejectedCases: ReadonlyArray<readonly [string, NodeJS.ProcessEnv]> = [
      ['/var/tmp/leaf-worktrees/team', { LEAF_WORKTREE_BASE_DIR: '/var/tmp/leaf-worktrees/team/..managed' }],
      ['/var/tmp/leaf-worktrees/team', { LEAF_WORKTREE_BASE_DIR: '/var/tmp/leaf-worktrees/team/..managed/sub' }],
      ['/var/tmp/leaf-worktrees/team', { LEAF_WORKTREE_BASE_DIR: '/var/tmp/leaf-worktrees/team/.../managed' }],
      ['/var/tmp/leaf-worktrees/team', { LEAF_COMMAND_WORKTREE_ROOT: '/var/tmp/leaf-worktrees/team/..cmd-managed' }],
      ['/var/tmp/leaf-worktrees', { LEAF_WORKTREE_BASE_DIR: '/var/tmp/leaf-worktrees/..managed' }],
      ['/var/tmp/leaf-worktrees/team/..managed', { LEAF_WORKTREE_BASE_DIR: '/var/tmp/leaf-worktrees/team/..managed' }],
      ['/tmp/wtbase', { LEAF_WORKTREE_BASE_DIR: '/tmp/wtbase' }],
      ['/tmp/wtbase/..', { LEAF_WORKTREE_BASE_DIR: '/tmp/wtbase' }],
      ['/tmp/wtbase/../other', { LEAF_WORKTREE_BASE_DIR: '/tmp/wtbase' }],
      ['/tmp/wtbase/../..wt', { LEAF_WORKTREE_BASE_DIR: '/tmp/wtbase' }],
      ['/tmp/..wt', { LEAF_WORKTREE_BASE_DIR: '/tmp/wtbase' }],
      ['/tmp/wtbase2/wt1', { LEAF_WORKTREE_BASE_DIR: '/tmp/wtbase' }],
      ['/tmp/wtbase2/..wt', { LEAF_WORKTREE_BASE_DIR: '/tmp/wtbase' }],
      ['/tmp/wtbase/sub/../..', { LEAF_WORKTREE_BASE_DIR: '/tmp/wtbase' }],
    ];
    for (const [target, env] of rejectedCases) {
      assert.equal(isManagedWorktreePath(target, env), false, `Expected false for ${target}`);
    }

    const acceptedCases: ReadonlyArray<readonly [string, NodeJS.ProcessEnv]> = [
      ['/tmp/wtbase/..wt', { LEAF_WORKTREE_BASE_DIR: '/tmp/wtbase' }],
      ['/tmp/wtbase/..wt/', { LEAF_WORKTREE_BASE_DIR: '/tmp/wtbase' }],
      ['/tmp/wtbase/..wt/nested', { LEAF_WORKTREE_BASE_DIR: '/tmp/wtbase' }],
      ['/tmp/wtbase/...', { LEAF_WORKTREE_BASE_DIR: '/tmp/wtbase' }],
      ['/tmp/wtbase/sub/../..wt', { LEAF_WORKTREE_BASE_DIR: '/tmp/wtbase' }],
      ['/tmp/cmdbase/..wt', { LEAF_COMMAND_WORKTREE_ROOT: '/tmp/cmdbase' }],
      ['/var/tmp/leaf-worktrees/..wt', {}],
      ['/var/tmp/leaf-worktrees/team/..managed/..wt', { LEAF_WORKTREE_BASE_DIR: '/var/tmp/leaf-worktrees/team/..managed' }],
    ];
    for (const [target, env] of acceptedCases) {
      assert.equal(isManagedWorktreePath(target, env), true, `Expected true for ${target}`);
    }

    if (process.platform !== 'win32') {
      assert.equal(
        isManagedWorktreePath('/var/tmp/leaf-worktrees/team', { LEAF_WORKTREE_BASE_DIR: '/var/tmp/leaf-worktrees/team/..\\managed' }),
        false,
      );
      assert.equal(isManagedWorktreePath('/tmp/wtbase/..\\wt', { LEAF_WORKTREE_BASE_DIR: '/tmp/wtbase' }), true);
    }

    assert.equal(
      resolveActorManagedWorktree({ workDir: '/var/tmp/leaf-worktrees/team' }, { LEAF_WORKTREE_BASE_DIR: '/var/tmp/leaf-worktrees/team/..managed' }),
      null,
    );
    assert.deepEqual(
      resolveActorManagedWorktree({ workDir: '/tmp/wtbase/..wt' }, { LEAF_WORKTREE_BASE_DIR: '/tmp/wtbase' }),
      { worktreePath: '/tmp/wtbase/..wt' },
    );

    const tmpDir = makeTempDir('leaf-wt-');
    const teamDir = path.join(tmpDir, 'leaf-worktrees', 'team');
    const managedBase = path.join(teamDir, '..managed');
    const validWt = path.join(managedBase, '..wt');
    const siblingWt = path.join(tmpDir, 'leaf-worktrees', '..sibling');
    fs.mkdirSync(validWt, { recursive: true });
    fs.mkdirSync(siblingWt, { recursive: true });
    const env: NodeJS.ProcessEnv = { LEAF_WORKTREE_BASE_DIR: managedBase };
    assert.equal(isManagedWorktreePath(teamDir, env), false);
    assert.equal(isManagedWorktreePath(managedBase, env), false);
    assert.equal(isManagedWorktreePath(validWt, env), true);
    assert.equal(isManagedWorktreePath(siblingWt, env), true);
  });

  it('ActorWorkspaceBinding validates, normalizes, and round-trips baseOid while rejecting malformed inputs and non-worktree kinds', () => {
    const validated = validateActorWorkspaceBinding({
      kind: 'worktree',
      id: 'w-1',
      root: '/tmp/wt/w-1',
      repo: '/tmp/repo',
      branch: 'leaf/w-1',
      writeScope: ['packages/cli/**'],
      baseOid: `  ${VALID_OID_UPPER}  `,
      createdAt: 1700000000000,
    });
    assert.equal(validated.kind, 'worktree');
    assert.equal(validated.baseOid, VALID_OID_LOWER);

    const parsed = parseActorWorkspaceBindingJson(JSON.stringify(validated));
    assert.ok(parsed && parsed.kind === 'worktree');
    assert.equal(parsed.baseOid, VALID_OID_LOWER);
    assert.equal(parsed.branch, 'leaf/w-1');

    const legacy = { kind: 'worktree', id: 'w-legacy', root: '/tmp/wt/w-legacy', repo: '/tmp/repo', branch: 'leaf/w-legacy', writeScope: ['.'] };
    const validatedLegacy = validateActorWorkspaceBinding(legacy);
    assert.equal(validatedLegacy.kind, 'worktree');
    assert.equal('baseOid' in validatedLegacy, false);
    const parsedLegacy = parseActorWorkspaceBindingJson(JSON.stringify(legacy));
    assert.ok(parsedLegacy && parsedLegacy.kind === 'worktree' && parsedLegacy.baseOid === undefined);

    const badValues: unknown[] = [
      '', '   ', 'a31f9c2', 'main', 'HEAD', `${VALID_OID_LOWER}a`, VALID_OID_LOWER.slice(0, 39),
      'g'.repeat(40), `${VALID_OID_LOWER.slice(0, 39)}\0`, 12345, null, {},
    ];
    for (const bad of badValues) {
      const candidate = { kind: 'worktree', id: 'w-bad', root: '/tmp/wt/w-bad', repo: '/tmp/repo', branch: 'leaf/w-bad', writeScope: ['.'], baseOid: bad };
      assert.throws(
        () => validateActorWorkspaceBinding(candidate),
        (err: unknown) => err instanceof Error && (err as Error & { code?: string }).code === 'INVALID_ARGUMENT' && /Invalid workspace\.baseOid/.test(err.message),
      );
      assert.equal(parseActorWorkspaceBindingJson(JSON.stringify(candidate)), null);
    }

    const dirBinding = validateActorWorkspaceBinding({ kind: 'dir', root: '/tmp/repo', baseOid: VALID_OID_LOWER });
    assert.equal(dirBinding.kind, 'dir');
    assert.equal('baseOid' in dirBinding, false);

    const noneBinding = validateActorWorkspaceBinding({ kind: 'none', baseOid: VALID_OID_LOWER });
    assert.equal(noneBinding.kind, 'none');
    assert.equal('baseOid' in noneBinding, false);
  });

  it('identifies macOS TCC-protected paths without touching the filesystem', () => {
    const homeDir = '/Users/alice';
    for (const prefix of ['/tmp', '/var']) {
      const aliasHome = { homeDir: prefix + '/Café', platform: 'darwin' as const };
      for (const volume of ['', '/System/Volumes/Data']) {
        assert.equal(isMacosTccProtectedPath(volume + '/private' + prefix + '/CAFE\u0301/Documents/repo', aliasHome), true);
      }
    }
    const protectedCases = [
      '/Users/alice/Desktop',
      '/Users/alice/Desktop/scratch-repo',
      '/Users/alice/documents/GitHub/demo',
      '/Users/alice/Downloads/archive/proj',
      '/Users/alice/Pictures/Photos Library.photoslibrary',
      '/Users/alice/Movies/clips',
      '/Users/alice/Music/beats',
      '/Users/alice/Library/Mobile Documents/com~apple~CloudDocs/proj',
      '/Users/alice/Library/CloudStorage/GoogleDrive-alice/proj',
      '/Users/alice/code/../Documents/sneaky',
      '~/Downloads/repo',
      '/System/Volumes/Data/Users/alice/Documents/firmlinked',
      '/Volumes',
      '/Volumes/ExternalSSD/repo',
      '/volumes/usb-drive/work',
    ];
    for (const p of protectedCases) {
      assert.equal(
        isMacosTccProtectedPath(p, { homeDir, platform: 'darwin' }),
        true,
        `expected darwin TCC guard to block: ${p}`,
      );
      assert.equal(
        isMacosTccProtectedPath(p, { homeDir, platform: 'linux' }),
        false,
        `expected non-darwin platform not to block: ${p}`,
      );
    }

    const safeCases = [
      '/Users/alice/code/leaf-vnext',
      '/Users/alice/Projects/app',
      '/Users/alice/Documents-work/repo',
      '/Users/alice/DesktopApp/repo',
      '/Users/alice/Library/Application Support/Cursor/User/globalStorage',
      '/Volumes2/data',
      '',
      '   ',
    ];
    for (const p of safeCases) {
      assert.equal(
        isMacosTccProtectedPath(p, { homeDir, platform: 'darwin' }),
        false,
        `expected darwin TCC guard to allow: ${p}`,
      );
    }
  });

  it('forbids system roots and their physical targets without rejecting user subdirectories', t => {
    if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] POSIX system directories');
    const tmp = makeTempDir();
    const env = { HOME: path.join(tmp, 'home'), TMPDIR: tmp };
    const forbidden = buildForbiddenWorktreeContainerDirs(env);
    for (const root of ['/etc', '/private/etc', '/private', '/var', '/private/var', '/tmp', '/private/tmp',
      '/usr', '/bin', '/sbin', '/lib', '/lib64', '/opt', '/dev', '/proc', '/sys', '/run',
      '/System', '/Library', '/Applications', '/Users', '/Volumes', '/cores']) {
      assert.ok(forbidden.has(root), root);
      assert.ok(forbidden.has(safeRealpathOrResolve(root)), root);
    }
    const link = path.join(tmp, 'etc-link');
    fs.symlinkSync('/etc', link);
    assert.ok(forbidden.has(safeRealpathOrResolve(link)));
    const data = path.join(tmp, 'data');
    fs.mkdirSync(data);
    assert.ok(isSafeWorktreeContainerDir(data, env));
    assert.ok(!forbidden.has('/Users/example/.local/share/leaf'));

    // Model /etc resolving to a deeper directory even on hosts where it is a real directory.
    const physical = path.join(tmp, '__fake_private', 'etc');
    fs.mkdirSync(physical, { recursive: true });
    const alias = path.join(tmp, 'alias');
    fs.symlinkSync(physical, alias);
    const realpath = fs.realpathSync;
    t.mock.method(fs, 'realpathSync', (file: fs.PathLike, ...args: unknown[]) =>
      Reflect.apply(realpath, fs, [file === '/etc' ? physical : file, ...args]));
    assert.ok(buildForbiddenWorktreeContainerDirs(env).has(safeRealpathOrResolve(alias)));
    assert.equal(isSafeWorktreeContainerDir(physical, env), false);
  });

  it('shared worktree-gc-scan helpers enforce container fencing, HOME/xwt discovery, and refs/heads/leaf/-only scanning', async () => {
    const tmp = makeTempDir();
    const fakeHome = path.join(tmp, 'home');
    const fakeTmp = path.join(tmp, 'tmp');
    const repoDir = path.join(tmp, 'projects', 'demo');
    const xwtContainer = path.join(fakeHome, 'xwt', 'demo');
    const xwtGitRepo = path.join(fakeHome, 'xwt', 'actual-repo');
    const xwtHidden = path.join(fakeHome, 'xwt', '.hidden');
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    fs.mkdirSync(xwtContainer, { recursive: true });
    fs.mkdirSync(path.join(xwtGitRepo, '.git'), { recursive: true });
    fs.mkdirSync(xwtHidden, { recursive: true });
    fs.mkdirSync(fakeTmp, { recursive: true });

    const env: NodeJS.ProcessEnv = {
      HOME: fakeHome,
      TMPDIR: fakeTmp,
      LEAF_REPO_DIR: repoDir,
    };
    const forbidden = buildForbiddenWorktreeContainerDirs(env);
    assert.equal(forbidden.has(safeRealpathOrResolve(fakeHome)), true);
    assert.equal(forbidden.has(safeRealpathOrResolve(path.join(fakeHome, 'xwt'))), true);
    assert.equal(forbidden.has(safeRealpathOrResolve(fakeTmp)), true);
    assert.equal(forbidden.has(safeRealpathOrResolve(repoDir)), true);

    assert.equal(isSafeWorktreeContainerDir(fakeHome, env), false);
    assert.equal(isSafeWorktreeContainerDir(path.join(fakeHome, 'xwt'), env), false);
    assert.equal(isSafeWorktreeContainerDir(xwtGitRepo, env), false);
    assert.equal(isSafeWorktreeContainerDir(xwtContainer, env), true);
    assert.deepEqual(discoverHomeXwtWorktreeContainers(env, true), [safeRealpathOrResolve(xwtContainer)]);
    assert.deepEqual(discoverHomeXwtWorktreeContainers({}, true), []);

    assert.equal(isDiscoveredWorktreeContainer(path.join(tmp, 'projects', '.leaf-worktrees')), true);
    assert.equal(isDiscoveredWorktreeContainer(xwtContainer), true);
    assert.equal(isDiscoveredWorktreeContainer(repoDir), false);
    assert.equal(
      siblingLeafWorktreesDir(repoDir),
      path.join(path.dirname(safeRealpathOrResolve(repoDir)), '.leaf-worktrees'),
    );

    const seenArgs: string[][] = [];
    const runGit = async (_cwd: string, args: readonly string[]) => {
      seenArgs.push([...args]);
      if (args[0] === 'worktree') {
        return { stdout: 'worktree /repo\nbranch refs/heads/main\n\nworktree /wt\nbranch refs/heads/leaf/w1/head\n' };
      }
      if (args[0] === 'for-each-ref') {
        return { stdout: `refs/heads/leaf/w1/head\x01leaf/w1/head\x01${VALID_OID_LOWER}\n` };
      }
      if (args[0] === 'merge-base') {
        if (args[2] === 'ahead-sha') throw Object.assign(new Error('not ancestor'), { code: 1 });
        return { stdout: '' };
      }
      return { stdout: '' };
    };

    const checkedOut = await listWorktreeCheckedOutBranches(repoDir, runGit);
    assert.deepEqual([...checkedOut].sort(), ['leaf/w1/head', 'main']);
    const refs = await listManagedLeafBranchRefs(repoDir, runGit);
    assert.deepEqual(refs, [{ ref: 'refs/heads/leaf/w1/head', branch: 'leaf/w1/head', sha: VALID_OID_LOWER }]);
    assert.deepEqual(seenArgs[1], [
      'for-each-ref',
      '--format=%(refname)%01%(refname:short)%01%(objectname)',
      'refs/heads/leaf/',
    ]);
    assert.equal(await isCommitAncestorOfRef(repoDir, VALID_OID_LOWER, 'refs/heads/main', runGit), 'ancestor');
    assert.equal(await isCommitAncestorOfRef(repoDir, 'ahead-sha', 'refs/heads/main', runGit), 'not_ancestor');

    const archives = parseWorktreeArchiveRefsOutput(
      '/repo',
      `refs/leaf/archive/w1-20260101T000000Z\x01${VALID_OID_LOWER}\x011700000000\x01archive\nLeaf-Archive-Created-At: 2026-01-01T00:00:00.000Z\nLeaf-Archive-Expires-At: 2026-01-02T00:00:00.000Z\0`,
      Date.parse('2026-01-03T00:00:00.000Z'),
    );
    assert.equal(archives.length, 1);
    assert.equal(archives[0]?.expired, true);
  });

  it('matchUnsafeRemoteWorkspaceRoot rejects bare shared temp roots, symlinks to temp roots, and filesystem roots while allowing dedicated subdirs', () => {
    const tmp = makeTempDir('leaf-wpp-remote-root-');
    const dedicatedSubdir = path.join(tmp, 'dedicated-task');
    fs.mkdirSync(dedicatedSubdir, { recursive: true });

    for (const root of ['/', '///', 'C:\\', 'C:/', '\\\\?\\C:\\', '\\\\.\\C:\\', '\\\\server\\share', '\\\\?\\UNC\\server\\share']) {
      const m = matchUnsafeRemoteWorkspaceRoot(root);
      assert.equal(m?.kind, 'filesystem_root', `Expected filesystem_root for ${JSON.stringify(root)}`);
      const msg = formatUnsafeRemoteWorkspaceRootMessage(root, m!);
      assert.match(msg, /filesystem root/i);
      assert.match(msg, /dedicated subdirectory/i);
    }

    for (const sysRoot of ['/var', '/var/', '/var/.', '/private/var', '/etc', '/proc', '/sys', '/run', '/var/run']) {
      const m = matchUnsafeRemoteWorkspaceRoot(sysRoot);
      assert.equal(m?.kind, 'system_root', `Expected system_root for ${JSON.stringify(sysRoot)}`);
      const msg = formatUnsafeRemoteWorkspaceRootMessage(sysRoot, m!);
      assert.match(msg, /shared system directory/i);
      assert.match(msg, /dedicated subdirectory/i);
    }

    const realTmp = fs.realpathSync(os.tmpdir());
    for (const tempRoot of ['/tmp', '/tmp/', '/tmp/.', '/tmp/sub/..', '/private/tmp', '/var/tmp', '/private/var/tmp', os.tmpdir(), realTmp]) {
      const m = matchUnsafeRemoteWorkspaceRoot(tempRoot);
      assert.equal(m?.kind, 'shared_temp_root', `Expected shared_temp_root for ${JSON.stringify(tempRoot)}`);
      const msg = formatUnsafeRemoteWorkspaceRootMessage(tempRoot, m!);
      assert.match(msg, /shared system temp root/i);
      assert.match(msg, /dedicated subdirectory/i);
    }

    // Windows %TEMP% root (with mixed case, trailing slash, or \\?\ extended prefix) is rejected while a dedicated subdir is allowed.
    const winEnv: NodeJS.ProcessEnv = { TEMP: 'C:\\Users\\dev\\AppData\\Local\\Temp' };
    for (const winTempRoot of [
      'C:\\Users\\dev\\AppData\\Local\\Temp',
      'c:/users/dev/appdata/local/temp/',
      '\\\\?\\C:\\Users\\dev\\AppData\\Local\\Temp',
    ]) {
      const m = matchUnsafeRemoteWorkspaceRoot(winTempRoot, { env: winEnv });
      assert.equal(m?.kind, 'shared_temp_root', `Expected shared_temp_root for ${JSON.stringify(winTempRoot)}`);
    }
    assert.equal(
      matchUnsafeRemoteWorkspaceRoot('C:\\Users\\dev\\AppData\\Local\\Temp\\my-isolated-proj-123', { env: winEnv }),
      null,
    );

    assert.equal(matchUnsafeRemoteWorkspaceRoot('.', { cwd: '/tmp' })?.kind, 'shared_temp_root');
    assert.equal(matchUnsafeRemoteWorkspaceRoot('.', { cwd: '/' })?.kind, 'filesystem_root');
    assert.equal(matchUnsafeRemoteWorkspaceRoot('.', { cwd: '/var' })?.kind, 'system_root');

    // Dedicated subdirectories underneath shared temp roots or /var remain allowed.
    assert.equal(matchUnsafeRemoteWorkspaceRoot(dedicatedSubdir), null);
    assert.equal(matchUnsafeRemoteWorkspaceRoot(path.join('/tmp', 'my-remote-task.123456')), null);
    assert.equal(matchUnsafeRemoteWorkspaceRoot('/var/www/my-app'), null);
    assert.equal(matchUnsafeRemoteWorkspaceRoot('/var/lib/leaf/workspaces/my-app'), null);

    if (process.platform !== 'win32') {
      const linkToTmp = path.join(tmp, 'link-to-tmp');
      fs.symlinkSync('/tmp', linkToTmp);
      const linkMatch = matchUnsafeRemoteWorkspaceRoot(linkToTmp);
      assert.equal(linkMatch?.kind, 'shared_temp_root');
      assert.equal(linkMatch?.canonicalPath, fs.realpathSync('/tmp'));

      const linkToSubdir = path.join(tmp, 'link-to-dedicated');
      fs.symlinkSync(dedicatedSubdir, linkToSubdir);
      assert.equal(matchUnsafeRemoteWorkspaceRoot(linkToSubdir), null);
    }
  });

  it('normalizes monorepo subdirectory writeScope globs, negations, and cross-package paths while blocking traversal', () => {
    const tmp = makeTempDir('leaf-wpp-monorepo-scope-');
    const repo = path.join(tmp, 'repo');
    const webDir = path.join(repo, 'apps', 'web');
    const webSrc = path.join(webDir, 'src');
    const webGen = path.join(webSrc, 'generated');
    const sharedSrc = path.join(repo, 'packages', 'shared', 'src');
    fs.mkdirSync(webGen, { recursive: true });
    fs.mkdirSync(sharedSrc, { recursive: true });
    fs.writeFileSync(path.join(webSrc, 'app.ts'), 'export const app = 1;\n', 'utf8');
    fs.writeFileSync(path.join(webGen, 'auto.ts'), 'export const auto = 1;\n', 'utf8');
    fs.writeFileSync(path.join(webDir, 'package.json'), '{"name":"web"}\n', 'utf8');
    fs.writeFileSync(path.join(sharedSrc, 'util.ts'), 'export const util = 1;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'README.md'), '# Monorepo\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"mono"}\n', 'utf8');

    // Relative subdir globs map to repo-root-relative paths
    assert.deepEqual(
      normalizeSubdirWriteScope(['src/**', './src/*.ts', '*.ts', 'new-dir/**'], 'apps/web', repo, webDir),
      ['apps/web/src/**', 'apps/web/src/*.ts', 'apps/web/*.ts', 'apps/web/new-dir/**'],
    );
    // File existing in both subdir and repo root resolves to subdir; explicit `./README.md` resolves to subdir;
    // bare `README.md` existing only at repo root stays repo-root-relative.
    assert.deepEqual(
      normalizeSubdirWriteScope(['package.json', './README.md', 'README.md'], 'apps/web', repo, webDir),
      ['apps/web/package.json', 'apps/web/README.md', 'README.md'],
    );
    // Repo-root-prefixed paths are not double-prefixed; cross-package paths remain repo-root-relative
    assert.deepEqual(
      normalizeSubdirWriteScope(['apps/web/src/**', 'apps/web', 'packages/shared/**'], 'apps/web', repo, webDir),
      ['apps/web/src/**', 'apps/web', 'packages/shared/**'],
    );
    // Negations preserve `!` and normalize inner paths consistently (including brace expansion)
    assert.deepEqual(
      normalizeSubdirWriteScope(
        ['src/**', '!src/{generated,dist}/**', '!apps/web/src/secret.ts', '!packages/shared/dist/**'],
        'apps/web',
        repo,
        webDir,
      ),
      [
        'apps/web/src/**',
        '!apps/web/src/generated/**',
        '!apps/web/src/dist/**',
        '!apps/web/src/secret.ts',
        '!packages/shared/dist/**',
      ],
    );
    // Traversal and malformed negations fail closed
    for (const bad of ['../packages/shared/**', '!../outside/**', 'apps/web/../../outside/**', '!', '!   ', '!!src/**']) {
      assert.throws(() => normalizeSubdirWriteScope([bad], 'apps/web', repo, webDir), /forbidden/i, `expected rejection for ${bad}`);
    }

    // Runtime writeScope evaluation aligns with normalized subdirectory globs and negations
    const scopedWithNeg = ['apps/web/src/**', '!apps/web/src/generated/**'];
    assert.equal(assertWorkDirWithinWriteScope(repo, webDir, scopedWithNeg), fs.realpathSync(webDir));
    assert.equal(assertWorkDirWithinWriteScope(repo, webSrc, scopedWithNeg), fs.realpathSync(webSrc));
    assert.throws(() => assertWorkDirWithinWriteScope(repo, webGen, scopedWithNeg), WriteScopeViolationError);
    assert.throws(() => assertWorkDirWithinWriteScope(repo, path.join(repo, 'packages', 'shared'), scopedWithNeg), WriteScopeViolationError);

    assert.equal(assertWithinWriteScope(repo, path.join(webSrc, 'app.ts'), scopedWithNeg), fs.realpathSync(path.join(webSrc, 'app.ts')));
    assert.throws(() => assertWithinWriteScope(repo, path.join(webGen, 'auto.ts'), scopedWithNeg), WriteScopeViolationError);
    assert.throws(() => assertWithinWriteScope(repo, path.join(sharedSrc, 'util.ts'), scopedWithNeg), WriteScopeViolationError);

    // Deny-wins regardless of rule ordering
    const negFirst = ['!apps/web/src/generated/**', 'apps/web/src/**'];
    assert.throws(() => assertWithinWriteScope(repo, path.join(webGen, 'auto.ts'), negFirst), WriteScopeViolationError);
    assert.equal(assertWithinWriteScope(repo, path.join(webSrc, 'app.ts'), negFirst), fs.realpathSync(path.join(webSrc, 'app.ts')));

    // Negation-only scopes are non-writable and rejected by normalizeWriteScopes
    assert.equal(hasWritableScope(['!apps/web/src/generated/**']), false);
    assert.throws(() => assertWithinWriteScope(repo, path.join(webSrc, 'app.ts'), ['!apps/web/src/generated/**']), WriteScopeViolationError);
    assert.throws(() => assertWorkDirWithinWriteScope(repo, webDir, ['!apps/web/src/generated/**']), WriteScopeViolationError);
    assert.throws(() => normalizeWriteScopes(repo, ['!apps/web/src/generated/**']), WriteScopeViolationError);
    assert.deepEqual(normalizeWriteScopes(repo, scopedWithNeg), [fs.realpathSync(webSrc)]);
  });

  it('checkCommitMergedIntoRepoTargets detects ancestor, squash, rebase, and switched-branch merges without false positives on empty commits or detached HEAD', async () => {
    const execFile = promisify(execFileCb);
    const repo = makeTempDir('leaf-merge-detect-');
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Leaf Agent',
      GIT_AUTHOR_EMAIL: 'noreply@leafagent.app',
      GIT_COMMITTER_NAME: 'Leaf Agent',
      GIT_COMMITTER_EMAIL: 'noreply@leafagent.app',
      GIT_TERMINAL_PROMPT: '0',
    };
    const runGit = async (cwd: string, args: readonly string[]) => {
      const { stdout, stderr } = await execFile('git', ['-C', cwd, ...args], { env: gitEnv });
      return { stdout: String(stdout), stderr: String(stderr) };
    };
    const runGitWithStdin = (cwd: string, args: readonly string[], stdin: string | Buffer) =>
      new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn('git', ['-C', cwd, ...args], { env: gitEnv, stdio: ['pipe', 'pipe', 'pipe'] });
        const out: Buffer[] = [];
        const err: Buffer[] = [];
        child.stdout.on('data', (c: Buffer) => out.push(c));
        child.stderr.on('data', (c: Buffer) => err.push(c));
        child.once('error', reject);
        child.once('close', (code) => {
          if (code !== 0) reject(Object.assign(new Error(`git failed (${code})`), { code }));
          else resolve({ stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
        });
        child.stdin.end(stdin);
      });

    await runGit(repo, ['init', '-q', '-b', 'main']);
    fs.writeFileSync(path.join(repo, 'base.txt'), 'v0\n');
    await runGit(repo, ['add', 'base.txt']);
    await runGit(repo, ['commit', '-q', '-m', 'init']);

    // 1. Unmerged branch -> not_merged
    await runGit(repo, ['checkout', '-q', '-b', 'leaf/unmerged/head']);
    fs.writeFileSync(path.join(repo, 'unmerged.txt'), 'wip\n');
    await runGit(repo, ['add', 'unmerged.txt']);
    await runGit(repo, ['commit', '-q', '-m', 'unmerged']);
    const unmergedSha = (await runGit(repo, ['rev-parse', 'HEAD'])).stdout.trim();

    // 2. Empty commit -> not_merged (must never false-positive as squash)
    await runGit(repo, ['checkout', '-q', 'main']);
    await runGit(repo, ['checkout', '-q', '-b', 'leaf/empty/head']);
    await runGit(repo, ['commit', '-q', '--allow-empty', '-m', 'empty commit']);
    const emptySha = (await runGit(repo, ['rev-parse', 'HEAD'])).stdout.trim();

    // 3. Squash-merged branch followed by unrelated and same-file edits on main -> merged (squash)
    await runGit(repo, ['checkout', '-q', 'main']);
    await runGit(repo, ['checkout', '-q', '-b', 'leaf/squash/head']);
    fs.writeFileSync(path.join(repo, 'base.txt'), 'v0\nworker1\n');
    await runGit(repo, ['add', 'base.txt']);
    await runGit(repo, ['commit', '-q', '-m', 'squash 1']);
    fs.writeFileSync(path.join(repo, 'extra.txt'), 'extra\n');
    await runGit(repo, ['add', 'extra.txt']);
    await runGit(repo, ['commit', '-q', '-m', 'squash 2']);
    const squashSha = (await runGit(repo, ['rev-parse', 'HEAD'])).stdout.trim();
    await runGit(repo, ['checkout', '-q', 'main']);
    fs.writeFileSync(path.join(repo, 'unrelated.txt'), 'main work\n');
    await runGit(repo, ['add', 'unrelated.txt']);
    await runGit(repo, ['commit', '-q', '-m', 'unrelated on main']);
    await runGit(repo, ['merge', '-q', '--squash', 'leaf/squash/head']);
    await runGit(repo, ['commit', '-q', '-m', 'squash merge']);
    fs.writeFileSync(path.join(repo, 'base.txt'), 'v0\nworker1\nafter\n');
    await runGit(repo, ['add', 'base.txt']);
    await runGit(repo, ['commit', '-q', '-m', 'follow-up same file edit']);

    // 4. Rebase/cherry-pick merged branch -> merged (rebase)
    await runGit(repo, ['checkout', '-q', '-b', 'leaf/rebase/head']);
    fs.writeFileSync(path.join(repo, 'rebased.txt'), 'rebased\n');
    await runGit(repo, ['add', 'rebased.txt']);
    await runGit(repo, ['commit', '-q', '-m', 'rebase commit']);
    const rebaseSha = (await runGit(repo, ['rev-parse', 'HEAD'])).stdout.trim();
    await runGit(repo, ['checkout', '-q', 'main']);
    await runGit(repo, ['cherry-pick', rebaseSha]);

    // 5. Merged into main before switching repo HEAD to an earlier feature branch (before squash/rebase landed)
    await runGit(repo, ['checkout', '-q', '-b', 'feature-other', 'HEAD~3']);

    const targets = await resolveRepoMergeTargetRefs(repo, runGit);
    assert.deepEqual(targets.map((t) => t.ref), ['refs/heads/feature-other', 'refs/heads/main']);

    assert.equal(
      (await checkCommitMergedIntoRepoTargets(repo, unmergedSha, runGit, { excludeRef: 'refs/heads/leaf/unmerged/head', runGitWithStdin })).status,
      'not_merged',
    );
    assert.equal(
      (await checkCommitMergedIntoRepoTargets(repo, emptySha, runGit, { excludeRef: 'refs/heads/leaf/empty/head', runGitWithStdin })).status,
      'not_merged',
    );
    const squashRes = await checkCommitMergedIntoRepoTargets(repo, squashSha, runGit, {
      excludeRef: 'refs/heads/leaf/squash/head',
      runGitWithStdin,
    });
    assert.equal(squashRes.status, 'merged');
    if (squashRes.status === 'merged') {
      assert.equal(squashRes.method, 'squash');
      assert.equal(squashRes.targetRef, 'refs/heads/main');
    }
    const rebaseRes = await checkCommitMergedIntoRepoTargets(repo, rebaseSha, runGit, {
      excludeRef: 'refs/heads/leaf/rebase/head',
      runGitWithStdin,
    });
    assert.equal(rebaseRes.status, 'merged');
    if (rebaseRes.status === 'merged') {
      assert.equal(rebaseRes.targetRef, 'refs/heads/main');
    }

    // 6. Detached HEAD pointing at unmergedSha must NOT count as merged.
    await runGit(repo, ['checkout', '-q', '--detach', unmergedSha]);
    assert.equal(
      (await checkCommitMergedIntoRepoTargets(repo, unmergedSha, runGit, { excludeRef: 'refs/heads/leaf/unmerged/head', runGitWithStdin })).status,
      'not_merged',
    );
  });
});
