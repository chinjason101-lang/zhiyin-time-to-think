import { isNativeSessionId } from './session-identity.mjs';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { same, selection, sha256 } from './util.mjs';

const reason='media-unexpected-http-200';
const pattern=/^[a-f0-9]{64}$/u;
export async function reviewedMediaPermit(dataRoot) {
  const path=join(dataRoot,'reviewed-media-recovery.json');
  if(!existsSync(path))return;
  const info=await lstat(path);
  assert.ok(info.isFile()&&!info.isSymbolicLink()&&info.size<2048);
  const permit=JSON.parse(await readFile(path,'utf8'));
  assert.ok(permit.schema==='dsh-reviewed-media-recovery/1'&&pattern.test(permit.taskId)&&
    isNativeSessionId(permit.sessionId)&&typeof permit.requestId==='string'&&
    /^https:\/\/www\.bilibili\.com\/video\/BV[A-Za-z0-9]{10}\/\?p=[1-9]\d{0,5}$/u.test(permit.url));
  return permit;
}

export function isReviewedMediaTask(batch,task,permit) {
  return !!permit && task.id===permit.taskId && batch.owner.sessionId===permit.sessionId && batch.requestId===permit.requestId &&
    task.url===permit.url && task.phases.media.status==='failed' && task.phases.media.attempts===1 && task.phases.media.error===reason;
}

export async function reopenReviewedMedia({ db, rows, queue, dataRoot, batch, task, plan, permit, agent, live }) {
  assert.ok(isReviewedMediaTask(batch,task,permit)&&live()&&task.delivery.state==='pending'&&task.delivery.attempts===0&&
    task.phases.l0.status==='pending'&&task.phases.l0.attempts===0&&task.phases.result.status==='pending'&&task.phases.result.attempts===0);
  assert.ok(same(selection(agent),JSON.parse(plan.selection))&&JSON.parse(plan.plan).links.includes(task.url));
  const origin=agent.session.snapshotEvents(Math.max(plan.firstseq,agent.session.inheritedEventCount)).find(event=>event.seq===plan.firstseq);
  assert.ok(origin?.type==='user/message'&&origin.data.id===batch.owner.messageId&&origin.data.source.kind==='user'&&
    origin.data.source.rpcId===batch.requestId&&(!origin.data.source.principal||origin.data.source.principal.kind==='owner'));
  assert.ok(!rows().some(b=>b.tasks.some(t=>t.id!==task.id&&t.url===task.url&&t.phases.media.status!=='failed')),
    'A separate task already handles this media');
  const directory=join(dataRoot,'tasks',task.id);
  const assets=await readdir(directory).catch(error=>{if(error.code==='ENOENT')return [];throw error;});
  assert.equal(assets.length,0,'Existing asset needs reconciliation');
  const gateway=join(dataRoot,'audio','gateway');
  assert.ok(!existsSync(join(gateway,'admission-blocked.json')) &&
    !existsSync(join(gateway,'task-bindings',sha256(task.id)+'.json')),'Gateway evidence exists');
  for(const prefix of ['daily','validation']){
    const path=join(gateway,'bailian-'+prefix+'.sqlite');
    if(!existsSync(path))continue;
    const ledger=new DatabaseSync(path,{readOnly:true});
    try{assert.ok(!ledger.prepare("SELECT 1 FROM attempts WHERE state='pending' OR json_extract(row,'$.owner.taskId')=? LIMIT 1")
      .get(task.id),'Existing or unconfirmed ASR charge requires reconciliation');}
    finally{ledger.close();}
  }
  if(!live())return false;
  db.exec('CREATE TABLE IF NOT EXISTS video_media_recovery(task TEXT PRIMARY KEY, digest TEXT NOT NULL, state TEXT NOT NULL)');
  const digest=sha256(JSON.stringify(permit));
  const previous=db.prepare('SELECT digest,state FROM video_media_recovery WHERE task=?').get(task.id);
  if(previous){assert.equal(previous.digest,digest);if(previous.state==='scheduled')return false;}
  db.prepare("INSERT OR IGNORE INTO video_media_recovery VALUES(?,?,'prepared')").run(task.id,digest);
  await queue.reopenUnstartedSource(batch.id,task.id,batch.owner,reason);
  db.prepare("UPDATE video_media_recovery SET state='scheduled' WHERE task=?").run(task.id);
  return true;
}
