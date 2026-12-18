import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createFailureNotices, failureNotice, isVideoFailureNotice } from '../plugin/host/failure-notice.mjs';

function task(stage='media', attempts=1, error='media-unexpected-http-200') {
  return {id:'a'.repeat(64),delivery:{state:'pending'},phases:Object.fromEntries(['media','l0','result']
    .map(name=>[name,name===stage?{status:'failed',attempts,error}:{status:'pending'}]))};
}

test('only a settled failure produces a terse message with the known stage and next action',()=>{
  assert.match(failureNotice(task()).text,/尚未开始转写/u);
  assert.match(failureNotice(task('l0',1,'Original Gateway settlement pending')).text,/已暂停.*暂勿重复提交/u);
  assert.match(failureNotice(task('result',1,'Original report turn awaits settlement')).text,/回执待核对/u);
  assert.equal(failureNotice({...task(),delivery:{state:'uncertain'}}),undefined);
  assert.equal(failureNotice(task('other')),undefined);
});

test('native notice deduplicates repeats and new generations remain distinct',async t=>{
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  const events=[];
  const session={id:'owner',inheritedEventCount:0,get seq(){return events.length;},
    append(type,data,options){assert.equal(options.surfaceOp,'append');events.push({type,data,seq:events.length});},
    snapshotEvents:from=>events.slice(from)};
  const agent={id:session.id,session},ctx={agents:new Map([[agent.id,agent]]),sessions:{flush:async()=>true}};
  let publish=createFailureNotices(ctx,db);
  const send=(value,live=true)=>publish({agent,task:value,live:()=>live});
  await send(task(),false);
  assert.equal(events.length,0);
  await send(task());
  publish=createFailureNotices(ctx,db);
  await send(task());
  assert.equal(events.length,1);
  assert.ok(isVideoFailureNotice(events[0].data));
  await send(task('media',2));
  assert.equal(events.length,2);
  const foreign={id:'foreign',session:{...session,id:'foreign'}};
  ctx.agents.set(foreign.id,foreign);
  await publish({agent:foreign,task:task(),live:()=>true});
  assert.equal(events.length,2);
});

test('unknown append may be reconciled by an actual receipt, without blindly appending again',async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const events=[];
  let writes=0;
  const session={id:'owner',seq:0,inheritedEventCount:0,snapshotEvents:()=>events,
    append(){writes++;throw Error('unknown outcome');}};
  const agent={id:session.id,session};
  const ctx={agents:new Map([[agent.id,agent]]),sessions:{flush:async()=>true}};
  const send=()=>createFailureNotices(ctx,db)({agent,task:task(),live:()=>true});
  await assert.rejects(send(),/unknown/);
  await send();
  assert.equal(writes,1);
  assert.equal(db.prepare('SELECT receipt FROM video_failure_notice').get().receipt,null);
  const id=db.prepare('SELECT message FROM video_failure_notice').get().message;
  events.push({type:'user/message',seq:5,data:{id,source:{kind:'dsh-video-v2-failure',form:'notice'}}});
  await send();
  assert.equal(db.prepare('SELECT receipt FROM video_failure_notice').get().receipt,5);
  assert.equal(writes,1);
});
