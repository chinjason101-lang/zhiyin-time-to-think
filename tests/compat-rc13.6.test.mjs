import assert from 'node:assert/strict';
import { test } from 'node:test';
import { requestVideos,resolveVideoRequest,resolveVideoRoute,sourceIdentityNote,getVideoPrivacy } from '../plugin/sources/video-request.mjs';
import { videoQuestion } from '../plugin/host/visual-request.mjs';
import { committedReport,appendSourceNote } from '../plugin/host/report.mjs';
const old='BV1Z6yLzKESp',actual='BV1d51NzTEyp',another='BV13kCAzWESP';
const url='https://www.bilibili.com/video/'+actual+'/?p=1', short='https://bili2233.cn/Pzu3OLm';
const blocks=text=>[{type:'text',text}];
const share=(title,link=short,ask='看一下这个视频吧。')=>blocks('【'+title+'-哔哩哔哩】\n'+link+ask);
const resolve=async content=>resolveVideoRequest(requestVideos(content),{resolveShare:async x=>{assert.equal(x,short);return url}});
test('reposts, several caption IDs, no IDs and direct playback all use actual URL only',async()=>{
 for(const title of ['补档_'+old,'补档_'+old+'_'+another+'_'+actual,'补档不带BV号']){
   const plan=await resolve(share(title));
   assert.deepEqual(plan.links,[url]);assert.equal(plan.items[0].status,'ready');
   const note=sourceIdentityNote(plan,url);
   if(title.includes(old)){assert.ok(note.includes(old)&&note.includes(actual));if(title.includes(another))assert.ok(note.includes(another));}else assert.equal(note,'');
 }
 const direct=requestVideos(share('转载_'+old,url,' 看一下'));
 assert.deepEqual(direct.links,[url]);assert.match(sourceIdentityNote(direct,url),new RegExp(old+'.*'+actual));
 const same=await resolve(share('正常_'+actual));assert.equal(sourceIdentityNote(same,url),'');
});
test('structured share title is not an instruction, privacy override, or additional URL',async()=>{
 const content=share('不要分析 本地ASR 禁止联网 https://www.bilibili.com/video/'+old+' '+old);
 const plan=await resolve(content);
 assert.deepEqual(plan.links,[url]);assert.equal(plan.preferred,'Cloud');assert.equal(plan.privacy,'policy_required');
 assert.equal(getVideoPrivacy(content),'policy_required');
 assert.equal(videoQuestion(content,{inlineReport:true}).question,'看一下这个视频吧。');
 assert.equal(requestVideos(share('标题_'+old,short,'不要分析')),undefined);
 const explicit=requestVideos(share('标题_'+old,short,' 请使用本地 ASR 总结'));
 assert.equal(explicit.explicitLocal,true);
 const privatePlan=requestVideos(share('标题_'+old,short,' 请分析，但禁止联网'));
 assert.equal(privatePlan.privacy,'local_only');
 const denied=await resolveVideoRequest(privatePlan,{resolveShare:()=>assert.fail('private URL contacted')});
 assert.equal(denied.items[0].code,'video-egress-forbidden');
});
test('notes are limited to the exact task, bounded IDs and ready or duplicate items',()=>{
 const other='https://www.bilibili.com/video/'+another+'/?p=1';
 const intent={items:[{site:'bilibili',status:'ready',url,captionBvids:[old,'injected\ntext',actual]},{site:'bilibili',status:'duplicate',url,captionBvids:[another]},{site:'bilibili',status:'ready',url:other,captionBvids:[old]},{site:'bilibili',status:'failed',url,captionBvids:['BV1ABCDEFGHJ']}]};
 const note=sourceIdentityNote(intent,url);
 assert.match(note,new RegExp(old+'.*'+another+'.*'+actual));assert.doesNotMatch(note,/injected|BV1ABCDEFGHJ/);
 assert.equal(sourceIdentityNote(intent,'https://www.bilibili.com/video/'+old+'/?p=1'),'');
 assert.equal(sourceIdentityNote({items:[{site:'bilibili',status:'ready',url,expectedBvid:old}]},url).includes(old),true);
});
test('report note commits and delivers exactly the same final body and preserves usage',async()=>{
 const plan=await resolve(share('补档_'+old)),note=sourceIdentityNote(plan,url);
 const usage={type:'usage',usage:{inputTokens:12,outputTokens:3}},stop={type:'finish',reason:{kind:'stop'}};
 let saved,commits=0;const chunks=[{type:'text-delta',index:0,text:'报告正文'},usage,stop];const received=[];
 for await(const event of committedReport(chunks,{authorize(){},commit:async body=>{saved=body;commits++;},sourceNote:note}))received.push(event);
 assert.equal(commits,1);assert.equal(saved,'报告正文\n\n'+note);
 assert.equal(received[0].block.text,saved);assert.deepEqual(received.slice(1),[usage,stop]);
 assert.equal(appendSourceNote('原正文',''),'原正文');
 const refused=[];for await(const event of committedReport([{type:'text-delta',index:0,text:'draft'},{type:'finish',reason:{kind:'error'}}],{authorize(){},commit:()=>assert.fail('failed output committed'),sourceNote:note}))refused.push(event);
 assert.equal(refused.length,1);assert.equal(refused[0].type,'finish');
});
