import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import * as scanExports from '../src/scan/index.ts';
import {
  detectCliAuthEnvVar,
  lookupBinaryOnPath,
  parseOfficialCliAuthStatusOutput,
  probeOfficialCliAuthStatus,
  probeOfficialCliAuthStatusAsync,
  resolveCliAuthProbeTimeoutMs,
  scanCodingClis,
  scanCodingClisAsync,
  scanLocalNodeCapabilities,
  sanitizeCliProbeEnv,
  type CliAuthStatusProbeRequest,
} from '../src/index.ts';
import { makeTmpDir, writeExecutable, writeFile } from './helpers/tmp.ts';

describe('Node CLI auth probing, zero-credential-read privacy & async execution', () => {
  it('takes only subscription facts from an existing authenticated JSON status response', async () => {
    const result = await probeOfficialCliAuthStatusAsync('claude', '/bin/claude', {
      homeDir: '/tmp', env: {}, platform: 'linux',
      cliAuthProbe: () => ({ exitCode: 0, stderr: '', stdout: JSON.stringify({
        loggedIn: true, subscriptionType: 'max', subscriptionExpiresAt: '2027-01-01',
        expiresAt: '2026-12-31', email: 'never@example.com', accessToken: 'private-value',
      }) }),
    });
    assert.equal(result.subscriptionType, 'max');
    assert.equal(result.subscriptionExpiresAt, '2027-01-01T00:00:00.000Z');
    assert.doesNotMatch(JSON.stringify(result), /never@|private-value|2026-12/);
  });

  it('forwards user API keys only when a local/desktop scan opts into ambient credentials', async () => {
    const key = ['local', 'user'].join('-');
    let request: CliAuthStatusProbeRequest | undefined;
    const result = await probeOfficialCliAuthStatusAsync('codex', '/bin/codex', {
      homeDir: '/tmp',
      env: { LEAF_MODE: 'desktop', OPENAI_API_KEY: key },
      platform: 'linux',
      preserveAmbientProviderKeys: true,
      cliAuthProbe: (req) => {
        request = req;
        return { exitCode: 0, stderr: '', stdout: 'Logged in' };
      },
    });
    assert.equal(result.status, 'authenticated');
    assert.equal(request?.env.OPENAI_API_KEY, key);

    const isolated = await probeOfficialCliAuthStatusAsync('codex', '/bin/codex', {
      homeDir: '/tmp',
      env: { LEAF_MODE: 'server', OPENAI_API_KEY: key },
      platform: 'linux',
      cliAuthProbe: (req) => {
        assert.equal(req.env.OPENAI_API_KEY, undefined);
        return { exitCode: 1, stderr: 'not logged in', stdout: '' };
      },
    });
    assert.equal(isolated.status, 'unauthenticated');
  });

  it('treats local API-key and cloud-IAM environments as executable auth without weakening pool isolation', async () => {
    const codexKey = ['local', 'codex', 'key'].join('-');
    const local = await probeOfficialCliAuthStatusAsync('codex', '/bin/codex', {
      homeDir: '/tmp',
      env: { LEAF_MODE: 'local', OPENAI_API_KEY: codexKey },
      platform: 'linux',
      preserveAmbientProviderKeys: true,
      cliAuthProbe: (req) => {
        assert.equal(req.env.OPENAI_API_KEY, codexKey);
        return { exitCode: 1, stdout: '', stderr: 'Not logged in\n' };
      },
    });
    assert.equal(local.status, 'authenticated');

    const managed = await probeOfficialCliAuthStatusAsync('codex', '/bin/codex', {
      homeDir: '/tmp',
      env: { LEAF_MODE: 'server', OPENAI_API_KEY: codexKey },
      platform: 'linux',
      preserveAmbientProviderKeys: false,
      cliAuthProbe: (req) => {
        assert.equal(req.env.OPENAI_API_KEY, undefined);
        return { exitCode: 1, stdout: '', stderr: 'Not logged in\n' };
      },
    });
    assert.equal(managed.status, 'unauthenticated');

    const cloud = await probeOfficialCliAuthStatusAsync('claude', '/bin/claude', {
      homeDir: '/tmp',
      env: {
        LEAF_MODE: 'desktop',
        CLAUDE_CODE_USE_BEDROCK: '1',
        AWS_PROFILE: 'developer',
        AWS_REGION: 'us-west-2',
        CLAUDE_CODE_OAUTH_TOKEN: ['oauth', 'local'].join('-'),
        CLAUDE_CODE_SESSION_ID: 'parent-session-must-strip',
      },
      platform: 'linux',
      preserveAmbientProviderKeys: true,
      cliAuthProbe: (req) => {
        assert.equal(req.env.CLAUDE_CODE_USE_BEDROCK, '1');
        assert.equal(req.env.AWS_PROFILE, 'developer');
        assert.equal(req.env.AWS_REGION, 'us-west-2');
        assert.equal(req.env.CLAUDE_CODE_OAUTH_TOKEN, ['oauth', 'local'].join('-'));
        assert.equal(req.env.CLAUDE_CODE_SESSION_ID, undefined);
        return { exitCode: 1, stdout: '', stderr: 'Not logged in\n' };
      },
    });
    assert.equal(cloud.status, 'authenticated');

    const localProbeEnv = sanitizeCliProbeEnv(
      {
        OPENAI_API_KEY: codexKey,
        ANTHROPIC_BASE_URL: 'https://anthropic.example.test',
        CLAUDE_CODE_USE_VERTEX: '1',
        GOOGLE_APPLICATION_CREDENTIALS: '/home/user/.config/gcloud/application-default.json',
        CLAUDE_CODE_SESSION_ID: 'nested-session',
        LEAF_GATEWAY_TOKEN: ['leaf', 'secret'].join('-'),
      },
      { preserveAmbientProviderKeys: true },
    );
    assert.equal(localProbeEnv.OPENAI_API_KEY, codexKey);
    assert.equal(localProbeEnv.ANTHROPIC_BASE_URL, 'https://anthropic.example.test');
    assert.equal(localProbeEnv.CLAUDE_CODE_USE_VERTEX, '1');
    assert.equal(localProbeEnv.GOOGLE_APPLICATION_CREDENTIALS, '/home/user/.config/gcloud/application-default.json');
    assert.equal(localProbeEnv.CLAUDE_CODE_SESSION_ID, undefined);
    assert.equal(localProbeEnv.LEAF_GATEWAY_TOKEN, undefined);
    const managedProbeEnv = sanitizeCliProbeEnv(
      {
        OPENAI_API_KEY: codexKey,
        ANTHROPIC_BASE_URL: 'https://anthropic.example.test',
        AWS_PROFILE: 'developer',
        CLAUDE_CODE_USE_VERTEX: '1',
      },
      { preserveAmbientProviderKeys: false },
    );
    assert.equal(managedProbeEnv.OPENAI_API_KEY, undefined);
    assert.equal(managedProbeEnv.ANTHROPIC_BASE_URL, undefined);
    assert.equal(managedProbeEnv.AWS_PROFILE, undefined);
    assert.equal(managedProbeEnv.CLAUDE_CODE_USE_VERTEX, undefined);
  });

  it('keeps subscription expiry without a plan, never a credential expiry', async () => {
    const result = await probeOfficialCliAuthStatusAsync('claude', '/bin/claude', {
      homeDir: '/tmp', env: {}, platform: 'linux',
      cliAuthProbe: () => ({ exitCode: 0, stderr: '', stdout: JSON.stringify({
        loggedIn: true, subscriptionExpiresAt: '2026-12-01', expiresAt: '2029-01-01',
      }) }),
    });
    assert.equal(result.subscriptionExpiresAt, '2026-12-01T00:00:00.000Z');
  });

  it('reads only the Devin Account plan and never trusts rejected or unverified stored logins', async () => {
    const probe = (detail: string) => probeOfficialCliAuthStatusAsync('devin', '/bin/devin', {
      homeDir: '/tmp', env: {}, platform: 'linux',
      cliAuthProbe: () => ({ exitCode: 0, stderr: '', stdout: 'Logged in (via Devin).\n' + detail }),
    });
    const result = await probe('User:\n  Email: hidden@example.com\nAccount:\n  Plan:              Free\n  Team ID: secret');
    assert.equal(result.subscriptionType, 'Free');
    assert.doesNotMatch(JSON.stringify(result), /hidden|secret/);
    assert.equal((await probe('  Failed to fetch from server: invalid API key')).status, 'unauthenticated');
    assert.equal((await probe('  Unavailable: timeout')).status, 'unknown');
  });

  it('omits legacy credential-file readers from scan exports and performs ZERO fs syscalls on third-party credential files across linux, darwin, and win32', async () => {
    const exportNames = Object.keys(scanExports);
    assert.equal(exportNames.includes('hasValidCliCredentialFile'), false);
    assert.equal(exportNames.includes('probeKeyringCredentialPresence'), false);
    assert.equal(exportNames.includes('buildClaudeKeychainServiceName'), false);

    const tmp = makeTmpDir('leaf-zero-cred-read-');
    const origReadFileSync = fs.readFileSync;
    const origOpenSync = fs.openSync;
    const origStatSync = fs.statSync;
    const origLstatSync = fs.lstatSync;
    const origAccessSync = fs.accessSync;

    try {
      const binDir = path.join(tmp, 'bin');
      for (const name of ['claude', 'codex', 'agy', 'opencode', 'devin']) {
        writeExecutable(path.join(binDir, name));
      }

      const canaries = [
        'sk-ant-' + 'api03-canary-claude-cred-file-must-never-be-read',
        'sk-proj-' + 'canary-codex-auth-file-must-never-be-read',
        'canary-opencode-auth-file-must-never-be-read',
        'canary-agy-oauth-token-must-never-be-read',
        'canary-devin-toml-cred-must-never-be-read',
      ];

      const forbiddenCredFiles = [
        path.join(tmp, '.claude', '.credentials.json'),
        path.join(tmp, '.codex', 'auth.json'),
        path.join(tmp, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
        path.join(tmp, '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified'),
        path.join(tmp, '.gemini', 'antigravity-cli', 'auth.json'),
        path.join(tmp, '.gemini', 'antigravity-cli', 'jetski_state.pbtxt'),
        path.join(tmp, '.config', 'opencode', 'auth.json'),
        path.join(tmp, '.local', 'share', 'opencode', 'auth.json'),
        path.join(tmp, '.local', 'share', 'devin', 'credentials.toml'),
      ];

      writeFile(forbiddenCredFiles[0]!, JSON.stringify({ claudeAiOauth: { accessToken: canaries[0] } }), 0o600);
      writeFile(forbiddenCredFiles[1]!, JSON.stringify({ tokens: { access_token: canaries[1] } }), 0o600);
      writeFile(forbiddenCredFiles[2]!, canaries[3]!, 0o600);
      writeFile(forbiddenCredFiles[3]!, canaries[3]!, 0o600);
      writeFile(forbiddenCredFiles[4]!, JSON.stringify({ refresh_token: canaries[3] }), 0o600);
      writeFile(forbiddenCredFiles[5]!, 'active_user: "dev@example.com"\nstate: "signed_in"\n', 0o600);
      writeFile(forbiddenCredFiles[6]!, JSON.stringify({ openai: { type: 'api', key: canaries[2] } }), 0o600);
      writeFile(forbiddenCredFiles[7]!, JSON.stringify({ openai: { type: 'api', key: canaries[2] } }), 0o600);
      writeFile(forbiddenCredFiles[8]!, `access_token = "${canaries[4]}"\n`, 0o600);

      const forbiddenSet = new Set(forbiddenCredFiles.map((p) => path.resolve(p)));
      const touchedForbidden: Array<{ op: string; target: string }> = [];

      const recordIfForbidden = (op: string, rawPath: unknown): void => {
        if (typeof rawPath === 'string') {
          const resolved = path.resolve(rawPath);
          if (forbiddenSet.has(resolved)) {
            touchedForbidden.push({ op, target: resolved });
          }
        }
      };

      const fsRec = fs as unknown as Record<string, unknown>;
      fsRec.readFileSync = function spyReadFileSync(p: fs.PathOrFileDescriptor, ...rest: unknown[]) {
        recordIfForbidden('readFileSync', p);
        return (origReadFileSync as (...args: unknown[]) => unknown).call(fs, p, ...rest);
      };
      fsRec.openSync = function spyOpenSync(p: fs.PathLike, ...rest: unknown[]) {
        recordIfForbidden('openSync', p);
        return (origOpenSync as (...args: unknown[]) => unknown).call(fs, p, ...rest);
      };
      fsRec.statSync = function spyStatSync(p: fs.PathLike, ...rest: unknown[]) {
        recordIfForbidden('statSync', p);
        return (origStatSync as (...args: unknown[]) => unknown).call(fs, p, ...rest);
      };
      fsRec.lstatSync = function spyLstatSync(p: fs.PathLike, ...rest: unknown[]) {
        recordIfForbidden('lstatSync', p);
        return (origLstatSync as (...args: unknown[]) => unknown).call(fs, p, ...rest);
      };
      fsRec.accessSync = function spyAccessSync(p: fs.PathLike, ...rest: unknown[]) {
        recordIfForbidden('accessSync', p);
        return (origAccessSync as (...args: unknown[]) => unknown).call(fs, p, ...rest);
      };

      for (const platform of ['linux', 'darwin', 'win32'] as const) {
        const scanned = scanCodingClis({
          homeDir: tmp,
          platform,
          includeSystemDirs: false,
          env: {
            HOME: tmp,
            USERPROFILE: tmp,
            XDG_CONFIG_HOME: path.join(tmp, '.config'),
            XDG_DATA_HOME: path.join(tmp, '.local', 'share'),
            PATH: binDir,
          },
          skipCliAuthProbe: true,
        });
        for (const entry of scanned) {
          assert.equal(entry.hasCredentialFile, false, `[${platform}] ${entry.id}.hasCredentialFile must be false`);
          assert.equal(entry.authStatus, 'unknown', `[${platform}] ${entry.id}.authStatus must be unknown`);
          assert.equal(entry.tier, 'tier1Safe', `[${platform}] ${entry.id}.tier must be tier1Safe`);
        }
      }

      const fullScan = await scanLocalNodeCapabilities({
        homeDir: tmp,
        platform: 'linux',
        includeSystemDirs: false,
        skipLocalModels: true,
        skipCliAuthProbe: true,
        env: {
          HOME: tmp,
          XDG_CONFIG_HOME: path.join(tmp, '.config'),
          XDG_DATA_HOME: path.join(tmp, '.local', 'share'),
          PATH: binDir,
        },
      });

      assert.deepEqual(
        touchedForbidden,
        [],
        `Expected ZERO filesystem touches on third-party credential files, got: ${JSON.stringify(touchedForbidden)}`,
      );

      const serialized = JSON.stringify(fullScan);
      for (const canary of canaries) {
        assert.equal(serialized.includes(canary), false, `secret canary leaked: ${canary}`);
      }
    } finally {
      const fsRec = fs as unknown as Record<string, unknown>;
      fsRec.readFileSync = origReadFileSync;
      fsRec.openSync = origOpenSync;
      fsRec.statSync = origStatSync;
      fsRec.lstatSync = origLstatSync;
      fsRec.accessSync = origAccessSync;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('parses official CLI auth status outputs strictly across claude, codex, devin, agy, opencode, kimi, and pi', () => {
    // Claude JSON and text modes
    assert.equal(
      parseOfficialCliAuthStatusOutput('claude', { exitCode: 0, stdout: '{"loggedIn":true,"authMethod":"claude.ai"}', stderr: '' }),
      'authenticated',
    );
    assert.equal(
      parseOfficialCliAuthStatusOutput('claude', { exitCode: 0, stdout: '{"loggedIn":false}', stderr: '' }),
      'unauthenticated',
    );
    assert.equal(
      parseOfficialCliAuthStatusOutput('claude', { exitCode: 1, stdout: '', stderr: 'Not logged in' }),
      'unauthenticated',
    );
    assert.equal(
      parseOfficialCliAuthStatusOutput('claude', { exitCode: 0, stdout: 'ok\n', stderr: '' }),
      'unknown',
    );

    // Codex stdout & stderr outputs (including API key configured and negative-first checks)
    assert.equal(
      parseOfficialCliAuthStatusOutput('codex', { exitCode: 0, stdout: 'Logged in using ChatGPT\n', stderr: '' }),
      'authenticated',
    );
    assert.equal(
      parseOfficialCliAuthStatusOutput('codex', {
        exitCode: 0,
        stdout: '',
        stderr: 'API key configured - sk-dummy***67890\nAuthentication is checked when you send a request.\n',
      }),
      'authenticated',
    );
    assert.equal(
      parseOfficialCliAuthStatusOutput('codex', { exitCode: 0, stdout: '', stderr: 'Logged in using ChatGPT\n' }),
      'authenticated',
    );
    assert.equal(
      parseOfficialCliAuthStatusOutput('codex', { exitCode: 0, stdout: '', stderr: 'No API key configured\n' }),
      'unauthenticated',
    );
    assert.equal(
      parseOfficialCliAuthStatusOutput('codex', { exitCode: 0, stdout: '', stderr: 'API key not configured\n' }),
      'unauthenticated',
    );
    assert.equal(
      parseOfficialCliAuthStatusOutput('codex', { exitCode: 1, stdout: '', stderr: 'Not logged in\n' }),
      'unauthenticated',
    );
    assert.equal(
      parseOfficialCliAuthStatusOutput('codex', { exitCode: 1, stdout: '', stderr: 'unknown subcommand' }),
      'unknown',
    );

    // Devin exits 0 even when signed out
    assert.equal(
      parseOfficialCliAuthStatusOutput('devin', {
        exitCode: 0,
        stdout: 'Not logged in.\nRun `devin auth login` to authenticate.\n',
        stderr: '',
      }),
      'unauthenticated',
    );
    assert.equal(
      parseOfficialCliAuthStatusOutput('devin', { exitCode: 0, stdout: 'Logged in as ada@example.com\n', stderr: '' }),
      'authenticated',
    );

    // agy models: TSV, space-aligned, ID-only, sign-in prompt, network error, generic stub
    assert.equal(
      parseOfficialCliAuthStatusOutput('agy', {
        exitCode: 0,
        stdout: 'gemini-4-neon-high\tGemini Neon (High)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\n',
        stderr: 'Fetching available models...\n',
      }),
      'authenticated',
    );
    for (const stdout of ['  gemini-3-pro    Gemini Pro', 'claude-opus-5-5-high']) {
      assert.equal(parseOfficialCliAuthStatusOutput('agy', { exitCode: 0, stdout, stderr: '' }), 'authenticated');
      assert.equal(parseOfficialCliAuthStatusOutput('agy', { exitCode: 0, stdout, stderr: 'Please sign in' }), 'unauthenticated');
    }
    assert.equal(
      parseOfficialCliAuthStatusOutput('agy', {
        exitCode: 1,
        stdout: '',
        stderr: 'Fetching available models...\nError: Please sign in to view available models. Launch the CLI without arguments to sign in.\n',
      }),
      'unauthenticated',
    );
    assert.equal(
      parseOfficialCliAuthStatusOutput('agy', {
        exitCode: 1,
        stdout: '',
        stderr: 'Fetching available models...\nError: dial tcp: lookup example.invalid: no such host\n',
      }),
      'unknown',
    );
    assert.equal(parseOfficialCliAuthStatusOutput('agy', { exitCode: 0, stdout: 'ok\n', stderr: '' }), 'unknown');
    assert.equal(parseOfficialCliAuthStatusOutput('agy', { exitCode: 0, stdout: '', stderr: 'Fetching available models...\n' }), 'unknown');

    // opencode auth list: ANSI clack TUI, multiple creds, 0 creds + env var, table, 0 creds signed out, stubs
    assert.equal(
      parseOfficialCliAuthStatusOutput('opencode', {
        exitCode: 0,
        stdout:
          '\x1b[36m┌\x1b[0m  Credentials ~/.local/share/opencode/store\n' +
          '│\n' +
          '●  Anthropic \x1b[2moauth\x1b[0m\n' +
          '│\n' +
          '└  1 credential\n',
        stderr: '',
      }),
      'authenticated',
    );
    assert.equal(
      parseOfficialCliAuthStatusOutput('opencode', {
        exitCode: 0,
        stdout: '┌ Credentials\n│ ○ OpenRouter api\n│ ○ OpenAI oauth\n└ 2 credentials.\n',
        stderr: '',
      }),
      'authenticated',
    );
    assert.equal(
      parseOfficialCliAuthStatusOutput('opencode', {
        exitCode: 0,
        stdout:
          '┌  Credentials\n│\n└  0 credentials\n\n┌  Environment\n│\n●  Groq GROQ_API_KEY\n│\n└  1 environment variable\n',
        stderr: '',
      }),
      'authenticated',
    );
    assert.equal(
      parseOfficialCliAuthStatusOutput('opencode', {
        exitCode: 0,
        stdout: 'PROVIDER  METHOD  ACCOUNT  STATUS\nopenai    oauth   default  Active\n',
        stderr: '',
      }),
      'authenticated',
    );
    // OpenCode v2 tabular `stored` format (and fail-closed `not stored` / header rows)
    assert.equal(
      parseOfficialCliAuthStatusOutput('opencode', {
        exitCode: 0,
        stdout: 'OpenCode Console  Default                     stored\n',
        stderr: '',
      }),
      'authenticated',
    );
    assert.equal(
      parseOfficialCliAuthStatusOutput('opencode', {
        exitCode: 0,
        stdout: 'PROVIDER          PROFILE  STATUS\nOpenCode Console  Default  not stored\n',
        stderr: '',
      }),
      'unknown',
    );
    assert.equal(
      parseOfficialCliAuthStatusOutput('opencode', {
        exitCode: 0,
        stdout: 'No credentials stored\n',
        stderr: '',
      }),
      'unauthenticated',
    );
    assert.equal(
      parseOfficialCliAuthStatusOutput('opencode', { exitCode: 0, stdout: '┌  Credentials\n│\n└  0 credentials\n', stderr: '' }),
      'unauthenticated',
    );
    assert.equal(
      parseOfficialCliAuthStatusOutput('opencode', { exitCode: 0, stdout: '┌ Credentials\n│ (0 credentials)\n└\n', stderr: '' }),
      'unauthenticated',
    );
    assert.equal(
      parseOfficialCliAuthStatusOutput('opencode', { exitCode: 0, stdout: 'No credentials configured.\n', stderr: '' }),
      'unauthenticated',
    );
    assert.equal(parseOfficialCliAuthStatusOutput('opencode', { exitCode: 0, stdout: 'ok\n', stderr: '' }), 'unknown');
    assert.equal(
      parseOfficialCliAuthStatusOutput('opencode', { exitCode: 1, stdout: '', stderr: 'Unknown command: list\n' }),
      'unknown',
    );

    // Kimi & Pi fail-closed outputs
    assert.equal(
      parseOfficialCliAuthStatusOutput('pi', {
        exitCode: 1,
        stdout: JSON.stringify({ status: 'not_ready', reason: 'credentials_not_configured' }),
        stderr: '',
      }),
      'unauthenticated',
    );
    assert.equal(
      parseOfficialCliAuthStatusOutput('kimi', { exitCode: 1, stdout: 'not logged in', stderr: '' }),
      'unauthenticated',
    );
    assert.equal(
      parseOfficialCliAuthStatusOutput('kimi', {
        exitCode: 0,
        stdout: JSON.stringify({
          providers: {
            'custom:moonshot': { type: 'openai', base_url: 'https://gateway.example.test', api_key: 'redacted' },
          },
        }),
        stderr: '',
      }),
      'authenticated',
    );
    assert.equal(
      parseOfficialCliAuthStatusOutput('kimi', {
        exitCode: 0,
        stdout: JSON.stringify({ providers: {} }),
        stderr: '',
      }),
      'unauthenticated',
    );
    assert.deepEqual(
      scanExports.OFFICIAL_CLI_AUTH_STATUS_COMMANDS?.pi?.args,
      ['--list-models'],
    );
    assert.equal(
      parseOfficialCliAuthStatusOutput('pi', {
        exitCode: 0,
        stdout: 'provider      model          context  max-out  thinking  images\nopenai-codex  gpt-6.2-sol    500K     128K     yes       yes\nkimi-coding   k3.1-pro       1.0M     1.0M     yes       yes\n',
        stderr: '',
      }),
      'authenticated',
    );
    assert.equal(
      parseOfficialCliAuthStatusOutput('pi', {
        exitCode: 0,
        stdout: 'No models available. Use /login to log into a provider via OAuth or API key.\n',
        stderr: 'Warning: No models available. Use /login to log into a provider via OAuth or API key.\n',
      }),
      'unauthenticated',
    );
    assert.equal(
      parseOfficialCliAuthStatusOutput('pi', {
        exitCode: 0,
        stdout: JSON.stringify({ status: 'ready', provider: 'openai', authType: 'api_key' }),
        stderr: '',
      }),
      'authenticated',
    );
    assert.equal(
      parseOfficialCliAuthStatusOutput('pi', {
        exitCode: 1,
        stdout: JSON.stringify({ status: 'not_ready', provider: 'openai' }),
        stderr: '',
      }),
      'unauthenticated',
    );

    // Timeouts and null results always degrade honestly to `unknown`
    assert.equal(
      parseOfficialCliAuthStatusOutput('claude', { exitCode: null, stdout: '{"loggedIn":true}', stderr: '', timedOut: true }),
      'unknown',
    );
    assert.equal(
      parseOfficialCliAuthStatusOutput('agy', {
        exitCode: null,
        stdout: 'gemini-4-neon-high\tGemini Neon (High)\n',
        stderr: '',
        timedOut: true,
      }),
      'unknown',
    );
    assert.equal(parseOfficialCliAuthStatusOutput('codex', null), 'unknown');
  });

  it('isolates ambient env keys during CLI probes, detects auth env var names without leaking values, and enforces per-CLI timeouts', () => {
    const tmp = makeTmpDir('leaf-probe-and-env-');
    try {
      const binDir = path.join(tmp, 'bin');
      for (const name of ['claude', 'codex', 'agy', 'opencode', 'devin']) {
        writeExecutable(path.join(binDir, name));
      }

      // 1. Official CLI read-only auth-status subcommand probe via DI hook
      const calls: CliAuthStatusProbeRequest[] = [];
      const probed = scanCodingClis({
        homeDir: tmp,
        platform: 'darwin',
        includeSystemDirs: false,
        env: {
          HOME: tmp, PATH: binDir, LEAF_MODE: 'server', ANTHROPIC_API_KEY: 'ambient', OPENAI_API_KEY: 'ambient',
          CODEX_API_KEY: 'ambient', WINDSURF_API_KEY: 'ambient', GEMINI_API_KEY: 'ambient',
          OPENCODE_API_KEY: 'ambient', CLAUDE_CODE_OAUTH_TOKEN: 'ambient',
        },
        cliAuthProbe: (req) => {
          calls.push(req);
          if (req.cliId === 'claude') {
            return { exitCode: 0, stdout: JSON.stringify({ loggedIn: true }), stderr: '' };
          }
          if (req.cliId === 'codex') {
            return { exitCode: 0, stdout: 'Logged in using ChatGPT\n', stderr: '' };
          }
          if (req.cliId === 'devin') {
            return { exitCode: 0, stdout: 'Not logged in.\n', stderr: '' };
          }
          return null;
        },
      });

      assert.deepEqual(
        calls.map((c) => ({ cliId: c.cliId, args: [...c.args] })),
        [
          { cliId: 'claude', args: ['auth', 'status', '--json'] },
          { cliId: 'codex', args: ['login', 'status'] },
          { cliId: 'agy', args: ['models'] },
          { cliId: 'opencode', args: ['auth', 'list'] },
          { cliId: 'devin', args: ['auth', 'status'] },
        ],
      );

      for (const { env } of calls) {
        assert.equal(Object.values(env).includes('ambient'), false);
        assert.equal(env.HOME, tmp);
      }

      const claude = probed.find((c) => c.id === 'claude')!;
      assert.equal(claude.authStatus, 'authenticated');
      assert.equal(claude.hasCredentialFile, true);
      assert.equal(claude.credentialKind, 'cli_probe');
      assert.equal(claude.credentialLocator, 'official CLI (claude auth status)');
      assert.equal(claude.tier, 'tier2LocalCredentials');

      const codex = probed.find((c) => c.id === 'codex')!;
      assert.equal(codex.authStatus, 'authenticated');
      assert.equal(codex.hasCredentialFile, true);
      assert.equal(codex.credentialKind, 'cli_probe');
      assert.equal(codex.credentialLocator, 'official CLI (codex login status)');

      const devin = probed.find((c) => c.id === 'devin')!;
      assert.equal(devin.authStatus, 'unauthenticated');
      assert.equal(devin.hasCredentialFile, false);
      assert.equal(devin.tier, 'tier1Safe');

      // Devin authenticated probe upgrades to tier2LocalCredentials
      const devinAuthed = scanCodingClis({
        homeDir: tmp,
        platform: 'linux',
        includeSystemDirs: false,
        env: { HOME: tmp, PATH: binDir },
        cliAuthProbe: (req) =>
          req.cliId === 'devin'
            ? { exitCode: 0, stdout: 'Logged in as dev@example.com\n', stderr: '' }
            : null,
      }).find((c) => c.id === 'devin')!;
      assert.equal(devinAuthed.authStatus, 'authenticated');
      assert.equal(devinAuthed.hasCredentialFile, true);
      assert.equal(devinAuthed.credentialKind, 'cli_probe');
      assert.equal(devinAuthed.tier, 'tier2LocalCredentials');

      for (const id of ['agy', 'opencode'] as const) {
        const entry = probed.find((c) => c.id === id)!;
        assert.equal(entry.authStatus, 'unknown');
        assert.equal(entry.hasCredentialFile, false);
        assert.equal(entry.tier, 'tier1Safe');
      }

      // 2. Official auth env var NAME presence (never leaks values; ignores whitespace-only)
      assert.equal(detectCliAuthEnvVar('claude', { ANTHROPIC_API_KEY: '   ' }, 'linux'), null);
      assert.equal(detectCliAuthEnvVar('claude', { ANTHROPIC_API_KEY: 'canary-claude-env' }, 'linux'), 'ANTHROPIC_API_KEY');
      assert.equal(detectCliAuthEnvVar('codex', { CODEX_API_KEY: 'canary-codex-env' }, 'linux'), 'CODEX_API_KEY');
      assert.equal(detectCliAuthEnvVar('devin', { WINDSURF_API_KEY: 'canary-windsurf-env' }, 'linux'), 'WINDSURF_API_KEY');
      assert.equal(detectCliAuthEnvVar('opencode', { OPENCODE_API_KEY: 'canary-opencode-env' }, 'linux'), 'OPENCODE_API_KEY');
      assert.equal(detectCliAuthEnvVar('kimi', { KIMI_MODEL_API_KEY: 'sk-test' }, 'linux'), 'KIMI_MODEL_API_KEY');
      assert.equal(detectCliAuthEnvVar('pi', { ANTHROPIC_API_KEY: 'sk-' + 'ant-test' }, 'linux'), 'ANTHROPIC_API_KEY');
      assert.equal(detectCliAuthEnvVar('agy', { ANTHROPIC_API_KEY: 'x', OPENAI_API_KEY: 'y' }, 'linux'), null);

      writeExecutable(path.join(binDir, 'kimi'));
      writeExecutable(path.join(binDir, 'pi'));
      const envCanaries = [
        'sk-ant-' + 'api03-env-canary-secret-never-leak',
        'sk-proj-' + 'env-canary-secret-never-leak',
        'canary-opencode-env-secret-never-leak',
        'canary-windsurf-env-secret-never-leak',
      ];
      const envScan = scanCodingClis({
        homeDir: tmp,
        platform: 'linux',
        includeSystemDirs: false,
        skipCliAuthProbe: true,
        env: {
          HOME: tmp,
          PATH: binDir,
          ANTHROPIC_API_KEY: envCanaries[0],
          OPENAI_API_KEY: envCanaries[1],
          OPENCODE_API_KEY: envCanaries[2],
          WINDSURF_API_KEY: envCanaries[3],
        },
      });

      for (const cli of envScan) {
        assert.equal(cli.authStatus, 'unknown');
        assert.equal(cli.hasCredentialFile, false);
        assert.equal(cli.credentialLocator, undefined);
        assert.equal(cli.found, true, cli.id);
        if (cli.id === 'kimi' || cli.id === 'agy') {
          assert.equal(cli.detectionNote, undefined, cli.id);
        } else {
          assert.match(cli.detectionNote ?? '', /Sign in via the CLI/i, cli.id);
          assert.doesNotMatch(cli.detectionNote ?? '', /[\u4e00-\u9fff]/, cli.id);
        }
      }

      const serialized = JSON.stringify(envScan);
      for (const canary of envCanaries) {
        assert.equal(serialized.includes(canary), false, `env canary leaked into scan output: ${canary}`);
      }

      // 3. Uninstalled CLI stays `unknown` even if matching env var is set
      const missingBinScan = scanCodingClis({
        homeDir: tmp,
        platform: 'linux',
        includeSystemDirs: false,
        env: { HOME: tmp, PATH: '', ANTHROPIC_API_KEY: envCanaries[0] },
      });
      assert.equal(missingBinScan.find((c) => c.id === 'claude')?.found, false);
      assert.equal(missingBinScan.find((c) => c.id === 'claude')?.hasCredentialFile, false);
      assert.equal(missingBinScan.find((c) => c.id === 'claude')?.authStatus, 'unknown');

      // 4. Per-CLI timeout budgets, AGY_CLI_DISABLE_AUTO_UPDATE, caller override, and skipCliAuthProbe
      assert.equal(resolveCliAuthProbeTimeoutMs('devin', { platform: 'linux' }), 5_000);
      assert.equal(resolveCliAuthProbeTimeoutMs('claude', { platform: 'linux' }), 6_000);
      assert.equal(resolveCliAuthProbeTimeoutMs('codex', { platform: 'linux' }), 6_000);
      assert.equal(resolveCliAuthProbeTimeoutMs('agy', { platform: 'darwin' }), 8_000);
      assert.equal(resolveCliAuthProbeTimeoutMs('agy', { timeoutOverrideMs: 15_000 }), 15_000);
      assert.equal(resolveCliAuthProbeTimeoutMs('agy', { timeoutOverrideMs: 20_000 }), 15_000);
      assert.equal(
        resolveCliAuthProbeTimeoutMs('claude', {
          platform: 'win32',
          binaryPath: 'C:\\Users\\Ada\\AppData\\Roaming\\npm\\claude.cmd',
        }),
        6_000,
      );
      assert.equal(
        resolveCliAuthProbeTimeoutMs('claude', {
          platform: 'win32',
          binaryPath: 'C:\\Users\\Ada\\AppData\\Roaming\\npm\\claude.cmd',
          timeoutOverrideMs: 1_200,
        }),
        1_200,
      );

      const reqs: CliAuthStatusProbeRequest[] = [];
      const agyRes = probeOfficialCliAuthStatus('agy', '/usr/local/bin/agy', {
        homeDir: tmp,
        env: { HOME: tmp },
        platform: 'linux',
        cliAuthProbe: (req) => {
          reqs.push(req);
          return { exitCode: 0, stdout: 'gemini-4-neon-high\tGemini Neon (High)\n', stderr: '' };
        },
      });
      assert.deepEqual(agyRes, { status: 'authenticated', locator: 'official CLI (agy models)' });
      assert.deepEqual(reqs[0]?.args, ['models']);
      assert.equal(reqs[0]?.timeoutMs, 8_000);
      assert.equal(reqs[0]?.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');

      const agyCustom = probeOfficialCliAuthStatus('agy', '/usr/local/bin/agy', {
        homeDir: tmp,
        env: { HOME: tmp, AGY_CLI_DISABLE_AUTO_UPDATE: 'false' },
        platform: 'linux',
        cliAuthProbeTimeoutMs: 2_500,
        cliAuthProbe: (req) => {
          reqs.push(req);
          return { exitCode: 1, stdout: '', stderr: 'Error: Please sign in to view available models.\n' };
        },
      });
      assert.deepEqual(agyCustom, { status: 'unauthenticated', locator: null });
      assert.equal(reqs[1]?.timeoutMs, 2_500);
      assert.equal(reqs[1]?.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'false');

      const opencodeRes = probeOfficialCliAuthStatus('opencode', '/usr/local/bin/opencode', {
        homeDir: tmp,
        env: { HOME: tmp },
        platform: 'linux',
        cliAuthProbe: (req) => {
          reqs.push(req);
          return { exitCode: 0, stdout: '┌ Credentials\n● OpenAI oauth\n└ 1 credential\n', stderr: '' };
        },
      });
      assert.deepEqual(opencodeRes, { status: 'authenticated', locator: 'official CLI (opencode auth list)' });
      assert.deepEqual(reqs[2]?.args, ['auth', 'list']);
      assert.equal(reqs[2]?.timeoutMs, 2_500);
      assert.equal(reqs[2]?.env.CI, '1');
      assert.equal(reqs[2]?.env.NO_COLOR, '1');
      assert.equal(reqs[2]?.env.OPENCODE_DISABLE_AUTOUPDATE, '1');

      let skippedInvoked = false;
      const agySkipped = probeOfficialCliAuthStatus('agy', '/usr/local/bin/agy', {
        homeDir: tmp,
        env: { HOME: tmp },
        platform: 'darwin',
        skipCliAuthProbe: true,
        cliAuthProbe: () => {
          skippedInvoked = true;
          return { exitCode: 0, stdout: 'gemini-4-neon-high\tGemini Neon (High)\n', stderr: '' };
        },
      });
      assert.equal(skippedInvoked, false);
      assert.deepEqual(agySkipped, { status: 'unknown', locator: null });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it(
    'executes real POSIX CLI status shims (including exit-0 stderr capture) and fails closed on generic stubs',
    { skip: process.platform === 'win32' ? '[PLATFORM_ONLY] POSIX shell executable shims' : false },
    () => {
      const tmp = makeTmpDir('leaf-real-exec-probe-');
      try {
        const binDir = path.join(tmp, 'bin');
        writeExecutable(
          path.join(binDir, 'claude'),
          '#!/bin/sh\nif [ "$1" = "auth" ] && [ "$2" = "status" ]; then echo \'{"loggedIn":true}\'; exit 0; fi\nexit 0\n',
        );
        // Codex v0.179.0 writes API key status ONLY to stderr with exit code 0
        writeExecutable(
          path.join(binDir, 'codex'),
          '#!/bin/sh\nif [ "$1" = "login" ] && [ "$2" = "status" ]; then\n  printf "API key configured - sk-dummy***67890\\nAuthentication is checked when you send a request.\\n" >&2\n  exit 0\nfi\nexit 1\n',
        );
        writeExecutable(
          path.join(binDir, 'agy'),
          '#!/bin/sh\nif [ "$1" = "models" ] && [ "$AGY_CLI_DISABLE_AUTO_UPDATE" = "true" ]; then\n  printf "Fetching available models...\\n" >&2\n  printf "gemini-4-neon-high\\tGemini Neon (High)\\nclaude-opus-5-5-high\\tClaude Opus 5.5 (High)\\n"\n  exit 0\nfi\nexit 1\n',
        );
        writeExecutable(
          path.join(binDir, 'opencode'),
          '#!/bin/sh\nif [ "$1" = "auth" ] && [ "$2" = "list" ]; then\n  printf "\\033[36m┌\\033[0m  Credentials\\n│\\n●  OpenAI oauth\\n│\\n└  1 credential\\n"\n  exit 0\nfi\nexit 1\n',
        );
        writeExecutable(path.join(binDir, 'devin'), '#!/bin/sh\necho "ok"\nexit 0\n');

        const firstScan = scanCodingClis({
          homeDir: tmp,
          platform: process.platform,
          includeSystemDirs: false,
          env: { HOME: tmp, PATH: binDir },
        });

        for (const [id, locator] of [
          ['claude', 'official CLI (claude auth status)'],
          ['codex', 'official CLI (codex login status)'],
          ['agy', 'official CLI (agy models)'],
          ['opencode', 'official CLI (opencode auth list)'],
        ] as const) {
          const entry = firstScan.find((c) => c.id === id)!;
          assert.equal(entry.authStatus, 'authenticated', id);
          assert.equal(entry.hasCredentialFile, true, id);
          assert.equal(entry.credentialKind, 'cli_probe', id);
          assert.equal(entry.credentialLocator, locator, id);
        }

        // Generic `echo ok; exit 0` stub must NOT false-positive as authenticated
        assert.equal(firstScan.find((c) => c.id === 'devin')?.authStatus, 'unknown');
        assert.equal(firstScan.find((c) => c.id === 'devin')?.hasCredentialFile, false);

        // Signed-out shims + ChatGPT OAuth on stderr
        writeExecutable(
          path.join(binDir, 'codex'),
          '#!/bin/sh\nif [ "$1" = "login" ] && [ "$2" = "status" ]; then\n  printf "Logged in using ChatGPT\\n" >&2\n  exit 0\nfi\nexit 1\n',
        );
        writeExecutable(
          path.join(binDir, 'agy'),
          '#!/bin/sh\nif [ "$1" = "models" ]; then\n  printf "Fetching available models...\\nError: Please sign in to view available models.\\n" >&2\n  exit 1\nfi\nexit 1\n',
        );
        writeExecutable(
          path.join(binDir, 'opencode'),
          '#!/bin/sh\nif [ "$1" = "auth" ] && [ "$2" = "list" ]; then\n  printf "┌  Credentials\\n│\\n└  0 credentials\\n"\n  exit 0\nfi\nexit 1\n',
        );

        const secondScan = scanCodingClis({
          homeDir: tmp,
          platform: process.platform,
          includeSystemDirs: false,
          env: { HOME: tmp, PATH: binDir },
        });
        assert.equal(secondScan.find((c) => c.id === 'codex')?.authStatus, 'authenticated');
        assert.equal(secondScan.find((c) => c.id === 'codex')?.hasCredentialFile, true);
        assert.equal(secondScan.find((c) => c.id === 'agy')?.authStatus, 'unauthenticated');
        assert.equal(secondScan.find((c) => c.id === 'agy')?.hasCredentialFile, false);
        assert.equal(secondScan.find((c) => c.id === 'opencode')?.authStatus, 'unauthenticated');
        assert.equal(secondScan.find((c) => c.id === 'opencode')?.hasCredentialFile, false);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it(
    'pairs symlinked nvm CLI with sibling node instead of outer bundled Node during auth probing',
    { skip: process.platform === 'win32' ? '[PLATFORM_ONLY] POSIX symlink probe test requires POSIX' : false },
    () => {
      const tmp = makeTmpDir('leaf-sibling-node-probe-');
      try {
        const bundledDir = path.join(tmp, 'bundled', 'node', 'bin');
        const nvmBin = path.join(tmp, 'nvm', 'v22.14.0', 'bin');
        const pkgBin = path.join(tmp, 'nvm', 'v22.14.0', 'lib', 'node_modules', '@openai', 'codex', 'bin');

        writeExecutable(
          path.join(bundledDir, 'node'),
          '#!/bin/sh\necho "ERR_DLOPEN_FAILED: NODE_MODULE_VERSION 127 vs 137" >&2\nexit 1\n',
        );
        writeExecutable(
          path.join(nvmBin, 'node'),
          '#!/bin/sh\necho "Logged in as ada@example.com"\nexit 0\n',
        );
        const entry = path.join(pkgBin, 'codex.js');
        writeExecutable(entry, '#!/usr/bin/env node\n');
        const symlinkCodex = path.join(nvmBin, 'codex');
        fs.symlinkSync(path.relative(nvmBin, entry), symlinkCodex);

        const env: NodeJS.ProcessEnv = { HOME: tmp, PATH: `${bundledDir}:${nvmBin}:/usr/bin:/bin` };
        const resolvedBin = lookupBinaryOnPath('codex', env, process.platform);
        assert.equal(resolvedBin, path.join(fs.realpathSync(nvmBin), 'codex'));

        const probe = probeOfficialCliAuthStatus('codex', resolvedBin!, {
          homeDir: tmp,
          env,
          platform: process.platform,
        });
        assert.equal(probe.status, 'authenticated');
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it('runs multi-CLI auth probes asynchronously in parallel without blocking the event loop', async () => {
    const tmp = makeTmpDir('leaf-parallel-probe-');
    try {
      const binDir = path.join(tmp, 'bin');
      const makeSlowCli = (name: string, output: string) => {
        const scriptPath = path.join(binDir, name);
        writeExecutable(
          scriptPath,
          [
            `#!${process.execPath}`,
            `if (process.argv[2] === '--warmup') process.exit(0);`,
            `setTimeout(() => { console.log(${JSON.stringify(output)}); process.exit(0); }, 180);`,
          ].join('\n') + '\n',
        );
        if (process.platform !== 'win32') {
          execFileSync(scriptPath, ['--warmup'], { stdio: 'ignore' });
        }
      };
      makeSlowCli('claude', '{"loggedIn":true}');
      makeSlowCli('codex', 'Logged in as test@example.com');
      makeSlowCli('devin', 'Authenticated as test');

      let ticks = 0;
      const timer = setInterval(() => {
        ticks += 1;
      }, 25);

      const started = Date.now();
      const clis = await scanCodingClisAsync({
        homeDir: tmp,
        env: { HOME: tmp, PATH: binDir },
        platform: process.platform,
        includeSystemDirs: false,
      });
      const elapsedMs = Date.now() - started;
      clearInterval(timer);

      assert.equal(clis.find((c) => c.id === 'claude')?.authStatus, 'authenticated');
      assert.equal(clis.find((c) => c.id === 'codex')?.authStatus, 'authenticated');
      assert.equal(clis.find((c) => c.id === 'devin')?.authStatus, 'authenticated');
      assert.ok(ticks >= 2, `expected event loop to stay responsive during probes, got ${ticks} ticks`);
      assert.ok(elapsedMs < 500, `expected parallel probes to finish <500ms, took ${elapsedMs}ms`);

      const summary = await scanLocalNodeCapabilities({
        homeDir: tmp,
        env: { HOME: tmp, PATH: binDir },
        platform: process.platform,
        includeSystemDirs: false,
        skipLocalModels: true,
      });
      assert.equal(summary.codingClis.find((c) => c.id === 'devin')?.authStatus, 'authenticated');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

it('distinguishes a proxy challenge and a timeout from an explicit CLI login refusal', () => {
  for (const id of ['agy', 'claude', 'codex'] as const) {
    const out = { stdout: '', stderr: 'HTTP 407 Proxy Authentication Required', exitCode: 1 };
    assert.equal(parseOfficialCliAuthStatusOutput(id, out), 'unknown');
    out.stderr = 'Please sign in';
    assert.equal(parseOfficialCliAuthStatusOutput(id, out), 'unauthenticated');
    assert.equal(parseOfficialCliAuthStatusOutput(id, { ...out, timedOut: true }), 'unknown');
  }
});

describe('LEAF_*_BIN override parity and multi-provider pi CLI auth probing', () => {
  it('honors all 7 LEAF_*_BIN env overrides in scanCodingClis and scanCodingClisAsync without falling through to PATH', async (t) => {
    if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] POSIX executable shell wrappers');
    const tmp = makeTmpDir('leaf-bin-env-override-');
    try {
      const customDir = path.join(tmp, 'custom-bins');
      const pathDir = path.join(tmp, 'path-bins');
      fs.mkdirSync(customDir, { recursive: true });
      fs.mkdirSync(pathDir, { recursive: true });

      const overrides: ReadonlyArray<readonly [string, string, string]> = [
        ['claude', 'LEAF_CLAUDE_BIN', 'custom-claude'],
        ['codex', 'LEAF_CODEX_BIN', 'custom-codex'],
        ['agy', 'LEAF_AGY_BIN', 'custom-agy'],
        ['opencode', 'LEAF_OPENCODE_BIN', 'custom-opencode'],
        ['devin', 'LEAF_DEVIN_BIN', 'custom-devin'],
        ['kimi', 'LEAF_KIMI_BIN', 'custom-kimi'],
        ['pi', 'LEAF_PI_BIN', 'custom-pi'],
      ];

      // Put a decoying codex binary on PATH to prove LEAF_CODEX_BIN shadows it.
      writeExecutable(path.join(pathDir, 'codex'), '#!/bin/sh\necho "Not logged in"\nexit 1\n');

      const env: NodeJS.ProcessEnv = { HOME: tmp, PATH: pathDir, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' };
      const expectedPaths = new Map<string, string>();
      for (const [id, envKey, fileName] of overrides) {
        const binPath = path.join(customDir, fileName);
        writeExecutable(binPath, '#!/bin/sh\nexit 0\n');
        env[envKey] = binPath;
        expectedPaths.set(id, fs.realpathSync(binPath));
      }

      const probedPaths: Record<string, string> = {};
      const cliAuthProbe = (req: CliAuthStatusProbeRequest) => {
        probedPaths[req.cliId] = req.binaryPath;
        return { exitCode: 0, stdout: 'Logged in', stderr: '' };
      };

      const syncRes = scanCodingClis({
        homeDir: tmp,
        env,
        platform: process.platform,
        includeSystemDirs: false,
        cliAuthProbe,
      });
      const asyncRes = await scanCodingClisAsync({
        homeDir: tmp,
        env,
        platform: process.platform,
        includeSystemDirs: false,
        cliAuthProbe,
      });

      for (const results of [syncRes, asyncRes]) {
        for (const [id] of overrides) {
          const entry = results.find((c) => c.id === id);
          assert.equal(entry?.found, true, `expected ${id} found via override`);
          assert.equal(entry?.binaryPath, expectedPaths.get(id), `expected ${id} binaryPath to match LEAF_*_BIN`);
          assert.equal(entry?.authStatus, 'authenticated', `expected ${id} authenticated`);
        }
      }
      assert.equal(probedPaths.codex, expectedPaths.get('codex'), 'codex probe must use LEAF_CODEX_BIN, not PATH codex');

      // Explicit override pointing to a missing binary fails closed instead of falling back to PATH codex
      const missingOverrideEnv: NodeJS.ProcessEnv = {
        HOME: tmp,
        PATH: pathDir,
        LEAF_SCAN_SKIP_SYSTEM_DIRS: '1',
        LEAF_CODEX_BIN: path.join(customDir, 'does-not-exist-codex'),
      };
      const missingAsync = await scanCodingClisAsync({
        homeDir: tmp,
        env: missingOverrideEnv,
        platform: process.platform,
        includeSystemDirs: false,
        cliAuthProbe,
      });
      const missingCodex = missingAsync.find((c) => c.id === 'codex');
      assert.equal(missingCodex?.found, false);
      assert.equal(missingCodex?.binaryPath, null);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('probes real pi CLI via --list-models across openai, openai-codex, kimi-coding, OAR_PI_AGENT_DIR, and logged-out homes', async (t) => {
    if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] POSIX executable shell wrapper for real pi CLI');
    const piPkgDir = path.resolve(import.meta.dirname, '../../../node_modules/@earendil-works/pi-coding-agent');
    const piPkgJsonPath = path.join(piPkgDir, 'package.json');
    if (!fs.existsSync(piPkgJsonPath)) return;
    const piPkg = JSON.parse(fs.readFileSync(piPkgJsonPath, 'utf8')) as { bin?: string | { pi?: string } };
    const binRel = typeof piPkg.bin === 'string' ? piPkg.bin : piPkg.bin?.pi;
    if (!binRel) return;
    const realPiEntry = path.resolve(piPkgDir, binRel);
    if (!fs.existsSync(realPiEntry)) return;

    const tmp = makeTmpDir('leaf-real-pi-auth-');
    try {
      const binDir = path.join(tmp, 'bin');
      fs.mkdirSync(binDir, { recursive: true });
      const piWrapper = path.join(binDir, 'pi');
      writeExecutable(
        piWrapper,
        `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(realPiEntry)} "$@"\n`,
      );

      // 1. Logged-out home -> unauthenticated
      const emptyHome = path.join(tmp, 'home-empty');
      fs.mkdirSync(emptyHome, { recursive: true });
      const unauthScan = await scanCodingClisAsync({
        homeDir: emptyHome,
        env: { HOME: emptyHome, PATH: binDir, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' },
        platform: process.platform,
        includeSystemDirs: false,
      });
      const unauthPi = unauthScan.find((c) => c.id === 'pi');
      assert.equal(unauthPi?.found, true);
      assert.equal(unauthPi?.authStatus, 'unauthenticated');

      // 2. Non-google-ai-ultra API key (openai) -> authenticated + live models
      const openaiHome = path.join(tmp, 'home-openai');
      fs.mkdirSync(path.join(openaiHome, '.pi', 'agent'), { recursive: true });
      writeFile(
        path.join(openaiHome, '.pi', 'agent', 'auth.json'),
        JSON.stringify({ openai: { type: 'api_key', key: ['test', 'placeholder', 'key'].join('-') } }),
      );
      const openaiScan = await scanCodingClisAsync({
        homeDir: openaiHome,
        env: { HOME: openaiHome, PATH: binDir, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' },
        platform: process.platform,
        includeSystemDirs: false,
      });
      const openaiPi = openaiScan.find((c) => c.id === 'pi');
      assert.equal(openaiPi?.authStatus, 'authenticated');
      assert.ok(openaiPi?.suggestedModels?.some((m) => m.id.startsWith('openai/') && m.source === 'live'));

      // 3. Multi-provider OAuth (openai-codex + kimi-coding) via LEAF_PI_BIN + OAR_PI_AGENT_DIR
      const customAgentDir = path.join(tmp, 'custom-pi-agent');
      fs.mkdirSync(customAgentDir, { recursive: true });
      writeFile(
        path.join(customAgentDir, 'auth.json'),
        JSON.stringify({
          'openai-codex': { type: 'oauth', access: 'tok-a', refresh: 'ref-a', expires: Date.now() + 3_600_000 },
          'kimi-coding': { type: 'oauth', access: 'tok-b', refresh: 'ref-b', expires: Date.now() + 3_600_000 },
        }),
      );
      const oauthScan = await scanCodingClisAsync({
        homeDir: emptyHome,
        env: {
          HOME: emptyHome,
          PATH: '',
          LEAF_SCAN_SKIP_SYSTEM_DIRS: '1',
          LEAF_PI_BIN: piWrapper,
          OAR_PI_AGENT_DIR: customAgentDir,
        },
        platform: process.platform,
        includeSystemDirs: false,
      });
      const oauthPi = oauthScan.find((c) => c.id === 'pi');
      assert.equal(oauthPi?.found, true);
      assert.equal(oauthPi?.authStatus, 'authenticated');
      assert.ok(oauthPi?.suggestedModels?.some((m) => m.id.startsWith('openai-codex/') && m.source === 'live'));
      assert.ok(oauthPi?.suggestedModels?.some((m) => m.id.startsWith('kimi-coding/') && m.source === 'live'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
