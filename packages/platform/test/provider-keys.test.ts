import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { runLeafSetup } from '../../cli/src/doctor-setup.ts';
import { startGateway } from '../../gateway/src/index.ts';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { NODE_SETUP_POLICY_FILENAME } from '../../node/src/index.ts';
import {
  ProviderKeysStoreError,
  buildNextProviderBlock,
  commitStagedProviderKeyInFile,
  extractPlainHeaders,
  extractPrimaryProviderCredential,
  hasStagedProviderKeyInFile,
  readProviderKeysDocumentStrictSync,
  removeProviderKeyFromFile,
  setDefaultProviderInKeyFile,
  stageProviderKeyInFile,
  upsertProviderKeyInFile,
} from '../src/index.ts';

describe('provider-keys.json SSOT across @leaf/platform, Gateway onboarding, and CLI leaf setup', () => {
  it('preserves block/slot headers, model, extra slots, and safe KeyPool custom fields on same-origin updates while scrubbing all of them cross-origin', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lf-provider-keys-unit-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    // Prototype-pollution & CRLF/NUL header filtering
    const rawHeaders = JSON.parse(
      '{"__proto__":{"polluted":true},"constructor":"bad","X-Team":" alpha ","X-Bad":"line1\\r\\nline2","X-Nul":"a\\u0000b","":"empty"}',
    ) as unknown;
    assert.deepEqual(extractPlainHeaders(rawHeaders), { 'X-Team': 'alpha' });
    assert.equal(({} as Record<string, unknown>).polluted, undefined);

    const keysPath = path.join(tmp, 'provider-keys.json');
    const initialDoc = {
      version: 1,
      defaultProvider: 'custom',
      providers: {
        ollama: {
          baseUrl: 'http://127.0.0.1:11434/v1',
          apiMode: 'chat',
          model: 'llama3.2',
          headers: { 'X-Team': 'alpha', 'X-Injected': 'bad\r\nheader' },
          contextWindow: 131072,
          defaultCooldownMs: 15000,
          quotaCooldownMs: 60000,
          creditLadderMs: [60000, 300000],
          slots: [
            {
              id: 'default',
              apiKey: 'sk-local-primary-1111',
              baseUrl: 'http://127.0.0.1:11434/v1',
              headers: { 'X-Slot': 'primary' },
            },
            {
              id: 'backup',
              apiKey: 'sk-local-backup-2222',
              headers: { 'X-Slot': 'backup' },
            },
          ],
        },
        google: {
          apiKey: 'AI' + 'zaSyTestGeminiAliasKey123456',
          model: 'gemini-2.5-pro',
        },
      },
    };
    fs.writeFileSync(keysPath, `${JSON.stringify(initialDoc, null, 2)}\n`, { mode: 0o600 });

    // 1. Same-origin path change (/v1 -> /v2): preserves headers, model, backup slot, KeyPool fields; dedupes 'ollama' -> 'custom'; clears endpoint-specific apiMode
    upsertProviderKeyInFile(
      keysPath,
      {
        provider: 'custom',
        baseUrl: 'http://127.0.0.1:11434/v2',
      },
      { strictPermissions: true, setActive: true },
    );

    const afterSameOrigin = readProviderKeysDocumentStrictSync(keysPath).doc;
    assert.equal(afterSameOrigin.providers?.ollama, undefined);
    const customSame = afterSameOrigin.providers?.custom;
    assert.ok(customSame);
    assert.equal(customSame.baseUrl, 'http://127.0.0.1:11434/v2');
    assert.equal(customSame.apiMode, undefined);
    assert.equal(customSame.model, 'llama3.2');
    assert.deepEqual(customSame.headers, { 'X-Team': 'alpha' });
    assert.equal(customSame.contextWindow, 131072);
    assert.equal(customSame.defaultCooldownMs, 15000);
    assert.equal(customSame.quotaCooldownMs, 60000);
    assert.deepEqual(customSame.creditLadderMs, [60000, 300000]);
    assert.equal(customSame.slots?.length, 2);
    assert.deepEqual(customSame.slots?.[0], {
      id: 'default',
      apiKey: 'sk-local-primary-1111',
      baseUrl: 'http://127.0.0.1:11434/v2',
      headers: { 'X-Slot': 'primary' },
    });
    assert.deepEqual(customSame.slots?.[1], {
      id: 'backup',
      apiKey: 'sk-local-backup-2222',
      headers: { 'X-Slot': 'backup' },
    });

    // 2. Same-endpoint update (/v2 -> /v2 with explicit apiMode, then key rotation on /v2): preserves apiMode
    upsertProviderKeyInFile(
      keysPath,
      {
        provider: 'custom',
        baseUrl: 'http://127.0.0.1:11434/v2',
        apiMode: 'responses',
      },
      { strictPermissions: true },
    );
    upsertProviderKeyInFile(
      keysPath,
      {
        provider: 'custom',
        baseUrl: 'http://127.0.0.1:11434/v2/',
      },
      { strictPermissions: true },
    );
    assert.equal(readProviderKeysDocumentStrictSync(keysPath).doc.providers?.custom?.apiMode, 'responses');

    // 3. Stage + commit deduplicates 'google' -> 'gemini'
    const staged = stageProviderKeyInFile(keysPath, {
      provider: 'gemini',
      model: 'gemini-2.5-flash',
    });
    assert.equal(hasStagedProviderKeyInFile(keysPath, staged.stagingId), true);
    const committed = commitStagedProviderKeyInFile(keysPath, staged.stagingId, 'gemini');
    assert.deepEqual(committed, { committed: true, provider: 'gemini' });
    const afterCommit = readProviderKeysDocumentStrictSync(keysPath).doc;
    assert.equal(afterCommit.defaultProvider, 'gemini');
    assert.equal(afterCommit.providers?.google, undefined);
    assert.equal(afterCommit.providers?.gemini?.slots?.[0]?.apiKey, 'AI' + 'zaSyTestGeminiAliasKey123456');
    assert.equal(afterCommit.providers?.gemini?.model, 'gemini-2.5-flash');

    // 4. Cross-origin update on 'custom' scrubs old apiKey, headers, backup slots, model, apiMode, and KeyPool custom fields
    upsertProviderKeyInFile(
      keysPath,
      {
        provider: 'custom',
        baseUrl: 'https://other-relay.example.com/v1',
        apiKey: 'sk-other-relay-9999',
      },
      { strictPermissions: true, setActive: true },
    );
    const rawCross = fs.readFileSync(keysPath, 'utf8');
    assert.equal(rawCross.includes('sk-local-primary-1111'), false);
    assert.equal(rawCross.includes('sk-local-backup-2222'), false);
    assert.equal(rawCross.includes('X-Team'), false);
    assert.equal(rawCross.includes('X-Slot'), false);
    assert.equal(rawCross.includes('llama3.2'), false);
    const customCross = JSON.parse(rawCross).providers.custom;
    assert.deepEqual(customCross, {
      baseUrl: 'https://other-relay.example.com/v1',
      slots: [
        {
          id: 'default',
          apiKey: 'sk-other-relay-9999',
          baseUrl: 'https://other-relay.example.com/v1',
        },
      ],
    });
  });

  it('enforces isolated primaryCredential extraction, strictPermissions vs CLI 0600 healing, symlink parent lock safety, and requireProviderEntry', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lf-provider-keys-sec-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    // 1. Keyless primary slot never borrows foreign flat top-level apiKey
    const mixedBlock = {
      apiKey: 'sk-foreign-flat-secret-0000',
      slots: [{ id: 'default', baseUrl: 'https://slot-only.example.com/v1' }],
    };
    const primaryCred = extractPrimaryProviderCredential(mixedBlock);
    assert.equal(primaryCred.apiKey, undefined);
    assert.equal(primaryCred.baseUrl, 'https://slot-only.example.com/v1');
    const mergedMixed = buildNextProviderBlock(mixedBlock, {
      provider: 'custom',
      baseUrl: 'https://slot-only.example.com/v2',
    });
    assert.equal(mergedMixed.nextBlock.slots?.[0]?.apiKey, undefined);
    assert.equal(mergedMixed.summary.configured, false);

    // 2. requireProviderEntry: true (Gateway) vs false (CLI)
    const switchPath = path.join(tmp, 'switch-keys.json');
    upsertProviderKeyInFile(
      switchPath,
      { provider: 'openai', apiKey: 'sk-openai-only-1111' },
      { setActive: true },
    );
    assert.equal(setDefaultProviderInKeyFile(switchPath, 'anthropic', { requireProviderEntry: true }), false);
    assert.equal(readProviderKeysDocumentStrictSync(switchPath).doc.defaultProvider, 'openai');
    assert.equal(setDefaultProviderInKeyFile(switchPath, 'anthropic', { requireProviderEntry: false }), true);
    assert.equal(readProviderKeysDocumentStrictSync(switchPath).doc.defaultProvider, 'anthropic');

    if (process.platform !== 'win32') {
      // 3. strictPermissions: true fails closed with 409 on 0644; strictPermissions: false heals back to 0600
      fs.chmodSync(switchPath, 0o644);
      assert.throws(
        () =>
          upsertProviderKeyInFile(
            switchPath,
            { provider: 'openai', model: 'gpt-4o' },
            { strictPermissions: true },
          ),
        (err: unknown) => err instanceof ProviderKeysStoreError && err.status === 409,
      );
      upsertProviderKeyInFile(
        switchPath,
        { provider: 'openai', model: 'gpt-4o' },
        { strictPermissions: false },
      );
      assert.equal(fs.lstatSync(switchPath).mode & 0o777, 0o600);

      // 4. Symlink parent dir rejected BEFORE creating any .lock file in symlink target
      const realTargetDir = path.join(tmp, 'real-target');
      fs.mkdirSync(realTargetDir, { recursive: true });
      const symlinkDir = path.join(tmp, 'symlink-parent');
      fs.symlinkSync(realTargetDir, symlinkDir);
      assert.throws(
        () =>
          upsertProviderKeyInFile(path.join(symlinkDir, 'provider-keys.json'), {
            provider: 'openai',
            apiKey: 'sk-must-not-lock-1111',
          }),
        (err: unknown) => err instanceof ProviderKeysStoreError && err.status === 409,
      );
      assert.deepEqual(fs.readdirSync(realTargetDir), []);
    }
  });

  it('produces byte-for-byte identical provider-keys.json across Gateway HTTP and CLI runLeafSetup on same-origin and cross-origin updates, rejects keyless slot borrowing in both, and syncs node-setup-policy on settings switch', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lf-provider-keys-parity-'));
    const gwDir = path.join(tmp, 'gw-data');
    const cliDir = path.join(tmp, 'cli-data');
    const homeDir = path.join(tmp, 'home');
    const emptyBin = path.join(tmp, 'empty-bin');
    const fakePiAi = path.join(tmp, 'fake-pi-ai.mjs');
    fs.mkdirSync(gwDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(cliDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(emptyBin, { recursive: true, mode: 0o700 });
    fs.writeFileSync(fakePiAi, 'export default {};\n', { mode: 0o600 });

    const seededKeys = `${JSON.stringify(
      {
        version: 1,
        defaultProvider: 'custom',
        providers: {
          custom: {
            baseUrl: 'http://127.0.0.1:11434/v1',
            apiMode: 'chat',
            model: 'llama3.2',
            headers: { 'X-Team': 'alpha' },
            contextWindow: 131072,
            defaultCooldownMs: 15000,
            slots: [
              {
                id: 'default',
                apiKey: 'sk-seeded-local-1111',
                baseUrl: 'http://127.0.0.1:11434/v1',
                headers: { 'X-Slot': 'one' },
              },
              {
                id: 'backup',
                apiKey: 'sk-seeded-local-2222',
                headers: { 'X-Slot': 'two' },
              },
            ],
          },
        },
      },
      null,
      2,
    )}\n`;
    const gwKeysPath = path.join(gwDir, 'provider-keys.json');
    const cliKeysPath = path.join(cliDir, 'provider-keys.json');
    fs.writeFileSync(gwKeysPath, seededKeys, { mode: 0o600 });
    fs.writeFileSync(cliKeysPath, seededKeys, { mode: 0o600 });

    const dbPath = path.join(gwDir, 'state.db');
    const tracesDir = path.join(gwDir, 'traces');
    const socketPath = path.join(gwDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const isolatedEnv: NodeJS.ProcessEnv = {
      HOME: homeDir,
      PATH: emptyBin,
      LEAF_PI_AI_PATH: fakePiAi,
      LEAF_GATEWAY_AUTH: 'off',
      OPENAI_API_KEY: '',
      ANTHROPIC_API_KEY: '',
      GEMINI_API_KEY: '',
    };
    const gwEnv: NodeJS.ProcessEnv = {
      ...isolatedEnv,
      LEAF_DATA_DIR: gwDir,
      LEAF_STATE_DB: dbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_KERNEL_SOCK: socketPath,
    };

    const db = openKernelDb(dbPath, { env: gwEnv });
    const kernel = new KernelServer(db, {
      socketPath,
      tracesDir,
      dataDir: gwDir,
      env: gwEnv,
      authToken: null,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
    });
    await kernel.start();
    const kc = new KernelClient(socketPath, { env: gwEnv, authToken: null });
    await kc.connect();
    await kc.request({
      op: 'actor.upsert',
      actor: {
        id: 'agent1',
        kind: 'root',
        name: 'Leaf',
        status: 'idle',
        workDir: homeDir,
        model: 'llama3.2',
      },
    });

    const offlineFetch: typeof fetch = async () => new Response('offline', { status: 503 });

    const gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      settingsPath: path.join(gwDir, 'settings.json'),
      providerKeysPath: gwKeysPath,
      policyFilePath: path.join(gwDir, 'policy.json'),
      fetchImpl: offlineFetch,
      env: gwEnv,
    });

    t.after(async () => {
      await gw.close().catch(() => {});
      await kc.close().catch(() => {});
      await kernel.close().catch(() => {});
      try {
        db.close();
      } catch {
        // ignore
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    const baseUrl = gw.address().url;

    // 1. Same-origin /v1 -> /v2 update via Gateway vs CLI -> byte-for-byte identical provider-keys.json
    const gwSameRes = await fetch(`${baseUrl}/api/settings/provider-keys`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'custom',
        baseUrl: 'http://127.0.0.1:11434/v2',
        setAsRuntime: true,
      }),
    });
    assert.equal(gwSameRes.status, 200, await gwSameRes.text());

    const cliSameRes = await runLeafSetup({
      runtime: 'api',
      provider: 'custom',
      baseUrl: 'http://127.0.0.1:11434/v2',
      dataDir: cliDir,
      homeDir,
      skipLocalModels: true,
      env: { ...isolatedEnv, LEAF_DATA_DIR: cliDir },
      nodeVersion: '24.15.0',
      fetchFn: offlineFetch,
    });
    assert.equal(cliSameRes.ok, true);

    const gwSameRaw = fs.readFileSync(gwKeysPath, 'utf8');
    const cliSameRaw = fs.readFileSync(cliKeysPath, 'utf8');
    assert.equal(gwSameRaw, cliSameRaw);
    const parsedSame = JSON.parse(gwSameRaw);
    assert.deepEqual(parsedSame.providers.custom.headers, { 'X-Team': 'alpha' });
    assert.equal(parsedSame.providers.custom.model, 'llama3.2');
    assert.equal(parsedSame.providers.custom.contextWindow, 131072);
    assert.equal(parsedSame.providers.custom.defaultCooldownMs, 15000);
    assert.equal(parsedSame.providers.custom.slots.length, 2);

    // 2. Cross-origin update via Gateway vs CLI -> byte-for-byte identical provider-keys.json with old creds/headers/custom fields scrubbed
    const gwCrossRes = await fetch(`${baseUrl}/api/settings/provider-keys`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'custom',
        baseUrl: 'https://new-relay.example.com/v1',
        apiKey: 'sk-cross-origin-3333',
        model: 'deepseek-chat',
        setAsRuntime: true,
      }),
    });
    assert.equal(gwCrossRes.status, 200, await gwCrossRes.text());

    const cliCrossRes = await runLeafSetup({
      runtime: 'api',
      provider: 'custom',
      baseUrl: 'https://new-relay.example.com/v1',
      apiKeyFromStdin: 'sk-cross-origin-3333',
      model: 'deepseek-chat',
      dataDir: cliDir,
      homeDir,
      skipLocalModels: true,
      env: { ...isolatedEnv, LEAF_DATA_DIR: cliDir },
      nodeVersion: '24.15.0',
      fetchFn: offlineFetch,
      force: true,
    });
    assert.equal(cliCrossRes.ok, true);

    const gwCrossRaw = fs.readFileSync(gwKeysPath, 'utf8');
    const cliCrossRaw = fs.readFileSync(cliKeysPath, 'utf8');
    assert.equal(gwCrossRaw, cliCrossRaw);
    assert.equal(gwCrossRaw.includes('X-Team'), false);
    assert.equal(gwCrossRaw.includes('sk-seeded-local-1111'), false);
    assert.equal(gwCrossRaw.includes('131072'), false);

    // 3. PUT /api/settings model switch syncs node-setup-policy.json via syncDefaultWorkerModel(target === undefined)
    const ollamaActivate = await fetch(`${baseUrl}/api/settings/provider-keys`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'custom',
        baseUrl: 'http://127.0.0.1:11434/v1',
        model: 'llama3.2',
        setAsRuntime: true,
      }),
    });
    assert.equal(ollamaActivate.status, 200);
    const putSettingsRes = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ 'model.root': 'qwen2.5-coder' }),
    });
    assert.equal(putSettingsRes.status, 200, await putSettingsRes.text());
    const nodePolicy = JSON.parse(
      fs.readFileSync(path.join(gwDir, NODE_SETUP_POLICY_FILENAME), 'utf8'),
    );
    assert.equal(nodePolicy.defaultRuntimeId, 'ollama');
    assert.equal(nodePolicy.defaultModel, 'qwen2.5-coder');

    // 4. Keyless primary slot + foreign flat apiKey rejected in BOTH Gateway and CLI
    const keylessSlotDoc = `${JSON.stringify(
      {
        version: 1,
        defaultProvider: 'custom',
        providers: {
          custom: {
            apiKey: 'sk-foreign-flat-9999',
            slots: [{ id: 'default', baseUrl: 'https://keyless-slot.example.com/v1' }],
          },
        },
      },
      null,
      2,
    )}\n`;
    fs.writeFileSync(gwKeysPath, keylessSlotDoc, { mode: 0o600 });
    fs.writeFileSync(cliKeysPath, keylessSlotDoc, { mode: 0o600 });

    const gwKeylessRes = await fetch(`${baseUrl}/api/settings/provider-keys`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'custom',
        baseUrl: 'https://keyless-slot.example.com/v2',
        setAsRuntime: true,
      }),
    });
    assert.equal(gwKeylessRes.status, 400);

    await assert.rejects(
      () =>
        runLeafSetup({
          runtime: 'api',
          provider: 'custom',
          baseUrl: 'https://keyless-slot.example.com/v2',
          dataDir: cliDir,
          homeDir,
          skipLocalModels: true,
          env: { ...isolatedEnv, LEAF_DATA_DIR: cliDir },
          nodeVersion: '24.15.0',
          fetchFn: offlineFetch,
          force: true,
        }),
      /API credentials required/,
    );
  });
});

describe('provider key multi-slot cleanup and staged commit safety', () => {
  it('clears baseUrl and headers from the block and every retained slot', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lf-provider-keys-multislot-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const keysPath = path.join(tmp, 'provider-keys.json');
    fs.writeFileSync(
      keysPath,
      `${JSON.stringify({
        version: 1,
        providers: {
          openai: {
            baseUrl: 'https://proxy.example.test/v1',
            headers: { 'X-Block': 'old' },
            slots: [
              {
                id: 'default',
                apiKey: 'sk-primary-old',
                baseUrl: 'https://proxy.example.test/v1',
                headers: { 'X-Primary': 'old' },
              },
              {
                id: 'backup',
                apiKey: 'sk-backup-old',
                baseUrl: 'https://proxy.example.test/v1',
                headers: { 'X-Backup': 'old' },
              },
            ],
          },
        },
      }, null, 2)}\n`,
      { mode: 0o600 },
    );

    upsertProviderKeyInFile(
      keysPath,
      { provider: 'openai', clearBaseUrl: true, clearHeaders: true },
      { strictPermissions: true },
    );

    const block = readProviderKeysDocumentStrictSync(keysPath).doc.providers?.openai;
    assert.ok(block);
    assert.equal(block.baseUrl, undefined);
    assert.equal(block.headers, undefined);
    assert.equal(block.slots?.length, 2);
    assert.deepEqual(block.slots?.map(({ id, apiKey, baseUrl, headers }) => ({ id, apiKey, baseUrl, headers })), [
      { id: 'default', apiKey: 'sk-primary-old', baseUrl: undefined, headers: undefined },
      { id: 'backup', apiKey: 'sk-backup-old', baseUrl: undefined, headers: undefined },
    ]);
  });

  it('removes legacy activeProvider when deleting the last provider', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lf-provider-keys-active-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const keysPath = path.join(tmp, 'provider-keys.json');
    fs.writeFileSync(
      keysPath,
      `${JSON.stringify({
        version: 1,
        activeProvider: 'openai',
        providers: { openai: { slots: [{ id: 'default', apiKey: 'sk-only' }] } },
      }, null, 2)}\n`,
      { mode: 0o600 },
    );

    const result = removeProviderKeyFromFile(keysPath, 'openai', { strictPermissions: true });
    assert.ok(result);
    assert.equal(result.nextDefaultProvider, undefined);
    const raw = fs.readFileSync(keysPath, 'utf8');
    assert.equal(raw.includes('activeProvider'), false);
    const doc = readProviderKeysDocumentStrictSync(keysPath).doc;
    assert.equal(doc.activeProvider, undefined);
    assert.equal(doc.defaultProvider, undefined);
    assert.deepEqual(doc.providers, {});
  });

  it('returns committed false when the provider keys file is missing', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lf-provider-keys-missing-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    assert.deepEqual(
      commitStagedProviderKeyInFile(path.join(tmp, 'provider-keys.json'), 'missing-staging-id'),
      { committed: false },
    );
  });
});
