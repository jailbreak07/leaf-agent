import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { writeCliProbeDiskCache } from '../../node/src/index.ts';
import { GatewayServer } from '../src/index.ts';

test('owner alone can export bounded, shareable runtime diagnostics', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-diag-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateDbPath = path.join(dir, 'state.db');
  const socketPath = path.join(dir, 'kernel.sock');
  const db = openKernelDb(stateDbPath);
  t.after(() => db.close());
  const kernel = new KernelServer(db, { socketPath, groupCommitMs: 1 });
  await kernel.start();
  t.after(() => kernel.close());
  const env = {
    HOME: dir, LEAF_DATA_DIR: dir, LEAF_CLI_PROBE_CACHE_PATH: path.join(dir, 'cli-cache.json'),
    LEAF_DESKTOP_BUILD_SEQ: '123', OPENAI_API_KEY: 'sk-private-environment',
  };
  const binaryPath = path.join(dir, 'private-binary');
  fs.writeFileSync(binaryPath, 'fake');
  assert.ok(writeCliProbeDiskCache({
    env, cliId: 'cli-codex', cwd: dir, binaryPath, data: { version: '1.2.3', authState: 'authenticated' },
  }).written);
  let scans = 0;
  const gateway = new GatewayServer({
    env, host: '127.0.0.1', port: 0, stateDbPath, socketPath, tracesDir: path.join(dir, 'traces'),
    requireAuth: true, authPassphrase: 'private-owner', editorToken: 'private-editor',
    buildId: '0.1.3+abcdef1234',
    scanLocalOnboardingTools: async opts => {
      scans++;
      if (scans === 2) throw new Error('private-cli-exception');
      if (scans === 1) assert.ok(opts.skipCliAuthProbe && opts.skipLocalModels);
      return {
        ok: true, platform: 'linux', scannedAt: '', scanLatencyMs: 1, localModels: [],
        codingClis: [
          { id: 'cli-codex', name: 'private-name', version: null, binaryPath, readiness: 'unknown',
            credential: { kind: 'file', locator: 'private-locator', uploaded: false }, note: 'private-note' },
          { id: 'cli-pi', name: 'Pi', version: opts.skipCliAuthProbe ? 'Bearer private-version' : '4.5.6', binaryPath, readiness: 'needs_sign_in', credential: null },
        ],
      };
    },
  });
  const { url } = await gateway.start();
  t.after(() => gateway.close());
  const target = url + '/api/diagnostics/export';
  const headers = { Authorization: 'Bearer private-owner' };
  const denied = await fetch(target, { headers: { Authorization: 'Bearer private-editor' } });
  assert.equal(denied.status, 403);
  assert.equal((await fetch(target)).status, 401);
  assert.equal(scans, 0);

  db.raw.exec(`
    INSERT INTO actors(id, kind, name, work_dir, updated_at) VALUES ('private-actor','root','private-name','private-dir',1);
    INSERT INTO issues(id,num,title,body,created_at,updated_at) VALUES ('I1',1,'private-title','私密工单正文',1,1);
    INSERT INTO inbox(target_actor_id,sender_id,kind,payload,deliver_at,created_at) VALUES
      ('private-actor','user','message','{"text":"私密对话正文"}',1,1);
    INSERT OR REPLACE INTO kernel_meta(key,val,updated_at) VALUES ('runner_capacity','{"runnerCount":2,"runners":["private"]}',1);
    INSERT INTO turn_attempts(attempt_id,actor_id,turn_id,lease_epoch,status,started_at,settled_at,updated_at,steps_completed,failure_reason)
      VALUES ('private-attempt','private-actor','private-turn',1,'failed',1000,2500,2500,3,'turn_timeout:hard_limit 私密对话正文 Bearer private-token'),
             ('other','private-actor','other',2,'completed',1000,3000,3000,1,'ENOSPC');
  `);
  const logs = path.join(dir, 'logs');
  fs.mkdirSync(logs);
  fs.writeFileSync(path.join(logs, 'desktop-local-runtime.log'), [
    '[stderr] error EACCES', 'x'.repeat(140000),
    ...Array(15).fill('[stderr] [leaf runner] actor=private-actor failed: HTTP 429 私密工单正文'),
    '[stderr] {"event":"gateway.request.unhandled_error","ts":1797833200000,"error":"ECONNREFUSED sk-private-key Cookie: private-cookie"}',
  ].join('\n'));
  fs.writeFileSync(path.join(logs, 'sidecar-stderr.log'),
    'warning EPIPE password=private-password Bearer private-oauth 私密对话正文\n{"event":"private-event","level":"error","message":"私密工单正文"}');
  const response = await fetch(target, { headers });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const { text } = await response.json();
  assert.match(text, /0\.1\.3 build=123 commit=abcdef1234/);
  assert.ok(text.includes(process.version) && text.includes(process.arch) && text.includes(process.platform));
  assert.match(text, /Gateway online.*\nKernel online.*\nRunner registered=2 activeTurns=0/);
  assert.match(text, /cli-codex version=1\.2\.3 readiness=ready/);
  assert.match(text, /cli-pi version=unknown readiness=needs_sign_in/);
  assert.match(text, /failed attempt=1 steps=3 durationMs=1500 TURN_TIMEOUT/);
  assert.match(text, /ERROR gateway.request.unhandled_error ECONNREFUSED/);
  assert.match(text, /WARN unknown EPIPE/);
  assert.equal(text.match(/RATE_LIMIT/g)?.length, 11);
  assert.doesNotMatch(text, /private|Bearer|Cookie|password|私密|EACCES|ENOSPC/i);
  assert.ok(!text.includes(dir));

  env.LEAF_DESKTOP_BUILD_SEQ = 'private-build';
  Object.assign(env, { LEAF_APP_VERSION: 'private-version', LEAF_DESKTOP_BUILD_SHA: 'private-sha' });
  fs.rmSync(logs, { recursive: true });
  const retry = await fetch(target, { headers });
  const report = await retry.json();
  assert.match(report.text, /build=unknown commit=unknown/);
  assert.match(report.text, /\[CLI\]\nunavailable/);
  assert.doesNotMatch(report.text, /private|ECONNREFUSED|EPIPE/);

  // The real settings page has just run a full scan. Reuse its result without probing again.
  const tools = await fetch(url + '/api/onboarding/local-tools', { headers });
  assert.equal(tools.status, 200);
  const cached = await (await fetch(target, { headers })).json();
  assert.equal(scans, 3);
  assert.match(cached.text, /cli-pi version=4.5.6 readiness=needs_sign_in/);
  assert.doesNotMatch(cached.text, /private/);
});

test('local diagnostics tolerate an offline kernel and never follow log symlinks', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-diag-local-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateDbPath = path.join(dir, 'state.db');
  openKernelDb(stateDbPath).close();
  const logs = path.join(dir, 'logs');
  fs.mkdirSync(logs);
  if (process.platform !== 'win32') {
    const outside = path.join(dir, 'private');
    fs.writeFileSync(outside, 'ERROR ENOSPC');
    fs.symlinkSync(outside, path.join(logs, 'desktop-local-runtime.log'));
    fs.symlinkSync(outside, path.join(logs, 'runner.log'));
  }
  const gateway = new GatewayServer({
    host: '127.0.0.1', port: 0, stateDbPath, socketPath: path.join(dir, 'missing.sock'),
    tracesDir: path.join(dir, 'traces'), requireAuth: false,
    env: { HOME: dir, USERPROFILE: dir, LEAF_DATA_DIR: dir, PATH: dir },
  });
  const { url } = await gateway.start();
  t.after(() => gateway.close());
  const response = await fetch(url + '/api/diagnostics/export');
  assert.equal(response.status, 200);
  const { text } = await response.json();
  assert.match(text, /Kernel unreachable.*\nRunner registered=unknown activeTurns=unknown/);
  assert.doesNotMatch(text, /private|ENOSPC|missing\.sock|unavailable/);
});

test('diagnostics attribute settled attempts and warnings without copying model IDs or failure details', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-diag-attribution-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateDbPath = path.join(dir, 'state.db');
  const db = openKernelDb(stateDbPath);
  t.after(() => db.close());
  db.raw.exec(`
    INSERT INTO actors(id, kind, name, model, updated_at) VALUES
      ('private-root','root','私密','claude-code/private-model',1),
      ('private-worker','worker','私密','delegate:codex-exec/private-model',1),
      ('private-api','worker','私密','api:private-provider/private-model',1),
      ('private-custom','worker','私密','delegate:private-driver/private-model',1);
  `);
  let seq = 0;
  const insert = db.raw.prepare(`
    INSERT INTO turn_attempts(attempt_id,actor_id,turn_id,lease_epoch,status,started_at,settled_at,updated_at,failure_reason)
    VALUES (?, ?, 'private-turn', ?, ?, 1000, ?, ?, ?)
  `);
  function attempt(actor: string, status: string, reason: string) {
    seq++;
    insert.run('private-' + seq, 'private-' + actor, seq, status, 1000 + seq, 1000 + seq, reason);
  }
  attempt('worker', 'failed', 'EPERM'); // Eleventh, outside the report.
  attempt('worker', 'failed', 'delegate_exit_code:1 Bearer private-key');
  attempt('root', 'failed', 'agy_cli_exit_code:2 私密对话正文');
  attempt('api', 'exhausted', 'INFERENCE_FAILED: sk-private-key');
  attempt('deleted', 'failed', 'delegate_auth_required:codex');
  attempt('root', 'failed', 'AUTH_REQUIRED');
  // Both early denials and backoff preserve the pending input via a released attempt.
  attempt('worker', 'released', 'cli_not_authorized:agy');
  attempt('worker', 'released', 'cli_not_authorized');
  attempt('deleted', 'released', 'delegate_rate_limited_429:agy');
  attempt('root', 'released', 'claude_cli_rate_limited_429');
  attempt('custom', 'interrupted', 'private-driver_cli_exit_code:1234567890');
  for (let i = 0; i < 15; i++) attempt('worker', 'released', 'turn_released');
  attempt('worker', 'completed', 'ENOSPC');
  const meta = db.raw.prepare(`INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, created_at, meta)
    VALUES (?, ?, ?, ?, 'assistant', ?, ?)`);
  meta.run('one', 'private-worker', 'private-turn', 'assistant', 1, JSON.stringify({
    runtimeMode: 'agy-cli', driverId: 'agy-stream-json', configRejectionCode: 'client_400_non_retryable',
    invalidRequest: 'private message',
  }));
  meta.run('two', 'private-worker', 'different', 'assistant', 2, '{"driverId":"codex"}');
  meta.run('three', 'private-worker', 'private-turn', 'user', 3, '{"driverId":"codex"}');
  meta.run('four', 'private-root', 'private-turn', 'assistant', 4, JSON.stringify({
    runtimeMode: 'private-mode', driverId: 'private-driver', configRejectionCode: 'private-code',
  }));
  meta.run('five', 'private-api', 'private-turn', 'assistant', 5, '{"runtimeMode":"api"}');
  const logs = path.join(dir, 'logs');
  fs.mkdirSync(logs);
  fs.writeFileSync(path.join(logs, 'desktop-local-runtime.log'), [
    '[stderr] {"event":"runner.turn","status":"failed","reason":"agy_cli_exit_code:1","actorId":"private-worker"}',
    '[stderr] {"event":"runner.turn","status":"blocked","reason":"cli_not_authorized:codex"}',
    '[stderr] {"event":"runner.silent_tool","actorId":"private-worker"}',
    '[stderr] {"event":"turn.post_end_stall_warning","actorId":"private-worker"}',
    '[stderr] warning delegate_rate_limited_429:claude',
    '[stderr] warning delegate_auth_required:private-driver',
    '[stderr] (node:123) ExperimentalWarning: SQLite is an experimental feature',
    '[stderr] (Use `node --trace-warnings ...` to show where the warning was created)',
    ...Array(15).fill('[stderr] warning C:\\Users\\private-name\\file.txt Cookie: private-cookie'),
  ].join('\r\n'));
  const gateway = new GatewayServer({
    host: '127.0.0.1', port: 0, stateDbPath, socketPath: path.join(dir, 'missing.sock'),
    tracesDir: path.join(dir, 'traces'), requireAuth: false,
    env: { HOME: dir, USERPROFILE: dir, LEAF_DATA_DIR: dir, PATH: dir },
  });
  const { url } = await gateway.start();
  t.after(() => gateway.close());
  const response = await fetch(url + '/api/diagnostics/export');
  assert.equal(response.status, 200);
  const { text } = await response.json();
  assert.equal(text.match(/ attempt=/g)?.length, 10);
  assert.match(text, /failed .* PROCESS_EXIT role=worker runtime=agy exitCode=1 runtimeMode=agy-cli driverId=agy-stream-json configRejectionCode=client_400_non_retryable/);
  assert.match(text, /failed .* PROCESS_EXIT role=root runtime=agy exitCode=2/);
  assert.match(text, /exhausted .* INFERENCE_FAILED role=worker runtime=api runtimeMode=api/);
  assert.match(text, /failed .* CLI_AUTH_REQUIRED role=unknown runtime=codex/);
  assert.match(text, /failed .* AUTH_REQUIRED role=root runtime=unknown/);
  assert.match(text, /blocked .* CLI_NOT_AUTHORIZED role=worker runtime=agy/);
  assert.match(text, /blocked .* CLI_NOT_AUTHORIZED role=worker runtime=agy runtimeMode=agy-cli/);
  assert.doesNotMatch(text, /runtimeSource=actor/);
  assert.match(text, /released .* RATE_LIMIT role=unknown runtime=agy/);
  assert.match(text, /released .* RATE_LIMIT role=root runtime=claude/);
  assert.match(text, /interrupted .* PROCESS_EXIT role=worker runtime=unknown\n/);
  assert.match(text, /ERROR runner.turn PROCESS_EXIT runtime=agy exitCode=1/);
  assert.match(text, /ERROR runner.turn CLI_NOT_AUTHORIZED runtime=codex/);
  assert.match(text, /WARN runner\.silent_tool/);
  assert.match(text, /WARN turn\.post_end_stall_warning/);
  assert.match(text, /WARN unknown RATE_LIMIT runtime=claude/);
  assert.match(text, /WARN unknown CLI_AUTH_REQUIRED\n/);
  assert.match(text, /WARN node EXPERIMENTAL_WARNING/);
  assert.match(text, /WARN unclassified count=15/);
  assert.doesNotMatch(text, /private|Bearer|Cookie|Users|私密|EPERM|ENOSPC|1234567890|WARN unknown unknown/i);
  assert.ok(!text.includes(dir));
});

test('export uses live settings, redacted credential readiness and independent channel health snapshots', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-diag-api-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateDbPath = path.join(dir, 'state.db');
  const db = openKernelDb(stateDbPath);
  db.raw.exec(`
    INSERT INTO actors(id, kind, name, model, updated_at) VALUES ('root', 'root', 'Leaf', NULL, 1);
    INSERT INTO turn_attempts(attempt_id,actor_id,turn_id,lease_epoch,status,started_at,settled_at,updated_at,failure_reason)
    VALUES ('attempt', 'root', 'turn', 1, 'failed', 1000, 1001, 1001, 'provider_error');
  `);
  db.close();
  const settings = path.join(dir, 'settings.json');
  fs.writeFileSync(settings, JSON.stringify({
    rootRuntime: 'api', 'model.root': 'gpt-4o', worker: 'delegate:claude/sonnet',
    activeProviderKind: 'custom', providerBaseUrl: 'https://private-fallback.invalid',
  }));
  const piPath = path.join(dir, 'private-pi.mjs');
  fs.writeFileSync(piPath, 'throw Error("private-pi must never be executed")');
  fs.writeFileSync(path.join(dir, 'provider-keys.json'), JSON.stringify({
    version: 1,
    providers: {
      custom: {
        baseUrl: 'https://private-user:private-password@private-host.invalid:8443/private-path?token=private-token#private-ref',
        slots: [{ id: 'private-slot', apiKey: 'sk-private-key-XYZZ', headers: { Authorization: 'Bearer private-header' } }],
      },
      anthropic: { apiKeyEnv: 'PRIVATE_PROVIDER_API_KEY', baseUrl: 'private-invalid-url' },
      'private-provider': { apiKey: 'private-key' },
    },
  }), { mode: 0o600 });
  const env = {
    HOME: dir, USERPROFILE: dir, PATH: dir, LEAF_DATA_DIR: dir, LEAF_PI_AI_PATH: piPath,
    GEMINI_API_KEY: 'private-env-key-WXYZ', GEMINI_BASE_URL: 'http://127.0.0.1:1234/private?key=private',
    OPENAI_BASE_URL: '',
  };
  const gateway = new GatewayServer({
    host: '127.0.0.1', port: 0, stateDbPath, socketPath: path.join(dir, 'missing.sock'),
    tracesDir: path.join(dir, 'traces'), requireAuth: false, env,
  });
  const { url } = await gateway.start();
  t.after(() => gateway.close());
  const channelStub = {
    displayName: 'private-name',
    async start() {}, async stop() {}, async send(): Promise<never> { throw Error('unexpected send'); },
  };
  gateway.adapters.register({
    ...channelStub, channel: 'private-channel',
    health() { throw Error('Bearer private-channel-secret'); },
  });
  gateway.adapters.register({
    ...channelStub, channel: 'feishu',
    health: () => ({ channel: 'private-id', status: 'degraded', detail: 'ECONNRESET Cookie: private-cookie 私密正文' }),
  });
  gateway.adapters.register({
    ...channelStub, channel: 'demo',
    health: () => ({ channel: 'demo', status: 'ready', detail: 'private latency 429' }),
  });
  async function report() {
    const response = await fetch(url + '/api/diagnostics/export');
    assert.equal(response.status, 200);
    const { text } = await response.json();
    assert.doesNotMatch(text, /private|Bearer|Cookie|password|私密|XYZZ|WXYZ|fingerprint|apiKeyEnv|slotCount|RATE_LIMIT/i);
    assert.ok(!text.includes(dir));
    return text;
  }
  const first = await report();
  assert.match(first, /rootRuntime=api rootModel=gpt-4o workerModel=claude\/sonnet/);
  assert.match(first, /PROVIDER_ERROR role=root runtime=api runtimeSource=settings/);
  assert.match(first, /@earendil-works\/pi-ai available=true/);
  assert.match(first, /provider=custom baseUrl=https:\/\/\[redacted\]:8443 keyConfigured=true/);
  assert.match(first, /provider=anthropic baseUrl=invalid keyConfigured=false/);
  assert.match(first, /provider=gemini baseUrl=http:\/\/localhost:1234 keyConfigured=true/);
  assert.match(first, /channel=unknown status=unknown error=HEALTH_CHECK_FAILED/);
  assert.match(first, /channel=feishu status=degraded error=ECONNRESET/);
  assert.match(first, /channel=demo status=ready\n/);

  fs.writeFileSync(settings, JSON.stringify({
    'runtime.root': 'codex-cli', 'model.root': 'codex/gpt-5.3-codex', 'model.worker': 'api:custom/sk-private-worker',
  }));
  env.OPENAI_BASE_URL = 'https://private-host.invalid/private-token';
  const changed = await report();
  assert.match(changed, /rootRuntime=codex-cli rootModel=codex\/gpt-5\.3-codex workerModel=api:custom\/redacted/);
  assert.match(changed, /provider=openai baseUrl=https:\/\/\[redacted\] keyConfigured=false/);

  fs.writeFileSync(settings, JSON.stringify({
    rootRuntime: 'claude-cli', projectRuntime: 'claude', 'model.root': 'opus',
  }));
  assert.match(await report(), /rootRuntime=claude-cli rootModel=opus workerModel=opus/);
});

test('server log tails use the data directory, byte and row limits, and the same structured redaction as desktop', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-diag-server-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateDbPath = path.join(dir, 'state.db');
  openKernelDb(stateDbPath).close();
  const logs = path.join(dir, 'logs');
  fs.mkdirSync(logs);
  fs.writeFileSync(path.join(logs, 'gateway.log'), [
    'ERROR EACCES', 'x'.repeat(140000),
    '{"level":"error","event":"gateway.request.unhandled_error","message":"EPIPE Bearer private-token"}',
  ].join('\n'));
  fs.writeFileSync(path.join(logs, 'runner.log'), [
    'ERROR ENOSPC', ...Array(15).fill('runner.turn failed codex_cli_exit_code:2 sk-private-key 私密对话'),
  ].join('\r\n'));
  fs.writeFileSync(path.join(logs, 'kernel.log'), 'WARN kernel SQLITE_BUSY Cookie: private-cookie');
  fs.writeFileSync(path.join(logs, 'other.log'), 'ERROR EPERM');
  const gateway = new GatewayServer({
    host: '127.0.0.1', port: 0, stateDbPath, socketPath: path.join(dir, 'missing.sock'),
    tracesDir: path.join(dir, 'traces'), requireAuth: false,
    env: { HOME: dir, USERPROFILE: dir, PATH: dir },
  });
  const { url } = await gateway.start();
  t.after(() => gateway.close());
  const response = await fetch(url + '/api/diagnostics/export');
  assert.equal(response.status, 200);
  const { text } = await response.json();
  assert.match(text, /gateway\.log ERROR gateway\.request\.unhandled_error EPIPE/);
  assert.equal(text.match(/runner\.log ERROR runner\.turn PROCESS_EXIT runtime=codex exitCode=2/g)?.length, 12);
  assert.match(text, /kernel\.log WARN kernel SQLITE_BUSY/);
  assert.doesNotMatch(text, /private|Bearer|Cookie|私密|EACCES|ENOSPC|EPERM/i);
  assert.ok(Buffer.byteLength(text) < 4096);
});

test('preserves modern agy/claude model names, classifies USER_STOP/MODEL_UNAVAILABLE, and falls back to DB/memory errors when logs dir is absent', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-diag-i4980-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateDbPath = path.join(dir, 'state.db');
  const db = openKernelDb(stateDbPath);
  t.after(() => db.close());

  const settingsPath = path.join(dir, 'settings.json');
  fs.writeFileSync(settingsPath, JSON.stringify({
    rootRuntime: 'agy-cli',
    'model.root': 'gemini-4-neon-high',
    worker: 'agy-cli/claude-opus-5-5-high',
  }));

  db.raw.exec(`
    INSERT INTO actors(id, kind, name, model, updated_at) VALUES
      ('root','root','Master','agy-cli/gemini-4-neon-high',1);
    INSERT INTO turn_attempts(attempt_id,actor_id,turn_id,lease_epoch,status,started_at,settled_at,updated_at,steps_completed,failure_reason) VALUES
      ('a1','root','t1',1,'failed',1000,2000,2000,0,'error: invalid model selection (gemini-2.5-pro): model gemini-2.5-pro is not recognized as a known model 私密'),
      ('a2','root','t2',2,'interrupted',3000,4000,4000,1,'user_clicked_stop 私密正文');
    INSERT INTO inbox(target_actor_id,sender_id,kind,payload,deliver_at,created_at) VALUES
      ('user','system','alert','{"reason":"cli_not_authorized:agy","text":"私密告警内容"}',5000,5000);
    INSERT INTO engine_health(engine,state,reason,error_code,tripped_at,updated_at) VALUES
      ('agy-cli','halted_fatal','account_fatal 私密','account_fatal',6000,6000);
  `);

  // No logs/ directory (mirrors `leaf up` inline mode)
  const gateway = new GatewayServer({
    host: '127.0.0.1', port: 0, stateDbPath, socketPath: path.join(dir, 'missing.sock'),
    tracesDir: path.join(dir, 'traces'), requireAuth: false,
    env: { HOME: dir, USERPROFILE: dir, LEAF_DATA_DIR: dir, PATH: dir },
  });
  const { url } = await gateway.start();
  t.after(() => gateway.close());

  const { text } = await (await fetch(url + '/api/diagnostics/export')).json();
  assert.match(text, /rootRuntime=agy-cli rootModel=gemini-4-neon-high workerModel=agy\/claude-opus-5-5-high/);
  assert.match(text, /failed attempt=1 steps=0 durationMs=1000 MODEL_UNAVAILABLE/);
  assert.match(text, /interrupted attempt=1 steps=1 durationMs=1000 USER_STOP/);
  const alertsSection = text.split('[近期错误与告警]\n')[1] ?? '';
  assert.notEqual(alertsSection.trim(), 'none');
  assert.match(alertsSection, /ERROR engine_health ACCOUNT_FATAL runtime=agy/);
  assert.match(alertsSection, /WARN system\.alert CLI_NOT_AUTHORIZED runtime=agy/);
  assert.match(alertsSection, /ERROR runner\.turn MODEL_UNAVAILABLE/);
  assert.match(alertsSection, /WARN runner\.turn USER_STOP/);
  assert.doesNotMatch(text, /私密/);

  // Custom private deployment IDs are still redacted
  fs.writeFileSync(settingsPath, JSON.stringify({
    rootRuntime: 'agy-cli',
    'model.root': 'gemini-4-private-corp',
    worker: 'claude-opus-private',
  }));
  const { text: redactedText } = await (await fetch(url + '/api/diagnostics/export')).json();
  assert.match(redactedText, /rootRuntime=agy-cli rootModel=gemini workerModel=claude/);
  assert.doesNotMatch(redactedText, /private-corp|opus-private/);
});

test('extracts clean semver from claude/codex/v-prefixed and noisy version strings without leaking paths or secrets', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-diag-i5018-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateDbPath = path.join(dir, 'state.db');
  openKernelDb(stateDbPath).close();

  const env = {
    HOME: dir,
    USERPROFILE: dir,
    LEAF_DATA_DIR: dir,
    LEAF_CLI_PROBE_CACHE_PATH: path.join(dir, 'cli-cache.json'),
    PATH: dir,
  };
  const binaryPath = path.join(dir, 'fake-cli');
  fs.writeFileSync(binaryPath, 'fake');
  assert.ok(writeCliProbeDiskCache({
    env,
    cliId: 'cli-kimi',
    cwd: dir,
    binaryPath,
    data: { version: 'kimi-cli, version 2.9.1 (/Users/alice/private-home Bearer sk-secret)', authState: 'authenticated' },
  }).written);

  const gateway = new GatewayServer({
    env,
    host: '127.0.0.1',
    port: 0,
    stateDbPath,
    socketPath: path.join(dir, 'missing.sock'),
    tracesDir: path.join(dir, 'traces'),
    requireAuth: false,
    scanLocalOnboardingTools: async () => ({
      ok: true,
      platform: 'darwin',
      scannedAt: '',
      scanLatencyMs: 1,
      localModels: [],
      codingClis: [
        { id: 'cli-claude-code', name: 'Claude Code', version: '2.1.310 (Claude Code)', binaryPath, readiness: 'ready', credential: null },
        { id: 'cli-codex', name: 'Codex CLI', version: 'codex-cli 0.179.0', binaryPath, readiness: 'ready', credential: null },
        { id: 'cli-antigravity', name: 'Antigravity', version: 'v1.6.1', binaryPath, readiness: 'ready', credential: null },
        { id: 'cli-devin', name: 'Devin', version: '/Users/alice/.nvm/versions/node/v18.99.7/bin/devin devin 3000.17.16 (Bearer sk-private-devin)', binaryPath, readiness: 'ready', credential: null },
        { id: 'cli-opencode', name: 'OpenCode', version: '/Users/alice/.nvm/versions/node/v18.99.7/bin/opencode', binaryPath, readiness: 'needs_sign_in', credential: null },
        { id: 'cli-pi', name: 'Pi', version: 'C:\\Users\\alice\\tools\\v1.2.3\\pi.exe Bearer sk-private-pi', binaryPath, readiness: 'needs_sign_in', credential: null },
        { id: 'cli-kimi', name: 'Kimi', version: null, binaryPath, readiness: 'unknown', credential: null },
      ],
    }),
  });
  const { url } = await gateway.start();
  t.after(() => gateway.close());

  const response = await fetch(url + '/api/diagnostics/export');
  assert.equal(response.status, 200);
  const { text } = await response.json();
  assert.match(text, /cli-claude-code version=2\.1\.310 readiness=ready/);
  assert.match(text, /cli-codex version=0\.179\.0 readiness=ready/);
  assert.match(text, /cli-antigravity version=1\.6\.1 readiness=ready/);
  assert.match(text, /cli-devin version=3000\.17\.16 readiness=ready/);
  assert.match(text, /cli-kimi version=2\.9\.1 readiness=ready/);
  // Pure paths containing embedded version segments must NOT leak path or bogus node/folder versions.
  assert.match(text, /cli-opencode version=unknown readiness=needs_sign_in/);
  assert.match(text, /cli-pi version=unknown readiness=needs_sign_in/);
  assert.doesNotMatch(text, /Claude Code|codex-cli|Users|alice|nvm|18\.99\.7|Bearer|sk-private|sk-secret|private-home/i);
});
