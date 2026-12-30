import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { KernelServer, mintRootToken, openKernelDb } from '../../kernel/src/index.ts';
import { runCtxCli } from '../src/ctx/index.ts';
import { runLeafPolicyCli } from '../src/leaf-policy.ts';
import { buildToolRuntimeEnv } from '../src/runner-daemon.ts';
import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';

async function runLeafPolicy(
  argv: string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const exitCode = await runLeafPolicyCli(argv, {
    env,
    cwd,
    stdout: (chunk) => out.push(chunk),
    stderr: (chunk) => err.push(chunk),
  });
  return { exitCode, stdout: out.join(''), stderr: err.join('') };
}

function verifyPolicyToken(
  token: string | undefined,
  expectedActorId: string,
  secret: string,
  expectedActorKind?: string,
): boolean {
  if (!token || !secret) return false;
  const parts = token.split('.');
  let payload: string;
  let expStr: string;
  let hmacHex: string;
  if (parts.length === 5 && parts[0] === 'v1') {
    const [, actorId, exp, nonce, sig] = parts;
    if (actorId !== expectedActorId || !nonce || !sig) return false;
    payload = `v1.${actorId}.${exp}.${nonce}`;
    expStr = exp;
    hmacHex = sig;
  } else if (parts.length === 6 && parts[0] === 'v2') {
    const [, actorId, actorKind, exp, nonce, sig] = parts;
    if (actorId !== expectedActorId || !actorKind || !nonce || !sig) return false;
    if (expectedActorKind && actorKind !== expectedActorKind) return false;
    payload = `v2.${actorId}.${actorKind}.${exp}.${nonce}`;
    expStr = exp;
    hmacHex = sig;
  } else {
    return false;
  }
  const expiresAtMs = Number(expStr);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) return false;
  const expected = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  if (expected.length !== hmacHex.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected, 'utf8'), Buffer.from(hmacHex, 'utf8'));
}

describe('leaf policy + ctx actor hold / resume', () => {
  it('authorizes root actor for leaf policy, blocks unauthorized actors, and toggles hold/resume', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-ctx-root-hold-'));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const kernelSock = path.join(dir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const prevSecret = process.env.LEAF_ROOT_TOKEN_SECRET;
    const testSecret = 'test-root-token-secret-0123456789abcdef';
    process.env.LEAF_ROOT_TOKEN_SECRET = testSecret;

    const db = openKernelDb(dbPath);
    const now = Date.now();
    db.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('agent1', 'root', 'Master', null, null, 'idle', 'agy-cli/gemini-4-neon', dir, 100000, 0, now);
    db.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('agent206', 'worker', '平台', 'agent1', null, 'idle', 'agy-cli/gemini-4-neon', dir, 100000, 0, now);
    db.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('agent9999', 'worker', 'other', 'agent1', null, 'idle', 'agy-cli/gemini-4-neon', dir, 100000, 0, now);

    const kernel = new KernelServer(db, {
      socketPath: kernelSock,
      tracesDir,
      env: cleanCtxTestEnv({ LEAF_ROOT_TOKEN_SECRET: testSecret }),
    });
    await kernel.start();

    try {
      const baseEnv: NodeJS.ProcessEnv = {
        LEAF_KERNEL_SOCK: kernelSock,
        LEAF_STATE_DB: dbPath,
        LEAF_TRACES_DIR: tracesDir,
      };

      // 1. Authorized root actor with valid LEAF_ROOT_TOKEN succeeds on leaf policy get
      const validToken = mintRootToken('agent1', testSecret);
      const okRes = await runLeafPolicy(
        ['get', '--json'],
        { ...baseEnv, LEAF_ACTOR_ID: 'agent1', LEAF_ROOT_TOKEN: validToken },
        dir,
      );
      assert.equal(okRes.exitCode, 0, okRes.stderr);

      // 2. Unauthorized actor is rejected with FORBIDDEN on leaf policy get
      const denyRes = await runLeafPolicy(
        ['get'],
        { ...baseEnv, LEAF_ACTOR_ID: 'agent9999' },
        dir,
      );
      assert.equal(denyRes.exitCode, 1);
      assert.match(denyRes.stderr, /restricted to root actors|FORBIDDEN/i);

      // 3. ctx hold & ctx resume work by actor id
      const holdCode = await runCtxCli(
        ['actor', 'hold', 'agent206', '--reason', 'maintenance'],
        { ...baseEnv, LEAF_ACTOR_ID: 'agent1' },
        dir,
      );
      assert.equal(holdCode, 0);
      const heldRow = db.raw.prepare('SELECT status FROM actors WHERE id = ?').get('agent206') as {
        status: string;
      };
      assert.equal(heldRow.status, 'held');

      const resumeCode = await runCtxCli(
        ['actor', 'resume', 'agent206'],
        { ...baseEnv, LEAF_ACTOR_ID: 'agent1' },
        dir,
      );
      assert.equal(resumeCode, 0);
      const resumedRow = db.raw.prepare('SELECT status FROM actors WHERE id = ?').get('agent206') as {
        status: string;
      };
      assert.equal(resumedRow.status, 'idle');
    } finally {
      if (prevSecret === undefined) delete process.env.LEAF_ROOT_TOKEN_SECRET;
      else process.env.LEAF_ROOT_TOKEN_SECRET = prevSecret;
      await kernel.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('mints HMAC LEAF_ROOT_TOKEN strictly for root actors and blocks missing/forged tokens', async () => {
    const secret = 'p0-hmac-secret-abcdef1234567890';
    const baseOpts = {
      dbPath: '/tmp/state.db',
      tracesDir: '/tmp/traces',
      socketPath: '/tmp/kernel.sock',
      worktreeRoot: '/tmp/wt',
    };

    // A root receives a token scoped to its actor id and kind.
    const platformEnv = buildToolRuntimeEnv({
      ...baseOpts,
      actorId: 'agent206',
      actorKind: 'root',
      env: {
        PATH: '/usr/bin',
        LEAF_ROOT_TOKEN_SECRET: secret,
        LEAF_ROOT_ALLOWED_ACTORS: 'agent206',
      },
    });
    assert.ok(platformEnv.LEAF_ROOT_TOKEN, 'root must receive LEAF_ROOT_TOKEN');
    assert.equal(verifyPolicyToken(platformEnv.LEAF_ROOT_TOKEN, 'agent206', secret, 'root'), true);

    // 1b. Retired actor kinds cannot receive a root token
    const unconfiguredPlatformEnv = buildToolRuntimeEnv({
      ...baseOpts,
      actorId: 'agent206',
      actorKind: 'project',
      env: { PATH: '/usr/bin', LEAF_ROOT_TOKEN_SECRET: secret },
    });
    assert.equal(unconfiguredPlatformEnv.LEAF_ROOT_TOKEN, undefined);

    // 2. Worker actor NEVER receives LEAF_ROOT_TOKEN (even if actorId matches allowlist or baseEnv has one!)
    const workerEnvSameId = buildToolRuntimeEnv({
      ...baseOpts,
      actorId: 'agent206',
      actorKind: 'worker',
      env: { PATH: '/usr/bin', LEAF_ROOT_TOKEN_SECRET: secret, LEAF_ROOT_TOKEN: 'leaked-token' },
    });
    assert.equal(workerEnvSameId.LEAF_ROOT_TOKEN, undefined);

    const regularWorkerEnv = buildToolRuntimeEnv({
      ...baseOpts,
      actorId: 'agent-worker-42',
      actorKind: 'worker',
      env: { PATH: '/usr/bin', LEAF_ROOT_TOKEN_SECRET: secret },
    });
    assert.equal(regularWorkerEnv.LEAF_ROOT_TOKEN, undefined);

    // 3. Non-allowlisted project actor NEVER receives LEAF_ROOT_TOKEN
    const otherProjEnv = buildToolRuntimeEnv({
      ...baseOpts,
      actorId: 'agent9999',
      actorKind: 'project',
      env: { PATH: '/usr/bin', LEAF_ROOT_TOKEN_SECRET: secret },
    });
    assert.equal(otherProjEnv.LEAF_ROOT_TOKEN, undefined);

    // 4. Missing secret -> never mints token
    const noSecretEnv = buildToolRuntimeEnv({
      ...baseOpts,
      actorId: 'agent206',
      actorKind: 'root',
      env: { PATH: '/usr/bin' },
    });
    assert.equal(noSecretEnv.LEAF_ROOT_TOKEN, undefined);

    // 5. Wire-level policy.get RPC test enforcing HMAC rootToken verification
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-root-token-rpc-'));
    const kernelSock = path.join(dir, 'kernel.sock');
    const seenPayloads: Array<Record<string, unknown>> = [];

    const mockKernel = net.createServer((sock) => {
      let buf = '';
      sock.setEncoding('utf8');
      sock.on('data', (chunk: string) => {
        buf += chunk;
        let nl = buf.indexOf('\n');
        while (nl !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) {
            const req = JSON.parse(line) as {
              id: string;
              op: string;
              actorId?: string;
              rootToken?: string;
            };
            seenPayloads.push(req);
            if (req.op === 'policy.get') {
              const valid = verifyPolicyToken(req.rootToken, req.actorId ?? '', secret);
              if (!valid) {
                sock.write(
                  `${JSON.stringify({
                    id: req.id,
                    ok: false,
                    error: {
                      code: 'FORBIDDEN',
                      message: 'policy.get requires valid HMAC rootToken',
                    },
                  })}\n`,
                );
              } else {
                sock.write(
                  `${JSON.stringify({
                    id: req.id,
                    ok: true,
                    data: { revision: 1, policy: {}, effective: {} },
                  })}\n`,
                );
              }
            }
          }
          nl = buf.indexOf('\n');
        }
      });
    });
    await new Promise<void>((resolve) => mockKernel.listen(kernelSock, resolve));

    try {
      const baseEnv: NodeJS.ProcessEnv = { LEAF_KERNEL_SOCK: kernelSock };

      // Valid LEAF_ROOT_TOKEN for agent206 -> allowed
      const okRes = await runLeafPolicy(
        ['get', '--json'],
        { ...baseEnv, LEAF_ACTOR_ID: 'agent206', LEAF_ROOT_TOKEN: platformEnv.LEAF_ROOT_TOKEN },
        dir,
      );
      assert.equal(okRes.exitCode, 0, okRes.stderr);
      assert.equal(seenPayloads[0].rootToken, platformEnv.LEAF_ROOT_TOKEN);

      // Missing LEAF_ROOT_TOKEN with spoofed LEAF_ACTOR_ID=agent206 -> 100% rejected
      const missingTok = await runLeafPolicy(
        ['get'],
        { ...baseEnv, LEAF_ACTOR_ID: 'agent206' },
        dir,
      );
      assert.equal(missingTok.exitCode, 1);
      assert.match(missingTok.stderr, /valid HMAC rootToken/i);

      // Forged LEAF_ROOT_TOKEN (tampered HMAC) with LEAF_ACTOR_ID=agent206 -> 100% rejected
      const forgedToken = `${platformEnv.LEAF_ROOT_TOKEN!.slice(0, -4)}dead`;
      const forgedRes = await runLeafPolicy(
        ['get'],
        { ...baseEnv, LEAF_ACTOR_ID: 'agent206', LEAF_ROOT_TOKEN: forgedToken },
        dir,
      );
      assert.equal(forgedRes.exitCode, 1);
      assert.match(forgedRes.stderr, /valid HMAC rootToken/i);

      // Expired LEAF_ROOT_TOKEN -> 100% rejected
      const expiredToken = mintRootToken('agent206', secret, { nowMs: Date.now() - 2000, ttlMs: 1000 });
      const expiredRes = await runLeafPolicy(
        ['get'],
        { ...baseEnv, LEAF_ACTOR_ID: 'agent206', LEAF_ROOT_TOKEN: expiredToken },
        dir,
      );
      assert.equal(expiredRes.exitCode, 1);
      assert.match(expiredRes.stderr, /valid HMAC rootToken/i);
    } finally {
      await new Promise<void>((resolve) => mockKernel.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
