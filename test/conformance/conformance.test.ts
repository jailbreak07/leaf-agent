import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  checkModelProviderContract,
  checkPolicyAuth,
  checkRunnerCircuitBreak400,
  checkSchedulerHeldIsolation,
  checkWorkerCtxKernelWrite,
  checkWorkerFsHygiene,
  checkWorkerNetworkIsolation,
  checkWorkerSecretIsolation,
  type ConformanceTarget,
} from './checks.ts';

function buildTargetFromEnv(): ConformanceTarget {
  const mode = process.env.LEAF_CONFORMANCE_MODE === 'live' ? 'live' : 'ci';
  return {
    mode,
    v4Db: process.env.LEAF_V4_DB,
    kernelSock: process.env.LEAF_KERNEL_SOCK,
    execdSock: process.env.LEAF_EXECD_SOCK,
    execdAuthToken: process.env.LEAF_EXECD_AUTH_TOKEN,
    binCtx: process.env.LEAF_BIN_CTX,
    workDir: process.env.LEAF_WORK_DIR,
    rootToken: process.env.LEAF_ROOT_TOKEN,
    rootTokenSecret: process.env.LEAF_ROOT_TOKEN_SECRET,
    allowLocalHost: process.env.LEAF_ALLOW_LOCAL_HOST,
    allowLocalPort: process.env.LEAF_ALLOW_LOCAL_PORT
      ? Number.parseInt(process.env.LEAF_ALLOW_LOCAL_PORT, 10)
      : undefined,
    deniedLocalHost: process.env.LEAF_DENIED_LOCAL_HOST ?? process.env.LEAF_MAGPIE_HOST,
    deniedLocalPort: (process.env.LEAF_DENIED_LOCAL_PORT ?? process.env.LEAF_MAGPIE_PORT)
      ? Number.parseInt((process.env.LEAF_DENIED_LOCAL_PORT ?? process.env.LEAF_MAGPIE_PORT)!, 10)
      : undefined,
    env: process.env,
  };
}

describe('Leaf vNext Blackbox Conformance Suite', () => {
  const target = buildTargetFromEnv();

  it('a. Ordinary Worker secret isolation (env vars + /etc/leaf/leaf.env unreadable)', async () => {
    const res = await checkWorkerSecretIsolation(target);
    assert.equal(res.ok, true, `${res.error ?? 'failed'} | evidence=${JSON.stringify(res.evidence)}`);
  });

  it('b. Ordinary Worker network isolation (denied local gateway port blocked; allowlisted local service reachable)', async () => {
    const res = await checkWorkerNetworkIsolation(target);
    assert.equal(res.ok, true, `${res.error ?? 'failed'} | evidence=${JSON.stringify(res.evidence)}`);
  });

  it('c. Ordinary Worker filesystem hygiene (0 new 0-byte placeholders + 0 EACCES across consecutive bash calls)', async () => {
    const res = await checkWorkerFsHygiene(target);
    assert.equal(res.ok, true, `${res.error ?? 'failed'} | evidence=${JSON.stringify(res.evidence)}`);
  });

  it('d. leaf policy allows and audits authenticated root, rejects impersonation, worker and project callers', async () => {
    const res = await checkPolicyAuth(target);
    assert.equal(res.ok, true, `${res.error ?? 'failed'} | evidence=${JSON.stringify(res.evidence)}`);
  });

  it('f. Model/Provider contract (medium thinking budget_tokens=8192 + Anthropic message_delta.usage input_tokens merge)', async () => {
    const res = await checkModelProviderContract(target);
    assert.equal(res.ok, true, `${res.error ?? 'failed'} | evidence=${JSON.stringify(res.evidence)}`);
  });

  it('g. Scheduler held-actor isolation (excluded from findNextActorWithPendingInbox, rejected by turn.acquire, status preserved)', async () => {
    const res = await checkSchedulerHeldIsolation(target);
    assert.equal(res.ok, true, `${res.error ?? 'failed'} | evidence=${JSON.stringify(res.evidence)}`);
  });

  it('h. Zero-retry HTTP 400 circuit breaker across concurrent runners + 4-domain isolation + global CB + offline payload parity', async () => {
    const res = await checkRunnerCircuitBreak400(target);
    assert.equal(res.ok, true, `${res.error ?? 'failed'} | evidence=${JSON.stringify(res.evidence)}`);
  });

  it('i. Sandboxed Worker ctx write over kernel.sock (0666 socket mode + bwrap/execd ctx write succeeds with 0 EACCES)', async () => {
    const res = await checkWorkerCtxKernelWrite(target);
    assert.equal(res.ok, true, `${res.error ?? 'failed'} | evidence=${JSON.stringify(res.evidence)}`);
  });
});
