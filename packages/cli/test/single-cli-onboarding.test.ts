import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { it } from 'node:test';
import { loadLeafUpConfig } from '../src/config.ts';
import { startLocalInlineStack } from '../src/local-inline.ts';
import { waitForCondition } from './helpers/async.ts';

// Exercise the real Gateway, runner, OAR adapter, ctx proxy and Kernel. Only the
// external CLI is scripted. A profile marker stands in for an interactive login.
const script = String.raw`
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import readline from 'node:readline';
const home = path.dirname(import.meta.dirname);
const claude = path.basename(import.meta.filename) === 'claude';
const profile = process.env[claude ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME'];
const ready = () => profile === path.join(home, 'my profile') &&
  process.env.XDG_CONFIG_HOME === path.join(home, 'xdg') && fs.existsSync(path.join(profile, 'ready'));
const args = process.argv.slice(2);
const log = text => fs.appendFileSync(path.join(home, 'calls'), text + '\n');
log(JSON.stringify([args.slice(0,2),ready()]));
const send = msg => console.log(JSON.stringify(msg));
if (args.includes('--version')) {
  console.log(claude ? '2.1.331 (Claude Code)' : 'codex-cli 0.172.0');
} else if (args.includes('--help')) {
  console.log('Usage: codex app-server');
} else if (args.includes('login') && !args.includes('status')) {
  fs.writeFileSync(path.join(profile, 'ready'), '');
  console.log('Logged in successfully');
} else if (args.includes('status')) {
  if (claude) send({ loggedIn: ready() });
  else console.error(ready() ? 'Logged in using ChatGPT' : 'Not logged in');
  process.exitCode = ready() ? 0 : 1;
} else {
  const session_id = args.find(a => /^--(resume|session-id)=/.test(a))?.split('=')[1] || 'session-' + process.pid;
  let seq = 0;
  function turn(text) {
    log('turn: ' + [ready(),text.includes('dispatch-now'),text.includes('child-request'),text.includes('child-report')]);
    if (!ready()) return 'Authentication required. Please log in again.';
    function ctx(...args) {
      const result = execFileSync('ctx', args, { encoding:'utf8', timeout:25000 });
      log(result);
      return result;
    }
    try {
      if (text.includes('first-question')) {
        ctx('post', '--to', 'user', '-m', 'first-answer');
      } else if (text.includes('child-request')) {
        ctx('post', '--to', 'parent', '--read', 'now', '--end', '-m', 'child-report');
      } else if (text.includes('child-report')) {
        log('received');
      } else if (text.includes('dispatch-now')) {
        const issue = JSON.parse(ctx('issue', 'create', '--title', 'Mini task', '--json'));
        ctx('delegate', 'auto', 'child-request', '--issue', issue.id);
      }
    } catch (e) { log(e.message); }
    return 'done';
  }
  readline.createInterface({input:process.stdin}).on('line', line => {
    const msg = JSON.parse(line);
    const {id, method, params} = msg;
    log(method || msg.type);
    if (msg.type === 'control_request') {
      send({type:'control_response',response:{subtype:'success', request_id:msg.request_id,
        response:{session_id, model:'claude-opus-4-6', applied:{}, models:[],sections:[{title:'Session',rows:[{label:'Session ID',value:session_id}]}]}}});
    } else if (msg.type === 'user') {
      const loggedIn = ready();
      const result = turn(JSON.stringify(msg.message.content));
      send({type:'assistant',session_id,message:{id:'m'+(++seq),content:[{type:'text',text:result}]},
        ...(!loggedIn && {error:'authentication_failed',is_api_error_message:true})});
      send({type:'result',session_id,subtype:loggedIn?'success':'error_during_execution',
        is_error:!loggedIn,result,...(!loggedIn && {api_error_status:401,errors:[result]})});
    } else if (method === 'turn/start') {
      const threadId = params.threadId;
      const turnId = 'turn-' + (++seq);
      send({id,result:{turn:{id:turnId}}});
      send({method:'turn/started',params:{threadId,turn:{id:turnId}}});
      const loggedIn = ready();
      const delta = turn(JSON.stringify(params.input));
      if (loggedIn) send({method:'item/agentMessage/delta',params:{threadId,turnId,itemId:'m'+seq,delta}});
      send({method:'turn/completed',params:{threadId,turn:{id:turnId,...(loggedIn ? {status:'completed'} :
        {status:'failed',error:{message:delta,codexErrorInfo:'unauthorized'}})}}});
    } else if (id !== undefined) {
      const result = method === 'initialize' ? {userAgent:'codex/0.172.0'} :
        method.startsWith('thread/') ? {thread:{id:params.threadId || session_id},model:params.model || 'gpt-5'} :
        method === 'model/list' ? {data:[],nextCursor:null} : {};
      send({id,result});
    }
  });
}
`;

for (const cli of ['claude', 'codex']) {
  it('onboards, delegates, and recovers with only ' + cli, { skip: process.platform === 'win32', timeout: 100000 }, async t => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'single-')));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    // Keep globally installed npm CLIs next to the host Node out of inline PATH,
    // and isolate extensionless mock CLI module mode from any ancestor package.json.
    const binDir = path.join(home, 'bin');
    fs.mkdirSync(binDir);
    fs.writeFileSync(path.join(binDir, 'package.json'), '{"type":"module"}\n');
    const node = process.execPath;
    fs.symlinkSync(node, path.join(binDir, 'node'));
    process.execPath = path.join(binDir, 'node');
    t.after(() => { process.execPath = node; });
    for (const name of ['dirname','basename','readlink','mkdir']) fs.symlinkSync('/usr/bin/' + name, path.join(binDir,name));
    const dataDir = path.join(home,'data');
    const workspaceDir = path.join(home, 'work'); fs.mkdirSync(workspaceDir);
    const profile = path.join(home, 'my profile');
    const marker = path.join(profile, 'ready');
    fs.mkdirSync(profile);
    fs.writeFileSync(marker,'');
    fs.writeFileSync(path.join(binDir,cli),'#!/usr/bin/env node\n'+script,{mode:0o755});
    const env = {
      HOME: home, PATH: binDir, TMPDIR:home, LEAF_SCAN_SKIP_SYSTEM_DIRS:'1', LEAF_TEST_FAST_SQLITE:'1',
      XDG_CONFIG_HOME:path.join(home,'xdg'), [cli === 'claude' ? 'CLAUDE_CONFIG_DIR':'CODEX_HOME']:profile,
    };
    const config = loadLeafUpConfig({ mode:'local',processModel:'inline',dataDir,gatewayPort:0,runnerCount:1,runnerPollMs:25 },env);
    const stack = await startLocalInlineStack(config,env,true);
    const db = new DatabaseSync(stack.ready.kernel.stateDbPath,{readOnly:true});
    const api = async (route:string,body?:object,method='POST') => {
      const res = await fetch(stack.ready.gateway.url+'/api/'+route,body ? {
        method,headers:{'content-type':'application/json'},body:JSON.stringify(body),
      } : {});
      const data = await res.json() as any;
      assert.equal(res.status,200,JSON.stringify(data));
      return data;
    };
    const root = db.prepare("SELECT id,model,status,status_line FROM actors WHERE id='root'");
    const calls = () => fs.readFileSync(path.join(home,'calls'),'utf8');
    try {
      const cliId = cli === 'claude' ? 'cli-claude-code':'cli-codex';
      const scan = await api('onboarding/local-tools');
      assert.deepEqual(scan.codingClis.map((c:any)=>[c.id,c.readiness]),[[cliId,'ready']]);
      const preflight = await api('onboarding/cli-models',{cliId,workspaceDir,refresh:true,preflight:true});
      assert.equal(preflight.authState,'authenticated',JSON.stringify(preflight));
      const runtime = cli+'-cli';
      await api('settings',{onboardingCompleted:true, workspaceDir, providerKind:'local_cli',activeProviderKind:'local_cli',
        'desktop.tier2Enabled':true,'desktop.imports':{codingCliIds:[cliId],modelRuntimeIds:[]},
        rootRuntime:runtime,projectRuntime:runtime,'model.root':'',defaultModel:'',clearDefaultModel:true},'PUT');
      assert.equal(root.get()?.model,runtime+'/default');
      // Expire the login after setup, before the first message reaches the CLI.
      fs.unlinkSync(marker);
      const { inboxSeq: first } = await api('say', { text: 'first-question' });
      const attempts = db.prepare("SELECT status FROM turn_attempt_inbox WHERE actor_id='root' AND inbox_seq=? ORDER BY updated_at");
      const history = (seq: number) => attempts.all(seq).map(row => row.status);
      await waitForCondition(() => root.get()?.status === 'held', 15000, 25, 'first login hold');
      assert.match(String(root.get()?.status_line), new RegExp('auth_required:' + cli));
      assert.deepEqual(history(first), ['released']);
      const question = async () => (await api('feed')).feed.find((item: any) => item.ref === 'inbox:' + first);
      const pending = await question();
      assert.ok(pending?.receipt && !pending.receipt.failed && !pending.receipt.readAt);
      assert.equal(db.prepare("SELECT drained_at FROM inbox WHERE seq=?").get(first)?.drained_at, null);
      const { job } = await api('runtime-pools/local/' + cli + ':default/reauth', {});
      await waitForCondition(async () => {
        const result = (await api('runtime-pools/reauth/' + job.jobId)).job;
        if (result.status === 'running') return false;
        assert.equal(result.status, 'succeeded', JSON.stringify(result));
        assert.equal(result.authCleared, true);
        return true;
      }, 15000, 25, 'CLI login');
      await waitForCondition(() => history(first).includes('completed'), 15000, 25, 'automatic first reply');
      // The inline dialog also requests resume after the gateway already resumed.
      await api('actors/root/resume', {});
      assert.deepEqual(history(first), ['released', 'completed']);
      const feed = (await api('feed')).feed;
      assert.equal(feed.filter((item: any) => item.text === 'first-answer').length, 1, JSON.stringify(feed));
      assert.equal(feed.filter((item: any) => item.text === 'first-question').length, 1);
      const answered = await question();
      assert.ok(answered.receipt.readAt && !answered.receipt.failed, JSON.stringify(answered));
      await api('say',{text:'dispatch-now'});
      await waitForCondition(()=>calls().includes('received') && root.get()?.status==='idle',40000,25,'worker return');
      const worker = db.prepare("SELECT model FROM actors WHERE parent_id='root'").get();
      assert.equal(worker?.model, 'delegate:' + cli);
      fs.unlinkSync(marker);
      const { inboxSeq: expired } = await api('say',{text:'session-expired'});
      await waitForCondition(()=>root.get()?.status==='held',15000,25,'reauthentication');
      const alert = db.prepare("SELECT payload FROM inbox WHERE target_actor_id='user' AND kind='alert' AND dedup_key=?");
      await waitForCondition(() => !!alert.get('runner_auth_hold:root:' + cli), 5000, 25, 'login diagnostic');
      const rescan = async () => (await api('onboarding/local-tools?refresh=1')).codingClis[0].readiness;
      assert.equal(await rescan(), 'needs_sign_in');
      // A premature resume grants one attempt, then the same input waits again.
      await api('actors/root/resume', {});
      await waitForCondition(() => history(expired).length === 2 && root.get()?.status === 'held', 15000, 25, 'renewed hold');
      assert.deepEqual(history(expired), ['released', 'released']);
      fs.writeFileSync(marker,'');
      assert.equal(await rescan(), 'ready');
      await api('actors/root/resume',{resetCircuit:true});
      await waitForCondition(() => history(expired).includes('completed'), 15000, 25, 'manual resume');
      assert.deepEqual(history(first), ['released', 'completed']);
      assert.deepEqual(history(expired), ['released', 'released', 'completed']);
      const {inboxSeq} = await api('say',{text:'recovered'});
      const attempt = db.prepare("SELECT status FROM turn_attempt_inbox WHERE actor_id='root' AND inbox_seq=?");
      await waitForCondition(()=>attempt.get(inboxSeq)?.status==='completed',15000,25,'recovery');
    } finally {
      db.close();
      await stack.stop();
    }
  });
}
