import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as tick } from 'node:timers/promises';
import { readVideoLink, requestVideos, resolveVideoRequest, resolveVideoRoute, sourceIdentityNote } from '../plugin/sources/video-request.mjs';
import { attachIngress } from '../plugin/host/ingress.mjs';
import { createFailureNotices, admissionFailureText, isVideoFailureNotice } from '../plugin/host/failure-notice.mjs';
import { sha256 } from '../plugin/host/util.mjs';
const target='BV1Z6yLzKESp', wrong='BV1d51NzTEyp', short='https://bili2233.cn/Pzu3OLm';
const caption='【睡前消息1134_零元面馆_珠海华发_'+target+'-哔哩哔哩】';
const blocks=text=>[{type:'text',text}];
const content=blocks(caption+'\n'+short+'看一下这个视频吧。');
const canonical=id=>'https://www.bilibili.com/video/'+id+'/?p=1';
test('localized playback normalizes exact objects, never arbitrary paths or conflicting identities',()=>{
 for(const locale of ['zh-Hans','zh-Hant'])assert.equal(readVideoLink('https://www.bilibili.com/'+locale+'/video/'+target+'?p=2').url,'https://www.bilibili.com/video/'+target+'/?p=2');
 for(const u of ['https://www.bilibili.com/other/video/'+target,'https://www.bilibili.com.evil.test/zh-Hans/video/'+target,'https://www.bilibili.com/zh-Hans/video/'+target+'?bvid='+wrong])assert.throws(()=>readVideoLink(u));
});
test('actual link identity is authoritative; share caption is advisory',async()=>{
 const p=requestVideos(content);assert.deepEqual(p.items[0].captionBvids,[target]);
 const same=await resolveVideoRequest(p,{resolveShare:async()=> 'https://www.bilibili.com/zh-Hans/video/'+target+'?p=1'});
 assert.deepEqual(same.links,[canonical(target)]);assert.equal(sourceIdentityNote(same,canonical(target)),'');
 let calls=0;const redirected=await resolveVideoRequest(p,{resolveShare:async url=>{calls++;assert.equal(url,short);return 'https://www.bilibili.com/zh-Hans/video/'+wrong+'?p=1'}});
 assert.equal(calls,1);assert.equal(redirected.items[0].status,'ready');assert.deepEqual(redirected.links,[canonical(wrong)]);
 assert.equal(resolveVideoRoute(redirected,{cloudEnabled:true,cloudPermitted:true,localReady:true}).route,'Cloud');
 assert.match(sourceIdentityNote(redirected,canonical(wrong)),new RegExp(target+'.*'+wrong));
 const bare=await resolveVideoRequest(requestVideos(blocks(short)),{resolveShare:async()=>canonical(wrong)});assert.deepEqual(bare.links,[canonical(wrong)]);assert.equal(sourceIdentityNote(bare,canonical(wrong)),'');
 const both=requestVideos(blocks(caption+'\n'+short+'，再看看 https://b23.tv/abcdefgh'));
 assert.deepEqual(both.items[0].captionBvids,[target]);assert.equal(both.items[1].captionBvids,undefined);
 const forbidden=await resolveVideoRequest(p,{resolveShare:async()=> 'https://www.youtube.com/watch?v=AbCdEf12345'});
 assert.equal(forbidden.items[0].code,'share-redirect-out-of-scope');assert.deepEqual(forbidden.links,[]);
 assert.equal(resolveVideoRoute(forbidden,{cloudEnabled:true,cloudPermitted:true,localReady:true}).route,'Blocked');
 assert.match(admissionFailureText(forbidden),/跳转/);
});
function fixture(db,resolveShare){
 const sid='aa_0123456789abcdef_sess_'+randomUUID().replaceAll('-',''),wid=randomUUID();
 const events=[],accepted=[],failures=[],listeners=new Set();
 const s={id:sid,scope:{kind:'ordinary',workspaceId:wid,sessionId:sid,approvalId:'fixture-approval',canonicalPath:'D:/fixture'},get seq(){return events.length},inheritedEventCount:0,snapshotEvents(from){return events.filter(e=>e.seq>=from)}};
 const controller={ctx:{invocation:{peer:{principal:{kind:'owner'}}}},calls:0,async prompt(req){
  this.calls++;const m={id:randomUUID(),source:{kind:'user',rpcId:req.requestId},content:req.content};
  events.push({seq:events.length,type:'agent/inbox/spliced',data:{inserted:[m]}});
  const e={seq:events.length,type:'user/message',data:m};events.push(e);for(const cb of listeners)cb(s,e);return {accepted:true};
 }};
 const authority={membership(id){return id===sid?{space:{id:wid},approvalId:s.scope.approvalId,nativeOrdinary:true}:undefined;},identify(session){return session===s?{...s.scope}:undefined;}};
 const ctx={get:()=>controller,sessions:{get:id=>id===sid?s:undefined,flush:async()=>true},on(_,cb){listeners.add(cb);return ()=>listeners.delete(cb)}};
 let prepared=0;
 const ingress=attachIngress(ctx,{db,authority,parse:requestVideos,prepare:async(plan)=>{
   prepared++;const result=await resolveVideoRequest(plan,{resolveShare});
   if(!result.links.length)throw Error(admissionFailureText({...result,links:[]}));
   return result;
 },accept:async item=>accepted.push(item),onActivity(){},onError:e=>failures.push(e)});
 const request={sessionId:sid,requestId:'aa.'+sha256(sid).slice(0,16)+'.'+Buffer.from('fixture-request').toString('base64url'),mode:'queue',content};
 return {s,controller,request,accepted,failures,events,ingress,get prepared(){return prepared;}};
}
test('cross-site redirect rejects before native prompt, model or queue with durable rejection',async()=>{
 const db=new DatabaseSync(':memory:'),f=fixture(db,async()=> 'https://www.youtube.com/watch?v=AbCdEf12345');
 try{
  await assert.rejects(f.controller.prompt(f.request),/跳转/);
  assert.equal(f.controller.calls,0);assert.equal(f.events.length,0);assert.equal(f.accepted.length,0);
  assert.equal(db.prepare('select state from ingress').get().state,'rejected');
  assert.equal(db.prepare('select count(*) n from ingress_preflight').get().n,0);
 }finally{await f.ingress.close();db.close()}
});
test('valid share resolves once and preflight binds to exact original ticket',async()=>{
 const db=new DatabaseSync(':memory:'),f=fixture(db,async()=>canonical(target));
 try{
  await Promise.all([f.controller.prompt(f.request),f.controller.prompt(f.request)]);await tick();await tick();
  assert.equal(f.prepared,1);assert.equal(f.controller.calls,1);assert.equal(f.accepted.length,1);assert.deepEqual(f.failures,[]);
  assert.deepEqual(f.accepted[0].preflight.links,[canonical(target)]);
  assert.equal(db.prepare('select state from ingress').get().state,'admitted');
 }finally{await f.ingress.close();db.close()}
});
test('preflight rejects changed workspace approval',async()=>{
 const db=new DatabaseSync(':memory:');let f;f=fixture(db,async()=>{f.s.scope.approvalId='changed';return canonical(target)});
 try{await assert.rejects(f.controller.prompt(f.request));assert.equal(f.controller.calls,0);assert.equal(f.accepted.length,0);}
 finally{await f.ingress.close();db.close()}
});
test('post-admission notice deduplicates exact request without fabricating a task',async()=>{
 const db=new DatabaseSync(':memory:'),events=[];
 const session={id:'owner',get seq(){return events.length},inheritedEventCount:0,append(type,data){events.push({type,data,seq:events.length})},snapshotEvents:n=>events.slice(n)};
 const agent={id:'owner',session},ctx={agents:new Map([['owner',agent]]),sessions:{flush:async()=>true}};
 const plan={links:[],items:[{status:'failed',code:'share-video-id-mismatch'}],route:{route:'Blocked'}};
 try{let notify=createFailureNotices(ctx,db);await notify.admission({agent,requestId:'original',plan,live:()=>true});notify=createFailureNotices(ctx,db);await notify.admission({agent,requestId:'original',plan,live:()=>true});assert.equal(events.length,1);assert.ok(isVideoFailureNotice(events[0].data));assert.match(events[0].data.content[0].text,/没有开始媒体下载.*不一致/);assert.equal(db.prepare("select receipt from video_failure_notice where phase='admission'").get().receipt,0);}
 finally{db.close()}
});
