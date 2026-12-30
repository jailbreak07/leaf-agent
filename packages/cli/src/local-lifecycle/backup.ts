// Workspace backup export and offline import CLI verbs (`leaf export`, `leaf import`).

import fs from 'node:fs';
import path from 'node:path';
import { withOrderedFileLocks } from '../../../platform/src/index.ts';
import { cliErrorWriter, parseStrictCliArgs } from '../cli-output.ts';
import {
  DEFAULT_PROBE_TIMEOUT_MS,
  ownerAlive,
  probeKernelSocket,
  readLocalInlineRuntimeState,
} from '../local-runtime-state.ts';
import {
  inspectLocalRuntime,
  resolveLifecycleTargets,
  sameDataDirPath,
} from './runtime-probe.ts';

function parseBackupArgs(command: 'export' | 'import', args: string[]) {
  const stderr = cliErrorWriter(args);
  const label = `leaf ${command}`;
  const parsed = parseStrictCliArgs(args, label, stderr, {
    ...(command === 'export' && { 'include-attachments': { type: 'boolean' as const }, markdown: { type: 'boolean' as const }, issue: { type: 'string' as const } }),
    'data-dir': { type: 'string' },
    'state-db': { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  }, command === 'import' ? 'allow' : command === 'export' ? 'allow' : false);
  if (!parsed) return null;
  const { values, positionals } = parsed;
  const data = typeof values['data-dir'] === 'string' ? values['data-dir'] : undefined;
  const file = typeof values['state-db'] === 'string' ? values['state-db'] : undefined;
  if (data?.trim() === '' || file?.trim() === '') {
    stderr(`${label}: Expected a non-empty workspace path.\n`);
    return null;
  }
  if (data && file) {
    stderr(`${label}: Choose either --data-dir or --state-db.\n`);
    return null;
  }
  return { data, file, positionals, values, stderr };
}

function isReadableFile(file: string): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false;
    fs.accessSync(file, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

export async function runLeafExportCli(args: string[]): Promise<number> {
  const parsed = parseBackupArgs('export', args);
  if (!parsed) return 2;
  const { values, data, stderr } = parsed;
  if (values.help) {
    process.stdout.write('leaf export [--markdown [--issue <I...>]] [--include-attachments] [--data-dir <dir> | --state-db <path>] > workspace.json\n');
    process.stdout.write('By default only records are exported. --include-attachments embeds unredacted uploads and reports as Base64 (25 MiB each).\n');
    return 0;
  }
  const markdown = values.markdown === true;
  const issueId = typeof values.issue === 'string' ? values.issue.trim() : undefined;
  if (markdown) {
    if (values['include-attachments'] === true) { stderr('leaf export: --markdown cannot be combined with --include-attachments.\n'); return 2; }
    if (parsed.positionals.length > 0) { stderr('leaf export: use --issue <I...> to select a work item for Markdown export.\n'); return 2; }
  } else if (parsed.positionals.length > 0 || issueId) {
    stderr('leaf export: positional arguments and --issue require --markdown.\n'); return 2;
  }
  const file = parsed.file ?? resolveLifecycleTargets(data, process.env).stateDbPath;
  if (!isReadableFile(file)) {
    stderr(`leaf export: No readable workspace database at ${file}. Run \`leaf up\` to initialize a workspace or specify an existing one with --data-dir or --state-db.\n`);
    return 1;
  }
  if (markdown) {
    const { withReadOnlyDb, exportWorkspaceMarkdown } = await import('../../../store/src/index.ts');
    const markdownText = withReadOnlyDb(file, (db) => exportWorkspaceMarkdown(db, { issueId }));
    process.stdout.write(markdownText);
    if (!markdownText.endsWith('\n')) process.stdout.write('\n');
    return 0;
  }
  const { exportWorkspace } = await import('../../../store/src/index.ts');
  const includeAttachments = values['include-attachments'] === true;
  if (!includeAttachments) process.stderr.write('Records only. Use --include-attachments to embed original, unredacted uploads and reports.\n');
  let historicalWorkFileRoots: string[] | undefined;
  let tracesDir: string | undefined;
  if (includeAttachments) {
    // Reuse the preview policy, scoped to the requested workspace even when
    // the invoking shell points at another running instance.
    const { loadGatewayConfig } = await import('../../../gateway/src/index.ts');
    const env = data || parsed.file
      ? { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE,
          LEAF_DATA_DIR: path.dirname(path.resolve(file)), LEAF_WORK_FILE_ROOTS: process.env.LEAF_WORK_FILE_ROOTS }
      : process.env;
    ({ historicalWorkFileRoots, tracesDir } = loadGatewayConfig({ stateDbPath: file }, env));
  }
  for await (const chunk of exportWorkspace(file, {
    includeAttachments, historicalWorkFileRoots, tracesDir,
    onIncomplete: () => process.stderr.write('Some files were omitted. Check attachments and reportFiles before removing originals.\n'),
  })) {
    await new Promise<void>((resolve, reject) =>
      process.stdout.write(chunk, (error) => (error ? reject(error) : resolve())));
  }
  return 0;
}

export async function runLeafImportCli(args: string[]): Promise<number> {
  const parsed = parseBackupArgs('import', args);
  if (!parsed) return 2;
  const { data, file, values, positionals, stderr } = parsed;
  const usage = 'leaf import <workspace.json> [--data-dir <dir> | --state-db <path>]';
  if (values.help) {
    process.stdout.write(usage + '\nRestore trusted history and files into an empty, stopped workspace. Existing data is never replaced.\n');
    return 0;
  }
  const backup = positionals[0];
  if (positionals.length !== 1 || !backup?.trim()) {
    stderr(`leaf import: Expected one backup file. Usage: ${usage}\n`);
    return 2;
  }
  if (!isReadableFile(backup)) {
    stderr(`leaf import: Expected a readable regular backup file at ${backup}.\n`);
    return 1;
  }
  const targets = resolveLifecycleTargets(data, process.env);
  const workspace = path.resolve(file ?? targets.stateDbPath);
  const dataDir = file ? path.dirname(workspace) : targets.dataDir;
  fs.mkdirSync(path.join(dataDir, 'run'), { recursive: true, mode: 0o700 });
  const startupLocks = [path.join(dataDir, 'run', 'startup.lock')];
  if (!data && targets.dataDir !== dataDir && fs.existsSync(path.join(targets.dataDir, 'run'))) {
    startupLocks.push(path.join(targets.dataDir, 'run', 'startup.lock'));
  }

  return withOrderedFileLocks(startupLocks, async () => {
    const runtime = await inspectLocalRuntime({
      dataDir,
      stateDbPath: workspace,
      hasExplicitDataDir: Boolean(data),
      env: process.env,
      timeoutMs: DEFAULT_PROBE_TIMEOUT_MS,
    });
    if (runtime.pidAlive || runtime.desktopAlive || runtime.kernelReachable) {
      throw new Error('Workspace is running. Restore in Settings or stop Leaf first.');
    }
    if (!data && targets.dataDir !== dataDir) {
      const otherRuntime = readLocalInlineRuntimeState(targets.dataDir);
      if (
        otherRuntime &&
        sameDataDirPath(otherRuntime.stateDbPath, workspace, process.platform) &&
        (ownerAlive(otherRuntime) || (await probeKernelSocket(otherRuntime.socketPath, DEFAULT_PROBE_TIMEOUT_MS)))
      ) {
        throw new Error('Workspace is running. Restore in Settings or stop Leaf first.');
      }
    }

    const canonicalWorkspace = fs.lstatSync(workspace, { throwIfNoEntry: false })
      ? fs.realpathSync(workspace)
      : path.join(fs.realpathSync(path.dirname(workspace)), path.basename(workspace));
    const kernelLockPath = `${canonicalWorkspace}-kernel.lock`;
    const [{ DatabaseSync }, { stageWorkspaceBackup, resolveDefaultRootWorkDir, restoreWorkspaceOffline }] =
      await Promise.all([import('node:sqlite'), import('../../../kernel/src/index.ts')]);

    const assertKernelWriterLockFree = (): void => {
      if (!fs.lstatSync(kernelLockPath, { throwIfNoEntry: false })) return;
      const probe = new DatabaseSync(kernelLockPath, { readOnly: true, timeout: 0 });
      try {
        probe.prepare('SELECT count(*) FROM sqlite_master').get();
      } catch (err) {
        const errcode = (err as { errcode?: unknown } | null)?.errcode;
        if (typeof errcode === 'number' && (errcode & 0xff) === 5) {
          throw new Error('Workspace is running. Restore in Settings or stop Leaf first.');
        }
        throw err;
      } finally {
        try { probe.close(); } catch { /* ignore */ }
      }
    };

    assertKernelWriterLockFree();

    const { result, files, incomplete } = await stageWorkspaceBackup(
      workspace,
      fs.createReadStream(backup),
      async (target) => {
        assertKernelWriterLockFree();
        const defaultRoot = resolveDefaultRootWorkDir({
          dataDir,
          settingsPath: file ? path.join(dataDir, 'settings.json') : targets.settingsPath,
          env: data || file ? { ...process.env, LEAF_WORKSPACE_DIR: path.join(dataDir, 'workspace') } : process.env,
        });
        return restoreWorkspaceOffline(target, defaultRoot);
      },
    );
    process.stdout.write(`Restored ${result.issues} issues, ${result.messages} messages and ${files} files.\n`);
    if (incomplete) process.stderr.write('Legacy or incomplete backup. Some original files may be missing.\n');
    return 0;
  });
}
