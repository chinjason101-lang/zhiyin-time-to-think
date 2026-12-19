// Copyright (c) 2026 chinjason101-lang
// SPDX-License-Identifier: SUL-1.0

import {tmpdir} from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';
import {mkdirSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {hostOwner} from '../plugin/host/remote-ingress.mjs';
import {attachIngress} from '../plugin/host/ingress.mjs';
import {chooseHistory,installLibrary,parseVideoMessage,videoReference} from '../plugin/host/owner-library.mjs';
import {sha256} from '../plugin/host/util.mjs';
const raw='https://www.bilibili.com/list/watchlater?oid=123456789&bvid=BV1AbCdeFg23&';
const canon='https://www.bilibili.com/video/BV1AbCdeFg23/?p=1';
const input=text=>[{type:'text',text}];
const parse=text=>parseVideoMessage(input(text));
for(const addr of [raw,raw.slice(0,-1),canon]){
 test('Plain link is an admission, not a lookup: '+addr.slice(-12),()=>{
  assert.deepEqual(parse(addr).links,[canon]);
  assert.equal(videoReference(addr),canon);
 });
}
for(const query of ['请只查询这个视频的分析状态','帮我查一下这个视频的转写状态','查一下这个视频是否已经分析过','不用重新转写，只查询状态','不要收费，只查询转写进度','禁止新增费用，请分析','只查进度']){
 test('Never spend on '+query,()=>{
  for(const body of [raw+' '+query,query+'\n'+canon]) {
   const decision=parse(body);assert.ok(!decision||decision.type==='video-lookup'||decision.forbidEgress);
  }
 });
}
test('Deictic references are explicit and do not authorize from quoted replies',()=>{
 assert.equal(parse('先这个新视频').recent,true);
 assert.equal(parse('这个链接为什么不能直接分析？').type,'video-lookup');
 assert.equal(parse('分析 BV1AbCdeFg23').links[0],canon);
 assert.equal(parse('请看 “分析 BV1AbCdeFg23”'),undefined);
 assert.equal(parse('不要处理这个视频'),undefined);
 assert.equal(parse('上一个'),undefined);
 assert.equal(parse('不要使用云端，请分析 '+raw).preferred,'Local');
});
test('Only the singleton Host owner is interchangeable between authenticated native routes',()=>{
 assert.equal(hostOwner({kind:'owner'}),true);
 for(const p of [null,{}, {kind:'share-viewer'}, {kind:'owner',id:randomUUID()},{kind:'owner',subjectId:'second-user'},{kind:'model'}])
  assert.ok(!hostOwner(p));
});
function setup(t){
 const db=new DatabaseSync(':memory:');
 const dataRoot=mkdtempSync(join(tmpdir(),'history-'));
 t.after(()=>{db.close();rmSync(dataRoot,{recursive:true,force:true})});
 const hash=x=>sha256(JSON.stringify(x)),workspaceId=randomUUID();
 const make=()=>({kind:'ordinary',sessionId:'session-'+randomUUID(),workspaceId,approvalId:sha256(workspaceId),epoch:randomUUID()});
 const origin=make(),actor=make();
 const sessions=new Map([origin,actor].map(scope=>[scope.sessionId,{id:scope.sessionId,scope}]));
 const ctx={sessions,agents:new Map()},agent={id:actor.sessionId,session:sessions.get(actor.sessionId)};
 ctx.agents.set(agent.id,agent);
 const authority={identify:s=>s?.scope,membership:id=>{const s=sessions.get(id)?.scope;return s&&{approvalId:s.approvalId,space:{id:s.workspaceId}}}};
 const requestId=randomUUID(),messageId=randomUUID(),id=hash(['video-batch/r1',origin.sessionId,messageId]);
 const task={id:hash(['video-task/1',id,0]),url:canon,linkIndex:0,phases:{media:{status:'pending'},l0:{status:'pending'}}};
 const path=join(dataRoot,task.id,'source.json');
 mkdirSync(join(dataRoot,task.id));
 const body=JSON.stringify({accountState:'anonymous',usedLogin:false,identity:{platform:'bilibili',objectId:'BV1AbCdeFg23',part:'1'}});
 writeFileSync(path,body);task.phases.media={status:'ready',artifact:{path,sha256:sha256(body)}};
 const batch={id,owner:{kind:'ordinary',workspaceId,sessionId:origin.sessionId,requestId,messageId},requestId,admission:{seq:2},tasks:[task]};
 const stored={firstseq:2,scope:JSON.stringify(origin),plan:JSON.stringify({privacy:'policy_required',links:[canon]})};
 writeFileSync(join(dataRoot,'released-scopes.json'),JSON.stringify({workspaces:{[workspaceId]:['bilibili']}}));
 const bindingMatches=(a,b)=>a?.sessionId===b.sessionId&&a.approvalId===b.approvalId&&a.epoch===b.epoch;
 const library=installLibrary({db,ctx,authority,rows:()=>[batch],planOf:()=>stored,dataRoot,bindingMatches,stopped:()=>false,config:{},outputDir:id=>join(dataRoot,id)});
 db.exec('CREATE TABLE ingress(session,request,workspace,firstSeq,digest,state);CREATE TABLE ingress_approval(session,request,approval);CREATE TABLE video_cloud_renewal(task,quota,record)');
 const grant=(s,id)=>{db.prepare('insert into ingress values(?,?,?,?,?,?)').run(s.sessionId,id,s.workspaceId,0,hash(input(raw)),'admitted');db.prepare('insert into ingress_approval values(?,?,?)').run(s.sessionId,id,s.approvalId)};
 grant(origin,requestId);
 const args={scope:actor,agent,requestId:randomUUID(),event:{seq:4,data:{id:randomUUID(),content:input(raw)}}};
 return {db,dataRoot,actor,origin,task,batch,sessions,agent,library,args,grant};
}
test('Authentication, two tickets, release, revocation and role policy all gate cross-session references',t=>{
 const f=setup(t),{library:l,actor,origin,db,task,args}=f;
 const [entry]=l.matches(actor,canon);assert.equal(entry.t.id,task.id);
 assert.throws(()=>l.save(args,entry,'joined'));
 f.grant(actor,args.requestId);
 const op=l.save(args,entry,'joined');
 assert.equal(l.save(args,entry,'joined').id,op.id);
 assert.equal(l.authorized(op,args.agent).t.id,task.id);
 assert.equal(l.matches({...actor,approvalId:'forged'},canon).length,0);
 assert.equal(l.matches({...actor,kind:'role',role:'other'},canon).length,0);
 assert.equal(l.matches({...actor,sessionId:'invented'},canon).length,0);
 assert.equal(l.matches(actor,canon.replace('p=1','p=2')).length,0);
 const original=f.sessions.get(origin.sessionId);f.sessions.delete(origin.sessionId);
 assert.ok(!l.authorized(op,args.agent));f.sessions.set(origin.sessionId,original);
 db.prepare("update ingress set state='rejected' where session=?").run(origin.sessionId);
 assert.equal(l.matches(actor,canon).length,0);
 db.prepare("update ingress set state='admitted' where session=?").run(origin.sessionId);
 writeFileSync(join(f.dataRoot,'released-scopes.json'),JSON.stringify({defaultSites:[]}));
 assert.equal(l.matches(actor,canon).length,0);
});
test('Only one continuation driver is active, released handoff remains distinct from an in-flight lease',t=>{
 const f=setup(t),l=f.library,entry=l.matches(f.actor,canon)[0];
 f.grant(f.actor,f.args.requestId);const first=l.save(f.args,entry,'located');
 f.args.requestId=randomUUID();f.grant(f.actor,f.args.requestId);const second=l.save(f.args,entry,'joined');
 l.drive(first);assert.equal(l.driver(f.task.id).id,first.id);l.release(first,false);
 assert.ok(!l.driver(f.task.id));assert.equal(l.handedOff(f.task.id),false);
 l.drive(second);l.release(second,true);assert.ok(!l.driver(f.task.id));assert.equal(l.handedOff(f.task.id),true);
});
test('Real registration failure is distinct from a missing ticket and idempotently recovers',async t=>{
 const db=new DatabaseSync(':memory:'),session={id:'session-'+randomUUID(),seq:0,inheritedEventCount:0},requestId=randomUUID(),workspaceId=randomUUID();
 const scope={workspaceId,sessionId:session.id,kind:'ordinary',approvalId:sha256('approval')};
 let events=[],failure=true,accepted=0;
 session.snapshotEvents=()=>events;
 const controller={ctx:{invocation:{peer:{principal:{kind:'owner'}}}},async prompt(req){
  const msg={id:randomUUID(),source:{kind:'user',rpcId:requestId},content:req.content};
  events=[{seq:1,type:'agent/inbox/spliced',data:{inserted:[msg]}},{seq:2,type:'user/message',data:msg}];
  return {accepted:true};
 }};
 const ctx={get:()=>controller,on:()=>()=>{},sessions:{get:()=>session,flush:async()=>true}};
 const authority={identify:()=>scope,membership:()=>({space:{id:workspaceId},approvalId:scope.approvalId})};
 const api=attachIngress(ctx,{db,authority,parse:parseVideoMessage,accept:async()=>{if(failure)throw Error('fixture');accepted++},onError:()=>{},onActivity:()=>{}});
 t.after(async()=>{await api.close();db.close()});
 const state=()=>db.prepare('select stage from video_intake_trace where request=?').get(requestId)?.stage;
 assert.equal(state(),undefined);
 await controller.prompt({sessionId:session.id,requestId,content:input(raw)});
 await new Promise(r=>setImmediate(r));assert.equal(state(),'registration-failed');
 failure=false;api.recover(session);api.recover(session);await new Promise(r=>setImmediate(r));
 assert.equal(state(),'admitted');assert.equal(accepted,1);
});
test('a matching interval is selected before reuse and a partial task cannot satisfy an explicit full request',()=>{
 const entry=(from,to)=>({plan:{requested:from==null?undefined:[{from,to}]},t:{phases:{media:{status:'ready'},l0:{status:'ready'}}}});
 const part=entry(0,100),next=entry(100,200),full=entry();
 assert.equal(chooseHistory([part],{fullVideo:true}),undefined);
 assert.equal(chooseHistory([part],{requested:[{from:90,to:200}]}),undefined);
 assert.equal(chooseHistory([part,next],{requested:[{from:110,to:190}]}),next);
 assert.equal(chooseHistory([part,full],{}),full);
 assert.equal(chooseHistory([part],{}),part);
});

test('short and canonical commands agree on route, privacy, redo and lookup',()=>{
 for(const operation of ['分析','本地 ASR 分析','Local 分析','本地转写','不走云端，分析','重新处理','本地 ASR 重新处理','Cloud ASR 重新转写']){
   const long=parse(operation+' '+canon),short=parse(operation+' BV1AbCdeFg23');
   assert.deepEqual(short,long,operation);
   assert.ok(long.links?.length);
   if(/本地|Local|不走/.test(operation))assert.equal(short.explicitLocal,true);
   if(operation.includes('重新'))assert.equal(short.forceRetranscribe,true);
   const byId=parse(operation+' '+'a'.repeat(64));
   assert.equal(byId.shortCommand,true);
   assert.equal(byId.target,'a'.repeat(64));
 }
 for(const target of [canon,'BV1AbCdeFg23','a'.repeat(64)]){
   for(const words of ['不要重新转写','只查进度','请勿收费','不要分析','是否可以处理']){
     const got=parse(words+' '+target);
     assert.ok(!got||got.type==='video-lookup',words);
   }
 }
});

test('private, logged-in and revoked media are never made available to new conversations',t=>{
 const f=setup(t),{actor,task,library}=f;
 const path=join(f.dataRoot,task.id,'source.json');
 task.phases.media={status:'running'};
 assert.equal(library.matches(actor,canon).length,0);
 assert.equal(library.routeMatches(actor,canon).length,1);
 const source={accountState:'anonymous',usedLogin:false,identity:{platform:'bilibili',objectId:'BV1AbCdeFg23',part:'1'}};
 for(const change of [{},{grantId:randomUUID()},{usedLogin:true},{accessRestricted:true},{accountState:'logged-in'}]){
   const body=JSON.stringify({...source,...change});
   writeFileSync(path,body);
   task.phases.media={status:'ready',artifact:{path,sha256:sha256(body)}};
   assert.equal(library.matches(actor,task.id).length,Object.keys(change).length?0:1);
 }
});
