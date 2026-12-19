// Copyright (c) 2026 chinjason101-lang
// SPDX-License-Identifier: SUL-1.0

import {tmpdir} from 'node:os';
import {installDailyRenewals,authorizeDailyRenewal,verifyDailyContinuation,taskRenewal} from '../plugin/host/daily-continuation.mjs';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { wave } from '../plugin/audio/audio-replay.mjs';
import { canonicalSamples, endpoint, envelope, hash, model, transport } from '../plugin/audio/cloud/dashscope.mjs';
import { cloudMaxWindowSamples, cloudPlannerVersion, localWindowSamples } from '../plugin/audio/cloud/limits.mjs';
import { noWordsState } from '../plugin/audio/cloud/rejection.mjs';
import { createCloudWorkerRuntime } from '../plugin/audio/cloud/runtime.mjs';
import { cloudTimeouts } from '../plugin/audio/cloud/timeouts.mjs';
import { control, upload } from '../plugin/audio/gateway/client.mjs';
import { defaults, ffmpegPath } from '../plugin/audio/gateway/config.mjs';
import { createGateway } from '../plugin/audio/gateway/server.mjs';
import { windowPlanner } from '../plugin/audio/r1/audio.mjs';
import { sourceIdentity } from '../plugin/audio/r3/audio.mjs';
import { inventory, json } from '../plugin/audio/r3/inventory.mjs';
import { createAudioEntry, processingVersion, writeJson } from '../plugin/audio/r3/pipeline.mjs';
import { videoPieceOwner } from '../plugin/audio/task-owner.mjs';
import { dailyBeijingWindow, dailyCloudUsage, dailyReserveNanoCny } from '../plugin/host/daily-policy.mjs';

const hz = 16_000;
const day=Date.now()-86400000;
const duration = 180;
const source = { platform: 'bilibili', objectId: 'BV1AbCdeFg23', part: '1', edition: 'verified-pcm', track: '0', container: 'wav' };
const sourceKey = sourceIdentity(source);
const frame = row => `data: ${JSON.stringify(row)}\r\n\r\n`;
const primaryVersion = cloudPlannerVersion();

async function fixture(t, { seconds, responses }) {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, 'r2-cloud-window-test-'));
  const data = join(root, 'audio', 'gateway');
  await mkdir(join(data, 'task-bindings'), { recursive: true });
  const releasePolicyPath = join(root, 'released-scopes.json');
  const window = dailyBeijingWindow(2_000_000_000, day);
  await writeJson(releasePolicyPath, { cloudDaily: { enabled: true, estimateCeilingNanoCny: window.estimateCeilingNanoCny } });
  const owner = videoPieceOwner({ taskId: hash(randomUUID()), assetId: hash(randomUUID()), kind: 'ordinary',
    workspaceId: randomUUID(), sessionId: 'session-' + randomUUID(), requestId: randomUUID(), messageId: randomUUID(), linkIndex: 0 });
  const samples = hz * seconds;
  const pcm = Buffer.alloc(samples * 2, 0x13);
  const encoded = wave(pcm), path = join(root, 'audio.wav');
  await writeFile(path, encoded);
  const sha256 = hash(encoded);
  const media = { platform: source.platform, id: source.objectId, version: source.edition, samples, sha256, sha256Kind: 'encoded-track' };
  const ranges = [{ from: 0, to: samples }], authorizationVersion = 'fixture';
  const cloudGrant = { mode: 'daily', windowId: window.id, sourceKey, authorizationVersion,
    ownerSha256: hash(JSON.stringify(owner)), ranges };
  const posts = [];
  const asr = createServer(async (req, res) => {
    try {
      const parts = [];
      for await (const part of req) parts.push(part);
      const body = Buffer.concat(parts);
      assert.equal(req.method, 'POST');
      assert.equal(req.url, endpoint);
      assert.equal(req.headers['x-dashscope-sse'], 'enable');
      assert.equal(req.headers.authorization, undefined);
      const dataUri = JSON.parse(body).input.messages[0].content[0].input_audio.data;
      const wav = Buffer.from(dataUri.slice('data:audio/wav;base64,'.length), 'base64');
      const samples = canonicalSamples(wav);
      const row = { samples, requestBytes: body.length, pcmSha256: hash(wav.subarray(44)), requestId: randomUUID() };
      const response = responses[posts.length];
      posts.push(row);
      assert.ok(response, 'Unexpected second POST for a settled window');
      if (response === 'no-words-result-write-failure') {
        const jobs = await readdir(join(data, 'jobs'));
        assert.equal(jobs.length, 1);
        await writeJson(join(data, 'jobs', jobs[0], 'result.json'), { status: 'failed' });
      }
      if (['no-words', 'no-words-result-write-failure'].includes(response)) {
        res.writeHead(400, { 'Content-Type': 'text/event-stream' });
        res.end(frame({ code: 'CLIENT_ERROR', message: 'ASR_RESPONSE_HAVE_NO_WORDS', request_id: row.requestId }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (response === 'duration-adjusted' || response === 'token-drop') {
        res.write(frame({ request_id:row.requestId, usage:{duration:6} }));
        res.write(frame({ request_id:row.requestId, usage:{duration:6,input_tokens:100,output_tokens:9,total_tokens:109} }));
        const output = response === 'token-drop' ? 7 : 10;
        const last = frame({request_id:row.requestId,output:{text:'synthetic speech'},usage:{
          duration:5,input_tokens:100,output_tokens:output,total_tokens:100+output}});
        res.write(last.slice(0,-3));
        setImmediate(()=>res.end(last.slice(-3)));
        return;
      }
      if (response === 'large') {
        for (let i = 0; i < 64; i++) {
          if (!res.write(`:${'x'.repeat(40_000)}\r\n\r\n`)) await once(res, 'drain');
        }
      }
      const text = 'Long-window fixture.';
      const event = frame({ request_id: row.requestId, output: { text }, usage: {
        duration: Math.floor(samples / hz), input_tokens: 100, output_tokens: 10, total_tokens: 110,
      } });
      res.write(event.slice(0, -3));
      setImmediate(() => res.end(event.slice(-3) + 'data: [DONE]\r\n\r\n'));
    } catch { res.destroy(); }
  });
  asr.listen(0, '127.0.0.1');
  await once(asr, 'listening');
  function makeRuntime(at,renewalSha256) {
   return createCloudWorkerRuntime({ data, cloud: { workspace: 'fixture', credentialDirectory: root,
    credentialPowerShell: process.execPath, mode: 'daily', enabled: true, window:dailyBeijingWindow(2_000_000_000,at), releasePolicyPath,renewalSha256 } },
   { rehearsal: true, clock: () => at, credentialReader: async () => undefined,
    transportFactory: () => transport({ rehearsalPort: asr.address().port }) });
  }
  let runtime=await makeRuntime(day);
  const token = randomBytes(32).toString('base64url');
  const taskDirectory = join(root, 'task');
  let gateway, request, base;
  async function start() {
    gateway = createGateway({ config: { ...defaults, backend: 'DashScope', model }, data, controlToken: token,
      admit: () => runtime.ready(), launch: runtime.launch, verifyLease(actor) {
        assert.deepEqual(actor, owner);
        runtime.verify(bound);
        return bound;
      } });
    base = await gateway.listen();
    request = (route, args) => control(base, token, route, args);
  }
  t.after(async () => {
    if (gateway?.server.listening) await gateway.close();
    runtime.close();
    if (asr.listening) { asr.close(); await once(asr, 'close'); }
    const target = await realpath(root);
    assert.equal(dirname(target), parent);
    assert.match(basename(target), /^r2-cloud-window-test-/);
    await rm(target, { recursive: true, force: true });
  });
  let bound;
  await start();
  async function submit(from, to, wav = wave(pcm.subarray(from * 2, to * 2))) {
    const lease = await request('leases', owner);
    try {
      const response = await upload(base, lease.taskToken, wav, { model, offset: from, signal: AbortSignal.timeout(20_000) });
      return { status: response.status, body: await response.json() };
    } finally { await request('release', { leaseId: lease.leaseId, disposition: 'done' }); }
  }
  function history() { return inventory({ data, request }, bound); }
  const analyze = createAudioEntry({ data, assertAvailable() {}, async run(binding, _opts, callback) {
    bound = binding;
    return callback(await history(), async ({ from, to, wav }) => {
      const reply = await submit(from, to, wav);
      assert.equal(reply.status, 200);
      return reply.body.l0_id;
    }, history);
  } });
  return { data, posts, history, submit, usage: () => dailyCloudUsage(root, { now: day }),
    async recognize() {
      return analyze({ owner, media, source, cached: { path, verified: { bytes: encoded.length, sha256 } },
        effective: 'Cloud', authorizationVersion, cloudGrant, taskDirectory, directory: join(root, randomUUID()),
        ffmpeg: ffmpegPath, authorize: async () => {}, signal: AbortSignal.timeout(45_000) });
    },
    async seed(version, to) {
      bound = { owner, media: { platform: media.platform, id: media.id, version: media.version, samples },
        ranges, sourceKey, processingVersion: version, representation: { bytes: encoded.length, digest: sha256 },
        authorizationVersion, effective: 'Cloud', cloudGrant };
      await mkdir(taskDirectory);
      await writeJson(join(taskDirectory, 'binding.json'), bound);
      await writeJson(join(data, 'task-bindings', hash(owner.taskId) + '.json'), { binding: bound, taskDirectory });
      return submit(0, to);
    },
    async renew(){
      await gateway.close();runtime.close();
      const db=new DatabaseSync(join(root,'control.sqlite'));
      try{
       db.exec('CREATE TABLE ingress(session,request,state,firstSeq,workspace,digest); CREATE TABLE ingress_approval(session,request,approval); CREATE TABLE scope_epoch(session,epoch); CREATE TABLE video_stop(task);');
       installDailyRenewals(db);
       const {taskId,assetId,linkIndex,...originalOwner}=owner;
       const link='https://www.bilibili.com/video/BV1AbCdeFg23/?p=1',dir=join(root,'tasks',taskId);
       await mkdir(dir,{recursive:true});
       const mediaPath=join(dir,'track.media');
       await writeFile(mediaPath,encoded);
       const sourceReceipt={kind:'encoded-track',path:mediaPath,bytes:encoded.length,sha256,identity:source,usedLogin:false,accountState:'anonymous',accessRestricted:false};
       const file=join(dir,'source.json');await writeFile(file,JSON.stringify(sourceReceipt));
       const task={id:taskId,logicalAssetId:assetId,linkIndex,url:link,delivery:{state:'pending'},phases:{media:{status:'ready',artifact:{path:file,sha256:hash(JSON.stringify(sourceReceipt))}},l0:{status:'failed',attempts:1,error:'Original Gateway settlement pending'},result:{status:'pending',attempts:0}}};
       const selection={provider:'fixture',model:'fixture'};
       const batch={owner:originalOwner,requestId:owner.requestId,admission:{seq:2,selection,route:{effective:'Cloud'}},tasks:[task]};
       const cloud={mode:'daily',enabled:true,window:dailyBeijingWindow(2_000_000_000),releasePolicyPath};
       const renewDay=cloud.window.id.slice(-10),requestId=randomUUID();
       const event={seq:20,type:'user/message',time:Date.now(),data:{id:randomUUID(),source:{kind:'user',rpcId:requestId},content:[{type:'text',text:'授权 '+renewDay+' Cloud 继续视频任务 '+taskId}]}};
       const scope={workspaceId:owner.workspaceId,sessionId:owner.sessionId,epoch:authorizationVersion,approvalId:hash('approval')};
       const agent={id:owner.sessionId,session:{inheritedEventCount:0,snapshotEvents:()=>[event]},model:{current:()=>selection}};
       const original={cloudMode:'daily',cloudWindowId:window.id,route:{route:'Cloud'},links:[link],preferred:'Cloud',privacy:'policy_required'};
       const stored={firstseq:2,selection:JSON.stringify(selection),plan:JSON.stringify(original),scope:JSON.stringify(scope)};
       db.prepare('INSERT INTO ingress VALUES(?,?,?,?,?,?)').run(agent.id,requestId,'accepted',12,scope.workspaceId,hash(JSON.stringify(event.data.content)));
       db.prepare('INSERT INTO ingress_approval VALUES(?,?,?)').run(agent.id,requestId,scope.approvalId);
       db.prepare('INSERT INTO scope_epoch VALUES(?,?)').run(agent.id,scope.epoch);
       await authorizeDailyRenewal({dataRoot:root,db,batch,task,stored,taskId,agent,live:()=>true,policy:{cloudReleased:true},cloud,renewDay,event,requestId});
       db.exec("UPDATE ingress SET state='admitted'");
       const r=taskRenewal(db,task,stored,agent);
       assert.equal(r.bindingQuota,window.id);
       assert.notEqual(r.quota,r.bindingQuota);
       const stale=await makeRuntime(Date.now());assert.throws(()=>stale.verify(bound));stale.close();
       const altered=await makeRuntime(Date.now(),hash('wrong'));assert.throws(()=>altered.verify(bound));altered.close();
       runtime=await makeRuntime(Date.now(),r.digest);
       assert.throws(()=>runtime.verify({...bound,sourceKey:'changed'}));
       runtime.verify(bound);
       await start();
       return {task,agent,batch,stored,r,owner,plan:original,root};
      } finally {db.close()}
    },
    async restart() { await gateway.close(); await start(); },
  };
}


test('Existing old-day Cloud slice is reused; only next slice billed to the new explicit day',async t=>{
 const f=await fixture(t,{seconds:46,responses:['speech','speech']});
 const first=await f.seed(processingVersion,localWindowSamples);
 assert.equal(first.status,200);
 const a=await f.renew();
 const result=await f.recognize();
 assert.equal(result.attempts[0].l0Id,first.body.l0_id);
 assert.deepEqual(f.posts.map(row=>row.samples),[45*hz,hz]);
 await f.restart();
 const recovered=await f.recognize();
 assert.equal(recovered.manifest.revision,result.manifest.revision);
 const db=new DatabaseSync(join(a.root,'control.sqlite'));
 const ledger=new DatabaseSync(join(f.data,'bailian-daily.sqlite'),{readOnly:true});
 try{
  const rows=ledger.prepare('SELECT * FROM attempts ORDER BY quota').all();
  assert.equal(rows.length,2);assert.equal(rows[0].quota,a.r.bindingQuota);assert.equal(rows[1].quota,a.r.quota);
  assert.equal(JSON.parse(rows[1].row).renewalSha256,a.r.digest);
  assert.equal((await f.submit(0,16000)).status,503);
  const check=await verifyDailyContinuation({dataRoot:a.root,db,batch:a.batch,task:a.task,plan:a.plan});
  assert.equal(check.reused,2);
  db.exec("UPDATE video_cloud_renewal SET digest='changed'");
  await assert.rejects(verifyDailyContinuation({dataRoot:a.root,db,batch:a.batch,task:a.task,plan:a.plan}));
 }finally{ledger.close();db.close()}

 assert.equal(f.posts.length,2);
});
