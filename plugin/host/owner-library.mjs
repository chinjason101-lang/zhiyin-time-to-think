// Copyright (c) 2026 chinjason101-lang
// SPDX-License-Identifier: SUL-1.0

import {localEvidenceStatus} from './overlap-recovery.mjs';
import assert from 'node:assert/strict';
import {readFileSync,lstatSync,realpathSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {sha256,selection,artifact} from './util.mjs';
import {readVideoInput,requestVideos,getVideoPrivacy,stripOwnerVideoLinks} from '../sources/video-request.mjs';
import {isNativeVideoRequestId} from '../native-request-id.mjs';
import {videoPieceOwner} from '../audio/task-owner.mjs';
import {buildManifest,bindManifest} from '../audio/l0.mjs';
import { releasedSites } from './release-scope.mjs';
import {transcriptionProgress,taskProgress} from './media-status.mjs';
import {dailyBeijingWindow,dailyReserveNanoCny} from './daily-policy.mjs';

const hex=/^[a-f0-9]{64}$/u;
const bv=/^BV[a-zA-Z0-9]{10}$/u;
const sites=new Set(['bilibili','youtube']);
const textOf=content=>Array.isArray(content)&&content.length===1&&content[0]?.type==='text'&&
  typeof content[0].text==='string'?content[0].text.trim():'';
export function videoReference(value){
  const raw=typeof value==='string'?value.trim():'';
  if(hex.test(raw))return raw;
  try{
    const link=readVideoInput(bv.test(raw)?'https://www.bilibili.com/video/'+raw+'/':raw);
    if(sites.has(link.site)&&!link.share)return link.url;
  }catch{}
}
const uncertain=/(?:是否|能否|可否|可以吗|要不要|可不可以|能不能|有没有|为什么|为何|怎么|如何).{0,12}(?:分析|处理|重试|转写)|(?:分析|处理|重试|转写)(?:过|了|完|好)?(?:了)?[吗没么]|(?:不要|不用|别|勿|禁止)重试/u;
const checkOnly=/(?:看(?:看|下|一下)(?:当前)?(?:进度|状态)|查询|查一下|查查|找一下|找找|登记了吗|处理过吗|只看链接|只要链接|video_status|(?:查看|检查|定位|是否已经|有没有|有无).{0,16}(?:分析过|转写过|处理过|登记|历史|任务|进度|状态|转写结果)|(?:分析|转录|总结|转写|处理|任务|视频)(?:的)?(?:进度|状态)|^(?:进度|状态)[?？。!！\s]*$)/iu;
const freeOnly=/(?:只查|仅查|不要|不允许|禁止|不得|不能|不准|不想|不用|请勿|不)(?:再|产生|新增|额外|使用|调用|任何|发生|\s)*(?:付费|计费|扣费|收费|消费|费用|花钱)/u;
// Expand a single unquoted short command before applying the ordinary URL
// policy. A historical task ID is resolved only after checking its owner.
function shortRequest(text) {
  if (!text || text.length>900 || /[\n\r\x60「『“>]/u.test(text) || text.includes('://')) return;
  const tokens=text.match(/(?<![A-Za-z0-9])(?:BV[A-Za-z0-9]{10}|[0-9a-f]{64})(?![A-Za-z0-9])/gu)??[];
  if(tokens.length!==1)return;
  const target=tokens[0],words=text.replace(target,' ').trim();
  if(checkOnly.test(words)||uncertain.test(words)||freeOnly.test(words)||noRedo.test(words))
    return {type:'video-lookup',target:videoReference(target),explicitLookup:true};
  if(!/^(?:请|帮我|麻烦|优先|处理|分析|继续|这条|这个|一下|视频|任务|链接|转写|重试|重新|重做|重转写|转录|总结|解读|看看|看一下|只用|只在|用|使用|本地|云端|云服务|Local|Cloud|ASR|禁止|不得|不用|不要|不走|不允许|调用|在|走|到|分钟|秒|[0-9.:\s,，。！!-])+$/iu.test(words) ||
     !/分析|处理|重试|转写|转录|总结|解读|重做|看看|看一下/u.test(words))return;
  if(/(?:不要|别|勿|禁止|不用|不必)\s*(?:再|继续)?\s*(?:分析|处理|重试|转写|总结|解读)/u.test(words))return;
  if(hex.test(target))return {type:'video-reference',target,shortCommand:true};
  const url=videoReference(target);
  if(url)return parseVideoMessage([{type:'text',text:text.replace(target,' '+url+' ')}]);
}
const noRedo=/(?:不要|不必|不用|无需|禁止|别|请勿)\s*(?:再)?\s*(?:重新处理|重做|重新转写|重转写)/u;
export function parseVideoMessage(content){
  const text=textOf(content);
  const short=shortRequest(text);
  if(short)return short;
  const intent=requestVideos(content);
  if(intent?.privacy==='local_only')return {...intent,forbidEgress:true};
  const reference=ownerReference(content);
  if(!intent)return reference;
  if(intent.policyError)return intent;
  const words=stripOwnerVideoLinks(content.filter(x=>x.type==='text').map(x=>x.text).join('\n')).trim();
  if(reference?.explicitLookup||uncertain.test(words)||checkOnly.test(words)||freeOnly.test(words)||noRedo.test(words))
    return {type:'video-lookup',explicitLookup:true,target:intent.links.length===1?intent.links[0]:undefined};
  if(/全片|完整视频|整个视频|全部内容|全程内容|完整转写|全视频/u.test(words))return {...intent,fullVideo:true};
  return intent;
}
const follow=/^(?:请|麻烦|帮我|那就|还是|我想|我要|我希望|你|，|,|\s)*(?:优先|先|继续|重新|直接|现在)?(?:帮我|给我|把|对|就)?(?:分析|处理|总结|解读|转写|看一下)?(?:一下)?(?:我|上面|刚才|上一条|上一个|刚发|发的|的|这条|这个|那个|新|刚刚|最近|前面|\s)*(?:视频|链接)(?:进行|做|的|优先|先|一下|吧|。|！|!|\s|分析|处理|总结|解读|转写)*$/u;
export function ownerReference(content){
  const text=textOf(content);
  if(!text || text.length>900 || /[\n\r\x60「『“>]/u.test(text) || getVideoPrivacy(content)==='local_only')return;
  const targets=text.match(/https?:\/\/[^\s，。！？]+|(?<![a-z0-9])BV[a-zA-Z0-9]{10}(?![a-z0-9])|\b[a-f0-9]{64}\b/giu)??[];
  const target=targets.length===1?videoReference(targets[0]):undefined;
  const words=text.replace(/https?:\/\/[^\s，。！？]+/giu,' ').trim();
  if(targets.length>1)return;
  if(target&&(uncertain.test(words)||checkOnly.test(words)||freeOnly.test(words)||/(?:进度|状态|过了吗|了吗|吗|么)[？?。！!\s]*$/u.test(words)))
    return {type:'video-lookup',target,explicitLookup:true};
  if(/(?:别|不要|取消|无需|暂不|不必|禁止|不想|不用|不用再|勿)(?:再|去|帮我)?(?:看|分析|下载|总结|处理|转写)/u.test(text))return;
  if(checkOnly.test(words)&& (target||/视频|转写|知音|video_status/iu.test(words)))
    return {type:'video-lookup',target,explicitLookup:true};
  if(target && /^(?:请|帮我|优先|继续|先|再|重新|直接|补登记|登记|重试(?:一下)?|处理|分析|总结|解读|转写|这条|这个|视频|任务|\s|[，。!！])*$/u.test(text.replace(targets[0],'')) &&
    /重试|处理|分析|总结|解读|转写|登记/u.test(text.replace(targets[0],'')))return {type:'video-reference',target};
  if(target&&!text.includes('://')&&/^(?:请|帮我|优先|继续|先|直接|\s)*(?:分析|总结|解读|转写)\s*(?:视频|任务)?\s*(?:BV[A-Za-z0-9]{10}|[a-f0-9]{64})/u.test(text)
    && !/不要|不必|不用|不允许|仅本地|禁止|云端|本地|付费|收费|授权|重转|重新转写|为什么|如何|能否|[?？]/u.test(text))
    return {type:'video-reference',target};
  if(!targets.length&&/^(?:请|帮我)?补登记(?:上一个|这个|刚才的)(?:视频|链接)[。！!]?$/u.test(text))
    return {type:'video-reference',recent:true};
  if(!targets.length && (follow.test(text)||/^先这个新视频[。！!]?$/u.test(text)) &&
    /优先|先|继续|分析|总结|处理|解读|转写/u.test(text))return {type:'video-reference',recent:true};
  if(!targets.length && /(?:这个|上个|刚才|刚发).{0,12}(?:视频|链接)/u.test(text) &&
      /为什么|怎么|为何|是否|进度|状态/u.test(text))return {type:'video-lookup',recent:true};
  if(target&&(!hex.test(target)||/视频|任务/u.test(text)))return {type:'video-lookup',target};
}

// Match a requested interval before joining a previous analysis. An
// unqualified resend can reuse a selection, with its extent shown in the report.
export function chooseHistory(entries,intent) {
  const wanted=intent.requested;
  const covers=entry=>!entry.plan.requested?.length ||
    (wanted?.length && wanted.every(r=>entry.plan.requested.some(old=>old.from<=r.from && old.to>=r.to)));
  const active=entry=>['pending','running'].includes(entry.t.phases.l0.status) &&
    entry.t.phases.media.status!=='failed';
  const named=intent.referencedTask && entries.find(entry=>entry.t.id===intent.referencedTask);
  if(intent.referencedTask&&!named)throw Error('Referenced task permission changed');
  if(intent.forceRetranscribe)return entries.find(active)??named??entries[0];
  if(named)return named;
  return entries.find(covers)??(!wanted?.length&&!intent.fullVideo?entries[0]:undefined);
}

export function installLibrary({db,ctx,authority,rows,planOf,dataRoot,bindingMatches,stopped,config,outputDir}){
  db.exec("CREATE TABLE IF NOT EXISTS video_operations(id TEXT PRIMARY KEY,session TEXT NOT NULL,request TEXT NOT NULL,task TEXT,url TEXT,scope TEXT NOT NULL,seq INTEGER NOT NULL,selection TEXT NOT NULL,intent TEXT NOT NULL,state TEXT NOT NULL,driver INTEGER DEFAULT 0,detail TEXT,report TEXT,UNIQUE(session,request,task)); CREATE INDEX IF NOT EXISTS video_op_task ON video_operations(task,driver); CREATE UNIQUE INDEX IF NOT EXISTS video_op_driver ON video_operations(task) WHERE driver=1");
  db.exec('CREATE TABLE IF NOT EXISTS video_local_recovery(task TEXT PRIMARY KEY, operation TEXT NOT NULL, proof TEXT NOT NULL)');
  // attachIngress owns both tables and is mounted later during a cold install.
  let lookup;
  const ticket={get:(session,request)=>(lookup??=db.prepare('SELECT i.*,a.approval FROM ingress i JOIN ingress_approval a USING(session,request) WHERE i.session=? AND i.request=?')).get(session,request)};
  const get=db.prepare('SELECT rowid AS pos,* FROM video_operations WHERE id=?');
  const bySession=db.prepare('SELECT rowid AS pos,* FROM video_operations WHERE session=? ORDER BY rowid DESC LIMIT 40');
  const keyed=db.prepare('SELECT rowid AS pos,* FROM video_operations WHERE session=? AND (id=? OR task=? OR url=?) ORDER BY rowid DESC');
  const historyFor=(session,key)=>key?keyed.all(session,key,key,key):bySession.all(session);
  const currentDay=()=>dailyBeijingWindow(dailyReserveNanoCny)?.id;
  function proof(scope,request,seq,admitted=true){
    const r=ticket.get(scope.sessionId,request);
    return !!r && isNativeVideoRequestId(request) && (r.state==='admitted'||!admitted&&['accepted','prepared'].includes(r.state)) &&
      hex.test(r.digest) && r.firstSeq<=seq && r.workspace===scope.workspaceId && r.approval===scope.approvalId;
  }
  // "owner" is the singleton principal of this Host. The existing controller
  // and pinned bridges are the only writers of paired ingress/approval tickets.
  // A session id, a workspace path or a chat message alone is never authority.
  function released(scope,site){
    if(!sites.has(site))return false;
    let policy;
    try{policy=JSON.parse(readFileSync(join(dataRoot,'released-scopes.json'),'utf8'));}
    catch(error){if(error.code!=='ENOENT')return false;}
    return releasedSites(policy,scope,config).has(site);
  }
  function origin(b,t,actor,routing=false){
    const session=actor&&ctx.sessions.get(actor.sessionId);
    const live=session&&authority.identify(session);
    if(!live||live.sessionId!==actor.sessionId||live.approvalId!==actor.approvalId||
      live.workspaceId!==actor.workspaceId||live.kind!==actor.kind||live.role!==actor.role||
      stopped(t)||!hex.test(t.id)||b.tasks[t.linkIndex]?.id!==t.id)return;
    if(actor.kind==='ordinary'){
      if(b.owner.kind!=='ordinary'||b.owner.requestId!==b.requestId)return;
    }else if(actor.kind!=='role'||!actor.role||b.owner.role!==actor.role||b.owner.kind!==undefined||
      b.owner.workspaceId!==actor.workspaceId)return;
    const stored=planOf(b);
    if(!stored)return;
    const scope=JSON.parse(stored.scope),plan=JSON.parse(stored.plan);
    const member=(authority.priorMembership??authority.membership)(b.owner.sessionId);
    if(!member||scope.kind!==actor.kind||scope.role!==actor.role||scope.sessionId!==b.owner.sessionId||member.space.id!==b.owner.workspaceId||
      scope.workspaceId!==b.owner.workspaceId||member.approvalId!==scope.approvalId||
      b.admission?.seq!==stored.firstseq||!proof(scope,b.requestId,stored.firstseq)||
      !bindingMatches(scope,scope)||plan.links?.[t.linkIndex]!==t.url||plan.privacy==='local_only'||
      plan.forbidEgress||plan.policyError||t.id!==sha256(JSON.stringify(['video-task/1',b.id,t.linkIndex]))||
      b.id!==sha256(JSON.stringify(['video-batch/r1',b.owner.sessionId,b.owner.messageId])))return;
    const old=ctx.sessions.get(scope.sessionId);
    if(old&&!bindingMatches((authority.priorIdentity??authority.identify)(old),scope))return;
    const link=readVideoInput(t.url);
    if(!released(actor,link.site)||!released(scope,link.site))return;
    // Before media verification only the internal scheduler may coalesce an
    // identical URL. Never expose a pending or failed foreign task via lookup.
    if(t.phases.media.status!=='ready'&&scope.sessionId!==actor.sessionId&&!routing)return;
    if(t.phases.media.status==='ready'){
      const ref=t.phases.media.artifact;
      if(resolve(ref.path)!==resolve(outputDir(t.id),'source.json')||lstatSync(ref.path).size>1_048_576||
        realpathSync(ref.path).toLowerCase()!==resolve(ref.path).toLowerCase())return;
      const bytes=readFileSync(ref.path);
      if(sha256(bytes)!==ref.sha256)return;
      const source=JSON.parse(bytes);
      if(source.grantId||source.usedLogin!==false||source.accessRestricted===true||source.accountState!=='anonymous'||
        source.identity?.platform!==link.site||source.identity.objectId!==link.id||source.identity.part!==link.part)return;
    }
    return {b,t,stored,scope,plan};
  }
  function renewalValid(task,quota){
    const row=db.prepare('SELECT record FROM video_cloud_renewal WHERE task=? AND quota=?').get(task,quota);
    if(!row)return true;
    const r=JSON.parse(row.record);
    const actor=r.actor??r;
    const member=authority.membership(actor.session);
    if(!member || member.space.id!==actor.workspace || member.approvalId!==actor.approval)return false;
    const session=ctx.sessions.get(actor.session);
    return !session || authority.identify(session)?.approvalId===actor.approval;
  }
  function safeOrigin(b,t,actor,routing){try{return origin(b,t,actor,routing)}catch{return undefined}}
  function matches(actor,key,routing=false){
    const found=[];
    for(const b of rows())for(const t of b.tasks){
      if(key&&t.id!==key&&t.url!==key)continue;
      const entry=safeOrigin(b,t,actor,routing&&key===t.url);
      if(entry)found.push(entry);
    }
    return found.sort((a,b)=>score(b.t)-score(a.t)||b.stored.position-a.stored.position);
  }
  function score(t){return t.phases.l0.status==='ready'?5:t.phases.l0.status==='running'?4:
    t.phases.media.status==='ready'?3:t.phases.media.status==='failed'?0:2}
  function save({scope,requestId,event,agent},entry,state,intent={},detail=null,key){
    assert.ok(bindingMatches(authority.identify(agent.session),scope) && proof(scope,requestId,event.seq,false));
    const ticketRow=ticket.get(scope.sessionId,requestId);
    assert.equal(ticketRow.digest,sha256(JSON.stringify(event.data.content)));
    const task=entry?.t.id??null,url=entry?.t.url??key??null;
    const id=sha256(JSON.stringify(['video-operation/1',scope.sessionId,requestId,task,url]));
    db.prepare('INSERT OR IGNORE INTO video_operations(id,session,request,task,url,scope,seq,selection,intent,state,detail) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(id,scope.sessionId,requestId,task,url,JSON.stringify(scope),event.seq,JSON.stringify(selection(agent)),JSON.stringify(intent),state,detail);
    return get.get(id);
  }
  function update(op,state,detail=null,report=null){
    db.prepare('UPDATE video_operations SET state=?,detail=?,report=? WHERE id=?').run(state,detail,report?JSON.stringify(report):null,op.id);
  }
  function drive(op,rejection){
    db.exec('BEGIN IMMEDIATE');
    try{
      if(rejection)db.prepare('INSERT INTO video_local_recovery VALUES(?,?,?)').run(op.task,op.id,JSON.stringify(rejection));
      db.prepare('UPDATE video_operations SET driver=0 WHERE task=? AND driver=1').run(op.task);
      db.prepare("UPDATE video_operations SET driver=1,state='processing',detail=NULL WHERE id=?").run(op.id);
      db.exec('COMMIT');
    }catch(e){db.exec('ROLLBACK');throw e}
  }
  function driver(task){return db.prepare('SELECT * FROM video_operations WHERE task=? AND driver=1').get(task)}
  // 2 is a completed handoff, not an active lease. It keeps the original
  // report from running in the background with another conversation's request.
  const handedOff=task=>!!db.prepare('SELECT 1 FROM video_operations WHERE task=? AND driver=2').get(task);
  const release=(op,done)=>db.prepare('UPDATE video_operations SET driver=? WHERE id=? AND driver=1').run(done?2:0,op.id);
  function bound(op,agent){
    if(!op||!agent||agent.id!==op.session||ctx.agents.get(op.session)!==agent)return false;
    const actor=JSON.parse(op.scope);
    return bindingMatches(authority.identify(agent.session),actor)&&proof(actor,op.request,op.seq);
  }
  function authorized(op,agent){
    if(!bound(op,agent))return;
    return matches(JSON.parse(op.scope),op.task)[0];
  }
  function operationFor(agent,key,ready=false){
    return historyFor(agent.id,key).find(o=>o.task && (o.id===key||o.task===key||o.url===key)&&
      (!ready||o.state==='delivered') && authorized(o,agent));
  }
  function priorQuestion(agent,task){
    return historyFor(agent.id,task).filter(o=>o.task===task&&authorized(o,agent))
      .map(o=>JSON.parse(o.intent)).find(v=>v.reportQuestion);
  }
  function summary(entry){
    const {t,scope,plan}=entry, phase=t.phases;
    const transcript=localEvidenceStatus(dataRoot,entry.b,t,scope,plan)??transcriptionProgress(dataRoot,t,scope);
    const retained=transcript?.state==='local-evidence-ready';
    const renewed=db.prepare('SELECT quota FROM video_cloud_renewal WHERE task=? ORDER BY quota DESC LIMIT 1').get(t.id);
    const expired=!retained&&plan.cloudMode==='daily'&&!db.prepare('SELECT 1 FROM video_local_recovery WHERE task=?').get(t.id)&&
      db.prepare("SELECT 1 FROM actual_route WHERE task=? AND json_extract(decision,'$.effective')='Local'").get(t.id)===undefined&&(renewed?.quota??plan.cloudWindowId)!==currentDay()&&phase.l0.status!=='ready';
    return {id:t.id,url:t.url,media:phase.media.status,l0:phase.l0.status,
      state:phase.l0.status==='ready'?'transcript-ready':phase.l0.status==='running'?'processing':
       retained?'local-evidence-ready':phase.l0.status==='failed'&&expired?'awaiting-authorization':phase.l0.status==='failed'?'transcription-paused':
       phase.media.status==='failed'?'media-failed':'processing',
      ...(phase.media.status==='failed'&&{failure:taskProgress(t).mediaFailure}),
      ...(transcript&&{transcription:transcript}),...(expired&&{originalGrantExpired:true,
        ...(phase.l0.status==='failed'&&phase.media.status==='ready'&&{renewalCommand:'授权 '+currentDay().slice(-10)+' Cloud 继续视频任务 '+t.id})})};
  }
  function status(agent,actor,query,all=false){
    const key=videoReference(query);
    const ops=historyFor(agent.id,key).filter(o=>bound(o,agent)&&(!key||[o.id,o.task,o.url].includes(key))&&(!o.task||authorized(o,agent)));
    const selected=key&&key===ops[0]?.id?ops[0].task:key??(all?undefined:ops[0]?.task??ops[0]?.url);
    const entries=actor&&(selected||all)&&(!query||key)?matches(actor,selected):[];
    return {operations:ops.slice(0,10).map(o=>({id:o.id,task:o.task,url:o.url,state:o.state,detail:o.detail})),
      ...(actor&&{history:entries.slice(0,30).map(summary)}),
      ...(query&&{lookup:!key?'unrecognized':entries.length?'history-located':'not-registered'})};
  }
  const pending=()=>db.prepare("SELECT * FROM video_operations WHERE state IN ('processing','joined','reporting') ORDER BY rowid").all();
  return {proof,matches:(actor,key)=>matches(actor,key),routeMatches:(actor,url)=>matches(actor,url,true),save,update,drive,driver,release,handedOff,renewalValid,bound,authorized,operationFor,status,pending,
    priorQuestion,
    get:id=>get.get(id),currentDay,summary};
}

// Create an independent, read-only view with the current request's identity.
// Never copy the old chat, report prompt, delivery messages or original owner into it.
export async function projectTranscript(entry,op,outputDir){
  const {t,b}=entry,ref=t.phases.l0.artifact;
  assert.equal(t.phases.l0.status,'ready');
  const raw=await readFile(ref.path);
  assert.equal(sha256(raw),ref.sha256);
  const manifest=JSON.parse(raw);
  const original=videoPieceOwner({...b.owner,taskId:t.id,assetId:t.logicalAssetId,linkIndex:t.linkIndex});
  const {revision,...record}=manifest;
  assert.equal(sha256(JSON.stringify(record)),revision);
  bindManifest(manifest,original);
  const scope=JSON.parse(op.scope),intent=JSON.parse(op.intent);
  const owner=videoPieceOwner({workspaceId:scope.workspaceId,sessionId:op.session,
    ...(scope.kind==='ordinary'?{kind:'ordinary',requestId:op.request}:{role:scope.role}),
    messageId:intent.messageId,taskId:op.id,assetId:t.logicalAssetId,linkIndex:0});
  const projected=buildManifest({owner,media:manifest.media,chapters:manifest.chapters,
    spans:manifest.entries.map(({from,to,status,text,timestampPrecision,words,qualityFlags,reason,alignment},i)=>({from,to,status,text,
      ...(qualityFlags?.length&&{qualityFlags}),...(reason&&{reason}),...(alignment&&{alignment}),
      ref:'retained:'+i,...(timestampPrecision&&{timestampPrecision}),...(words&&{words})})),
    source:{kind:manifest.source.kind,version:'owner-evidence/1',sha256:revision,analysisRanges:manifest.source.analysisRanges}});
  const file=await artifact(join(outputDir(op.id),'retained-l0.json'),JSON.stringify(projected));
  const media=await readFile(t.phases.media.artifact.path);
  assert.equal(sha256(media),t.phases.media.artifact.sha256);
  const localRef=await artifact(join(outputDir(op.id),'source.json'),media);
  return {manifest:projected,task:{id:op.id,logicalAssetId:t.logicalAssetId,linkIndex:0,url:t.url,
    phases:{media:{...t.phases.media,artifact:localRef},l0:{status:'ready',artifact:file},
      result:op.report?{status:'ready',artifact:JSON.parse(op.report)}:{status:'pending'}},
    delivery:{state:op.state==='delivered'?'delivered':'pending'}}};
}
