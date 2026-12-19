// Copyright (c) 2026 chinjason101-lang
// SPDX-License-Identifier: SUL-1.0

import {tmpdir} from 'node:os';
import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const root=resolve(import.meta.dirname,'../plugin');
const load=file=>import(pathToFileURL(join(root,'host',file+'.mjs')));
const {verifyUnstartedDailyContinuation:verify,dailyPreDispatchError}=await load('daily-continuation');
const {dailyBeijingWindow,releasedScopePath}=await load('daily-policy');
const {parseOwnerVideoCommand}=await load('owner-command');
const {sha256}=await load('util');

async function fixture(t){
 const dataRoot=await mkdtemp(join(tmpdir(),'renewal-')),gateway=join(dataRoot,'audio','gateway');
 const db=new DatabaseSync(join(dataRoot,'control.sqlite'));
 t.after(async()=>{db.close();await rm(dataRoot,{recursive:true,force:true})});
 const taskId=sha256(randomUUID()),link='https://www.bilibili.com/video/BV1AbCdeFg23/?p=1';
 const dir=join(dataRoot,'tasks',taskId);
 await Promise.all([dir,join(gateway,'jobs'),join(gateway,'task-bindings'),join(dataRoot,'audio','tasks')].map(folder=>mkdir(folder,{recursive:true})));
 const bytes=Buffer.from('mock content'), path=join(dir,'track.media');
 await writeFile(path,bytes);
 const source={kind:'encoded-track',path,bytes:bytes.length,sha256:sha256(bytes),identity:{platform:'bilibili',objectId:'BV1AbCdeFg23',part:'1'},usedLogin:false,accountState:'anonymous',accessRestricted:false};
 const file=join(dir,'source.json');await writeFile(file,JSON.stringify(source));
 const task={id:taskId,logicalAssetId:sha256('asset'),linkIndex:0,url:link,delivery:{state:'pending'},phases:{media:{status:'ready',artifact:{path:file,sha256:sha256(JSON.stringify(source))}},l0:{status:'failed',attempts:1,error:dailyPreDispatchError},result:{status:'pending',attempts:0}}};
 const owner={messageId:randomUUID(),sessionId:'session-'+randomUUID(),workspaceId:randomUUID(),kind:'ordinary',requestId:randomUUID()};
 const selection={provider:'fixture',model:'fixture'}, firstseq=10;
 const batch={owner,requestId:owner.requestId,admission:{seq:firstseq,route:{effective:'Cloud'},selection},tasks:[task]};
 const event={seq:firstseq,type:'user/message',data:{id:owner.messageId,source:{kind:'user',rpcId:owner.requestId},content:[{type:'text',text:link}]}};
 const agent={id:owner.sessionId,session:{inheritedEventCount:0,snapshotEvents:()=>[event]},model:{current:()=>selection}};
 db.exec('CREATE TABLE ingress(session,request,state,firstSeq,workspace,digest); CREATE TABLE actual_route(task); CREATE TABLE offline_receipt(task)');
 db.prepare('INSERT INTO ingress VALUES(?,?,?,?,?,?)').run(owner.sessionId,owner.requestId,'admitted',0,owner.workspaceId,sha256(JSON.stringify(event.data.content)));
 const ledger=(mode,state,tid,estimate=1)=>{
   const store=new DatabaseSync(join(gateway,'bailian-'+mode+'.sqlite'));
   try{store.exec('CREATE TABLE IF NOT EXISTS attempts(quota,state,row)');
    if(state)store.prepare('INSERT INTO attempts VALUES(?,?,?)').run(cloud.window.id,state,JSON.stringify({owner:{taskId:tid},estimateNanoCny:estimate,reservedNanoCny:50000000}));
   }finally{store.close()}
 };
 const cloud={mode:'daily',enabled:true,window:dailyBeijingWindow(100000000),releasePolicyPath:releasedScopePath(dataRoot)};
 await writeFile(cloud.releasePolicyPath,JSON.stringify({cloudDaily:{enabled:true,estimateCeilingNanoCny:100000000}}));
 ledger('daily');ledger('validation');
 const plan={cloudMode:'daily',cloudWindowId:cloud.window.id,route:{route:'Cloud'},links:[link],preferred:'Cloud',privacy:'policy_required'};
 const stored={firstseq,selection:JSON.stringify(selection),plan:JSON.stringify(plan)};
 return {dataRoot,db,batch,task,stored,taskId,agent,live:()=>true,policy:{cloudReleased:true},cloud,ledger,event,source,gateway};
}


test('first dispatch can resume on a pristine Gateway without inventing a dispatch',async t=>{
 const f=await fixture(t);
 await rm(f.gateway,{recursive:true});
 await verify(f);
});

const {installDailyRenewals,authorizeDailyRenewal,taskRenewal}=await load('daily-continuation');
const {verifyRenewedBinding}=await import(pathToFileURL(join(root,'audio/cloud/renewal.mjs')));
const {videoPieceOwner}=await import(pathToFileURL(join(root,'audio/task-owner.mjs')));
async function setup(t){
 const a=await fixture(t);
 const {db,agent,task,taskId,batch,stored,cloud}=a;
 const scope={workspaceId:batch.owner.workspaceId,sessionId:agent.id,epoch:randomUUID(),approvalId:sha256('approval')};
 const originalQuota=dailyBeijingWindow(100000000, Date.now()-86400000).id;
 stored.plan=JSON.stringify({...JSON.parse(stored.plan),cloudWindowId:originalQuota});
 stored.scope=JSON.stringify(scope);
 const renewDay=cloud.window.id.slice(-10),requestId=randomUUID();
 const event={seq:20,type:'user/message',time:Date.now(),data:{id:randomUUID(),source:{kind:'user',rpcId:requestId},content:[{type:'text',text:'授权 '+renewDay+' Cloud 继续视频任务 '+taskId}]}};
 const events=[a.event,event];
 agent.session.snapshotEvents=()=>events;
 db.exec('CREATE TABLE ingress_approval(session, request, approval); CREATE TABLE video_stop(task); CREATE TABLE scope_epoch(session,epoch)');
 db.prepare('INSERT INTO ingress VALUES(?,?,?,?,?,?)').run(agent.id,requestId,'accepted',12,scope.workspaceId,sha256(JSON.stringify(event.data.content)));
 db.prepare('INSERT INTO ingress_approval VALUES(?,?,?)').run(agent.id,requestId,scope.approvalId);
 db.prepare('INSERT INTO scope_epoch VALUES(?,?)').run(agent.id,scope.epoch);
 installDailyRenewals(db);
 const owner=videoPieceOwner({...batch.owner,taskId,assetId:task.logicalAssetId,linkIndex:task.linkIndex});
 const binding={owner,representation:{digest:a.source.sha256},authorizationVersion:scope.epoch,cloudGrant:{windowId:cloud.window.id}};
 return {...a,renewDay,event,requestId,binding,originalQuota};
}
test('Dated explicit command only, no prefix or automatic renewal',async t=>{
 const a=await setup(t);
 const parsed=parseOwnerVideoCommand(a.event.data.content);
 assert.deepEqual(parsed,{taskId:a.taskId,type:'resume-video-task',renewDay:a.renewDay});
 for(const text of [a.event.data.content[0].text.slice(0,-1),'授权 今日 Cloud 继续视频任务 '+a.taskId,'Cloud 继续视频任务 '+a.taskId]){
   assert.equal(parseOwnerVideoCommand([{type:'text',text}]),undefined);
 }
 await assert.rejects(verify(a));
});
test('First dispatch renews on new day without mutating source, queue or old plan; restart revalidates',async t=>{
 const a=await setup(t);
 const first=a.stored.plan;
 await authorizeDailyRenewal(a);
 assert.equal(a.stored.plan,first);assert.equal(a.task.phases.l0.status,'failed');
 assert.equal(a.db.prepare('SELECT count(*) n FROM actual_route').get().n,0);
 assert.throws(()=>taskRenewal(a.db,a.task,a.stored,a.agent));
 a.db.exec("UPDATE ingress SET state='admitted'");
 const r=taskRenewal(a.db,a.task,a.stored,a.agent);
 assert.equal(r.bindingQuota,a.cloud.window.id);
 assert.equal(r.originalQuota,a.originalQuota);
 const check=()=>verifyRenewedBinding(a.gateway,a.binding,r.quota,r.digest);
 check();
 assert.throws(()=>verifyRenewedBinding(a.gateway,a.binding,r.quota,sha256('wrong')));
 assert.throws(()=>verifyRenewedBinding(a.gateway,{...a.binding,authorizationVersion:'stale'},r.quota,r.digest));
 a.db.prepare("INSERT INTO video_stop VALUES(?)").run(a.taskId);
 assert.throws(check);
 a.db.exec("DELETE FROM video_stop; UPDATE scope_epoch SET epoch='changed'");
 assert.throws(check);
});
for(const [name,change] of Object.entries({
  'copied request':a=>{a.requestId=randomUUID()},
  'old day':a=>{a.renewDay=a.originalQuota.slice(-10)},
  'next day':a=>{a.renewDay='2100-01-01'},
  'delayed owner command':a=>{a.event.time-=86400000},
  'wrong principal':a=>{a.event.data.source.principal={kind:'third-party'}},
  'altered grant':a=>{a.db.exec("UPDATE ingress_approval SET approval='tampered'")},
  'same day already':a=>{a.stored.plan=JSON.stringify({...JSON.parse(a.stored.plan),cloudWindowId:a.cloud.window.id})},
  'changed media':a=>writeFile(a.source.path,'tamper'),
  'validation pending':a=>a.ledger('validation','pending',sha256('other')),
  'prior unpriced dispatch':a=>a.ledger('daily','terminal-unpriced',a.taskId),
  'in-flight request':a=>a.ledger('daily','pending',a.taskId),
  'budget spent':a=>a.ledger('daily','completed',sha256('other'),51000000),
  'existing route':a=>a.db.prepare("INSERT INTO actual_route VALUES(?)").run(a.taskId),
  'sealed Gateway':a=>writeFile(join(a.gateway,'admission-blocked.json'),'{}'),
  'prior audio grant':a=>writeFile(join(a.gateway,'task-bindings',sha256(a.taskId)+'.json'),'{}'),
})){
 test('Cross-day fails closed: '+name,async t=>{
   const a=await setup(t); await change(a);await assert.rejects(authorizeDailyRenewal(a));
   assert.equal(a.db.prepare('SELECT count(*) n FROM video_cloud_renewal').get().n,0);
 });
}

function addActor(db, snapshotEvents) {
  const actorScope={
    sessionId:'session-'+randomUUID(),workspaceId:randomUUID(),kind:'ordinary',
    epoch:randomUUID(),approvalId:sha256(randomUUID()),
  };
  db.prepare('INSERT INTO scope_epoch VALUES(?,?)').run(actorScope.sessionId,actorScope.epoch);
  return {
    actorScope,
    agent:{id:actorScope.sessionId,session:{inheritedEventCount:0,snapshotEvents},
      model:{current:()=>({provider:'other',model:'other'})}},
  };
}

async function crossSessionFixture(t) {
  const a=await setup(t);
  const {db,batch,stored,requestId,event}=a;
  const original={...JSON.parse(stored.scope),kind:'ordinary'};
  stored.scope=JSON.stringify(original);
  stored.session=original.sessionId;
  stored.request=batch.requestId;
  db.exec('CREATE TABLE plans(session,request,scope,plan,selection,firstseq)');
  db.prepare('INSERT INTO plans VALUES(?,?,?,?,?,?)')
    .run(stored.session,stored.request,stored.scope,stored.plan,stored.selection,stored.firstseq);
  db.prepare('INSERT INTO ingress_approval VALUES(?,?,?)').run(original.sessionId,batch.requestId,original.approvalId);
  db.prepare('DELETE FROM ingress WHERE session=? AND request=?').run(original.sessionId,requestId);
  db.prepare('DELETE FROM ingress_approval WHERE session=? AND request=?').run(original.sessionId,requestId);
  a.agent.session.snapshotEvents=()=>assert.fail('Original session events may not be opened');
  event.seq=5;
  const newSession=addActor(db,()=>[event]);
  const {actorScope}=newSession;
  db.prepare('INSERT INTO ingress VALUES(?,?,?,?,?,?)').run(actorScope.sessionId,requestId,'accepted',2,
    actorScope.workspaceId,sha256(JSON.stringify(event.data.content)));
  db.prepare('INSERT INTO ingress_approval VALUES(?,?,?)').run(actorScope.sessionId,requestId,actorScope.approvalId);
  return {...a,...newSession,original};
}

test('Same-day authorization covers a new trusted old-task request without opening the original conversation',async t=>{
  const a=await crossSessionFixture(t);
  a.agent.session.snapshotEvents=()=>assert.fail('Media/ASR proof must use the stored original admission');
  a.stored.plan=JSON.stringify({...JSON.parse(a.stored.plan),cloudWindowId:a.cloud.window.id});
  a.db.prepare('UPDATE plans SET plan=?').run(a.stored.plan);
  await verify(a);
  await assert.rejects(verify({...a,actorScope:{...a.actorScope,epoch:'stale'}}));
  a.db.prepare("UPDATE ingress SET state='prepared' WHERE session=? AND request=?").run(a.stored.session,a.stored.request);
  await assert.rejects(verify(a));
});

test('Cross-day command records the authenticated current scope and preserves the original paid binding',async t=>{
  const a=await crossSessionFixture(t);
  await authorizeDailyRenewal(a);
  const {db,task,stored,agent,actorScope,binding,requestId}=a;
  assert.throws(()=>taskRenewal(db,task,stored,agent,actorScope));
  db.prepare("UPDATE ingress SET state='admitted' WHERE session=? AND request=?").run(agent.id,requestId);
  const r=taskRenewal(db,task,stored,agent,actorScope);
  assert.equal(r.session,a.original.sessionId);
  assert.equal(r.epoch,binding.authorizationVersion);
  assert.equal(r.actor.session,actorScope.sessionId);
  assert.equal(r.actor.workspace,actorScope.workspaceId);
  assert.equal(r.origin.seq,stored.firstseq);
  assert.equal(r.origin.request,stored.request);
  verifyRenewedBinding(a.gateway,binding,r.quota,r.digest);
  assert.throws(()=>verifyRenewedBinding(a.gateway,{...binding,authorizationVersion:actorScope.epoch},r.quota,r.digest));
  assert.throws(()=>taskRenewal(db,task,stored,agent));

  const third=addActor(db,()=>assert.fail('A third session can rely on the closed authorization receipt'));
  assert.equal(taskRenewal(db,task,stored,third.agent,third.actorScope).digest,r.digest);
  assert.throws(()=>taskRenewal(db,task,stored,third.agent,{...third.actorScope,kind:'role'}));
  db.prepare("UPDATE scope_epoch SET epoch='stale' WHERE session=?").run(actorScope.sessionId);
  assert.throws(()=>taskRenewal(db,task,stored,third.agent,third.actorScope));
  assert.throws(()=>verifyRenewedBinding(a.gateway,binding,r.quota,r.digest));
  verifyRenewedBinding(a.gateway,binding,r.quota,r.digest,false);
});

for(const [name,alter] of Object.entries({
  'unverified actor':a=>{a.actorScope=undefined},
  'expired original scope':a=>a.db.prepare("UPDATE scope_epoch SET epoch='stale' WHERE session=?").run(a.original.sessionId),
  'original admission missing':a=>a.db.prepare('DELETE FROM ingress WHERE session=?').run(a.original.sessionId),
  'changed original approval':a=>a.db.prepare("UPDATE ingress_approval SET approval='changed' WHERE session=?").run(a.original.sessionId),
  'changed actor approval':a=>a.db.prepare("UPDATE ingress_approval SET approval='changed' WHERE session=?").run(a.agent.id),
  'changed plan':a=>a.db.prepare("UPDATE plans SET plan='{}'").run(),
  'different actor workspace than receipt':a=>{a.actorScope.workspaceId=randomUUID()},
})){
  test('Cross-session renewal rejects '+name,async t=>{
    const a=await crossSessionFixture(t);
    await alter(a);
    await assert.rejects(authorizeDailyRenewal(a));
    assert.equal(a.db.prepare('SELECT count(*) n FROM video_cloud_renewal').get().n,0);
  });
}

for(const [msg,ok] of [['',true],['继续处理 ',true],['查询状态 ',false],['本地 ASR 分析 ',false],['禁止新增费用，请分析 ',false]]){
 test('fresh dated video link '+msg,async t=>{
 const a=await setup(t);
 a.event.data.content[0].text=msg+a.task.url;
 a.db.prepare("UPDATE ingress SET digest=? WHERE request=?").run(sha256(JSON.stringify(a.event.data.content)),a.requestId);
 if(!ok)return assert.rejects(authorizeDailyRenewal(a));
 await authorizeDailyRenewal(a);
 a.db.exec("UPDATE ingress SET state='admitted'");
 const r=taskRenewal(a.db,a.task,a.stored,a.agent);
 assert.equal(r.bindingQuota,a.cloud.window.id);
 });
}