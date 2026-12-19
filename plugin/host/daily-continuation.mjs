import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { inventory } from '../audio/r3/inventory.mjs';
import { videoPieceOwner } from '../audio/task-owner.mjs';
import { noWordsState } from '../audio/cloud/rejection.mjs';
import { mediaIdentity, same, selection, sha256 } from './util.mjs';
import { allowedGrant } from './cloud-policy.mjs';
import { dailyAdmissionState, dailyBeijingWindow, dailyReserveNanoCny } from './daily-policy.mjs';
import { readVideoLink } from '../sources/video-request.mjs';
import { parseVideoMessage } from './owner-library.mjs';
import { parseOwnerVideoCommand } from './owner-command.mjs';
import { readRenewal, verifyOriginalDailyAdmission } from '../audio/cloud/renewal.mjs';
import { isNativeVideoRequestId } from '../native-request-id.mjs';

const json = async path => JSON.parse(await readFile(path,'utf8'));
const keyPattern = /^[a-f0-9]{64}$/u;
const jobPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

export const dailyPreDispatchError = 'Daily cloud authorization requires reconciliation';

async function absent(path) {
  try { await lstat(path); }
  catch(error) { if (error.code==='ENOENT') return; throw error; }
  throw Error('Prior Gateway or audio state requires review');
}

async function checkedFile(path) {
  const info=await lstat(path);
  assert.ok(info.isFile()&&!info.isSymbolicLink()&&resolve(await realpath(path)).toLowerCase()===resolve(path).toLowerCase());
  return info;
}

function checkedActor(db, original, actor, agent) {
  assert.ok(actor && actor.sessionId===agent.id && typeof actor.epoch==='string' && actor.epoch.length>0 &&
    typeof actor.workspaceId==='string' && keyPattern.test(actor.approvalId) &&
    actor.kind===original.kind && actor.role===original.role &&
    (actor.workspaceId===original.workspaceId || actor.kind==='ordinary') &&
    db.prepare('SELECT epoch FROM scope_epoch WHERE session=?').get(actor.sessionId)?.epoch===actor.epoch);
  if(actor.sessionId===original.sessionId){
    assert.ok(actor.workspaceId===original.workspaceId && actor.approvalId===original.approvalId && actor.epoch===original.epoch);
  }
  return {session:actor.sessionId,workspace:actor.workspaceId,approval:actor.approvalId,epoch:actor.epoch};
}

function crossSessionAdmission(db,batch,stored,agent,actorScope) {
  const {owner,requestId,admission}=batch;
  const original=JSON.parse(stored.scope);
  assert.ok(original.sessionId===owner.sessionId && original.workspaceId===owner.workspaceId &&
    (original.kind==='ordinary' ? owner.kind==='ordinary' && owner.requestId===requestId :
      original.kind==='role' && typeof original.role==='string' && owner.role===original.role) &&
    isNativeVideoRequestId(requestId) && admission.seq===stored.firstseq);
  const actor=checkedActor(db,original,actorScope,agent);
  const origin={request:requestId,seq:stored.firstseq};
  const proof=verifyOriginalDailyAdmission(db,{session:original.sessionId,workspace:original.workspaceId,
    approval:original.approvalId,epoch:original.epoch},{...origin,plan:sha256(stored.plan)});
  assert.ok(proof.stored.scope===stored.scope && proof.stored.selection===stored.selection);
  return {actor,origin:{...origin,content:proof.content}};
}

// A fresh owner request can resume the same public video.
// Never called at startup. No new grant, route, settlement or budget is written here.
export function verifyUnstartedDailyContinuation(args) {
  return verifyUnstarted(args);
}

async function verifyUnstarted({
  dataRoot, db, batch, task, stored, taskId, agent, actorScope, live, policy, cloud,
}, renewingWindow) {
  const {owner,requestId,admission}=batch;
  const plan=JSON.parse(stored.plan);
  const window=renewingWindow??plan.cloudWindowId;
  assert.ok(keyPattern.test(taskId)&&taskId===task.id&&task.delivery.state==='pending'&&
    task.phases.media.status==='ready'&&task.phases.l0.status==='failed'&&
    task.phases.l0.error===dailyPreDispatchError&&task.phases.result.status==='pending'&&
    task.phases.result.attempts===0&&plan.cloudMode==='daily'&&plan.cloudWindowId&&
    window===cloud?.window?.id&&plan.route?.route==='Cloud'&&
    admission.route.effective==='Cloud'&&plan.links[task.linkIndex]===task.url);
  const chosen=JSON.parse(stored.selection);
  const acrossSessions=agent.id!==owner.sessionId;
  const authorized=()=>live()&&(acrossSessions || same(selection(agent),chosen))&&same(admission.selection,chosen);
  assert.ok(authorized());
  if(acrossSessions){
    crossSessionAdmission(db,batch,stored,agent,actorScope);
  }else{
    const ticket=db.prepare('SELECT * FROM ingress WHERE session=? AND request=?').get(owner.sessionId,requestId);
    const event=agent.session.snapshotEvents(Math.max(stored.firstseq,agent.session.inheritedEventCount)).find(e=>e.seq===stored.firstseq);
    assert.ok(ticket?.state==='admitted'&&ticket.workspace===owner.workspaceId&&ticket.firstSeq<=stored.firstseq&&
      admission.seq===stored.firstseq&&event?.type==='user/message'&&event.data.id===owner.messageId&&
      event.data.source?.kind==='user'&&event.data.source.rpcId===requestId&&
      (!event.data.source.principal||event.data.source.principal.kind==='owner')&&
      sha256(JSON.stringify(event.data.content))===ticket.digest);
  }

  const dir=join(dataRoot,'tasks',taskId), ref=task.phases.media.artifact;
  assert.equal(resolve(ref.path),resolve(dir,'source.json'));
  await checkedFile(ref.path);
  const bytes=await readFile(ref.path);
  assert.equal(sha256(bytes),ref.sha256);
  const source=JSON.parse(bytes), link=readVideoLink(task.url);
  assert.ok(['bilibili','youtube'].includes(link.site)&&!link.share&&link.id===source.identity?.objectId&&
    source.identity.platform===link.site&&source.identity.part===link.part&&
    ['encoded-track','media-container'].includes(source.kind)&&!source.streamReceipt&&
    !source.grantId&&resolve(dirname(source.path))===resolve(dir)&&
    (await checkedFile(source.path)).size===source.bytes&&source.bytes>0&&
    await mediaIdentity(source.path)===source.sha256);
  assert.equal(allowedGrant(cloud,{...plan,cloudWindowId:window},[source],owner.sessionId,policy)?.windowId,window);

  const gateway=join(dataRoot,'audio','gateway'), jobs=join(gateway,'jobs');
  const folders=await readdir(jobs).catch(error=>{
    if(error.code!=='ENOENT')throw error;
    return [];
  });
  for(const folder of folders){
    assert.ok(jobPattern.test(folder));
    const file=join(jobs,folder,'request.json');
    await checkedFile(file);
    const prior=await json(file);
    assert.ok(prior.jobId===folder&&prior.owner?.taskId&&prior.owner.taskId!==taskId);
  }
  await absent(join(dataRoot,'audio','tasks',sha256(taskId)));
  await absent(join(gateway,'task-bindings',sha256(taskId)+'.json'));
  await absent(join(gateway,'admission-blocked.json'));
  for(const mode of ['daily','validation']){
    const file=join(gateway,'bailian-'+mode+'.sqlite');
    // An unused Gateway has no ledger yet. Fail closed on other IO errors.
    try{await checkedFile(file);}catch(error){if(error.code==='ENOENT')continue;throw error;}
    const ledger=new DatabaseSync(file,{readOnly:true});
    try{
      assert.ok(!ledger.prepare("SELECT 1 FROM attempts WHERE state='pending' OR json_extract(row,'$.owner.taskId')=? LIMIT 1").get(taskId));
    }finally{ledger.close();}
  }
  assert.ok(!db.prepare('SELECT 1 FROM actual_route WHERE task=?').get(taskId)&&
    !db.prepare('SELECT 1 FROM offline_receipt WHERE task=?').get(taskId));
  assert.ok(authorized()&&dailyAdmissionState(dataRoot,cloud)==='ready');
  if(acrossSessions)crossSessionAdmission(db,batch,stored,agent,actorScope);
}

// This is an operator-reviewed continuation of the original authorization.
// It does not add messages, synthesize ingress receipts or mutate the paid ledger.
export async function verifyDailyContinuation({ dataRoot, batch, task, plan, permit, db }) {
  assert.ok(task.delivery.state==='pending' && task.phases.media.status==='ready' &&
    task.phases.l0.status==='failed' && task.phases.result.attempts===0 && plan.cloudMode==='daily' &&
    batch.admission.route.effective==='Cloud' && !plan.explicitLocal);
  const assetDirectory=join(dataRoot,'tasks',task.id);
  const ref=task.phases.media.artifact;
  assert.equal(resolve(ref.path),resolve(assetDirectory,'source.json'));
  assert.equal(await mediaIdentity(ref.path),ref.sha256);
  const source=await json(ref.path);
  assert.ok(['encoded-track','media-container'].includes(source.kind) && keyPattern.test(source.sha256) &&
    !source.streamReceipt && typeof source.path==='string');
  if (source.path) {
    assert.equal(resolve(dirname(source.path)),resolve(assetDirectory));
    const stat=await lstat(source.path);
    assert.ok(stat.isFile()&&!stat.isSymbolicLink()&&stat.size===source.bytes);
    assert.equal(resolve(await realpath(source.path)).toLowerCase(),resolve(source.path).toLowerCase());
  }
  assert.equal(await mediaIdentity(source.path),source.sha256);
  if(permit)assert.equal(permit.sourceSha256,source.sha256);

  const gateway=join(dataRoot,'audio','gateway');
  const {binding}=await json(join(gateway,'task-bindings',sha256(task.id)+'.json'));
  const owner=videoPieceOwner({...batch.owner,taskId:task.id,assetId:task.logicalAssetId,linkIndex:task.linkIndex});
  assert.ok(same(binding.owner,owner)&&binding.cloudGrant?.mode==='daily'&&
    binding.representation.digest===source.sha256);
  if(binding.cloudGrant.windowId!==plan.cloudWindowId){
    const renewal=readRenewal(db,task.id,binding.cloudGrant.windowId);
    assert.ok(renewal.originalQuota===plan.cloudWindowId && renewal.track===source.sha256 &&
      renewal.owner===sha256(JSON.stringify(owner)));
  }
  const jobs=[];
  let priorRecoverableZero=false;
  assert.ok(!existsSync(join(gateway,'admission-blocked.json')),'Unconfirmed Gateway settlement');
  for(const mode of ['daily','validation']){
    const file=join(gateway,'bailian-'+mode+'.sqlite');
    if(!existsSync(file))continue;
    const ledger=new DatabaseSync(file,{readOnly:true});
    try{
      ledger.exec('PRAGMA query_only=ON');
      assert.ok(!ledger.prepare("SELECT 1 FROM attempts WHERE state='pending' LIMIT 1").get(),'Unconfirmed Cloud settlement');
      if(mode==='daily' && !permit && ledger.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='reconciled_attempts'").get()){
        priorRecoverableZero=!!ledger.prepare("SELECT 1 FROM reconciled_attempts WHERE quota=? AND json_extract(priorRow,'$.owner.taskId')=? LIMIT 1").get(plan.cloudWindowId,task.id);
      }
      if(mode==='daily')for(const row of ledger.prepare("SELECT quota,state,row FROM attempts WHERE json_extract(row,'$.owner.taskId')=?").all(task.id)){
        const paid=JSON.parse(row.row);
        if(paid.owner?.taskId!==task.id)continue;
        if(row.state==='not-sent'){priorRecoverableZero=true;continue;}
        assert.ok(same(paid.owner,owner)&&jobPattern.test(paid.jobId)&&['completed','incomplete-timestamps','terminal-unpriced',noWordsState].includes(row.state));
        assert.ok(row.quota===paid.quotaId && paid.sourceKey===binding.sourceKey &&
          paid.authorizationVersion===binding.authorizationVersion);
        if(row.quota!==plan.cloudWindowId || paid.renewalSha256!==undefined){
          const renewal=readRenewal(db,task.id,row.quota);
          assert.ok(paid.renewalSha256===renewal.digest && renewal.originalQuota===plan.cloudWindowId &&
            renewal.track===source.sha256 && renewal.owner===sha256(JSON.stringify(owner)));
        }
        const directory=join(gateway,'jobs',paid.jobId);
        if(permit?.jobId===paid.jobId)assert.equal(await mediaIdentity(join(directory,'cloud-receipt.json')),permit.receiptSha256);
        const result=await json(join(directory,'result.json')).catch(error=>{
          if(error.code!=='ENOENT')throw error;
        });
        jobs.push({jobId:paid.jobId,owner:paid.owner,status:result?.status??'no-final-result'});
      }
    }finally{ledger.close();}
  }
  if(!jobs.length && !permit && priorRecoverableZero) return {reused:0,settledGaps:0,binding};
  const checked=await inventory({data:gateway,request:async()=>({jobs})},binding);
  assert.ok(checked.completed.length+checked.settledGaps.length===jobs.length&&jobs.length>0);
  if(permit?.expectedSettledWindows!==undefined)assert.equal(jobs.length,permit.expectedSettledWindows);
  if(permit)assert.ok(checked.attempts.some(a=>a.l0Id===permit.jobId&&a.status==='recovered'));
  return {reused:checked.completed.length,settledGaps:checked.settledGaps.length,binding};
}

export function installDailyRenewals(db){
  db.exec('CREATE TABLE IF NOT EXISTS video_cloud_renewal(task TEXT, quota TEXT, request TEXT NOT NULL, record TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(task,quota))');
}

// Derive the date from the authenticated event, never from the time a backlog runs.
export function freshDailyRequest(content,task) {
  const command=parseOwnerVideoCommand(content);
  if(command)return command.type==='resume-video-task' && command.taskId===task.id && !command.renewDay;
  const q=parseVideoMessage(content);
  if(!q || q.explicitLookup || q.policyError || q.explicitLocal || q.forceRetranscribe ||
     q.privacy==='local_only'||q.forbidEgress||q.type==='video-lookup')return false;
  if(q.type==='video-reference'){
    if(q.shortCommand && q.target===task.id){
      const expanded=parseVideoMessage([{type:'text',text:content[0].text.replace(task.id,' '+task.url+' ')}]);
      return !!expanded && !expanded.explicitLocal && !expanded.explicitLookup && !expanded.forbidEgress &&
        !expanded.policyError && !expanded.forceRetranscribe && expanded.links?.[0]===task.url;
    }
    return q.target===task.url;
  }
  return q.links?.length===1 && q.items?.length===1 && q.links[0]===task.url;
}
function verifyCommand(agent,r,task){
  assert.equal(agent.id,r.actor?.session??r.session);
  const event=agent.session.snapshotEvents(Math.max(r.seq,agent.session.inheritedEventCount)).find(e=>e.seq===r.seq);
  const content=event?.data?.content, command=parseOwnerVideoCommand(content);
  assert.ok(event?.type==='user/message' && event.data.id===r.message &&
    Number.isSafeInteger(event.time) && dailyBeijingWindow(dailyReserveNanoCny,event.time)?.id===r.quota &&
    event.data.source?.kind==='user' && event.data.source.rpcId===r.request &&
    (!event.data.source.principal || event.data.source.principal.kind==='owner') &&
    ((command?.taskId===r.task && command.renewDay && 'bailian-daily-'+command.renewDay===r.quota) ||
      (task.id===r.task && freshDailyRequest(content,task))) &&
    sha256(JSON.stringify(content))===r.content);
}

// A renewed grant never rewrites the source plan, task binding, or old ledger.
export async function authorizeDailyRenewal(args){
  const {dataRoot,db,batch,task,stored,taskId,agent,actorScope,live,policy,cloud,renewDay,event,requestId}=args;
  const original=JSON.parse(stored.plan), scope=JSON.parse(stored.scope);
  const quota='bailian-daily-'+renewDay;
  const acrossSessions=agent.id!==batch.owner.sessionId;
  assert.ok(cloud?.window?.id===quota && /^bailian-daily-\d{4}-\d{2}-\d{2}$/u.test(original.cloudWindowId) &&
    original.cloudWindowId<quota && keyPattern.test(taskId) && task.id===taskId && isNativeVideoRequestId(requestId) &&
    requestId!==batch.requestId && Number.isSafeInteger(event.seq) && event.seq>0 &&
    (acrossSessions || event.seq>stored.firstseq) && live() &&
    scope.workspaceId===batch.owner.workspaceId && scope.sessionId===batch.owner.sessionId &&
    original.links[task.linkIndex]===task.url && original.route?.route==='Cloud');
  const chosen=JSON.parse(stored.selection);
  assert.ok((acrossSessions || same(selection(agent),chosen)) && same(chosen,batch.admission.selection));
  const crossing=acrossSessions?crossSessionAdmission(db,batch,stored,agent,actorScope):undefined;
  const owner=videoPieceOwner({...batch.owner,taskId,assetId:task.logicalAssetId,linkIndex:task.linkIndex});
  const r={task:taskId,quota,request:requestId,seq:event.seq,message:event.data.id,content:sha256(JSON.stringify(event.data.content)),
    session:scope.sessionId,workspace:scope.workspaceId,approval:scope.approvalId,epoch:scope.epoch,
    originalQuota:original.cloudWindowId,plan:sha256(stored.plan),owner:sha256(JSON.stringify(owner)),
    artifact:task.phases.media.artifact.sha256,bindingQuota:quota,...crossing};
  verifyCommand(agent,r,task);
  const actor=r.actor??r;
  const ticket=db.prepare('SELECT * FROM ingress WHERE session=? AND request=?').get(agent.id,requestId);
  assert.ok(['accepted','prepared'].includes(ticket?.state) && ticket.firstSeq<=event.seq &&
    ticket.workspace===actor.workspace && ticket.digest===r.content &&
    db.prepare('SELECT approval FROM ingress_approval WHERE session=? AND request=?').get(agent.id,requestId)?.approval===actor.approval);
  if(task.phases.l0.error===dailyPreDispatchError){
    await verifyUnstarted(args,quota);
  }else{
    const {binding}=await verifyDailyContinuation({dataRoot,db,batch,task,plan:original});
    assert.equal(binding.authorizationVersion,scope.epoch);
    r.binding=sha256(JSON.stringify(binding));
    r.bindingQuota=binding.cloudGrant.windowId;
  }
  const source=await json(task.phases.media.artifact.path);
  const link=readVideoLink(task.url);
  assert.ok(['bilibili','youtube'].includes(link.site) && !link.share && link.id===source.identity?.objectId &&
    source.identity.platform===link.site && source.identity.part===link.part && !source.grantId &&
    allowedGrant(cloud,original,[source],batch.owner.sessionId,policy)?.windowId===quota);
  r.track=source.sha256;
  assert.ok(live() && (acrossSessions || same(selection(agent),chosen)) && dailyAdmissionState(dataRoot,cloud)==='ready');
  if(acrossSessions)assert.deepEqual(crossSessionAdmission(db,batch,stored,agent,actorScope),crossing);
  const record=JSON.stringify(r);
  db.prepare('INSERT OR IGNORE INTO video_cloud_renewal VALUES(?,?,?,?,?)').run(taskId,quota,requestId,record,sha256(record));
  assert.equal(db.prepare('SELECT record FROM video_cloud_renewal WHERE task=? AND quota=?').get(taskId,quota).record,record);
}

export function taskRenewal(db,task,stored,agent,actorScope){
  const last=db.prepare('SELECT quota FROM video_cloud_renewal WHERE task=? ORDER BY quota DESC LIMIT 1').get(task.id);
  if(!last)return;
  const r=readRenewal(db,task.id,last.quota);
  const scope=JSON.parse(stored.scope);
  assert.ok(r.plan===sha256(stored.plan) && r.artifact===task.phases.media.artifact.sha256 &&
    r.epoch===scope.epoch && r.session===scope.sessionId && r.workspace===scope.workspaceId && r.approval===scope.approvalId);
  const commandSession=r.actor?.session??r.session;
  if(agent.id!==scope.sessionId || agent.id!==commandSession)checkedActor(db,scope,actorScope,agent);
  if(agent.id===commandSession)verifyCommand(agent,r,task);
  else if(!r.origin)verifyOriginalDailyAdmission(db,r,{request:stored.request,seq:stored.firstseq,plan:r.plan});
  return r;
}

export async function scheduleReviewedDailyContinuation({ db, rows, queue, dataRoot, lookup, log }) {
  const file=join(dataRoot,'reviewed-daily-continuation.json');
  if(!existsSync(file))return;
  try{
    const info=await lstat(file);
    assert.ok(info.isFile()&&!info.isSymbolicLink()&&info.size<2048);
    const permit=await json(file);
    const replay=permit.schema==='dsh-reviewed-daily-continuation/2';
    assert.ok((replay||permit.schema==='dsh-reviewed-daily-continuation/1')&&keyPattern.test(permit.taskId)&&
      jobPattern.test(permit.jobId)&&keyPattern.test(permit.sourceSha256)&&keyPattern.test(permit.receiptSha256));
    if(replay)assert.ok(Number.isSafeInteger(permit.expectedSettledWindows)&&permit.expectedSettledWindows>0);
    db.exec('CREATE TABLE IF NOT EXISTS daily_continuation(task TEXT PRIMARY KEY,digest TEXT NOT NULL,state TEXT NOT NULL)');
    const digest=sha256(JSON.stringify(permit));
    const key=replay?permit.taskId+':2':permit.taskId;
    const existing=db.prepare('SELECT digest,state FROM daily_continuation WHERE task=?').get(key);
    if(existing){assert.equal(existing.digest,digest);if(existing.state==='scheduled')return;}
    for(const batch of rows()){
      const task=batch.tasks.find(t=>t.id===permit.taskId);
      if(!task||batch.owner.sessionId!==permit.sessionId||batch.requestId!==permit.requestId)continue;
      const stored=lookup(batch);
      if(!stored)continue;
      // A crash between the queue update and the operator receipt update is
      // reconciled without asking the queue to restart an already pending task.
      if(existing?.state==='prepared'&&task.phases.l0.status==='pending'){
        db.prepare("UPDATE daily_continuation SET state='scheduled' WHERE task=?").run(key);
        return;
      }
      await verifyDailyContinuation({dataRoot,batch,task,plan:JSON.parse(stored.plan),permit,db});
      db.prepare("INSERT OR IGNORE INTO daily_continuation VALUES(?,?,'prepared')").run(key,digest);
      await queue.reopenSettledAudio(batch.id,task.id,batch.owner);
      db.prepare("UPDATE daily_continuation SET state='scheduled' WHERE task=?").run(key);
      log('reviewed-daily-continuation',task.id);
      return;
    }
  }catch{log('reviewed-daily-continuation-blocked');}
}
