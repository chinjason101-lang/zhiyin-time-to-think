import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { inventory } from '../audio/r3/inventory.mjs';
import { videoPieceOwner } from '../audio/task-owner.mjs';
import { noWordsState } from '../audio/cloud/rejection.mjs';
import { mediaIdentity, same, sha256 } from './util.mjs';

const json = async path => JSON.parse(await readFile(path,'utf8'));
const keyPattern = /^[a-f0-9]{64}$/u;
const jobPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

// This is an operator-reviewed continuation of the original authorization.
// It does not add messages, synthesize ingress receipts or mutate the paid ledger.
export async function verifyDailyContinuation({ dataRoot, batch, task, plan, permit }) {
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
    binding.representation.digest===source.sha256&&binding.cloudGrant.windowId===plan.cloudWindowId);
  const jobs=[];
  let priorRecoverableZero=false;
  assert.ok(!existsSync(join(gateway,'admission-blocked.json')),'Unconfirmed Gateway settlement');
  for(const mode of ['daily','validation']){
    const file=join(gateway,'bailian-'+mode+'.sqlite');
    if(!existsSync(file))continue;
    const db=new DatabaseSync(file,{readOnly:true});
    try{
      db.exec('PRAGMA query_only=ON');
      assert.ok(!db.prepare("SELECT 1 FROM attempts WHERE state='pending' LIMIT 1").get(),'Unconfirmed Cloud settlement');
      if(mode==='daily'){
        for(const row of db.prepare('SELECT state,row FROM attempts WHERE quota=?').all(plan.cloudWindowId)){
          const paid=JSON.parse(row.row);
          if(paid.owner?.taskId!==task.id)continue;
          if(row.state==='not-sent'){priorRecoverableZero=true;continue;}
          assert.ok(same(paid.owner,owner)&&jobPattern.test(paid.jobId)&&['completed','incomplete-timestamps',noWordsState].includes(row.state));
          const directory=join(gateway,'jobs',paid.jobId);
          if(permit?.jobId===paid.jobId)assert.equal(await mediaIdentity(join(directory,'cloud-receipt.json')),permit.receiptSha256);
          const result=await json(join(directory,'result.json')).catch(error=>{
            if(error.code!=='ENOENT')throw error;
          });
          jobs.push({jobId:paid.jobId,owner:paid.owner,status:result?.status??'no-final-result'});
        }
        if(!jobs.length && !permit && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='reconciled_attempts'").get()){
          const rec=db.prepare('SELECT priorRow FROM reconciled_attempts WHERE quota=?').all(plan.cloudWindowId);
          if(rec.some(r=>{try{return JSON.parse(r.priorRow)?.owner?.taskId===task.id;}catch{return false;}}))priorRecoverableZero=true;
        }
      }
    }finally{db.close();}
  }
  if(!jobs.length && !permit && priorRecoverableZero) return {reused:0,settledGaps:0};
  const checked=await inventory({data:gateway,request:async()=>({jobs})},binding);
  assert.ok(checked.completed.length+checked.settledGaps.length===jobs.length&&jobs.length>0);
  if(permit?.expectedSettledWindows!==undefined)assert.equal(jobs.length,permit.expectedSettledWindows);
  if(permit)assert.ok(checked.attempts.some(a=>a.l0Id===permit.jobId&&a.status==='recovered'));
  return {reused:checked.completed.length,settledGaps:checked.settledGaps.length};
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
      await verifyDailyContinuation({dataRoot,batch,task,plan:JSON.parse(stored.plan),permit});
      db.prepare("INSERT OR IGNORE INTO daily_continuation VALUES(?,?,'prepared')").run(key,digest);
      await queue.reopenSettledAudio(batch.id,task.id,batch.owner);
      db.prepare("UPDATE daily_continuation SET state='scheduled' WHERE task=?").run(key);
      log('reviewed-daily-continuation',task.id);
      return;
    }
  }catch{log('reviewed-daily-continuation-blocked');}
}
