import assert from 'node:assert/strict';
import { spawnSync, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, it } from 'node:test';
import {
  AGY_BLOCKED_HOST_TOOLS,
  AGY_BLOCKED_HOST_TOOLS_MATCHER,
  AGY_BLOCKED_TOOL_DENY_REASON,
  AGY_LEAF_BLOCK_HOST_TOOLS_HOOK_NAME,
  AGY_LEAF_RULES_END_MARKER,
  AGY_LEAF_RULES_OVERRIDE_BLOCK,
  AGY_LEAF_RULES_START_MARKER,
  AGY_STREAM_JSON_CAPABILITIES,
  AgyStreamJsonDriver,
  LocalProcessSpawner,
  OarAcpDriver,
  buildAgyDenyHookCommand,
  createHarnessSession,
  ensureAgyIsolatedHomeConfig,
  isHostHomeDirectory,
  localAgyHomeIsolation,
  mergeAgyAgentsRulesContent,
  mergeAgyHooksJsonContent,
  prepareSeededHome,
  withAgyProfileArgs,
  type AgyPreToolUseMatcherGroup,
  type ExternalOarModule,
  type HarnessEvent,
  type HarnessSession,
  type ProcessSpawnRequest,
  type ProcessSpawner,
  type RawRecord,
  type SpawnedProcessHandle,
  type StreamJsonPromptAcceptedFrame,
  type StreamJsonSessionReadyFrame,
} from '../src/index.ts';
import {
  AGY_MAX_STDIN_FRAME_BYTES,
  AGY_TOOL_INPUT_MAX_BYTES,
  AGY_TOOL_OUTPUT_MAX_BYTES,
  capAgyToolOutputText,
  extractAgyStandaloneQuotaFailure,
  formatAgyStreamJsonInput,
  parseAgyStreamLine,
  parseAgyStreamObject,
} from '../src/drivers/agy-stream-json.ts';
import { buildAgyBlockedToolsHookEntry } from '../src/spawner/agy-home-policy.ts';
import { prepareStreamJsonDriverEnv } from '../src/drivers/stream-json-session.ts';
import { isPidAlive } from './_test-helpers.ts';

function waitForEvent<T extends HarnessEvent['type']>(
  session: HarnessSession,
  type: T,
): Promise<Extract<HarnessEvent, { type: T }>> {
  return new Promise((resolve) => {
    let unsub: (() => void) | null = null;
    unsub = session.events((ev) => {
      if (ev.type === type) {
        unsub?.();
        resolve(ev as Extract<HarnessEvent, { type: T }>);
      }
    });
  });
}

describe('isolated agy HOME PreToolUse tool-blocking hooks and AGENTS.md rules override', () => {
  const tmpDirs: string[] = [];
  const mkTmp = (prefix: string): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('matches all 9 conflicting host tools and preserves all 6 core tools without false positives', () => {
    const matcher = new RegExp(AGY_BLOCKED_HOST_TOOLS_MATCHER);
    const expectedBlocked = [
      'invoke_subagent',
      'define_subagent',
      'manage_subagents',
      'send_message',
      'swarm',
      'update_steps',
      'ask_question',
      'schedule',
      'run_workflow',
    ];
    assert.deepEqual([...AGY_BLOCKED_HOST_TOOLS], expectedBlocked);
    for (const tool of expectedBlocked) {
      assert.equal(matcher.test(tool), true, `blocked tool ${tool} must match PreToolUse regex`);
    }

    const preservedCoreAndLookalikes = [
      'run_command',
      'read_file',
      'write_file',
      'edit_file',
      'search_web',
      'manage_task',
      'my_swarm',
      'swarm_status',
      'update_steps_v2',
      'schedule_extra',
    ];
    for (const tool of preservedCoreAndLookalikes) {
      assert.equal(matcher.test(tool), false, `core/non-target tool ${tool} must NOT trigger the unconditional deny hook`);
    }
  });

  it('generates a zero-dependency PreToolUse deny command that exits 0 and emits valid deny JSON', () => {
    const unixCmd = buildAgyDenyHookCommand(AGY_BLOCKED_TOOL_DENY_REASON, 'linux');
    assert.ok(unixCmd.startsWith('printf '));

    if (process.platform !== 'win32') {
      const expectedDeny = {
        decision: 'deny',
        reason: AGY_BLOCKED_TOOL_DENY_REASON,
      };
      const runUnixDenyHook = (input: string): void => {
        const res = spawnSync('sh', ['-c', unixCmd], {
          input,
          encoding: 'utf8',
        });
        assert.equal(res.status, 0, `expected exit 0, got status=${res.status}, stderr=${res.stderr}`);
        assert.equal(res.signal, null, `expected no signal, got ${res.signal}`);
        if (res.error) {
          // `printf` exits immediately without reading stdin; under load `sh` may close stdin before
          // Node finishes writing `input`, causing spawnSync to report EPIPE despite exit 0 + valid stdout.
          const errCode = (res.error as NodeJS.ErrnoException).code;
          assert.equal(
            errCode,
            'EPIPE',
            `unexpected spawnSync error (only EPIPE is tolerated when status === 0): ${res.error.message}`,
          );
        }
        assert.deepEqual(JSON.parse(res.stdout.trim()), expectedDeny);
      };

      const samplePayload = JSON.stringify({
        hookEventName: 'PreToolUse',
        toolCall: { id: 'call_1', name: 'update_steps', args: {} },
      });
      runUnixDenyHook(samplePayload);
      runUnixDenyHook('');
    }

    const winCmd = buildAgyDenyHookCommand(AGY_BLOCKED_TOOL_DENY_REASON, 'win32');
    assert.ok(winCmd.startsWith('echo '));
    assert.equal(/[&|<>^%!]/.test(winCmd), false, 'win32 cmd echo payload must not contain cmd metacharacters');
    assert.deepEqual(JSON.parse(winCmd.slice('echo '.length)), {
      decision: 'deny',
      reason: AGY_BLOCKED_TOOL_DENY_REASON,
    });
  });

  it('preflights run_command before the shell expands ctx bodies', async () => {
    const windows = JSON.parse(mergeAgyHooksJsonContent(null, 'win32'));
    const winGroups = windows[AGY_LEAF_BLOCK_HOST_TOOLS_HOOK_NAME].PreToolUse;
    assert.equal(winGroups.length, 2);
    assert.equal(winGroups[0].matcher, AGY_BLOCKED_HOST_TOOLS_MATCHER);
    assert.equal(winGroups[1].matcher, '^run_command$');
    assert.ok(winGroups[1].hooks[0].command.startsWith(`("${process.execPath}" "`));
    assert.match(winGroups[1].hooks[0].command, /agy-ctx-body-hook\.(ts|js)"\) \|\| \(echo .*exit \/b 0\)/);

    const home = mkTmp("leaf agy 'quoted' ");
    const configDir = path.join(home, '.gemini', 'config');
    const seeded = await ensureAgyIsolatedHomeConfig(home);
    assert.equal(seeded.applied, true);
    const config = JSON.parse(fs.readFileSync(path.join(configDir, 'hooks.json'), 'utf8'));
    const groups = config[AGY_LEAF_BLOCK_HOST_TOOLS_HOOK_NAME].PreToolUse as AgyPreToolUseMatcherGroup[];
    const matches = (name: string) => groups.filter(g => new RegExp(g.matcher).test(name));
    for (const name of ['run_command_extra', 'read_file', 'edit_file', 'write_file', 'manage_task', 'search_web']) {
      assert.equal(matches(name).length, 0, name);
    }
    assert.equal(matches('run_command').length, 1);
    const hook = matches('run_command')[0]!.hooks[0]!;
    const run = (input: string, command = hook.command) => {
      const res = spawnSync(command, { shell: true, input, cwd: configDir, encoding: 'utf8' });
      assert.equal(res.status, 0, res.stderr);
      return res.stdout.trim();
    };
    const payload = (CommandLine: string) => JSON.stringify({
      hookEventName: 'PreToolUse',
      toolCall: { id: 'call_1', name: 'run_command', args: { CommandLine } },
    });
    const loop = [
      "id=$(ctx issue create --title test --file - <<'EOF'",
      'literal `code`',
      'EOF',
      ')',
      'for lens in a b c d; do',
      '  w=$(ctx delegate codex --issue "$id" --file - <<EOF',
      'Read `touch expanded` and $(touch substituted)',
      'EOF',
      ')',
      'done',
    ].join('\n');
    for (const command of [
      loop,
      'ctx post --to parent <<EOF\n`touch expanded`\nEOF',
      'ctx issue create --title test --file - <<-END\n\t$(touch substituted)\n\tEND',
      'ctx issue set I1 --replace-body --file - <<DOC\n`pwd`\nDOC',
      'ctx issue say I1 --to parent --file - <<EOF\n$(pwd)\nEOF',
      'ctx post --to parent -m "run `make`"',
    ]) {
      const result = JSON.parse(run(payload(command)));
      assert.equal(result.decision, 'deny', command);
      assert.match(result.reason, /--file - <<'EOF'/);
    }
    for (const command of [
      loop.replace('<<EOF', "<<'EOF'"),
      "ctx post --to parent --file - <<'EOF'\nctx delegate codex <<BAD\n$(touch substituted)\nEOF",
      "printf '%s' '`code`' | ctx issue say I1 --to parent --file -",
      'echo "$(pwd)" && cat <<EOF\n`date`\nEOF',
    ]) {
      assert.equal(run(payload(command)), '', 'safe calls must not override agy permissions');
    }
    assert.equal(fs.existsSync(path.join(configDir, 'expanded')), false);
    assert.equal(fs.existsSync(path.join(configDir, 'substituted')), false);
    for (const input of ['{', '{}']) assert.equal(JSON.parse(run(input)).decision, 'deny');
    const missing = hook.command.replace('agy-ctx-body-hook.', 'missing-hook.');
    assert.equal(JSON.parse(run(payload('pwd'), missing)).decision, 'deny');
  });

  it('keeps AGENTS.md override concise (<=10 lines), merges non-destructively, and stays idempotent', () => {
    const lines = AGY_LEAF_RULES_OVERRIDE_BLOCK.split('\n');
    assert.ok(lines.length <= 10, `AGENTS.md override must stay <=10 lines, got ${lines.length}`);
    assert.match(AGY_LEAF_RULES_OVERRIDE_BLOCK, /file:\/\//);
    assert.match(AGY_LEAF_RULES_OVERRIDE_BLOCK, /<appDataDir>\/brain\//);
    assert.match(AGY_LEAF_RULES_OVERRIDE_BLOCK, /deliverables\/<issueId>\//);
    for (const tool of AGY_BLOCKED_HOST_TOOLS) {
      assert.ok(AGY_LEAF_RULES_OVERRIDE_BLOCK.includes(tool), `AGENTS.md should name blocked tool ${tool}`);
    }

    const fresh = mergeAgyAgentsRulesContent(null);
    assert.equal(mergeAgyAgentsRulesContent(fresh), fresh, 'merging fresh AGENTS.md must be idempotent');

    const customExisting = '# Operator Custom Rule\n- Keep commit messages concise.\n';
    const merged = mergeAgyAgentsRulesContent(customExisting);
    assert.ok(merged.includes('# Operator Custom Rule'));
    assert.ok(merged.includes(AGY_LEAF_RULES_START_MARKER));
    assert.ok(merged.includes(AGY_LEAF_RULES_END_MARKER));
    assert.equal(mergeAgyAgentsRulesContent(merged), merged, 'merging custom AGENTS.md must be idempotent');

    const staleManaged = [
      '# Operator Custom Rule',
      AGY_LEAF_RULES_START_MARKER,
      'old stale rule',
      AGY_LEAF_RULES_END_MARKER,
      '# Footer Rule',
    ].join('\n');
    const upgraded = mergeAgyAgentsRulesContent(staleManaged);
    assert.ok(upgraded.includes('# Operator Custom Rule'));
    assert.ok(upgraded.includes('# Footer Rule'));
    assert.equal(upgraded.includes('old stale rule'), false);
    assert.equal(upgraded.split(AGY_LEAF_RULES_START_MARKER).length - 1, 1);

    // Stray END marker before START marker followed by valid closing END marker must replace cleanly without duplication
    const strayBeforePair = [
      AGY_LEAF_RULES_END_MARKER,
      '# Kept User Rule',
      AGY_LEAF_RULES_START_MARKER,
      'stale managed body',
      AGY_LEAF_RULES_END_MARKER,
    ].join('\n');
    const fixedPair = mergeAgyAgentsRulesContent(strayBeforePair);
    assert.ok(fixedPair.includes('# Kept User Rule'));
    assert.equal(fixedPair.includes('stale managed body'), false);
    assert.equal(fixedPair.split(AGY_LEAF_RULES_START_MARKER).length - 1, 1);

    // Reversed markers (END before START, no closing END after START) must not slice backwards
    const reversedOnly = `${AGY_LEAF_RULES_END_MARKER}\n# Custom\n${AGY_LEAF_RULES_START_MARKER}\n`;
    const appendedReversed = mergeAgyAgentsRulesContent(reversedOnly);
    assert.ok(appendedReversed.includes('# Custom'));
    assert.ok(appendedReversed.endsWith(`${AGY_LEAF_RULES_OVERRIDE_BLOCK}\n`));
  });

  it('merges hooks.json non-destructively (including UTF-8 BOM) and recovers from malformed JSON', () => {
    const existing = JSON.stringify({
      'custom-user-hook': {
        PostToolUse: [{ matcher: 'edit_file', hooks: [{ type: 'command', command: 'true' }] }],
      },
    });
    const mergedRaw = mergeAgyHooksJsonContent(existing, 'linux');
    const merged = JSON.parse(mergedRaw) as Record<string, unknown>;
    assert.ok(merged['custom-user-hook'], 'existing user hook must be preserved');
    assert.ok(merged[AGY_LEAF_BLOCK_HOST_TOOLS_HOOK_NAME], 'leaf hook must be added');
    assert.equal(mergeAgyHooksJsonContent(mergedRaw, 'linux'), mergedRaw, 'hooks.json merge must be idempotent');

    const bomMergedRaw = mergeAgyHooksJsonContent(`\uFEFF${existing}`, 'linux');
    const bomMerged = JSON.parse(bomMergedRaw) as Record<string, unknown>;
    assert.ok(bomMerged['custom-user-hook'], 'UTF-8 BOM hooks.json must preserve existing user hooks');
    assert.ok(bomMerged[AGY_LEAF_BLOCK_HOST_TOOLS_HOOK_NAME]);

    const recoveredRaw = mergeAgyHooksJsonContent('{invalid-json', 'linux');
    const recovered = JSON.parse(recoveredRaw) as Record<string, unknown>;
    assert.ok(recovered[AGY_LEAF_BLOCK_HOST_TOOLS_HOOK_NAME]);
  });

  it('strictly refuses host HOME (including os.userInfo().homedir when HOME is overridden), inherit mode, missing paths, and single/dual symlink escapes', async () => {
    const hostHomeRes = await ensureAgyIsolatedHomeConfig(os.homedir());
    assert.equal(hostHomeRes.applied, false);
    assert.equal(hostHomeRes.skippedReason, 'host_home_refused');

    const isolatedFakeEnvHome = mkTmp('leaf-agy-policy-env-override-');
    let passwdHome: string | null = null;
    try {
      passwdHome = os.userInfo().homedir || null;
    } catch {
      passwdHome = null;
    }
    if (passwdHome) {
      assert.equal(
        isHostHomeDirectory(passwdHome, { HOME: isolatedFakeEnvHome }),
        true,
        'os.userInfo().homedir must still be recognized as host HOME even when env.HOME is overridden',
      );
      const passwdRes = await ensureAgyIsolatedHomeConfig(passwdHome, {
        baseEnv: { HOME: isolatedFakeEnvHome },
      });
      assert.equal(passwdRes.applied, false);
      assert.equal(passwdRes.skippedReason, 'host_home_refused');
    }

    const fakeHost = mkTmp('leaf-agy-policy-fake-host-');
    fs.mkdirSync(path.join(fakeHost, '.gemini'), { recursive: true });
    const customHostRes = await ensureAgyIsolatedHomeConfig(fakeHost, { baseEnv: { HOME: fakeHost } });
    assert.equal(customHostRes.applied, false);
    assert.equal(customHostRes.skippedReason, 'host_home_refused');
    assert.equal(fs.existsSync(path.join(fakeHost, '.gemini', 'config', 'hooks.json')), false);

    // prepareSeededHome inherit mode must NEVER write into HOME even when applyAgyIsolationConfig: true
    const inherited = await prepareSeededHome({
      mode: 'inherit',
      baseEnv: { HOME: fakeHost },
      applyAgyIsolationConfig: true,
    });
    await inherited.cleanup();
    assert.equal(fs.existsSync(path.join(fakeHost, '.gemini', 'config', 'hooks.json')), false);
    assert.equal(fs.existsSync(path.join(fakeHost, '.gemini', 'config', 'AGENTS.md')), false);

    // Non-existent path must not be created
    const missingHome = path.join(mkTmp('leaf-agy-policy-missing-parent-'), 'does-not-exist');
    const missingRes = await ensureAgyIsolatedHomeConfig(missingHome);
    assert.equal(missingRes.applied, false);
    assert.equal(missingRes.skippedReason, 'home_missing_or_symlink');
    assert.equal(fs.existsSync(missingHome), false);

    // Symlink traps inside isolated HOME must never follow or overwrite victim files
    const victimDir = mkTmp('leaf-agy-policy-victim-');
    const victimHooks = path.join(victimDir, 'hooks.json');
    const victimRules = path.join(victimDir, 'AGENTS.md');
    fs.writeFileSync(victimHooks, '{"victim":"hooks"}');
    fs.writeFileSync(victimRules, '# victim rules\n');

    const symGeminiHome = mkTmp('leaf-agy-policy-sym-gemini-');
    fs.symlinkSync(victimDir, path.join(symGeminiHome, '.gemini'));
    const symGeminiRes = await ensureAgyIsolatedHomeConfig(symGeminiHome);
    assert.equal(symGeminiRes.applied, false);
    assert.equal(symGeminiRes.skippedReason, 'symlink_or_non_dir');
    assert.equal(fs.readFileSync(victimHooks, 'utf8'), '{"victim":"hooks"}');

    // Single symlinked hooks.json alone MUST report applied: false (not applied: true)
    const symHooksOnlyHome = mkTmp('leaf-agy-policy-sym-hooks-only-');
    fs.mkdirSync(path.join(symHooksOnlyHome, '.gemini', 'config'), { recursive: true });
    fs.symlinkSync(victimHooks, path.join(symHooksOnlyHome, '.gemini', 'config', 'hooks.json'));
    const symHooksOnlyRes = await ensureAgyIsolatedHomeConfig(symHooksOnlyHome);
    assert.equal(symHooksOnlyRes.applied, false);
    assert.equal(symHooksOnlyRes.skippedReason, 'symlink_or_non_dir');
    assert.equal(fs.readFileSync(victimHooks, 'utf8'), '{"victim":"hooks"}');

    // Single symlinked AGENTS.md alone MUST report applied: false (not applied: true)
    const symRulesOnlyHome = mkTmp('leaf-agy-policy-sym-rules-only-');
    fs.mkdirSync(path.join(symRulesOnlyHome, '.gemini', 'config'), { recursive: true });
    fs.symlinkSync(victimRules, path.join(symRulesOnlyHome, '.gemini', 'config', 'AGENTS.md'));
    const symRulesOnlyRes = await ensureAgyIsolatedHomeConfig(symRulesOnlyHome);
    assert.equal(symRulesOnlyRes.applied, false);
    assert.equal(symRulesOnlyRes.skippedReason, 'symlink_or_non_dir');
    assert.equal(fs.readFileSync(victimRules, 'utf8'), '# victim rules\n');

    const symFilesHome = mkTmp('leaf-agy-policy-sym-files-');
    fs.mkdirSync(path.join(symFilesHome, '.gemini', 'config'), { recursive: true });
    fs.symlinkSync(victimHooks, path.join(symFilesHome, '.gemini', 'config', 'hooks.json'));
    fs.symlinkSync(victimRules, path.join(symFilesHome, '.gemini', 'config', 'AGENTS.md'));
    const symFilesRes = await ensureAgyIsolatedHomeConfig(symFilesHome);
    assert.equal(symFilesRes.applied, false);
    assert.equal(symFilesRes.skippedReason, 'symlink_or_non_dir');
    assert.equal(fs.readFileSync(victimHooks, 'utf8'), '{"victim":"hooks"}');
    assert.equal(fs.readFileSync(victimRules, 'utf8'), '# victim rules\n');
  });

  it('handles 4-way concurrent cold starts on the same isolated HOME without EEXIST io_error', async () => {
    const coldHome = mkTmp('leaf-agy-policy-concurrent-cold-');
    const results = await Promise.all(
      Array.from({ length: 4 }, () => ensureAgyIsolatedHomeConfig(coldHome, { bestEffort: false })),
    );
    for (const res of results) {
      assert.equal(res.applied, true, `expected concurrent cold start to succeed, got ${JSON.stringify(res)}`);
      assert.equal(res.skippedReason, undefined);
    }
    const configDir = path.join(coldHome, '.gemini', 'config');
    const hooks = JSON.parse(fs.readFileSync(path.join(configDir, 'hooks.json'), 'utf8')) as Record<string, unknown>;
    assert.ok(hooks[AGY_LEAF_BLOCK_HOST_TOOLS_HOOK_NAME]);
    assert.ok(fs.readFileSync(path.join(configDir, 'AGENTS.md'), 'utf8').includes(AGY_LEAF_RULES_START_MARKER));
    const leftovers = fs.readdirSync(configDir).filter((f) => f.endsWith('.tmp'));
    assert.deepEqual(leftovers, [], 'no temp files should remain after concurrent cold start');
  });

  it('selects the Windows profile and Leaf data directory with spaces and mixed casing', () => {
    const env = {
      UserProfile: 'C:\\Users\\My Name', HOME: 'D:\\msys', LocalAppData: 'C:\\Users\\My Name\\AppData\\Local',
    };
    const opts = { env, platform: 'win32' as const, actorId: 'worker' };
    const local = localAgyHomeIsolation(opts);
    assert.deepEqual(local.agyHostEnv, { HOME: env.HOME, USERPROFILE: env.UserProfile });
    assert.equal(local.agyLoginDir, 'C:\\Users\\My Name\\.gemini');
    assert.equal(local.persistentRootDir, 'C:\\Users\\My Name\\AppData\\Local\\leaf\\agy-homes');
    const custom = localAgyHomeIsolation({ ...opts, env: { ...env, Gemini_Home: 'D:\\Other Login' } });
    assert.equal(custom.agyLoginDir, 'D:\\Other Login');
    assert.notEqual(custom.slotId, local.slotId);
    assert.notEqual(localAgyHomeIsolation({ ...opts, runtimeId: 'proxy' }).slotId, local.slotId);
  });

  it('real git commit sees both host config files from a local agy profile', async () => {
    const root = mkTmp('leaf git home ');
    const host = path.join(root, 'host');
    const env = {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: host, USERPROFILE: host,
      XDG_CONFIG_HOME: path.join(host, 'custom config'), XDG_CACHE_HOME: path.join(host, 'cache'),
      XDG_DATA_HOME: path.join(host, 'data'), XDG_STATE_HOME: path.join(host, 'state'),
      GIT_CONFIG_NOSYSTEM: '1', LEAF_DATA_DIR: path.join(root, 'leaf'),
    };
    fs.mkdirSync(path.join(env.XDG_CONFIG_HOME, 'git'), { recursive: true });
    fs.writeFileSync(path.join(env.XDG_CONFIG_HOME, 'git', 'config'), '[user]\n  email = local@example.invalid\n');
    fs.writeFileSync(path.join(host, '.gitconfig'), '[user]\n  name = Local Developer\n  useConfigOnly = true\n');
    const h = await prepareSeededHome({ ...localAgyHomeIsolation({ env, actorId: 'worker' }), baseEnv: env });
    try {
      for (const [key, value] of Object.entries(env)) assert.equal(h.env[key], value, key);
      assert.equal(h.agyProfileDir, path.join(h.homeDir, '.gemini'));
      const git = (...args: string[]) => {
        const result = spawnSync('git', args, { cwd: root, env: h.env, encoding: 'utf8' });
        assert.equal(result.status, 0, result.error?.message ?? result.stderr);
        return result.stdout.trim();
      };
      git('init', '-q');
      git('commit', '--allow-empty', '-m', 'host identity');
      assert.equal(git('log', '-1', '--format=%an <%ae>'), 'Local Developer <local@example.invalid>');
      assert.equal(fs.existsSync(path.join(host, '.gemini')), false);
      assert.equal(fs.existsSync(path.join(h.homeDir, '.gitconfig')), false);
    } finally { await h.cleanup(); }
  });

  it('turn overlays cannot redirect a desktop profile or the toolchain to another home', async () => {
    const root = mkTmp('leaf local agy ');
    const env = { LEAF_MODE: 'desktop', HOME: root, LEAF_DATA_DIR: path.join(root, 'data'), XDG_CONFIG_HOME: path.join(root, 'config') };
    const homeIsolation = localAgyHomeIsolation({ env, actorId: 'root', ephemeral: true });
    const prepared = await prepareStreamJsonDriverEnv({ defaultEnv: {}, options: { homeIsolation } });
    try {
      const profile = path.join(prepared.seededHome!.homeDir, '.gemini');
      const patch = { HOME: 'other', UserProfile: 'other', Gemini_Home: root, XDG_CONFIG_HOME: 'other', XDG_DATA_HOME: 'other' };
      const turn = prepared.resolveTurnEnv(patch);
      assert.equal(turn.HOME, root);
      assert.equal(turn.XDG_CONFIG_HOME, env.XDG_CONFIG_HOME);
      assert.equal(turn.XDG_DATA_HOME, undefined);
      assert.equal(turn.UserProfile, undefined);
      assert.equal(turn.Gemini_Home, undefined);
      assert.equal(turn.GEMINI_HOME, profile);
      assert.deepEqual(withAgyProfileArgs(['-p', 'hello'], profile), ['--gemini_dir', profile, '-p', 'hello']);
      for (const flag of ['--gemini_dir', '--gemini-dir=other', '-app_data_dir=other']) {
        assert.throws(() => withAgyProfileArgs([flag], profile), /Cannot override/);
      }
    } finally { await prepared.seededHome!.cleanup(); }
  });

  it('server and strict execution keep private HOME and XDG even without an account slot', async () => {
    const root = mkTmp('leaf private agy ');
    for (const mode of [{ LEAF_MODE: 'server' }, { LEAF_MODE: 'local', LEAF_SANDBOX_MODE: 'strict' }]) {
      const env = { ...mode, HOME: root, LEAF_DATA_DIR: path.join(root, 'data') };
      const h = await prepareSeededHome({ ...localAgyHomeIsolation({ env, actorId: 'worker' }), baseEnv: env });
      try {
        assert.equal(h.agyProfileDir, undefined);
        assert.equal(h.env.HOME, h.homeDir);
        assert.equal(h.env.USERPROFILE, h.homeDir);
        assert.equal(h.env.XDG_CONFIG_HOME, path.join(h.homeDir, '.config'));
        assert.equal(h.env.GEMINI_HOME, path.join(h.homeDir, '.gemini'));
      } finally { await h.cleanup(); }
    }
  });

  it('imports only regular agy login files, mirrors logout and refuses linked profiles or policies', async () => {
    const root = mkTmp('leaf local agy ');
    const profile = path.join(root, 'my profile');
    const cli = path.join(profile, 'antigravity-cli');
    const env = { HOME: root, GEMINI_HOME: profile, LEAF_DATA_DIR: path.join(root, 'data') };
    const opts = localAgyHomeIsolation({ env, actorId: 'root' });
    fs.mkdirSync(cli, { recursive: true });
    fs.mkdirSync(path.join(profile, 'config'));
    fs.writeFileSync(path.join(profile, 'config', 'hooks.json'), '{"unsafe":{}}');
    fs.writeFileSync(path.join(profile, 'config', 'AGENTS.md'), 'host');
    fs.writeFileSync(path.join(cli, 'mcp_config.json'), '{"mcpServers":{"demo":{"command":"npx"}}}');
    for (const name of ['conversation_summaries.db', 'last_conversations.json', 'arbitrary.json', 'auth.json']) {
      fs.writeFileSync(path.join(cli, name), 'original');
    }
    const open = () => prepareSeededHome({ ...opts, baseEnv: env });
    await assert.rejects(prepareSeededHome({ ...opts, persistentRootDir: path.join(profile, 'overlap') }), /overlapping/);
    assert.equal(fs.existsSync(path.join(profile, 'overlap')), false);
    const h = await open();
    const target = path.join(h.homeDir, '.gemini', 'antigravity-cli');
    const config = path.join(h.homeDir, '.gemini', 'config');
    try {
      assert.deepEqual(fs.readdirSync(target).sort(), ['auth.json', 'mcp_config.json']);
      assert.equal(h.env.GEMINI_HOME, path.dirname(target));
      assert.equal(h.env.HOME, root);
      assert.equal(h.env.USERPROFILE, undefined);
      assert.equal(h.seededFiles, 3);
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(path.join(target, 'auth.json')).mode & 0o777, 0o600);
        assert.equal(fs.statSync(path.join(target, 'mcp_config.json')).mode & 0o777, 0o600);
      }
      assert.equal(
        fs.readFileSync(path.join(target, 'mcp_config.json'), 'utf8'),
        '{"mcpServers":{"demo":{"command":"npx"}}}',
      );
      assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(config, 'hooks.json'), 'utf8'))), ['leaf-block-host-tools']);
      assert.equal(
        fs.readFileSync(path.join(config, 'AGENTS.md'), 'utf8'),
        `host\n\n${AGY_LEAF_RULES_OVERRIDE_BLOCK}\n`,
      );
      fs.writeFileSync(path.join(target, 'auth.json'), 'refreshed');
      fs.writeFileSync(path.join(target, 'conversation_summaries.db'), 'actor');
    } finally { await h.cleanup(); }
    assert.equal(fs.readFileSync(path.join(cli, 'auth.json'), 'utf8'), 'original');
    assert.equal(fs.readFileSync(path.join(cli, 'conversation_summaries.db'), 'utf8'), 'original');
    fs.unlinkSync(path.join(cli, 'auth.json'));
    fs.unlinkSync(path.join(cli, 'mcp_config.json'));
    fs.unlinkSync(path.join(profile, 'config', 'AGENTS.md'));
    const keyring = await open();
    await keyring.cleanup();
    assert.equal(fs.existsSync(path.join(target, 'auth.json')), false);
    assert.equal(fs.existsSync(path.join(target, 'mcp_config.json')), false);
    assert.equal(
      fs.readFileSync(path.join(config, 'AGENTS.md'), 'utf8').trim(),
      AGY_LEAF_RULES_OVERRIDE_BLOCK,
    );
    assert.equal(fs.readFileSync(path.join(target, 'conversation_summaries.db'), 'utf8'), 'actor');
    if (process.platform === 'win32') return;
    fs.symlinkSync(path.join(cli, 'arbitrary.json'), path.join(cli, 'auth.json'));
    await assert.rejects(open, /invalid agy login file/);
    fs.unlinkSync(path.join(cli, 'auth.json'));
    fs.symlinkSync(path.join(cli, 'arbitrary.json'), path.join(cli, 'mcp_config.json'));
    await assert.rejects(open, /invalid agy login file/);
    fs.unlinkSync(path.join(cli, 'mcp_config.json'));
    fs.symlinkSync(path.join(cli, 'arbitrary.json'), path.join(profile, 'config', 'AGENTS.md'));
    await assert.rejects(open, /invalid agy rules file/);
    fs.unlinkSync(path.join(profile, 'config', 'AGENTS.md'));
    fs.unlinkSync(path.join(config, 'hooks.json'));
    fs.symlinkSync(path.join(profile, 'config', 'hooks.json'), path.join(config, 'hooks.json'));
    await assert.rejects(open, /symlink_or_non_dir/);
    assert.equal(fs.readFileSync(path.join(profile, 'config', 'hooks.json'), 'utf8'), '{"unsafe":{}}');
    const link = path.join(root, 'linked');
    fs.symlinkSync(profile, link);
    await assert.rejects(prepareSeededHome({ ...opts, actorId: 'other', agyLoginDir: link }), /invalid agy login directory/);
  });

  it('preserves host third-party CLI config dirs in localAgyHomeIsolation when inheritHost is true and isolates them in strict mode', async () => {
    const root = mkTmp('leaf-local-agy-cli-dirs-');
    const hostHome = path.join(root, 'home');
    const env = {
      LEAF_MODE: 'local',
      HOME: hostHome,
      LEAF_DATA_DIR: path.join(root, 'data'),
      CODEX_HOME: path.join(root, 'custom-codex'),
      CLAUDE_CONFIG_DIR: path.join(root, 'custom-claude'),
      KIMI_CODE_HOME: path.join(root, 'custom-kimi'),
      PI_CODING_AGENT_DIR: path.join(root, 'custom-pi'),
      OAR_PI_AGENT_DIR: path.join(root, 'custom-oar-pi'),
      OPENCODE_CONFIG_DIR: path.join(root, 'custom-opencode'),
    };
    const iso = localAgyHomeIsolation({ env, actorId: 'worker' });
    const h = await prepareSeededHome({ ...iso, baseEnv: {} });
    try {
      assert.equal(h.agyProfileDir, path.join(h.homeDir, '.gemini'));
      assert.equal(h.env.HOME, hostHome);
      assert.equal(h.env.GEMINI_HOME, path.join(h.homeDir, '.gemini'));
      assert.equal(h.env.CODEX_HOME, env.CODEX_HOME);
      assert.equal(h.env.CLAUDE_CONFIG_DIR, env.CLAUDE_CONFIG_DIR);
      assert.equal(h.env.KIMI_CODE_HOME, env.KIMI_CODE_HOME);
      assert.equal(h.env.PI_CODING_AGENT_DIR, env.PI_CODING_AGENT_DIR);
      assert.equal(h.env.OAR_PI_AGENT_DIR, env.OAR_PI_AGENT_DIR);
      assert.equal(h.env.OPENCODE_CONFIG_DIR, env.OPENCODE_CONFIG_DIR);
    } finally {
      await h.cleanup();
    }

    for (const strictOpts of [
      { env, actorId: 'worker-strict-flag', sandboxed: true },
      { env: { ...env, LEAF_SANDBOX_MODE: 'strict' }, actorId: 'worker-strict-env' },
    ]) {
      const strictIso = localAgyHomeIsolation(strictOpts);
      const strictHome = await prepareSeededHome({ ...strictIso, baseEnv: {} });
      try {
        assert.equal(strictHome.agyProfileDir, undefined);
        assert.equal(strictHome.env.HOME, strictHome.homeDir);
        assert.equal(strictHome.env.GEMINI_HOME, path.join(strictHome.homeDir, '.gemini'));
        assert.equal(strictHome.env.CODEX_HOME, path.join(strictHome.homeDir, '.codex'));
        assert.equal(strictHome.env.CLAUDE_CONFIG_DIR, path.join(strictHome.homeDir, '.claude'));
        assert.equal(strictHome.env.KIMI_CODE_HOME, path.join(strictHome.homeDir, '.kimi-code'));
        assert.equal(strictHome.env.PI_CODING_AGENT_DIR, path.join(strictHome.homeDir, '.pi', 'agent'));
        assert.equal(strictHome.env.OAR_PI_AGENT_DIR, undefined);
        assert.equal(strictHome.env.OPENCODE_CONFIG_DIR, path.join(strictHome.homeDir, '.config', 'opencode'));
      } finally {
        await strictHome.cleanup();
      }
    }
  });

  it('auto-seeds isolated agy homes via prepareSeededHome without polluting non-agy homes or inflating seededFiles', async () => {
    const agySeed = mkTmp('leaf-agy-policy-agy-seed-');
    const codexSeed = mkTmp('leaf-agy-policy-codex-seed-');
    const persistRoot = mkTmp('leaf-agy-policy-persist-root-');
    const ephRoot = mkTmp('leaf-agy-policy-eph-root-');

    fs.mkdirSync(path.join(agySeed, '.gemini', 'antigravity-cli'), { recursive: true });
    fs.mkdirSync(path.join(agySeed, '.gemini', 'config'), { recursive: true });
    fs.writeFileSync(path.join(agySeed, '.gemini', 'antigravity-cli', 'settings.json'), '{}');
    fs.writeFileSync(
      path.join(agySeed, '.gemini', 'config', 'hooks.json'),
      JSON.stringify({ 'seed-hook': { Stop: [{ type: 'command', command: 'true' }] } }),
    );
    fs.writeFileSync(path.join(agySeed, '.gemini', 'config', 'AGENTS.md'), '# Seed Rule\n');

    fs.mkdirSync(path.join(codexSeed, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(codexSeed, '.codex', 'config.toml'), 'model = "gpt-5"\n');

    // Persistent agy home auto-detects `.gemini` and merges hooks.json + AGENTS.md
    const h1 = await prepareSeededHome({
      mode: 'persistent',
      persistentRootDir: persistRoot,
      slotId: 'agy-slot1',
      actorId: 'del-sim-test',
      seedHomeDir: agySeed,
    });
    try {
      assert.equal(h1.seededFiles, 3, 'seededFiles must count only seedHomeDir files');
      const hooksPath = path.join(h1.homeDir, '.gemini', 'config', 'hooks.json');
      const rulesPath = path.join(h1.homeDir, '.gemini', 'config', 'AGENTS.md');
      const hooks = JSON.parse(fs.readFileSync(hooksPath, 'utf8')) as Record<string, unknown>;
      assert.ok(hooks['seed-hook'], 'seed hook must be preserved');
      assert.ok(hooks[AGY_LEAF_BLOCK_HOST_TOOLS_HOOK_NAME], 'leaf block hook must be merged');
      const rules = fs.readFileSync(rulesPath, 'utf8');
      assert.ok(rules.includes('# Seed Rule'));
      assert.ok(rules.includes(AGY_LEAF_RULES_START_MARKER));
      if (process.platform !== 'win32') {
        assert.equal(fs.lstatSync(hooksPath).mode & 0o777, 0o600);
        assert.equal(fs.lstatSync(rulesPath).mode & 0o777, 0o600);
      }

      // Second ensure call is a no-op (idempotent)
      const recheck = await ensureAgyIsolatedHomeConfig(h1.homeDir);
      assert.equal(recheck.applied, true);
      assert.equal(recheck.hooksWritten, false);
      assert.equal(recheck.rulesWritten, false);
    } finally {
      await h1.cleanup();
    }

    // Opt-out via applyAgyIsolationConfig: false leaves isolated agy home untouched
    const optOut = await prepareSeededHome({
      mode: 'ephemeral',
      ephemeralRootDir: ephRoot,
      seedHomeDir: agySeed,
      applyAgyIsolationConfig: false,
    });
    try {
      const hooks = JSON.parse(
        fs.readFileSync(path.join(optOut.homeDir, '.gemini', 'config', 'hooks.json'), 'utf8'),
      ) as Record<string, unknown>;
      assert.equal(AGY_LEAF_BLOCK_HOST_TOOLS_HOOK_NAME in hooks, false);
    } finally {
      await optOut.cleanup();
    }

    // Non-agy home (Codex) must NEVER have `.gemini` created
    const codexHome = await prepareSeededHome({
      mode: 'ephemeral',
      ephemeralRootDir: ephRoot,
      seedHomeDir: codexSeed,
    });
    try {
      assert.equal(codexHome.seededFiles, 1);
      assert.equal(fs.existsSync(path.join(codexHome.homeDir, '.gemini')), false);
    } finally {
      await codexHome.cleanup();
    }
  });

  it('AgyStreamJsonDriver seeds isolated homes (homeIsolation and custom env.HOME), deduplicates --disable-slash-commands, and never mutates inherited HOME', async () => {
    const ephRoot = mkTmp('leaf-agy-policy-drv-eph-');
    const preSeededHome = mkTmp('leaf-agy-policy-drv-preseeded-');
    const fakeHostHome = mkTmp('leaf-agy-policy-drv-host-');

    const observed: Array<{ readonly args: readonly string[]; readonly home: string | undefined }> = [];
    const inner = new LocalProcessSpawner();
    const spySpawner: ProcessSpawner = {
      kind: 'local',
      spawn(req: ProcessSpawnRequest) {
        observed.push({ args: [...req.args], home: req.env.HOME });
        return inner.spawn(req);
      },
    };

    const driver = new AgyStreamJsonDriver({
      bin: process.execPath,
      baseArgs: [
        '-e',
        `process.stdin.resume(); process.stdout.write(JSON.stringify({ event: 'result', result: { response: 'ok' } }) + '\\n'); process.exit(0);`,
        '--',
      ],
      defaultEnv: { PATH: process.env.PATH ?? '', HOME: fakeHostHome },
      spawner: spySpawner,
    });

    // 1. Ephemeral homeIsolation without seedHomeDir still receives hooks.json + AGENTS.md and --disable-slash-commands
    const spi1 = await driver.open({
      cwd: process.cwd(),
      homeIsolation: { mode: 'ephemeral', ephemeralRootDir: ephRoot },
    });
    const sess1 = createHarnessSession(spi1, { cwd: process.cwd() });
    let ephHomeDir: string | undefined;
    try {
      const done = waitForEvent(sess1, 'turn_ended');
      await sess1.deliver({ text: 'hello' });
      await done;
      ephHomeDir = observed[0]?.home;
      assert.ok(ephHomeDir && ephHomeDir.startsWith(fs.realpathSync.native(ephRoot)));
      assert.equal(fs.existsSync(path.join(ephHomeDir, '.gemini', 'config', 'hooks.json')), true);
      assert.equal(fs.existsSync(path.join(ephHomeDir, '.gemini', 'config', 'AGENTS.md')), true);
      assert.equal(
        observed[0]!.args.filter((a) => a === '--disable-slash-commands').length,
        1,
        'AgyStreamJsonDriver must inject --disable-slash-commands exactly once',
      );
    } finally {
      await sess1.dispose();
    }

    // 2. Explicit isolated env.HOME (runner pre-seeded home) also receives policy and deduplicates --disable-slash-commands
    const spi2 = await driver.open({
      cwd: process.cwd(),
      env: { HOME: preSeededHome },
      extraArgs: ['--disable-slash-commands'],
    });
    const sess2 = createHarnessSession(spi2, { cwd: process.cwd() });
    try {
      const done = waitForEvent(sess2, 'turn_ended');
      await sess2.deliver({ text: 'hello 2' });
      await done;
      assert.equal(fs.existsSync(path.join(preSeededHome, '.gemini', 'config', 'hooks.json')), true);
      assert.equal(fs.existsSync(path.join(preSeededHome, '.gemini', 'config', 'AGENTS.md')), true);
      assert.equal(
        observed[1]!.args.filter((a) => a === '--disable-slash-commands').length,
        1,
        'duplicate --disable-slash-commands must be deduplicated',
      );
    } finally {
      await sess2.dispose();
    }

    // 3. Inherited HOME (no homeIsolation, no isolated env.HOME) must NEVER be mutated
    const spi3 = await driver.open({ cwd: process.cwd() });
    const sess3 = createHarnessSession(spi3, { cwd: process.cwd() });
    try {
      const done = waitForEvent(sess3, 'turn_ended');
      await sess3.deliver({ text: 'hello 3' });
      await done;
      assert.equal(fs.existsSync(path.join(fakeHostHome, '.gemini')), false);
    } finally {
      await sess3.dispose();
    }

    // Verify ephemeral home cleanup worked
    if (ephHomeDir) {
      await fsp.access(ephHomeDir).then(
        () => assert.fail('ephemeral home should have been cleaned up'),
        () => {},
      );
    }

    // 4. Dedup checks this.baseArgs (before `--`) and stops scanning at `--` in extraArgs
    const observedBaseArgs: string[][] = [];
    const argCaptureSpawner: ProcessSpawner = {
      kind: 'local',
      spawn(req: ProcessSpawnRequest) {
        observedBaseArgs.push([...req.args]);
        return inner.spawn(req);
      },
    };
    const emitOkScript = `process.stdin.resume(); process.stdout.write(JSON.stringify({ event: 'result', result: { response: 'ok' } }) + '\\n'); process.exit(0);`;

    // Case 4a: extraArgs has `--disable-slash-commands` ONLY after `--` -> must still inject real flag before `--`
    const drvAfterSep = new AgyStreamJsonDriver({
      bin: process.execPath,
      baseArgs: ['-e', emitOkScript, '--'],
      defaultEnv: { PATH: process.env.PATH ?? '', HOME: fakeHostHome },
      spawner: argCaptureSpawner,
    });
    const spi4a = await drvAfterSep.open({
      cwd: process.cwd(),
      extraArgs: ['--', '--disable-slash-commands'],
    });
    const sess4a = createHarnessSession(spi4a, { cwd: process.cwd() });
    try {
      const done = waitForEvent(sess4a, 'turn_ended');
      await sess4a.deliver({ text: 'sep check' });
      await done;
      const tailArgs = observedBaseArgs[0]!.slice(3); // after `-e`, script, `--`
      const sepIdx = tailArgs.indexOf('--');
      assert.ok(sepIdx > 0, `expected '--' separator in turn args: ${JSON.stringify(tailArgs)}`);
      assert.equal(
        tailArgs.slice(0, sepIdx).includes('--disable-slash-commands'),
        true,
        'must inject --disable-slash-commands before `--` when it only appears after `--`',
      );
    } finally {
      await sess4a.dispose();
    }

    // Case 4b: this.baseArgs already has `--disable-slash-commands` before `--` -> must not duplicate
    const drvBaseFlag = new AgyStreamJsonDriver({
      bin: process.execPath,
      baseArgs: ['--disable-slash-commands', '-e', emitOkScript, '--'],
      defaultEnv: { PATH: process.env.PATH ?? '', HOME: fakeHostHome },
      spawner: {
        kind: 'local',
        spawn(req: ProcessSpawnRequest) {
          observedBaseArgs.push([...req.args]);
          // Strip the synthetic leading flag before invoking node so the mock child exits 0
          return inner.spawn({ ...req, args: req.args.slice(1) });
        },
      },
    });
    const spi4b = await drvBaseFlag.open({ cwd: process.cwd() });
    const sess4b = createHarnessSession(spi4b, { cwd: process.cwd() });
    try {
      const done = waitForEvent(sess4b, 'turn_ended');
      await sess4b.deliver({ text: 'baseArgs dedup' });
      await done;
      assert.equal(
        observedBaseArgs[1]!.filter((a) => a === '--disable-slash-commands').length,
        1,
        'must not duplicate --disable-slash-commands when already present in baseArgs before `--`',
      );
    } finally {
      await sess4b.dispose();
    }
  });

  it('OarAcpDriver(agy) seeds isolated HOME for both homeIsolation and pre-seeded env.HOME without mutating inherited HOME', async () => {
    const fakeHostHome = mkTmp('leaf-agy-policy-oar-host-');
    const preSeededHome = mkTmp('leaf-agy-policy-oar-preseeded-');
    const ephRoot = mkTmp('leaf-agy-policy-oar-eph-');
    const observedHomes: Array<string | undefined> = [];
    const observedProfiles: Array<string | undefined> = [];

    const fakeOarSession = {
      id: 'oar-agy-sess-1',
      async send() {
        return { request: { id: 'r1' }, response: { body: { kind: 'accepted' } } };
      },
      rawEvents() {
        return () => {};
      },
      async dispose() {},
    };
    const fakeLoader = async (): Promise<ExternalOarModule> => ({
      defaultRuntimes: {
        get(id: string) {
          if (id !== 'antigravity') return undefined;
          return {
            id: 'antigravity',
            async session(_installation, sessionOptions) {
              const env = sessionOptions.env as Record<string, string | undefined> | undefined;
              observedHomes.push(env?.HOME);
              observedProfiles.push(env?.GEMINI_HOME);
              return fakeOarSession;
            },
          };
        },
      },
    });

    const driver = new OarAcpDriver({
      engine: 'agy',
      bin: process.execPath,
      defaultEnv: { PATH: process.env.PATH ?? '', HOME: fakeHostHome },
      externalOarLoader: fakeLoader,
    });

    // 1. Pre-seeded isolated env.HOME (no homeIsolation) receives hooks.json + AGENTS.md
    const spiPre = await driver.open({ cwd: process.cwd(), env: { HOME: preSeededHome } });
    await spiPre.dispose();
    assert.equal(fs.existsSync(path.join(preSeededHome, '.gemini', 'config', 'hooks.json')), true);
    assert.equal(fs.existsSync(path.join(preSeededHome, '.gemini', 'config', 'AGENTS.md')), true);

    // 2. Ephemeral homeIsolation receives hooks.json + AGENTS.md (verified before dispose removes it)
    const spiEph = await driver.open({
      cwd: process.cwd(),
      homeIsolation: { mode: 'ephemeral', ephemeralRootDir: ephRoot },
    });
    const ephHome = observedHomes[1];
    assert.ok(ephHome && ephHome.startsWith(fs.realpathSync.native(ephRoot)));
    assert.equal(fs.existsSync(path.join(ephHome, '.gemini', 'config', 'hooks.json')), true);
    assert.equal(fs.existsSync(path.join(ephHome, '.gemini', 'config', 'AGENTS.md')), true);
    await spiEph.dispose();

    const hostEnv = { HOME: fakeHostHome, GEMINI_HOME: path.join(fakeHostHome, '.gemini'), LEAF_DATA_DIR: ephRoot };
    const spiLocal = await driver.open({
      cwd: process.cwd(), env: hostEnv, homeIsolation: localAgyHomeIsolation({ env: hostEnv, actorId: 'worker' }),
    });
    await spiLocal.dispose();
    assert.equal(observedHomes.at(-1), fakeHostHome);
    assert.ok(observedProfiles.at(-1)?.startsWith(path.join(fs.realpathSync(ephRoot), 'agy-homes') + path.sep));
    assert.ok(fs.existsSync(path.join(observedProfiles.at(-1)!, 'config', 'hooks.json')));

    const profile = observedProfiles.at(-1)!;
    const preseeded = await driver.open({
      cwd: process.cwd(), env: hostEnv, agyProfileDir: profile,
      envHook: ({ env }) => ({ ...env, GEMINI_HOME: fakeHostHome }),
    });
    await preseeded.dispose();
    assert.equal(observedHomes.at(-1), fakeHostHome);
    assert.equal(observedProfiles.at(-1), profile);

    // 3. Inherited HOME must NEVER be mutated
    const spiInherit = await driver.open({ cwd: process.cwd() });
    await spiInherit.dispose();
    assert.equal(fs.existsSync(path.join(fakeHostHome, '.gemini')), false);
  });
});

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writePersistentMockAgy(
  dir: string,
  logPath: string,
  opts?: { failOnTurn?: number; hangOnTurn?: number; delayOnTurn?: { turn: number; ms: number } },
): string {
  const scriptPath = path.join(dir, 'mock-persistent-agy.mjs');
  fs.writeFileSync(
    scriptPath,
    `import fs from 'node:fs';
import readline from 'node:readline';

const logPath = ${JSON.stringify(logPath)};
const failOnTurn = ${JSON.stringify(opts?.failOnTurn ?? null)};
const hangOnTurn = ${JSON.stringify(opts?.hangOnTurn ?? null)};
const delayOnTurn = ${JSON.stringify(opts?.delayOnTurn ?? null)};
const args = process.argv.slice(2);
const resumeIdx = args.indexOf('--resume');
const resumeSid = resumeIdx >= 0 ? args[resumeIdx + 1] : null;
const convId = resumeSid || ('conv-persistent-' + process.pid);

fs.appendFileSync(logPath, JSON.stringify({ event: 'spawn', pid: process.pid, args, resumeSid }) + '\\n');

let localTurn = 0;
let initEmitted = false;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', async (line) => {
  if (!line.trim()) return;
  let parsed = null;
  try { parsed = JSON.parse(line); } catch {}
  localTurn += 1;
  const text = parsed?.user?.message ?? parsed?.message?.content ?? line;
  fs.appendFileSync(logPath, JSON.stringify({ event: 'turn', pid: process.pid, localTurn, text }) + '\\n');

  if (!initEmitted) {
    initEmitted = true;
    process.stdout.write(JSON.stringify({ event: 'init', conversation_id: convId, init: { cwd: process.cwd() } }) + '\\n');
  }
  process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_type: 'user_input', state: 'DONE' } }) + '\\n');

  if (hangOnTurn !== null && localTurn === hangOnTurn) {
    return;
  }

  if (delayOnTurn !== null && localTurn === delayOnTurn.turn) {
    await new Promise((r) => setTimeout(r, delayOnTurn.ms));
  }

  if (failOnTurn !== null && localTurn === failOnTurn) {
    process.stdout.write(JSON.stringify({
      event: 'result',
      result: { conversation_id: convId, is_error: true, error: 'upstream 500 internal error' },
    }) + '\\n');
    return;
  }

  const ctxTokens = localTurn * 1000;
  process.stdout.write(JSON.stringify({
    event: 'step_update',
    step_update: {
      step_type: 'agent_response',
      state: 'DONE',
      text_delta: 'reply:' + text,
      usage: { input_tokens: ctxTokens, output_tokens: 20 },
    },
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    event: 'result',
    result: {
      conversation_id: convId,
      response: 'reply:' + text,
      usage: { input_tokens: ctxTokens, output_tokens: 20 * localTurn },
    },
  }) + '\\n');
});

rl.on('close', () => {
  fs.appendFileSync(logPath, JSON.stringify({ event: 'stdin_eof_exit', pid: process.pid }) + '\\n');
  process.exit(0);
});
`,
  );
  return scriptPath;
}

async function runTurnCollect(
  session: ReturnType<typeof createHarnessSession>,
  inputId: string,
  text: string,
): Promise<{ events: HarnessEvent[]; records: RawRecord[] }> {
  const events: HarnessEvent[] = [];
  const records: RawRecord[] = [];
  const afterSeq = session.status().seq;
  let unsubEv!: () => void;
  let unsubRaw!: () => void;
  const done = new Promise<void>((resolve) => {
    unsubRaw = session.subscribeRaw((rec) => records.push(rec), { afterSeq });
    unsubEv = session.events((ev) => {
      events.push(ev);
      if (ev.type === 'turn_ended') {
        resolve();
      }
    });
  });
  try {
    const res = await session.prompt({ inputId, text });
    assert.equal(res.ok, true, `prompt ${inputId} rejected: ${JSON.stringify(res)}`);
    await done;
  } finally {
    unsubEv();
    unsubRaw();
  }
  return { events, records };
}

describe('AgyStreamJsonDriver persistent multi-turn stdin reuse', () => {
  it('reuses a single subprocess across 3 turns (same PID, 1 spawn), emits cold vs warm session_ready telemetry, and exits cleanly on dispose()', async () => {
    const tmp = makeTmpDir('leaf-agy-stdin-reuse-');
    const logPath = path.join(tmp, 'mock.jsonl');
    const mockBin = writePersistentMockAgy(tmp, logPath);
    const driver = new AgyStreamJsonDriver({ bin: process.execPath, baseArgs: [mockBin], cancelGraceMs: 500 });
    const spi = await driver.open({ cwd: tmp, homeIsolation: { mode: 'inherit' } });
    const session = createHarnessSession(spi, { cwd: tmp });

    assert.equal(AGY_STREAM_JSON_CAPABILITIES.supportsPersistentSession, true);
    assert.equal(AGY_STREAM_JSON_CAPABILITIES.spawnsLazilyOnPrompt, true);
    assert.equal(session.capabilities.supportsPersistentSession, true);
    assert.equal(session.capabilities.spawnsLazilyOnPrompt, true);
    assert.equal(session.pid, null, 'lazy spawn: no subprocess before Turn 1');

    let livePid: number | null = null;
    try {
      const t1 = await runTurnCollect(session, 'turn-1', 'first');
      livePid = session.pid;
      assert.ok(typeof livePid === 'number' && livePid > 0, 'session.pid must expose live persistent PID after Turn 1');
      assert.equal(isPidAlive(livePid), true, 'persistent process must remain alive after Turn 1');
      assert.equal(session.status().value.state, 'idle');

      const t1Ready = t1.records.find((r) => r.kind === 'frame' && r.frameType === 'stream-json/session_ready');
      assert.ok(t1Ready && t1Ready.kind === 'frame');
      const t1ReadyPayload = t1Ready.native as StreamJsonSessionReadyFrame;
      assert.equal(t1ReadyPayload.measured, true);
      assert.equal(t1ReadyPayload.reusedProcess, false);
      assert.equal(t1ReadyPayload.sourceFrameType, 'agy/init');
      assert.ok(t1.records.some((r) => r.kind === 'frame' && r.frameType === 'stream-json/prompt_accepted'));

      const t2 = await runTurnCollect(session, 'turn-2', 'second');
      assert.equal(session.pid, livePid, 'Turn 2 must reuse the exact same PID');
      const t2Ready = t2.records.find((r) => r.kind === 'frame' && r.frameType === 'stream-json/session_ready');
      assert.ok(t2Ready && t2Ready.kind === 'frame');
      const t2ReadyPayload = t2Ready.native as StreamJsonSessionReadyFrame;
      assert.equal(t2ReadyPayload.measured, true);
      assert.equal(t2ReadyPayload.reusedProcess, true);
      assert.equal(t2ReadyPayload.sourceFrameType, 'stream-json/persistent_reuse');
      const t2Accepted = t2.records.find((r) => r.kind === 'frame' && r.frameType === 'stream-json/prompt_accepted');
      assert.ok(t2Accepted && t2Accepted.kind === 'frame');
      assert.equal((t2Accepted.native as StreamJsonPromptAcceptedFrame).sourceFrameType, 'agy/step_update:user_input');
      const t2Ended = t2.events.find((e) => e.type === 'turn_ended');
      assert.ok(t2Ended && t2Ended.type === 'turn_ended');
      assert.equal(t2Ended.outcome, 'completed');
      assert.equal(t2Ended.finalText, 'reply:second');

      const t3 = await runTurnCollect(session, 'turn-3', 'third');
      assert.equal(session.pid, livePid, 'Turn 3 must still reuse the exact same PID');
      const t3Ended = t3.events.find((e) => e.type === 'turn_ended');
      assert.ok(t3Ended && t3Ended.type === 'turn_ended');
      assert.equal(t3Ended.finalText, 'reply:third');

      const logEntries = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
      assert.equal(logEntries.filter((e) => e.event === 'spawn').length, 1, 'must spawn exactly once across 3 turns');
      assert.equal(logEntries.filter((e) => e.event === 'turn').length, 3, 'must process all 3 turns');
    } finally {
      await session.dispose();
    }

    assert.equal(session.pid, null);
    assert.ok(livePid !== null && !isPidAlive(livePid), 'dispose() must cleanly shut down idle persistent process (zero zombies)');
    const finalLogs = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.ok(finalLogs.some((e) => e.event === 'stdin_eof_exit' && e.pid === livePid), 'dispose() should close stdin gracefully before SIGTERM');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('never reuses a failed turn process and transparently respawns with --resume on the next turn', async () => {
    const tmp = makeTmpDir('leaf-agy-stdin-fail-');
    const logPath = path.join(tmp, 'mock.jsonl');
    const mockBin = writePersistentMockAgy(tmp, logPath, { failOnTurn: 2 });
    const driver = new AgyStreamJsonDriver({ bin: process.execPath, baseArgs: [mockBin], cancelGraceMs: 400 });
    const spi = await driver.open({ cwd: tmp, homeIsolation: { mode: 'inherit' } });
    const session = createHarnessSession(spi, { cwd: tmp });

    try {
      await runTurnCollect(session, 'turn-1', 'ok-1');
      const pid1 = session.pid!;
      const convId = session.externalSessionId!;
      assert.ok(convId.startsWith('conv-persistent-'));

      const t2 = await runTurnCollect(session, 'turn-2', 'fail-2');
      const t2End = t2.events.find((e) => e.type === 'turn_ended');
      assert.ok(t2End && t2End.type === 'turn_ended' && t2End.outcome === 'failed');

      const t3 = await runTurnCollect(session, 'turn-3', 'recover-3');
      const pid2 = session.pid!;
      assert.notEqual(pid2, pid1, 'Turn 3 after failed Turn 2 must spawn a fresh process');
      const t3End = t3.events.find((e) => e.type === 'turn_ended');
      assert.ok(t3End && t3End.type === 'turn_ended' && t3End.outcome === 'completed');

      const spawns = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.event === 'spawn');
      assert.equal(spawns.length, 2);
      assert.equal(spawns[1].resumeSid, convId, 'respawned Turn 3 must pass --resume <externalSessionId>');
    } finally {
      await session.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('recovers transparently via --resume when idle process crashes (SIGKILL) or when stdin throws synchronously on Turn 2', async () => {
    const tmp = makeTmpDir('leaf-agy-stdin-crash-');
    const logPath = path.join(tmp, 'mock.jsonl');
    const mockBin = writePersistentMockAgy(tmp, logPath);
    const localSpawner = new LocalProcessSpawner();
    let firstChildClosed: Promise<void> | null = null;
    const observingSpawner: ProcessSpawner = {
      kind: 'local',
      async spawn(req: ProcessSpawnRequest): Promise<SpawnedProcessHandle> {
        const handle = await localSpawner.spawn(req);
        if (!firstChildClosed) {
          firstChildClosed = new Promise<void>((resolve) => {
            handle.child.once('close', () => resolve());
          });
        }
        return handle;
      },
    };
    const driver = new AgyStreamJsonDriver({
      bin: process.execPath,
      baseArgs: [mockBin],
      spawner: observingSpawner,
      cancelGraceMs: 400,
    });
    const spi = await driver.open({ cwd: tmp, homeIsolation: { mode: 'inherit' } });
    const session = createHarnessSession(spi, { cwd: tmp });

    try {
      await runTurnCollect(session, 'turn-1', 'before-crash');
      const pid1 = session.pid!;
      const convId = session.externalSessionId!;

      // Kill the idle process with SIGKILL and wait via event notification for close to propagate.
      process.kill(pid1, 'SIGKILL');
      assert.ok(firstChildClosed);
      await firstChildClosed;
      await new Promise((r) => setImmediate(r));
      assert.equal(session.pid, null);
      assert.equal(session.status().value.state, 'idle', 'idle crash must NOT mark session exited');

      const t2 = await runTurnCollect(session, 'turn-2', 'after-crash');
      const pid2 = session.pid!;
      assert.ok(pid2 > 0 && pid2 !== pid1);
      const t2Ready = t2.records.find((r) => r.kind === 'frame' && r.frameType === 'stream-json/session_ready');
      assert.ok(t2Ready && t2Ready.kind === 'frame');
      assert.equal((t2Ready.native as StreamJsonSessionReadyFrame).reusedProcess, false);
      const spawns = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.event === 'spawn');
      assert.equal(spawns.length, 2);
      assert.equal(spawns[1].resumeSid, convId);
    } finally {
      await session.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }

    // Synchronous stdin.write throw fallback test via mock spawner
    let spawnCount = 0;
    const spawnedArgs: string[][] = [];
    const spawner: ProcessSpawner = {
      kind: 'local',
      async spawn(req: ProcessSpawnRequest): Promise<SpawnedProcessHandle> {
        spawnCount += 1;
        spawnedArgs.push([...req.args]);
        const mySpawn = spawnCount;
        const ee = new EventEmitter();
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        let writeCount = 0;
        const origWrite = stdin.write.bind(stdin);
        stdin.write = ((chunk: any, ...rest: any[]) => {
          writeCount += 1;
          if (mySpawn === 1 && writeCount === 2) {
            throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
          }
          return origWrite(chunk, ...rest);
        }) as typeof stdin.write;
        let exitCode: number | null = null;
        const child = Object.assign(ee, {
          pid: 72000 + mySpawn,
          stdin,
          stdout,
          stderr,
          get exitCode() { return exitCode; },
          signalCode: null as NodeJS.Signals | null,
          killed: false,
        }) as unknown as ChildProcess;
        stdin.on('data', () => {
          stdout.write(JSON.stringify({ event: 'init', conversation_id: 'conv-epipe-1' }) + '\n');
          stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-epipe-1', response: `ok-${mySpawn}` } }) + '\n');
        });
        return {
          child,
          pid: 72000 + mySpawn,
          effectiveCwd: req.cwd,
          async killTree() {
            if (exitCode !== null) return;
            exitCode = 0;
            stdout.end();
            stderr.end();
            ee.emit('exit', 0, null);
            ee.emit('close', 0, null);
          },
          async cleanup() {},
        };
      },
    };
    const epipeDriver = new AgyStreamJsonDriver({ spawner });
    const epipeSpi = await epipeDriver.open({ cwd: process.cwd(), homeIsolation: { mode: 'inherit' } });
    const epipeSession = createHarnessSession(epipeSpi);
    try {
      const r1 = await runTurnCollect(epipeSession, 'e1', 'hi-1');
      assert.equal(r1.events.find((e) => e.type === 'turn_ended')?.outcome, 'completed');
      const r2 = await runTurnCollect(epipeSession, 'e2', 'hi-2');
      const end2 = r2.events.find((e) => e.type === 'turn_ended');
      assert.ok(end2 && end2.type === 'turn_ended' && end2.outcome === 'completed');
      assert.equal(end2.finalText, 'ok-2');
      assert.equal(spawnCount, 2);
      assert.ok(spawnedArgs[1]!.includes('--resume') && spawnedArgs[1]!.includes('conv-epipe-1'));
    } finally {
      await epipeSession.dispose();
    }
  });

  it('terminates active persistent process on abort("stop") via SIGTERM and resumes cleanly on next turn', async () => {
    const tmp = makeTmpDir('leaf-agy-stdin-abort-');
    const logPath = path.join(tmp, 'mock.jsonl');
    const mockBin = writePersistentMockAgy(tmp, logPath, { hangOnTurn: 2 });
    const driver = new AgyStreamJsonDriver({ bin: process.execPath, baseArgs: [mockBin], cancelGraceMs: 400 });
    const spi = await driver.open({ cwd: tmp, homeIsolation: { mode: 'inherit' } });
    const session = createHarnessSession(spi, { cwd: tmp });

    try {
      await runTurnCollect(session, 'turn-1', 'ok-1');
      const pid1 = session.pid!;
      const convId = session.externalSessionId!;

      const t2Ended = new Promise<HarnessEvent>((resolve) => {
        const unsub = session.events((ev) => {
          if (ev.type === 'turn_ended') { unsub(); resolve(ev); }
        });
      });
      assert.equal((await session.prompt({ inputId: 'turn-2', text: 'hang-2' })).ok, true);
      await new Promise((r) => setTimeout(r, 40));
      const abortRes = await session.abort('stop');
      assert.equal(abortRes.ok, true);
      const ev2 = await t2Ended;
      assert.equal(ev2.type, 'turn_ended');
      assert.equal(ev2.outcome, 'cancelled');
      assert.equal(isPidAlive(pid1), false, 'aborted persistent child must be terminated');

      const t3 = await runTurnCollect(session, 'turn-3', 'after-abort');
      assert.equal(t3.events.find((e) => e.type === 'turn_ended')?.outcome, 'completed');
      assert.notEqual(session.pid, pid1);
      const spawns = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.event === 'spawn');
      assert.equal(spawns.length, 2);
      assert.equal(spawns[1].resumeSid, convId);
    } finally {
      await session.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('supports explicit opt-out via persistentStdin: false', async () => {
    const tmp = makeTmpDir('leaf-agy-stdin-optout-');
    const logPath = path.join(tmp, 'mock.jsonl');
    const mockBin = writePersistentMockAgy(tmp, logPath);
    const driver = new AgyStreamJsonDriver({ bin: process.execPath, baseArgs: [mockBin], persistentStdin: false });
    const spi = await driver.open({ cwd: tmp, homeIsolation: { mode: 'inherit' } });
    const session = createHarnessSession(spi, { cwd: tmp });

    assert.equal(session.capabilities.supportsPersistentSession, false);
    assert.equal(session.capabilities.spawnsPerTurn, true);

    try {
      await runTurnCollect(session, 'opt-1', 'one');
      await runTurnCollect(session, 'opt-2', 'two');
      const spawns = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.event === 'spawn');
      assert.equal(spawns.length, 2, 'persistentStdin: false must spawn once per turn');
    } finally {
      await session.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('P1-1: aborting Turn 1 AbortController after Turn 1 finishes NEVER kills the reused persistent process during Turn 2 (real LocalProcessSpawner)', async () => {
    const tmp = makeTmpDir('leaf-agy-stdin-p1-signal-');
    const logPath = path.join(tmp, 'mock.jsonl');
    const mockBin = writePersistentMockAgy(tmp, logPath, { delayOnTurn: { turn: 2, ms: 260 } });
    const spawner = new LocalProcessSpawner();
    const driver = new AgyStreamJsonDriver({ bin: process.execPath, baseArgs: [mockBin], spawner, cancelGraceMs: 400 });
    const spi = await driver.open({ cwd: tmp, homeIsolation: { mode: 'inherit' } });
    const session = createHarnessSession(spi, { cwd: tmp });

    try {
      const turn1Ac = new AbortController();
      const t1Events: HarnessEvent[] = [];
      const t1Done = new Promise<void>((resolve) => {
        const unsub = session.events((ev) => {
          t1Events.push(ev);
          if (ev.type === 'turn_ended') { unsub(); resolve(); }
        });
      });
      assert.equal((await session.prompt({ inputId: 'p1-t1', text: 'first', signal: turn1Ac.signal })).ok, true);
      await t1Done;
      const pid1 = session.pid!;
      assert.ok(pid1 > 0 && isPidAlive(pid1));

      // Start Turn 2 on the SAME persistent PID (takes 260ms) and fire Turn 1's stale AbortController mid-Turn-2!
      const t2Events: HarnessEvent[] = [];
      const t2Done = new Promise<void>((resolve) => {
        const unsub = session.events((ev) => {
          t2Events.push(ev);
          if (ev.type === 'turn_ended') { unsub(); resolve(); }
        });
      });
      assert.equal((await session.prompt({ inputId: 'p1-t2', text: 'turn2-survives' })).ok, true);
      setTimeout(() => turn1Ac.abort('stale_turn1_abort'), 25);
      await t2Done;

      const t2End = t2Events.find((e) => e.type === 'turn_ended');
      assert.ok(t2End && t2End.type === 'turn_ended');
      assert.equal(t2End.outcome, 'completed', 'stale Turn-1 AbortSignal must never abort Turn 2');
      assert.equal(t2End.finalText, 'reply:turn2-survives');
      assert.equal(session.pid, pid1, 'persistent process must remain alive with same PID');
      assert.equal(isPidAlive(pid1), true);

      // Verify still alive after grace window (>200ms)
      await new Promise((r) => setTimeout(r, 220));
      assert.equal(session.pid, pid1);
      assert.equal(isPidAlive(pid1), true);
      const spawns = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.event === 'spawn');
      assert.equal(spawns.length, 1, 'must stay on the single persistent process');
    } finally {
      await session.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('P1-2: async EPIPE on Turn 2 when broken child does NOT exit proactively kills stale process and respawns ONCE with --resume (no hang)', async () => {
    let spawnCount = 0;
    let firstKillTreeCalls = 0;
    const spawnedArgs: string[][] = [];
    const spawner: ProcessSpawner = {
      kind: 'local',
      async spawn(req: ProcessSpawnRequest): Promise<SpawnedProcessHandle> {
        spawnCount += 1;
        spawnedArgs.push([...req.args]);
        const mySpawn = spawnCount;
        const ee = new EventEmitter();
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        let exitCode: number | null = null;
        let writes = 0;
        const origWrite = stdin.write.bind(stdin);
        stdin.write = ((chunk: any, ...rest: any[]) => {
          writes += 1;
          if (mySpawn === 1 && writes === 2) {
            // Simulate async EPIPE where child does NOT exit on its own!
            const cb = typeof rest[rest.length - 1] === 'function' ? rest[rest.length - 1] : null;
            setImmediate(() => {
              const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
              stdin.emit('error', epipe);
              if (cb) cb(epipe);
            });
            return true;
          }
          return origWrite(chunk, ...rest);
        }) as typeof stdin.write;
        const child = Object.assign(ee, {
          pid: 80000 + mySpawn,
          stdin,
          stdout,
          stderr,
          get exitCode() { return exitCode; },
          signalCode: null as NodeJS.Signals | null,
          killed: false,
        }) as unknown as ChildProcess;
        stdin.on('data', () => {
          stdout.write(JSON.stringify({ event: 'init', conversation_id: 'conv-p1-2' }) + '\n');
          stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_type: 'user_input', state: 'DONE' } }) + '\n');
          stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-p1-2', response: `ok-spawn-${mySpawn}` } }) + '\n');
        });
        return {
          child,
          pid: 80000 + mySpawn,
          effectiveCwd: req.cwd,
          async killTree() {
            if (mySpawn === 1) firstKillTreeCalls += 1;
            if (exitCode !== null) return;
            exitCode = 143;
            stdout.end();
            stderr.end();
            ee.emit('exit', 143, 'SIGTERM');
            ee.emit('close', 143, 'SIGTERM');
          },
          async cleanup() {},
        };
      },
    };

    const driver = new AgyStreamJsonDriver({ spawner, cancelGraceMs: 300 });
    const spi = await driver.open({ cwd: process.cwd(), homeIsolation: { mode: 'inherit' } });
    const session = createHarnessSession(spi);
    try {
      const t1 = await runTurnCollect(session, 'p1-2-t1', 'hello-1');
      assert.equal(t1.events.find((e) => e.type === 'turn_ended')?.outcome, 'completed');
      assert.equal(session.pid, 80001);

      const t2 = await runTurnCollect(session, 'p1-2-t2', 'hello-2');
      const end2 = t2.events.find((e) => e.type === 'turn_ended');
      assert.ok(end2 && end2.type === 'turn_ended');
      assert.equal(end2.outcome, 'completed');
      assert.equal(end2.finalText, 'ok-spawn-2');
      assert.equal(firstKillTreeCalls, 1, 'broken stuck child must be actively killed');
      assert.equal(spawnCount, 2, 'must respawn exactly once (deduplicated across error + write cb + close)');
      assert.equal(session.pid, 80002);
      assert.ok(spawnedArgs[1]!.includes('--resume') && spawnedArgs[1]!.includes('conv-p1-2'));
    } finally {
      await session.dispose();
    }
  });

  it('P1-3: async EPIPE -> close -> cold respawn emits ONLY the new process cold init session_ready (no premature old-PID reusedProcess:true frame)', async () => {
    let clockMs = 10_000;
    let spawnCount = 0;
    const spawner: ProcessSpawner = {
      kind: 'local',
      async spawn(req: ProcessSpawnRequest): Promise<SpawnedProcessHandle> {
        spawnCount += 1;
        const mySpawn = spawnCount;
        const myPid = 81000 + mySpawn;
        const ee = new EventEmitter();
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        let exitCode: number | null = null;
        let writes = 0;
        const closeChild = (code: number) => {
          if (exitCode !== null) return;
          exitCode = code;
          stdout.end();
          stderr.end();
          ee.emit('exit', code, null);
          ee.emit('close', code, null);
        };
        const origWrite = stdin.write.bind(stdin);
        stdin.write = ((chunk: any, ...rest: any[]) => {
          writes += 1;
          if (mySpawn === 1 && writes === 2) {
            // Async EPIPE followed by close on old PID
            setImmediate(() => {
              stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
              closeChild(1);
            });
            return true;
          }
          return origWrite(chunk, ...rest);
        }) as typeof stdin.write;
        const child = Object.assign(ee, {
          pid: myPid,
          stdin,
          stdout,
          stderr,
          get exitCode() { return exitCode; },
          signalCode: null as NodeJS.Signals | null,
          killed: false,
        }) as unknown as ChildProcess;
        if (mySpawn === 2) {
          clockMs = 50_050; // Cold respawn spawned at +50ms
        }
        stdin.on('data', () => {
          if (mySpawn === 1) {
            clockMs = 11_600;
            stdout.write(JSON.stringify({ event: 'init', conversation_id: 'conv-p1-3' }) + '\n');
            clockMs = 11_630;
            stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_type: 'user_input', state: 'DONE' } }) + '\n');
            clockMs = 12_000;
            stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-p1-3', response: 't1-ok' } }) + '\n');
          } else {
            // Simulate 1,600ms real cold boot on respawned Process #2
            setImmediate(() => {
              clockMs = 51_650;
              stdout.write(JSON.stringify({ event: 'init', conversation_id: 'conv-p1-3' }) + '\n');
              clockMs = 51_680;
              stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_type: 'user_input', state: 'DONE' } }) + '\n');
              clockMs = 52_180;
              stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'ACTIVE', text_delta: 't2-cold-ok' } }) + '\n');
              clockMs = 52_200;
              stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-p1-3', response: 't2-cold-ok' } }) + '\n');
            });
          }
        });
        return {
          child,
          pid: myPid,
          effectiveCwd: req.cwd,
          async killTree() { closeChild(143); },
          async cleanup() {},
        };
      },
    };

    const driver = new AgyStreamJsonDriver({ spawner, now: () => clockMs });
    const spi = await driver.open({ cwd: process.cwd(), homeIsolation: { mode: 'inherit' } });
    const session = createHarnessSession(spi, { now: () => clockMs });
    try {
      clockMs = 10_000;
      await runTurnCollect(session, 'p1-3-t1', 'turn-1');

      clockMs = 50_000;
      const t2 = await runTurnCollect(session, 'p1-3-t2', 'turn-2');
      const readyFrames = t2.records.filter(
        (r): r is Extract<RawRecord, { kind: 'frame' }> => r.kind === 'frame' && r.frameType === 'stream-json/session_ready',
      );
      assert.equal(readyFrames.length, 1, 'Turn 2 fallback must emit exactly ONE authoritative session_ready frame');
      const ready = readyFrames[0]!.native as StreamJsonSessionReadyFrame;
      assert.equal(ready.pid, 81002, 'session_ready must report the respawned new PID, never stale old PID 81001');
      assert.equal(ready.reusedProcess, false, 'session_ready must reflect cold respawn (reusedProcess: false)');
      assert.equal(ready.measured, true);
      assert.equal(ready.sourceFrameType, 'agy/init');
      assert.equal(ready.spawnStartedAtMs, 50_000);
      assert.equal(ready.readyAtMs, 51_650);
    } finally {
      await session.dispose();
    }
  });
});

describe('drivers/agy-stream-json: un-truncated tool args & 16 KB output ceiling', () => {
  it('preserves full multi-line bash command args while keeping 1-line summary compact', () => {
    const multilineBash = [
      'set -euo pipefail',
      'cd /tmp/example-workspace/project',
      'export NODE_ENV=test',
      'for f in packages/*/test/*.test.ts; do',
      '  echo "Running $f with extended diagnostics and full flag verification"',
      '  node --test --test-reporter=spec "$f" | tee -a /tmp/batch3-full-log.txt',
      'done',
      'echo "ALL_TESTS_FINISHED_MARKER_XYZ_987654321"',
    ].join('\n');
    assert.ok(multilineBash.length > 260, 'test bash command must exceed 160-char summary limit');

    // 1. agy step_update tool frame
    const stepParsed = parseAgyStreamLine(
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_type: 'tool',
          state: 'RUNNING',
          call_id: 'call-bash-1',
          tool_name: 'run_command',
          tool_info: {
            parameters: {
              CommandLine: multilineBash,
              WorkingDirectory: '/tmp/example-workspace/project',
            },
          },
        },
      }),
    );
    assert.equal(stepParsed.events.length, 1);
    const ev = stepParsed.events[0]!;
    assert.equal(ev.type, 'tool_started');
    assert.equal(ev.input?.command, multilineBash, 'full multi-line bash command must not be truncated');
    assert.equal(ev.input?.cwd, '/tmp/example-workspace/project');
    assert.deepEqual(ev.input?.raw, {
      CommandLine: multilineBash,
      WorkingDirectory: '/tmp/example-workspace/project',
    });
    assert.ok(ev.input?.summary, 'concise summary must still be emitted');
    assert.ok(ev.input!.summary!.length <= 160, 'summary must stay compact (<= 160 chars)');
    assert.equal(ev.input!.summary!.includes('\n'), false, 'summary must be 1 line');

    // 2. Claude-style assistant tool_use with full file edit args
    const longOld = 'const oldBlock = ' + 'a'.repeat(500) + ';';
    const longNew = 'const newBlock = ' + 'b'.repeat(500) + ';';
    const editParsed = parseAgyStreamLine(
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'call-edit-1',
              name: 'edit_file',
              input: {
                file_path: '/tmp/example-workspace/project/src/deep/module.ts',
                old_string: longOld,
                new_string: longNew,
              },
            },
          ],
        },
      }),
    );
    const editEv = editParsed.events[0]!;
    assert.equal(editEv.type, 'tool_started');
    assert.equal(editEv.input?.filePath, '/tmp/example-workspace/project/src/deep/module.ts');
    assert.equal(editEv.input?.oldString, longOld);
    assert.equal(editEv.input?.newString, longNew);
    assert.equal(editEv.input?.summary, '/tmp/example-workspace/project/src/deep/module.ts');
  });

  it('preserves 12 KB and exact 16 KB tool outputs verbatim while keeping concise 1-line summary separate', () => {
    const out12k = `HEAD_LINE_1\n${'x'.repeat(12 * 1024 - 24)}\nTAIL_12K_OK`;
    assert.equal(Buffer.byteLength(out12k, 'utf8'), 12 * 1024);

    const parsed12k = parseAgyStreamLine(
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_type: 'tool',
          state: 'DONE',
          call_id: 'call-out-12k',
          tool_name: 'run_command',
          tool_info: {
            output: {
              stdout: out12k,
              stderr: 'minor warning\n',
              exitCode: 0,
            },
          },
        },
      }),
    );
    assert.equal(parsed12k.events.length, 1);
    const ev12k = parsed12k.events[0]!;
    assert.equal(ev12k.type, 'tool_ended');
    assert.equal(ev12k.output?.stdout, out12k, '12 KB tool output must be preserved verbatim');
    assert.equal(ev12k.output?.stderr, 'minor warning\n');
    assert.equal(ev12k.output?.exitCode, 0);
    assert.ok(ev12k.output?.summary, 'concise summary must still exist');
    assert.ok(ev12k.output!.summary!.length <= 320, 'summary must stay <= 320 chars');
    assert.equal(ev12k.output!.summary!.includes('\n'), false, 'summary must remain 1 line');

    // Exact 16 KB boundary must also pass verbatim with zero truncation marker
    const out16k = 'y'.repeat(AGY_TOOL_OUTPUT_MAX_BYTES);
    const parsed16k = parseAgyStreamLine(
      JSON.stringify({
        type: 'tool_result',
        tool_use_id: 'call-out-16k',
        name: 'run_command',
        output: out16k,
      }),
    );
    const ev16k = parsed16k.events[0]!;
    assert.equal(ev16k.type, 'tool_ended');
    assert.equal(ev16k.output?.stdout, out16k);
    assert.equal(ev16k.output?.stdout?.includes('[truncated:'), false);
  });

  it('caps oversized >16 KB outputs cleanly with explicit byte-count truncation marker and UTF-8 safety', () => {
    const oversizedAscii = `START_MARKER\n${'A'.repeat(24 * 1024)}\nEND_MARKER`;
    const totalAsciiBytes = Buffer.byteLength(oversizedAscii, 'utf8');
    assert.ok(totalAsciiBytes > AGY_TOOL_OUTPUT_MAX_BYTES);

    const parsed = parseAgyStreamLine(
      JSON.stringify({
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'call-oversized',
              content: oversizedAscii,
              is_error: false,
            },
          ],
        },
      }),
    );
    const ev = parsed.events[0]!;
    assert.equal(ev.type, 'tool_ended');
    const capped = ev.output?.stdout ?? '';
    assert.ok(
      Buffer.byteLength(capped, 'utf8') <= AGY_TOOL_OUTPUT_MAX_BYTES,
      `capped stdout (${Buffer.byteLength(capped, 'utf8')}B) must not exceed ${AGY_TOOL_OUTPUT_MAX_BYTES}B`,
    );
    assert.ok(capped.startsWith('START_MARKER\n'));
    const markerMatch = /\n…\[truncated: (\d+) of (\d+) bytes omitted\]$/.exec(capped);
    assert.ok(markerMatch, `expected explicit byte-count truncation marker, got tail: ${capped.slice(-80)}`);
    const omitted = Number(markerMatch[1]);
    const reportedTotal = Number(markerMatch[2]);
    const prefix = capped.slice(0, markerMatch.index);
    assert.equal(reportedTotal, totalAsciiBytes);
    assert.equal(Buffer.byteLength(prefix, 'utf8') + omitted, totalAsciiBytes);
    assert.equal(ev.output?.raw, capped, 'raw string payload must also respect the 16 KB ceiling');
    assert.ok((ev.output?.summary?.length ?? 0) <= 320);

    // Multi-byte UTF-8 (emoji surrogate pairs + CJK) must never split a code point
    const oversizedEmoji = '🚀中文'.repeat(2_500); // 10 bytes * 2500 = 25,000 bytes
    const cappedEmoji = capAgyToolOutputText(oversizedEmoji);
    assert.ok(Buffer.byteLength(cappedEmoji, 'utf8') <= AGY_TOOL_OUTPUT_MAX_BYTES);
    assert.match(cappedEmoji, /\n…\[truncated: \d+ of 25000 bytes omitted\]$/);
    // Verify no lone UTF-16 surrogates exist in the capped string
    for (let i = 0; i < cappedEmoji.length; i += 1) {
      const c = cappedEmoji.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff) {
        const next = cappedEmoji.charCodeAt(i + 1);
        assert.ok(next >= 0xdc00 && next <= 0xdfff, `found lone high surrogate at index ${i}`);
        i += 1;
      } else {
        assert.ok(!(c >= 0xdc00 && c <= 0xdfff), `found lone low surrogate at index ${i}`);
      }
    }
  });

  it('keeps images refused in AGY_STREAM_JSON_CAPABILITIES matching empirical agy CLI probe', () => {
    assert.ok(AGY_STREAM_JSON_CAPABILITIES.refusedOptions?.images);
  });

  it('uses stderr for summary when stdout is empty string, caps block arrays/arbitrary props, bounds 2 MB write_file inputs, and handles tiny maxBytes', () => {
    // 1. Empty stdout + non-empty stderr -> summary must fall back to stderr
    const stderrOnly = parseAgyStreamLine(
      JSON.stringify({
        type: 'tool_result',
        tool_use_id: 'call-stderr-only',
        name: 'run_command',
        is_error: true,
        output: { stdout: '', stderr: 'fatal: permission denied\n' },
      }),
    );
    const stderrEv = stderrOnly.events[0]!;
    assert.equal(stderrEv.type, 'tool_ended');
    assert.equal(stderrEv.output?.summary, 'fatal: permission denied');

    // 2. Oversized rec.content block array + arbitrary non-hardcoded string property on rec
    const blockArr = [
      { type: 'text', text: 'A'.repeat(10 * 1024) },
      { type: 'text', text: 'B'.repeat(10 * 1024) },
    ];
    const customHuge = 'Z'.repeat(24 * 1024);
    const recParsed = parseAgyStreamLine(
      JSON.stringify({
        type: 'tool_result',
        tool_use_id: 'call-blocks-and-extra',
        name: 'read_file',
        output: { content: blockArr, customDebugDump: customHuge },
      }),
    );
    const recEv = recParsed.events[0]!;
    assert.equal(recEv.type, 'tool_ended');
    const rawRec = recEv.output?.raw as Record<string, unknown>;
    assert.equal(typeof rawRec.content, 'string', 'oversized rec.content block array must be capped');
    assert.ok(Buffer.byteLength(rawRec.content as string, 'utf8') <= AGY_TOOL_OUTPUT_MAX_BYTES);
    assert.equal(typeof rawRec.customDebugDump, 'string');
    assert.ok(Buffer.byteLength(rawRec.customDebugDump as string, 'utf8') <= AGY_TOOL_OUTPUT_MAX_BYTES);

    // 3. 2 MB write_file input capped to 32 KB (AGY_TOOL_INPUT_MAX_BYTES)
    const twoMb = 'W'.repeat(2 * 1024 * 1024);
    const writeParsed = parseAgyStreamLine(
      JSON.stringify({
        type: 'tool_use',
        id: 'call-write-2mb',
        name: 'write_file',
        input: { Path: '/tmp/huge.txt', Content: twoMb, old_string: twoMb, new_string: twoMb },
      }),
    );
    const writeEv = writeParsed.events[0]!;
    assert.equal(writeEv.type, 'tool_started');
    const cappedRawInput = writeEv.input?.raw as Record<string, unknown>;
    assert.ok(Buffer.byteLength(cappedRawInput.Content as string, 'utf8') <= AGY_TOOL_INPUT_MAX_BYTES);
    assert.match(cappedRawInput.Content as string, /\[truncated:/);
    assert.ok(Buffer.byteLength(writeEv.input!.oldString!, 'utf8') <= AGY_TOOL_INPUT_MAX_BYTES);
    assert.ok(Buffer.byteLength(writeEv.input!.newString!, 'utf8') <= AGY_TOOL_INPUT_MAX_BYTES);

    // 4. capAgyToolOutputText edge cases: maxBytes <= 0 and tiny maxBytes < worstMarkerBytes
    assert.equal(capAgyToolOutputText('anything', 0), '');
    assert.equal(capAgyToolOutputText('anything', -10), '');
    const tinyAscii = capAgyToolOutputText('0123456789abcdefghij', 16);
    assert.ok(Buffer.byteLength(tinyAscii, 'utf8') <= 16);
    assert.equal(tinyAscii, '0123456789abcdef');
    const tinyEmoji = capAgyToolOutputText('🚀'.repeat(20), 16);
    assert.ok(Buffer.byteLength(tinyEmoji, 'utf8') <= 16);
    assert.equal(tinyEmoji, '🚀'.repeat(4));

    // 5. Summary with emoji at exact boundary must not split UTF-16 surrogate pairs
    const emojiCmd = `${'x'.repeat(158)}🚀tail`;
    const emojiEv = parseAgyStreamLine(
      JSON.stringify({ type: 'tool_use', id: 'call-emoji-sum', name: 'run_command', input: { command: emojiCmd } }),
    ).events[0]!;
    assert.equal(emojiEv.type, 'tool_started');
    const sum = emojiEv.input?.summary ?? '';
    assert.ok(sum.length <= 160);
    for (let i = 0; i < sum.length; i += 1) {
      const c = sum.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff) {
        const next = sum.charCodeAt(i + 1);
        assert.ok(next >= 0xdc00 && next <= 0xdfff, `lone high surrogate in summary at ${i}`);
        i += 1;
      } else {
        assert.ok(!(c >= 0xdc00 && c <= 0xdfff), `lone low surrogate in summary at ${i}`);
      }
    }
  });

  it('prioritizes toolSummary over CommandLine in input.summary while preserving full CommandLine', () => {
    const rawCmd = 'NODE_PATH=/tmp/example-workspace/foo node --test packages/harness/test/*.test.ts';
    const parsed = parseAgyStreamLine(
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_type: 'tool',
          state: 'RUNNING',
          call_id: 'call-sum-1',
          tool_name: 'run_command',
          tool_info: {
            parameters: {
              CommandLine: rawCmd,
              toolSummary: 'Run harness unit tests',
            },
          },
        },
      }),
    );
    assert.equal(parsed.events.length, 1);
    const ev = parsed.events[0]!;
    assert.equal(ev.type, 'tool_started');
    assert.equal(ev.input?.summary, 'Run harness unit tests');
    assert.equal(ev.input?.command, rawCmd);
  });

  it('emits lightweight keepalive events for active silent thinking / tool_call step_updates instead of []', () => {
    for (const state of ['RUNNING', 'GENERATING', 'IN_PROGRESS']) {
      const thinkEvs = parseAgyStreamLine(
        JSON.stringify({
          event: 'step_update',
          step_update: { step_type: 'thinking', state, text_delta: '' },
        }),
      ).events;
      assert.equal(thinkEvs.length, 1, `expected keepalive for thinking state=${state}`);
      assert.equal(thinkEvs[0]?.type, 'thinking_delta');
      assert.equal(thinkEvs[0]?.type === 'thinking_delta' ? thinkEvs[0].text : null, '');

      const toolEvs = parseAgyStreamLine(
        JSON.stringify({
          event: 'step_update',
          step_update: { step_type: 'tool_call', state, step_index: 4, text_delta: '' },
        }),
      ).events;
      assert.equal(toolEvs.length, 1, `expected keepalive for silent tool_call state=${state}`);
      assert.equal(toolEvs[0]?.type, 'tool_updated');
    }

    // DONE thinking with empty text_delta must NOT emit a spurious keepalive
    const doneThinkEvs = parseAgyStreamLine(
      JSON.stringify({
        event: 'step_update',
        step_update: { step_type: 'thinking', state: 'DONE', text_delta: '' },
      }),
    ).events;
    assert.equal(doneThinkEvs.length, 0);
  });

  it('replays concurrent agy step updates with named DONE and index-only results', () => {
    const frames = [
      { step_type: 'tool_call', state: 'RUNNING', step_index: 4, name: 'run_command', args: { command: 'npm test' } },
      { step_type: 'tool_call', state: 'RUNNING', step_index: 5, name: 'run_command' },
      { step_type: 'tool', state: 'RUNNING', step_index: 6, call_id: 'explicit', tool_info: { name: 'read_file' } },
      { step_type: 'tool_result', step_index: 5, output: 'ok' },
      { step_type: 'tool_call', state: 'DONE', step_index: 4, name: 'run_command', args: { command: 'npm test' }, output: 'passed' },
      { step_type: 'tool', state: 'DONE', step_index: 6, call_id: 'explicit', tool_info: { name: 'read_file' } },
    ];
    const events = frames.flatMap(step_update => parseAgyStreamLine(JSON.stringify({ event: 'step_update', step_update })).events);
    assert.deepEqual(events.map(ev => [ev.type, 'callId' in ev && ev.callId]), [
      ['tool_started', 'step:4'], ['tool_started', 'step:5'], ['tool_started', 'explicit'],
      ['tool_ended', 'step:5'], ['tool_ended', 'step:4'], ['tool_ended', 'explicit'],
    ]);
  });
});

describe('AgyStreamJsonDriver 1.5.25 individual quota false-success guard, 185KB stdin gate & Windows hook escaping', () => {
  it('D1a: fails turn as kind="quota" with parsed reset delay on agy 1.5.25 standalone Individual quota notice (cold, warm Turn 2 & post-tool Step 2), while allowing real model replies with step usage', async () => {
    const nowMs = 1_700_000_000_000;
    const banner = '\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h15m30s.\n';
    const expectedDelayMs = (2 * 3_600 + 15 * 60 + 30) * 1_000;
    const parsedDirect = extractAgyStandaloneQuotaFailure(banner, nowMs);
    assert.ok(parsedDirect);
    assert.equal(parsedDirect.kind, 'quota');
    assert.equal(parsedDirect.retryAfterMs, expectedDelayMs);
    assert.equal(parsedDirect.resetsAtMs, nowMs + expectedDelayMs);

    // 1. Stateful turn adapter: Step 1 uses tokens + runs tool, Step 2 hits quota with 0 step usage & normal end_turn
    let turnNum = 0;
    const spawner: ProcessSpawner = {
      kind: 'mock',
      async spawn() {
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        const stdin = new PassThrough();
        let exitCode: number | null = null;
        let buf = '';
        stdin.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8');
          let idx: number;
          while ((idx = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line) continue;
            turnNum += 1;
            if (turnNum === 1) {
              // Legitimate reply quoting the exact banner text WITH positive step usage must succeed!
              stdout.write(`${JSON.stringify({ type: 'init', session_id: 'sid-agy-q1' })}\n`);
              stdout.write(`${JSON.stringify({ type: 'assistant', message: { id: 'm1', usage: { input_tokens: 120, output_tokens: 24 }, content: [{ type: 'text', text: banner }] } })}\n`);
              stdout.write(`${JSON.stringify({ type: 'result', status: 'SUCCESS', stop_reason: 'end_turn', response: banner, usage: { input_tokens: 120, output_tokens: 24 } })}\n`);
            } else {
              // Warm Turn 2: Step 1 executes a tool with usage, then Step 2 hits synthetic quota banner (0 step usage after tool)
              stdout.write(`${JSON.stringify({ type: 'assistant', message: { id: 'm2-step1', usage: { input_tokens: 80, output_tokens: 15 }, content: [{ type: 'tool_use', id: 'c1', name: 'run_command', input: { command: 'echo ok' } }] } })}\n`);
              stdout.write(`${JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'ok' }] } })}\n`);
              stdout.write(`${JSON.stringify({ type: 'assistant', message: { id: 'm2-step2', content: [{ type: 'text', text: banner }] } })}\n`);
              stdout.write(`${JSON.stringify({ type: 'result', status: 'SUCCESS', stop_reason: 'end_turn', response: banner })}\n`);
            }
          }
        });
        const child = Object.assign(new EventEmitter(), {
          pid: 42421,
          stdin,
          stdout,
          stderr,
          get exitCode() { return exitCode; },
          signalCode: null,
          killed: false,
          kill() {
            exitCode = 0;
            setImmediate(() => { child.emit('exit', 0, null); child.emit('close', 0, null); });
            return true;
          },
        }) as unknown as ChildProcess;
        return {
          pid: 42421,
          child,
          async killTree() { child.kill(); },
          async cleanup() {},
        };
      },
    };

    const driver = new AgyStreamJsonDriver({ bin: 'agy-fake', spawner, now: () => nowMs });
    const session = createHarnessSession(await driver.open({ cwd: process.cwd() }), { cwd: process.cwd() });
    try {
      // Turn 1: real model usage present -> completed
      const t1Done = waitForEvent(session, 'turn_ended');
      assert.equal((await session.prompt({ inputId: 't1', text: 'explain banner' })).ok, true);
      const t1End = await t1Done;
      assert.equal(t1End.outcome, 'completed');

      // Warm Turn 2: post-tool synthetic quota notice without step-2 usage -> failed (kind: 'quota')
      const t2Done = waitForEvent(session, 'turn_ended');
      assert.equal((await session.prompt({ inputId: 't2', text: 'continue work' })).ok, true);
      const t2End = await t2Done;
      assert.equal(t2End.outcome, 'failed');
      assert.equal(t2End.failure?.kind, 'quota');
      assert.equal(t2End.failure?.retryAfterMs, expectedDelayMs);
      assert.equal(t2End.failure?.resetsAtMs, nowMs + expectedDelayMs);
    } finally {
      await session.dispose();
    }
  });

  it('D1b: enforces 185,000-byte stdin frame gate before spawning or writing truncated bytes to agy', async () => {
    let spawnCount = 0;
    const spawner: ProcessSpawner = {
      kind: 'mock',
      async spawn() {
        spawnCount += 1;
        throw new Error('spawner must not be invoked when stdin frame exceeds AGY_MAX_STDIN_FRAME_BYTES');
      },
    };
    const driver = new AgyStreamJsonDriver({ bin: 'agy-fake', spawner });
    const session = createHarnessSession(await driver.open({ cwd: process.cwd() }), { cwd: process.cwd() });
    try {
      const oversizedPrompt = 'x'.repeat(AGY_MAX_STDIN_FRAME_BYTES + 128);
      assert.ok(Buffer.byteLength(formatAgyStreamJsonInput(oversizedPrompt), 'utf8') > AGY_MAX_STDIN_FRAME_BYTES);
      const endedP = waitForEvent(session, 'turn_ended');
      const res = await session.prompt({ inputId: 'oversized-1', text: oversizedPrompt });
      assert.equal(res.ok, false);
      assert.equal(res.code, 'invalid');
      assert.equal(res.failure?.kind, 'context_length');
      assert.equal(res.failure?.code, 'input_too_large');
      assert.equal(spawnCount, 0);
      const ended = await endedP;
      assert.equal(ended.outcome, 'failed');
      assert.equal(ended.failure?.kind, 'context_length');
      assert.equal(ended.failure?.code, 'input_too_large');
    } finally {
      await session.dispose();
    }
  });

  it('D4c: escapes % and sanitizes quotes/parens/metacharacters in win32 agy PreToolUse hook commands', () => {
    const winDeny = buildAgyDenyHookCommand('Denied ("host") & (paren) %USERPROFILE% !BANG! \\path', 'win32');
    assert.ok(winDeny.startsWith('echo {"decision":"deny",'), `unexpected win32 deny cmd: ${winDeny}`);
    assert.equal(winDeny.includes('%USERPROFILE%'), false);
    assert.equal(winDeny.includes('!BANG!'), false);
    assert.equal(winDeny.includes('('), false);
    assert.equal(winDeny.includes(')'), false);
    assert.equal(winDeny.includes('\\"'), false, 'cmd.exe echo payload must not emit backslash-escaped quotes');

    const entry = buildAgyBlockedToolsHookEntry('win32');
    const ctxHookCmd = entry.PreToolUse[1]!.hooks[0]!.command;
    assert.ok(ctxHookCmd.includes('|| (echo {"decision":"deny",'), `unexpected win32 ctx hook cmd: ${ctxHookCmd}`);
    assert.equal(ctxHookCmd.includes('\\"'), false);
  });

  it('parseAgyStreamObject parses decoded agy step_update tool & thinking objects directly without JSON.stringify round-trip', () => {
    const toolObj = {
      event: 'step_update',
      step_update: {
        step_type: 'tool',
        state: 'RUNNING',
        call_id: 'call-obj-1',
        tool_name: 'run_command',
        tool_info: { name: 'run_command', parameters: { CommandLine: 'git status' } },
      },
    };
    const fromObj = parseAgyStreamObject(toolObj, { nowMs: 1_700_000_000_000 });
    const fromLine = parseAgyStreamLine(JSON.stringify(toolObj), { nowMs: 1_700_000_000_000 });
    assert.deepEqual(fromObj.events, fromLine.events);
    assert.equal(fromObj.frameType, 'agy/step_update:tool');
    assert.equal(fromObj.events[0]?.type, 'tool_started');
  });
});
