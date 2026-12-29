import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import {
  loadFeishuConfigFromEnv,
  resolveFeishuConfig,
  resolveGatewayFeishuConfig,
} from '../../packages/adapter-feishu/src/config.ts';
import {
  FeishuAdapter,
  type FeishuInteractiveCard,
} from '../../packages/adapter-feishu/src/index.ts';
import { GatewayRoStore } from '../../packages/gateway/src/ro-store.ts';
import {
  KernelClient,
  KernelServer,
  loadKernelConfig,
  openKernelDb,
  type ActorRecord as KernelActorRecord,
} from '../../packages/kernel/src/index.ts';
import { PolicyStore } from '../../packages/platform/src/index.ts';
import {
  ApiHarnessDriver,
  createRunnerHarnessRegistry,
  resolveActorRuntimeMode,
  resolveApiProviderConfigFromEnv,
  resolveNativeHarnessTarget,
} from '../../packages/runner/src/index.ts';
import {
  buildSystemPrompt,
  clearSkillDiscoveryCache,
  resolveActorModel,
} from '../../packages/runner/src/prompt-builder.ts';
import type { ActorRecord as RunnerActorRecord } from '../../packages/runner/src/store-ro.ts';

function createSanitizedFeishuLoopbackFetch(chatId: string) {
  const sentCards: Array<{ url: string; card: FeishuInteractiveCard }> = [];
  const sentTexts: Array<{ url: string; text: string }> = [];
  let pollItems: Array<Record<string, unknown>> = [];

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();

    if (url.includes('/auth/v3/tenant_access_token/internal')) {
      return new Response(
        JSON.stringify({ code: 0, tenant_access_token: 'tok_sanitized_poll', expire: 7200 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (url.includes('/reactions')) {
      return new Response(JSON.stringify({ code: 0, data: { reaction_id: 'rxn_sanitized_1' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Polled messages omit chat_type, so the adapter verifies the chat mode separately.
    if (method === 'GET' && new URL(url).pathname.endsWith(`/im/v1/chats/${chatId}`)) {
      return Response.json({ code: 0, data: { chat_mode: 'p2p' } });
    }

    if (method === 'GET' && url.includes('/im/v1/messages')) {
      const items = pollItems;
      pollItems = [];
      return new Response(
        JSON.stringify({ code: 0, data: { items, has_more: false } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (method === 'POST' && url.includes('/im/v1/messages')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        msg_type?: string;
        content?: string;
      };
      if (body.msg_type === 'interactive' && body.content) {
        sentCards.push({ url, card: JSON.parse(body.content) as FeishuInteractiveCard });
      } else if (body.msg_type === 'text' && body.content) {
        const parsed = JSON.parse(body.content) as { text?: string };
        sentTexts.push({ url, text: parsed.text ?? '' });
      }
      return new Response(
        JSON.stringify({
          code: 0,
          data: { message_id: `om_${crypto.randomBytes(4).toString('hex')}` },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    throw new Error(`Unexpected Feishu loopback fetch: ${method} ${url}`);
  };

  return {
    fetchImpl,
    sentCards,
    sentTexts,
    setPollItems(items: Array<Record<string, unknown>>) {
      pollItems = items;
    },
  };
}

function makeRunnerActor(
  kind: 'root' | 'project' | 'worker',
  model: string,
  workDir: string | null = null,
): RunnerActorRecord {
  return {
    id: kind === 'root' ? 'root' : `${kind}-sanitized`,
    kind,
    name: kind === 'root' ? 'Coordinator' : `Actor-${kind}`,
    parentId: kind === 'root' ? null : 'root',
    projectId: kind === 'root' ? null : 'proj-sanitized',
    status: 'idle',
    model,
    workDir,
    budgetCents: -1,
    spentCents: 0,
    updatedAt: 1_765_000_000_000,
  };
}

describe('Sanitized Production Live-Config Contract Suite', () => {
  it('Test 1 (LEAF_FEISHU_INBOUND_MODE=poll): starts cleanly without webhook tokens and forwards normal chat including Chinese approval words without interception', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-live-cfg-feishu-poll-'));
    const ownerOpenId = 'ou_sanitized_owner_01';
    const chatId = 'oc_sanitized_chat_01';

    const sanitizedPollEnv: NodeJS.ProcessEnv = {
      LEAF_FEISHU_APP_ID: 'cli_sanitized_poll_app',
      LEAF_FEISHU_APP_SECRET: 'sec_sanitized_poll_secret',
      LEAF_FEISHU_INBOUND_MODE: 'poll',
      LEAF_FEISHU_OWNER_OPEN_ID: ownerOpenId,
      LEAF_FEISHU_DEFAULT_CHAT_ID: chatId,
      LEAF_CONSOLE_BASE_URL: 'https://console.example.test',
      LEAF_FEISHU_ACK_REACTION_EMOJI: '',
    };

    // 1. Config contract: loads cleanly in poll mode with zero verificationToken / encryptKey
    const envConfig = loadFeishuConfigFromEnv(sanitizedPollEnv);
    assert.ok(envConfig, 'Expected loadFeishuConfigFromEnv to succeed in poll mode without webhook secrets');
    assert.equal(envConfig.inboundMode, 'poll');
    assert.equal(envConfig.verificationToken, null);
    assert.equal(envConfig.encryptKey, null);
    assert.equal(envConfig.ownerOpenId, ownerOpenId);

    const resolvedConfig = resolveFeishuConfig(envConfig);
    assert.equal(resolvedConfig.inboundMode, 'poll');

    const gwFeishu = resolveGatewayFeishuConfig({
      env: sanitizedPollEnv,
      attachmentsDir: path.join(tmp, 'attachments'),
      uploadsDir: path.join(tmp, 'uploads'),
      workFileRoots: [path.join(tmp, 'workspace')],
    });
    assert.ok(gwFeishu.feishu);
    assert.equal(gwFeishu.feishu.inboundMode, 'poll');
    assert.equal(gwFeishu.feishu.verificationToken, null);
    assert.equal(gwFeishu.feishu.encryptKey, null);

    // 2. End-to-end contract against real KernelDb + KernelServer + GatewayRoStore + FeishuAdapter
    const kernelEnv: NodeJS.ProcessEnv = {
      LEAF_MODE: 'local',
      LEAF_DATA_DIR: tmp,
      PATH: process.env.PATH,
    };
    const kernelCfg = loadKernelConfig({ groupCommitMs: 2 }, kernelEnv);
    await fsp.mkdir(kernelCfg.tracesDir, { recursive: true });
    const db = openKernelDb(kernelCfg.stateDbPath);
    const server = new KernelServer(db, {
      socketPath: kernelCfg.socketPath,
      tracesDir: kernelCfg.tracesDir,
      groupCommitMs: 2,
      env: kernelEnv,
    });
    const client = new KernelClient(kernelCfg.socketPath);
    let roStore: GatewayRoStore | null = null;
    const loopback = createSanitizedFeishuLoopbackFetch(chatId);
    const adapter = new FeishuAdapter({
      ...envConfig,
      syncPollMs: 60_000,
      inboundPollMs: 60_000,
      inboundInitialStartTimeSec: 1_765_000_000,
      fetchImpl: loopback.fetchImpl,
    });

    try {
      await server.start();
      await client.connect();
      roStore = new GatewayRoStore({ dbPath: kernelCfg.stateDbPath, tracesDir: kernelCfg.tracesDir });

      await client.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'Coordinator', status: 'idle' },
      });

      adapter.attachSyncWatcher(roStore, { initialSeq: 0 });
      const forwardedChat: string[] = [];
      await adapter.start({
        onInbound: async (msg) => {
          forwardedChat.push(msg.text);
          return { inboxSeq: forwardedChat.length, syncSeq: forwardedChat.length };
        },
        resolveRoute: async () => ({ targetActorId: 'root', readUrgency: 'now' }),
      });

      // Inbound poll forwards normal messages straight to chat without interception
      loopback.setPollItems([
        {
          message_id: 'om_owner_chat_01',
          msg_type: 'text',
          create_time: String(1_765_000_011 * 1000),
          chat_id: chatId,
          sender: { id: ownerOpenId, id_type: 'open_id', sender_type: 'user' },
          body: { content: JSON.stringify({ text: '同意继续推进重构' }) },
        },
      ]);

      await adapter.pollInboundOnce();
      assert.deepEqual(forwardedChat, ['同意继续推进重构']);
    } finally {
      await adapter.stop();
      roStore?.close();
      await client.close();
      await server.close();
      db.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('Test 2 (Zero-.git release directory contract): boots real KernelDb + KernelServer with non-git cwd & release symlinks and serves RPCs with zero git errors', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-live-cfg-nogit-'));
    const origCwd = process.cwd();

    const releaseRoot = path.join(tmp, 'leaf-release-root');
    const releasesDir = path.join(releaseRoot, 'releases');
    const currentSha = '1111111111111111111111111111111111111111';
    const lkgSha = '2222222222222222222222222222222222222222';

    const currentReleaseDir = path.join(releasesDir, currentSha);
    const lkgReleaseDir = path.join(releasesDir, lkgSha);
    const currentLink = path.join(releaseRoot, 'current');
    const lkgLink = path.join(releaseRoot, 'lkg');
    const workspaceNoGit = path.join(tmp, 'workspace-no-git');
    const worktreesNoGit = path.join(tmp, 'worktrees-no-git');
    const dataDir = path.join(tmp, 'state-data');

    await fsp.mkdir(currentReleaseDir, { recursive: true });
    await fsp.mkdir(lkgReleaseDir, { recursive: true });
    await fsp.mkdir(workspaceNoGit, { recursive: true });
    await fsp.mkdir(path.join(worktreesNoGit, 'slot-a'), { recursive: true });
    await fsp.mkdir(dataDir, { recursive: true });
    await fsp.symlink(currentReleaseDir, currentLink, 'junction');
    await fsp.symlink(lkgReleaseDir, lkgLink, 'junction');

    // Assert strictly ZERO .git metadata anywhere in the release/workspace tree
    for (const dir of [tmp, releaseRoot, currentReleaseDir, lkgReleaseDir, workspaceNoGit, worktreesNoGit]) {
      assert.equal(fs.existsSync(path.join(dir, '.git')), false, `Expected zero .git in ${dir}`);
    }

    // Production-like sanitized env (explicitly omits NODE_TEST_CONTEXT so real startup paths execute!)
    const prodLikeEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      LEAF_MODE: 'local',
      LEAF_DATA_DIR: dataDir,
      LEAF_CURRENT_DIR: currentLink,
      LEAF_LKG_LINK: lkgLink,
      LEAF_GIT_REPO_DIR: workspaceNoGit,
      LEAF_COMMAND_WORKTREE_ROOT: worktreesNoGit,
    };

    const kernelCfg = loadKernelConfig(
      {
        commandWorktreeRoot: worktreesNoGit,
        groupCommitMs: 2,
      },
      prodLikeEnv,
    );
    await fsp.mkdir(kernelCfg.tracesDir, { recursive: true });

    const db = openKernelDb(kernelCfg.stateDbPath);
    const now = Date.now();

    // Seed actors pointing work_dir to the non-git workspace
    db.inTransaction(() => {
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES ('root', 'root', 'Coordinator', NULL, NULL, 'idle', 'agy/gemini-4-carbon-high', ?, -1, 0, ?),
                  ('proj-ops', 'worker', 'Ops', 'root', 'proj-ops', 'idle', 'agy/gemini-4-carbon-high', ?, -1, 0, ?)`,
        )
        .run(workspaceNoGit, now, workspaceNoGit, now);
    });

    const logChunks: string[] = [];
    const logStream = new PassThrough();
    logStream.on('data', (chunk: Buffer | string) => {
      logChunks.push(chunk.toString());
    });

    let server: KernelServer | null = null;
    let client: KernelClient | null = null;

    try {
      process.chdir(workspaceNoGit);

      server = new KernelServer(db, {
        socketPath: kernelCfg.socketPath,
        tracesDir: kernelCfg.tracesDir,
        commandWorktreeRoot: worktreesNoGit,
        groupCommitMs: 2,
        env: prodLikeEnv,
        logStream,
        errorLogStream: logStream,
      });

      await server.start();
      client = new KernelClient(kernelCfg.socketPath);
      await client.connect();

      // Exercise basic Kernel RPCs in the zero-.git environment
      const actorsRes = await client.request<{ actors: KernelActorRecord[] }>({ op: 'actor.list' });
      assert.equal(actorsRes.actors.length, 2);

      await client.request({
        op: 'actor.upsert',
        actor: {
          id: 'worker-nogit-1',
          kind: 'worker',
          name: 'Worker-1',
          parentId: 'root',
          status: 'idle',
          workDir: workspaceNoGit,
        },
      });

      const createdIssue = await client.request<{ id: string; title: string }>({
        op: 'issue.create',
        issue: {
          title: 'Zero-git RPC smoke verification',
          assigneeId: 'root',
          createdBy: 'root',
        },
      });
      assert.ok(createdIssue.id.startsWith('I'));

      const postRes = await client.request<{ inboxSeq: number; syncSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'worker-nogit-1',
          senderId: 'root',
          kind: 'delegate_goal',
          payload: { text: 'Verify non-git workspace RPC health' },
        },
      });
      assert.ok(postRes.inboxSeq > 0);

      assert.deepEqual(server.getBackgroundErrorCounts(), {});
      const combinedLogs = logChunks.join('');
      assert.doesNotMatch(combinedLogs, /not a git repository|fatal:/i);
    } finally {
      process.chdir(origCwd);
      await client?.close();
      await server?.close();
      db.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('Test 3 (buildSystemPrompt & resolveActorModel anti-silent-downgrade contract): production model specs NEVER silently downgrade to mock/leaf-agent and preserve role/model/redlines', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-live-cfg-antimock-'));
    try {
      const policyFilePath = path.join(tmp, 'runtime-policy.json');
      const policyStore = new PolicyStore({ policyFilePath, env: {} });
      policyStore.update(
        {
          defaultModel: 'agy/gemini-4-carbon-high',
          modelMap: {
            'legacy/old-slot': 'agy/gemini-4-carbon-high',
          },
        },
        { actorId: 'contract-test' },
      );

      const productionModelSpecs = [
        'agy/gemini-4-carbon-high',
        'agy-cli/gemini-4-neon',
        'codex/gpt-5.4',
        'claude/claude-sonnet-4-6',
        'openai/gpt-4.1',
        'anthropic/claude-opus-4-6',
        'gemini/gemini-2.5-pro',
        'custom/deepseek-r1',
        'openai-compatible/qwen-max',
        'enterprise-gateway/llama-4-maverick',
        'delegate:agy/gemini-4-carbon-high',
        'delegate:codex/gpt-5.4',
      ] as const;

      // 1. resolveActorModel NEVER downgrades explicit production models to mock/leaf-agent
      for (const spec of productionModelSpecs) {
        const resolvedClean = resolveActorModel(spec, {});
        assert.equal(resolvedClean, spec, `Expected ${spec} to survive clean env unchanged`);
        assert.equal(resolvedClean.startsWith('mock/'), false);

        const resolvedMalformedMap = resolveActorModel(spec, {
          LEAF_MODEL_MAP_JSON: '{malformed-json',
        });
        assert.equal(resolvedMalformedMap, spec);

        const resolvedWithPolicy = resolveActorModel(spec, {}, { policyFilePath });
        assert.equal(resolvedWithPolicy, spec);
        assert.notEqual(resolvedWithPolicy, 'mock/leaf-agent');
      }

      // Configured policy.defaultModel / LEAF_DEFAULT_MODEL prevents null/empty actor models from falling back to mock/leaf-agent
      assert.equal(
        resolveActorModel(null, {}, { policyFilePath }),
        'agy/gemini-4-carbon-high',
      );
      assert.equal(
        resolveActorModel('', { LEAF_DEFAULT_MODEL: 'agy-cli/gemini-4-neon' }),
        'agy-cli/gemini-4-neon',
      );
      assert.equal(
        resolveActorModel('legacy/old-slot', {}, { policyFilePath }),
        'agy/gemini-4-carbon-high',
      );

      // 2. Runtime & driver selection only permits mock runtime when explicitly requested as mock/* (or LEAF_MODEL_PROVIDER=mock)
      const sanitizedRuntimeEnv: NodeJS.ProcessEnv = { PATH: process.env.PATH };
      const registry = createRunnerHarnessRegistry(sanitizedRuntimeEnv);

      for (const agySpec of ['agy/gemini-4-carbon-high', 'agy-cli/gemini-4-neon']) {
        const target = resolveNativeHarnessTarget({
          resolvedModelRaw: agySpec,
          harnessRegistry: registry,
          env: sanitizedRuntimeEnv,
        });
        assert.equal(target.rawCli, 'agy');
        assert.equal(target.engine, 'pool:agy');
        assert.equal(target.runtimeMode, 'agy-cli');
        assert.notEqual(target.rawCli, 'mock');

        const driver = registry.resolve({ model: agySpec, env: sanitizedRuntimeEnv });
        assert.equal(driver?.id, 'oar-agy');
      }

      for (const agySpec of ['agy/gemini-4-carbon-high', 'agy-cli/gemini-4-neon']) {
        assert.equal(
          resolveActorRuntimeMode(makeRunnerActor('root', agySpec), {
            resolvedModel: agySpec,
            env: {},
            settings: {},
          }),
          'agy-cli',
        );
      }

      const codexTarget = resolveNativeHarnessTarget({
        resolvedModelRaw: 'codex/gpt-5.4',
        harnessRegistry: registry,
        env: sanitizedRuntimeEnv,
      });
      assert.equal(codexTarget.rawCli, 'codex');
      assert.equal(codexTarget.engine, 'pool:codex');

      const claudeTarget = resolveNativeHarnessTarget({
        resolvedModelRaw: 'claude/claude-sonnet-4-6',
        harnessRegistry: registry,
        env: sanitizedRuntimeEnv,
      });
      assert.equal(claudeTarget.rawCli, 'claude');
      assert.equal(claudeTarget.engine, 'pool:claude');

      // Custom/API/unknown-vendor specs without credentials fail closed (never mock, open() rejects)
      for (const [apiSpec, expectedKind] of [
        ['custom/deepseek-r1', 'custom'],
        ['openai-compatible/qwen-max', 'custom'],
        ['enterprise-gateway/llama-4-maverick', 'custom'],
        ['openai/gpt-4.1', 'openai'],
        ['anthropic/claude-opus-4-6', 'anthropic'],
        ['gemini/gemini-2.5-pro', 'gemini'],
        ['claude-opus-4-6', 'anthropic'],
        ['gemini-2.5-pro', 'gemini'],
        ['gpt-4.1', 'openai'],
      ] as const) {
        const apiCfg = resolveApiProviderConfigFromEnv({ model: apiSpec, env: {} });
        assert.equal(apiCfg.kind, expectedKind);
        assert.equal(apiCfg.hasCredentials, false);
        assert.notEqual(apiCfg.kind, 'mock');
        await assert.rejects(
          () => new ApiHarnessDriver().open({ model: apiSpec, cwd: tmp, env: {} }),
          /No API provider credentials configured/i,
        );
      }

      // Explicit mock/* request IS allowed and routes cleanly to mock driver
      const explicitMockTarget = resolveNativeHarnessTarget({
        resolvedModelRaw: 'mock/leaf-agent',
        harnessRegistry: registry,
        env: sanitizedRuntimeEnv,
      });
      assert.equal(explicitMockTarget.rawCli, 'mock');
      assert.equal(registry.resolve({ model: 'mock/leaf-agent', env: sanitizedRuntimeEnv })?.id, 'mock');

      // 3. buildSystemPrompt preserves role, production model identifier, and Owner redlines with zero mock fallback
      const coreConfigPath = path.join(tmp, 'core.yaml');
      const customRedline =
        'Never promote unverified release artifacts or bypass production Owner approval gates.';
      await fsp.writeFile(
        coreConfigPath,
        `owner_redlines:\n  - "${customRedline}"\n`,
        'utf8',
      );

      const isolatedSkillsDir = path.join(tmp, 'skills', 'compact');
      await fsp.mkdir(isolatedSkillsDir, { recursive: true });
      await fsp.writeFile(
        path.join(isolatedSkillsDir, 'SKILL.md'),
        '---\nname: compact\ndescription: Sanitized compact skill fixture.\n---\n# Compact\n',
        'utf8',
      );
      clearSkillDiscoveryCache();

      const roleCases: ReadonlyArray<{
        kind: 'root' | 'project' | 'worker';
        expectedRoleLine: string;
        model: string;
      }> = [
        {
          kind: 'root',
          expectedRoleLine: '- Role: root',
          model: 'agy/gemini-4-carbon-high',
        },
        {
          kind: 'project',
          expectedRoleLine: '- Role: project',
          model: 'agy-cli/gemini-4-neon',
        },
        {
          kind: 'worker',
          expectedRoleLine: '- Role: worker',
          model: 'custom/deepseek-r1',
        },
      ];

      for (const { kind, expectedRoleLine, model } of roleCases) {
        const resolvedModel = resolveActorModel(model, {}, { policyFilePath });
        assert.equal(resolvedModel, model);
        const actor = makeRunnerActor(kind, resolvedModel, tmp);
        const runtimeMode = resolveActorRuntimeMode(actor, { resolvedModel, env: {}, settings: {} });
        assert.equal(runtimeMode, kind === 'worker' ? 'api' : 'agy-cli');

        const prompt = buildSystemPrompt({
          actor,
          model: resolvedModel,
          runtimeMode,
          coreConfigPath,
          skillsDirs: [path.join(tmp, 'skills')],
          env: {},
        });

        assert.ok(
          prompt.includes(expectedRoleLine),
          `Expected "${expectedRoleLine}" in ${kind} prompt`,
        );
        assert.ok(
          prompt.includes(`- Model: ${model}`),
          `Expected "- Model: ${model}" in ${kind} prompt`,
        );
        assert.ok(
          prompt.includes('## Workspace Context & Protocol') && prompt.includes('**Channels (UTC `ts`)**'),
          `Expected universal prompt sections in ${kind} prompt`,
        );
        assert.doesNotMatch(
          prompt,
          /mock\/leaf-vnext|- Model:\s*mock\b/i,
          `Prompt for ${kind} (${model}) must NEVER contain silent mock fallback`,
        );
      }
    } finally {
      clearSkillDiscoveryCache();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });
});
