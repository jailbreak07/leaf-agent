import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createExecdClient } from '../../execd/src/index.ts';
import { listTraceTurns, readTraceTurn } from '../../store/src/index.ts';
import type { DelegateExecutor } from '../src/harness-turn-runner.ts';
import { runTurnLoop } from '../src/runner-loop.ts';
import { createTestExecdDaemon } from './helpers/execd.ts';
import { createKernelWithClient } from './helpers/kernel.ts';

// Emit only a summary to stdout. The long result exists exclusively in the
// isolated native transcript and must survive both execution transports.
const cli = String.raw`#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
const sid = 'trace-session';
const arg = process.argv.indexOf('--gemini_dir');
const profile = arg > 0 ? process.argv[arg + 1] : process.env.GEMINI_HOME ?? path.join(process.env.HOME, '.gemini');
const logs = path.join(profile, 'antigravity-cli', 'brain', sid, '.system_generated', 'logs');
fs.mkdirSync(logs, { recursive: true });
const full = path.join(logs, 'transcript_full.jsonl');
for await (const line of readline.createInterface({input:process.stdin})) {
  const prompt = JSON.parse(line).message.content;
  const n = fs.existsSync(full) ? 2 : 1;
  const meta = { status:'DONE', created_at:new Date().toISOString() };
  const rows = [
    {source:'USER_EXPLICIT',type:'USER_INPUT',content:prompt},
    {source:'MODEL',type:'PLANNER_RESPONSE',tool_calls:[{name:'run_command',args:{CommandLine:'check'}}]},
    {source:'MODEL',type:'GENERIC',content:'x'.repeat(580000)+'end-of-file-'+n},
    {source:'MODEL',type:'PLANNER_RESPONSE',content:'reply '+n}
  ];
  fs.appendFileSync(full, rows.map((row,i)=>JSON.stringify({...meta,step_index:(n-1)*4+i,...row})).join('\n')+'\n');
  console.log(JSON.stringify({event:'init',conversation_id:sid,resumed:n===2}));
  console.log(JSON.stringify({event:'result',result:{conversation_id:sid,status:'SUCCESS',response:'reply '+n}}));
  break;
}
`;

describe('native transcript capture through the runner', () => {
  for (const rpc of [false, true]) {
    it('seals only the new native records on resume via ' + (rpc ? 'execd' : 'direct execution'), async t => {
      const k = await createKernelWithClient('leaf-trace-cli-');
      t.after(k.cleanup);
      const bin = path.join(k.dir, 'mock-agy.mjs');
      fs.writeFileSync(bin, cli, { mode: 0o755 });
      const overrides = {
        LEAF_AGY_BIN: bin, LEAF_DELEGATE_AGY_BIN: bin, LEAF_HARNESS_DRIVER: 'agy-stream-json',
        LEAF_AGY_HOMES_DIR: path.join(k.dir, 'agy-homes'), LEAF_DATA_DIR: k.dir,
        LEAF_DELEGATE_AGY_SEED_HOME: '', LEAF_DELEGATE_AGY_ACCOUNTS_JSON: '', LEAF_DELEGATE_EPHEMERAL_HOME: '0',
      };
      for (const [key, value] of Object.entries(overrides)) {
        const previous = process.env[key];
        process.env[key] = value;
        t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
      }
      let delegateExecutor: DelegateExecutor | undefined;
      if (rpc) {
        const socketPath = path.join(k.dir, 'execd.sock');
        const daemon = createTestExecdDaemon({ socketPath, sandboxMode: 'local', env: { ...process.env }, log: () => {} });
        await daemon.start();
        const client = createExecdClient({ socketPath });
        t.after(async () => { await client.close(); await daemon.close('test_done'); });
        delegateExecutor = client as unknown as DelegateExecutor;
      }
      const actorId = 'trace-worker';
      const issueId = 'I' + 4;
      await k.kClient.request({ op:'actor.upsert', actor: { id:'root', kind:'root', name:'root', status:'idle' } });
      await k.kClient.request({ op:'issue.create', issue: { id:issueId, num:4, title:'Capture native records', status:'doing', assigneeId:'root' } });
      await k.kClient.request({ op:'actor.upsert', actor: {
        id:actorId, kind:'worker', name:actorId, parentId:'root', issueId,
        model:'delegate:agy', workDir:k.workDir, status:'idle',
      } });
      for (const n of [1, 2]) {
        await k.kClient.request({ op:'inbox.post', message: {
          targetActorId:actorId, senderId:'root', kind:'delegate', refId:issueId, payload:{goal:'inspect round '+n},
        } });
        const turn = await runTurnLoop({
          dbPath:k.dbPath, socketPath:k.sockPath, tracesDir:k.tracesDir, actorId,
          sessionId:'leaf-session-'+n, requireSandboxedDelegate:rpc, delegateExecutor,
        });
        assert.equal(turn.status, 'completed', turn.reason);
        assert.equal(turn.externalSessionId, 'trace-session');
      }
      for (const home of ['agy-homes', 'delegate-homes']) {
        fs.rmSync(path.join(k.dir, home), { recursive: true, force: true });
      }
      const [latest] = listTraceTurns(k.db.raw, {actorId});
      assert.ok(latest);
      const detail = await readTraceTurn(k.db.raw, k.tracesDir, latest);
      const previous = detail.sessionHistory?.[0]?.requests[0]?.harness;
      const current = detail.manifest.requests.at(-1)?.harness;
      assert.ok(previous && current, 'both native snapshots were committed');
      assert.equal(previous.start, 0);
      assert.equal(current.start, previous.end);
      assert.equal(previous.records.length, 4);
      assert.equal(current.records.length, 4);
      assert.ok(String(previous.records[2]?.content).endsWith('end-of-file-1'));
      assert.ok(String(current.records[2]?.content).endsWith('end-of-file-2'));
    });
  }
});
