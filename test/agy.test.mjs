import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AgyStore, decodeAgyRows } from '../bridge/agy-store.mjs';
import { rig, eventually } from './rig.mjs';

const sid = '11345678-1111-2222-3333-aaaaaaaaaaaa';
const second = '21345678-1111-2222-3333-aaaaaaaaaaaa';

function fixtures(dir) {
  const script = path.join(dir, 'native.cjs');
  fs.writeFileSync(
    script,
    [
      'const args=process.argv.slice(2),send=o=>console.log(JSON.stringify(o));',
      'const sid=' + JSON.stringify(sid) + ';',
      "if(args[0]==='models'){console.log('gemini-low\\tGemini Low');process.exit();}",
      "if(args[0]==='acp'){require('readline').createInterface({input:process.stdin}).on('line',l=>{const m=JSON.parse(l);if(m.id===1)send({id:1,result:{agentCapabilities:{loadSession:true}}});else if(m.id===2){for(let [role,text] of [['user','hello'],['agent_thought','hidden'],['agent','ok']])send({method:'session/update',params:{sessionId:m.params.sessionId,update:{sessionUpdate:role+'_message_chunk',content:{type:'text',text}}}});send({id:2,result:{sessionId:m.params.sessionId}});}});}",
      "else if(args[0]==='agentapi'){",
      ' if(!process.env.ANTIGRAVITY_CSRF_TOKEN)process.exit(2);',
      " const {DatabaseSync}=require('node:sqlite'),db=new DatabaseSync(require('path').join(__dirname,'app','conversation_summaries.db'));",
      " if(args[4]==='hold'){db.close();send({response:{sendMessage:{recipientId:args[3]}}});process.exit(0);}",
      " db.prepare('UPDATE conversation_summaries SET step_count=4 WHERE conversation_id=?').run(sid);",
      " db.prepare('UPDATE conversations_fts SET step_count=4 WHERE conversation_id=? AND chunk_index=-1').run(sid);",
      " db.prepare('INSERT INTO conversations_fts VALUES(?,1,3,0,0,?,?,?,?)').run(sid,'','',JSON.stringify([[3,0]]),'新的结果');db.close();",
      " if(args[2]!=='--')process.exit(5);send({response:{sendMessage:{recipientId:args[3],content:args[4]}}});",
      "} else {let raw='';process.stdin.on('data',d=>raw+=d).on('end',()=>{",
      ' const text=JSON.parse(raw).message.content; if(args.includes(text))process.exit(3);',
      " send({event:'init',conversation_id:sid});",
      " send({event:'step_update',step_update:{step_type:'thinking',state:'DONE',text_delta:'hidden'}});",
      " send({event:'step_update',step_update:{step_type:'tool',state:'DONE',tool_name:'read_file',tool_info:{output:'hidden'}}});",
      " send({event:'step_update',step_update:{step_type:'agent_response',step_index:1,text_delta:'阶段输出'}});",
      " if(text==='fail')process.exit(1);",
      " if(text==='hold')return setTimeout(()=>process.exit(3),8000);",
      " const resumed=args.includes('--conversation'),model=args[args.indexOf('--model')+1];",
      " send({event:'result',result:{conversation_id:sid,status:'SUCCESS',response:resumed?'继续 '+model+' '+args[args.indexOf('--effort')+1]:text.includes('--file--')&&args.includes('--add-dir')?'file received':'hello',usage:{input_tokens:100,output_tokens:1}}});",
      ' });}',
    ].join('\n')
  );
  for (const name of ['app', 'cli']) {
    const home = path.join(dir, name);
    fs.mkdirSync(path.join(home, 'daemon'), { recursive: true });
    fs.writeFileSync(
      path.join(home, 'daemon', 'stub.json'),
      JSON.stringify({ pid: process.pid, httpPort: 1234, subclientType: 'hub', csrfToken: 'fixture-only' })
    );
    const db = new DatabaseSync(path.join(home, 'conversation_summaries.db'));
    db.exec(
      'CREATE TABLE conversation_summaries(conversation_id TEXT,title TEXT,preview TEXT,workspace_uris TEXT,last_modified_time TEXT,step_count INTEGER,status TEXT,not_fully_idle INTEGER,killed INTEGER,source TEXT,app_data_dir TEXT); CREATE TABLE conversations_fts(conversation_id TEXT,chunk_index INTEGER,chunk_last_step INTEGER,step_count INTEGER,archived INTEGER,user_step_byte_offsets BLOB,user_body TEXT,agent_step_byte_offsets BLOB,agent_body TEXT)'
    );
    for (const [id, title] of [
      [sid, '项目甲'],
      [second, '项目乙'],
    ])
      db.prepare('INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(
        id,
        title,
        '',
        '[]',
        '2026-01-01',
        2,
        'CASCADE_RUN_STATUS_IDLE',
        0,
        0,
        '',
        name === 'app' && id === second ? 'antigravity-cli' : ''
      );
    db.prepare('INSERT INTO conversations_fts VALUES(?,-1,0,2,0,?,?,?,?)').run(sid, '', '', '', '');
    db.prepare('INSERT INTO conversations_fts VALUES(?,0,1,0,0,?,?,?,?)').run(
      sid,
      Buffer.from('[[0,0]]'),
      '你好吗',
      Buffer.from('[[1,0]]'),
      '旧的结果'
    );
    db.close();
  }
  const profile = (channel) => ({
    command: process.execPath,
    args: [script],
    dataDir: path.join(dir, channel),
  });
  return { profiles: { agy: profile('cli'), 'agy-app': profile('app') }, defaultCwd: dir };
}

const done = (r, id) =>
  eventually(async () => {
    const { task } = await r.request('tasks/' + id);
    return ['failed', 'succeeded', 'cancelled', 'timeout'].includes(task.status) && task;
  }, 15000);
const body = { target: 'win', agent: 'agy', text: 'hello' };

test('AGY separates CLI and App history, UTF-8 offsets, paging and read-only ACP replay', async (t) => {
  const r = await rig(t);
  const opts = fixtures(r.dir);
  await r.connect('win', opts);
  const store = new AgyStore('agy-app', opts.profiles['agy-app']);
  assert.equal(store.list().total, 1);
  assert.throws(() => store.find(second));
  assert.deepEqual(
    decodeAgyRows([
      {
        user_body: '中\n文',
        user_step_byte_offsets: '[[0,0],[4,4]]',
        agent_body: '行',
        agent_step_byte_offsets: '[[1,0]]',
      },
    ]).map((i) => [i.seq, i.text]),
    [
      [1, '中'],
      [2, '行'],
      [5, '文'],
    ]
  );
  const list = await r.request('harness/sessions?target=win&agent=agy&limit=1');
  assert.equal(list.total, 2);
  assert.equal(list.hasMore, true);
  assert.equal(
    (await r.request('harness/sessions?target=win&agent=agy&offset=1&limit=1')).items[0].sessionId,
    second
  );
  assert.equal((await r.request('harness/sessions?target=win&agent=agy&query=好吗')).total, 1);
  const h = await r.request('harness/history?target=win&agent=agy-app&sessionId=' + sid + '&limit=1');
  assert.equal(h.items[0].text, '旧的结果');
  assert.equal(h.hasMore, true);
  const older = await r.request(
    'harness/history?target=win&agent=agy-app&sessionId=' + sid + '&beforeSeq=' + h.nextBeforeSeq
  );
  assert.equal(older.items[0].text, '你好吗');
  const cli = await r.request('harness/history?target=win&agent=agy&sessionId=' + second);
  assert.deepEqual(
    cli.items.map((i) => i.text),
    ['hello', 'ok']
  );
  assert.equal((await r.request('harness/models?target=win&agent=agy')).models[0].id, 'gemini-low');
});

test('AGY CLI routes with no Codex model, supports native resume, attachments and partial results', async (t) => {
  const r = await rig(t);
  await r.connect('win', fixtures(r.dir));
  const send = async (params) =>
    done(r, (await r.request('harness/messages', { ...body, ...params }, 'admin', 201)).taskId);
  const first = await send({ text: '请分析并重构现有项目' });
  assert.equal(first.agent, 'agy');
  assert.equal(first.status, 'succeeded');
  assert.equal(first.sessionId, sid);
  assert.equal(first.finalAnswerSource, 'agy-cli.result');
  assert.equal(first.finalAnswer, 'hello');
  assert.ok(!first.model);
  assert.equal(first.routeFallback, null);
  assert.ok(first.events.some((x) => x.kind === 'tool'));
  assert.doesNotMatch(JSON.stringify(first), /hidden|fixture-only/);
  const resumed = await send({ sessionId: sid, model: 'gemini-low', reasoningEffort: 'low' });
  assert.equal(resumed.finalAnswer, '继续 gemini-low low');
  const fd = new FormData();
  fd.append('files', new Blob(['test']), 'data.txt');
  const uploaded = await (
    await fetch(r.base + '/api/files', {
      method: 'POST',
      headers: { Authorization: 'Bearer admin' },
      body: fd,
    })
  ).json();
  assert.equal(
    (await send({ text: '--file--', files: [uploaded.files[0].fileId] })).finalAnswer,
    'file received'
  );
  const failure = await send({ text: 'fail' });
  assert.equal(failure.status, 'failed');
  assert.equal(failure.finalAnswerMeta.partial, true);
  assert.equal(failure.finalAnswer, '阶段输出');
  await r.request('harness/messages', { ...body, model: 'ccs-hfut/GLM-5.3' }, 'admin', 400);
  await r.request(
    'harness/messages',
    { ...body, agent: 'agy-app', model: 'flash', sessionId: sid },
    'admin',
    400
  );
});

test('AGY App waits for a fresh indexed answer and does not confuse CLI session locks', async (t) => {
  const r = await rig(t);
  const node = await r.connect('win', fixtures(r.dir));
  assert.notEqual(
    node.sessionLockKey({ ...body, kind: 'agent', sessionId: sid }),
    node.sessionLockKey({ agent: 'agy-app', kind: 'agent', sessionId: sid })
  );
  const response = await r.request(
    'harness/messages',
    { ...body, agent: 'agy-app', sessionId: sid },
    'admin',
    201
  );
  const task = await done(r, response.taskId);
  assert.equal(task.finalAnswer, '新的结果');
  assert.equal(task.finalAnswerSource, 'agy-app.agent_message');
  assert.doesNotMatch(JSON.stringify(task), /fixture-only/);
});

test('A direct phone request selects exactly one granted agent, normal chat needs no extra approval', async (t) => {
  const r = await rig(t),
    api = r.request;
  await r.connect('win', fixtures(r.dir));
  const { grant, token } = await api(
    'v1/ops/grants',
    { role: 'operator', hours: 1, label: 'phone', policy: { devices: ['win'], templates: ['runtime'] } },
    'admin',
    201
  );
  await api('v1/ops/approvals', {
    owner: grant.id,
    grantRevision: grant.revision,
    enabled: true,
    revision: 0,
  });
  const native = { template: 'runtime', planner: 'local', agent: 'agy', targets: ['win'], goal: '你好' };
  const p = await api('v1/ops/plans', native, token);
  assert.equal(p.steps[0].agent, 'agy');
  assert.equal(p.steps[0].approvalMode, 'auto');
  const j = await api(
    'v1/ops/workflows',
    { draftId: p.draftId, planHash: p.planHash, template: 'runtime', idempotencyKey: p.draftId },
    token,
    201
  );
  await eventually(
    async () => (await api('v1/ops/workflows/' + j.id, undefined, token)).status === 'succeeded'
  );
  assert.equal((await api('v1/ops/workflows/' + j.id, undefined, token)).canContinue, true);
  const reply = { ...native, goal: '继续说明', previousWorkflowId: j.id };
  const next = await api('v1/ops/plans', reply, token);
  assert.equal(next.steps[0].approvalMode, 'auto');
  assert.equal(next.steps[0].sessionId, sid);
  const job = await api(
    'v1/ops/workflows',
    { draftId: next.draftId, planHash: next.planHash, template: 'runtime', idempotencyKey: next.draftId },
    token,
    201
  );
  await eventually(
    async () => (await api('v1/ops/workflows/' + job.id, undefined, token)).status === 'succeeded'
  );
  const result = await api('v1/ops/workflows/' + job.id, undefined, token);
  assert.equal(result.steps[0].result.sessionId, sid);
  assert.match(result.steps[0].result.answer, /^继续/);
  await api('v1/ops/plans', { ...reply, sessionId: sid }, token, 400);
  await api('v1/ops/plans', { ...reply, agent: 'agy-app' }, token, 403);
  const other = await api(
    'v1/ops/grants',
    { role: 'operator', hours: 1, label: 'other', policy: { devices: ['win'], templates: ['runtime'] } },
    'admin',
    201
  );
  await api('v1/ops/plans', reply, other.token, 403);
  const sensitive = await api('v1/ops/plans', { ...reply, goal: '删除项目文件' }, token);
  assert.equal(sensitive.steps[0].approvalMode, 'manual');
  await api('v1/ops/plans', { ...native, sessionId: sid }, token, 403);
  await api('v1/ops/plans', { ...native, agent: 'powershell' }, token, 400);
  await api('v1/ops/plans', { ...native, targets: ['mac'] }, token, 403);
  await api('harness/messages', body, token, 401);
  await api('v1/ops/approvals', {
    owner: grant.id,
    grantRevision: grant.revision,
    enabled: false,
    revision: 1,
  });
  await api('v1/ops/plans', reply, token, 403);
});
test('AGY CLI steer interrupts only its own turn and preserves the queue boundary with App', async (t) => {
  const r = await rig(t);
  await r.connect('win', fixtures(r.dir));
  const send = async (params) =>
    (await r.request('harness/messages', { ...body, sessionId: sid, ...params }, 'admin', 201)).taskId;
  const first = await send({ text: 'hold' });
  await eventually(async () => (await r.request('tasks/' + first)).task.output?.includes('阶段输出'));
  const queued = await send({ text: 'queued' });
  const cliState = () => r.request('harness/state?target=win&agent=agy&sessionId=' + sid);
  await eventually(async () => (await cliState()).queue?.some((i) => i.itemId === queued));
  const foreign = await r.request('harness/queue', {
    ...body,
    agent: 'agy-app',
    sessionId: sid,
    itemId: queued,
    action: 'remove',
  });
  assert.equal(foreign.found, false);
  const removed = await r.request('harness/queue', {
    ...body,
    sessionId: sid,
    itemId: queued,
    action: 'remove',
  });
  assert.equal(removed.found, true);
  const next = await send({ text: 'next', mode: 'steer', model: 'gemini-low', reasoningEffort: 'low' });
  assert.equal((await done(r, queued)).status, 'cancelled');
  const stopped = await done(r, first);
  assert.equal(stopped.status, 'cancelled');
  assert.equal(stopped.finalAnswerMeta.partial, true);
  assert.equal((await done(r, next)).finalAnswer, '继续 gemini-low low');
});

test('App never reuses an old answer and only stops tracking the local turn', async (t) => {
  const r = await rig(t);
  const opts = fixtures(r.dir);
  await r.connect('win', opts);
  const msg = { ...body, agent: 'agy-app', sessionId: sid, text: 'hold' };
  const { taskId } = await r.request('harness/messages', msg, 'admin', 201);
  await eventually(async () => (await r.request('tasks/' + taskId)).task.resultMeta?.via === 'agy-app');
  const cancelled = await r.request('harness/cancel', msg);
  assert.deepEqual(cancelled.cancelled, [taskId]);
  assert.equal(cancelled.state.cancelTrackingOnly, true);
  const task = await done(r, taskId);
  assert.equal(task.status, 'cancelled');
  assert.ok(!task.finalAnswer);
  const db = new AgyStore('agy-app', opts.profiles['agy-app']);
  assert.equal(db.indexed(sid).items.at(-1).text, '旧的结果');
});

test('An older bridge cannot serve Codex history or run legacy processes for an AGY request', async (t) => {
  const r = await rig(t);
  const node = await r.connect('win', { profiles: { agy: null } });
  let called = false;
  node.handleHarnessMessage = async () => {
    called = true;
  };
  await r.request('harness/sessions?target=win&agent=agy', undefined, 'admin', 409);
  await r.request('harness/history?target=win&agent=agy-app&sessionId=' + sid, undefined, 'admin', 409);
  await r.request('harness/messages', body, 'admin', 409);
  assert.equal(called, false);
});
