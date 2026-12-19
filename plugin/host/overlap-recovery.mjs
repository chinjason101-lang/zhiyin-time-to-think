// Copyright (c) 2026 chinjason101-lang
// SPDX-License-Identifier: SUL-1.0

import assert from 'node:assert/strict';
import {existsSync,readFileSync} from 'node:fs';
import {selectedEvidence} from '../audio/r2/scope.mjs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {protectedAttempts,mediaKey} from '../audio/cloud/unpriced.mjs';
import {buildManifest,bindManifest} from '../audio/l0.mjs';
import {videoPieceOwner} from '../audio/task-owner.mjs';
import {sha256,same} from './util.mjs';

export const localPieceId=id=>sha256(JSON.stringify(['local-overlap/1',id]));
const json=file=>JSON.parse(readFileSync(file));

// The ledger is a deny-list only. No old transcript, prompt or grant is imported.
export function protectedSource(dataRoot,source,requested,taskId){
  const gateway=join(dataRoot,'audio','gateway'),path=join(gateway,'bailian-daily.sqlite');
  if(!existsSync(path)||!source.identity?.part)return false;
  const {platform,objectId:id,part}=source.identity;
  const key=mediaKey({platform,id},JSON.stringify([platform,id,part]));
  const ledger=new DatabaseSync(path,{readOnly:true});
  try{
    const holds=protectedAttempts(ledger,gateway,h=>h.mediaKey===key||h.encodedSha256===source.sha256);
    if(taskId && ledger.prepare("SELECT 1 FROM attempts WHERE state='pending' OR json_extract(row,'$.owner.taskId')=? LIMIT 1").get(taskId))return false;
    return holds.some(h=>h.owner.taskId!==taskId&&(h.mediaKey===key||h.encodedSha256===source.sha256)&&
      (!requested||requested.some(r=>r.from<h.to&&h.from<r.to)));
  }finally{ledger.close()}
}

// Older releases hid the specific Gateway code inside UploadFailure. Require
// positive proof of a preflight rejection, not just the generic host error.
export function verifiedRejection(dataRoot,entry,source){
  const {t,b,scope,plan}=entry;
  if(plan.cloudMode!=='daily'||plan.localForbidden||!source.path||source.streamReceipt||
    source.usedLogin!==false||source.accountState!=='anonymous'||source.accessRestricted||
    !protectedSource(dataRoot,source,plan.requested,t.id))return;
  const gateway=join(dataRoot,'audio','gateway');
  const owner=videoPieceOwner({...b.owner,taskId:t.id,assetId:t.logicalAssetId,linkIndex:t.linkIndex});
  const {binding}=json(join(gateway,'task-bindings',sha256(t.id)+'.json'));
  if(!same(binding.owner,owner)||binding.effective!=='Cloud'||binding.cloudGrant?.mode!=='daily'||
    binding.authorizationVersion!==scope.epoch||binding.representation.digest!==source.sha256)return;
  const events=readFileSync(join(gateway,'events.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  const leases=new Set(events.filter(e=>e.event==='reserved'&&same(e.owner,owner)).map(e=>e.lease));
  const jobs=events.filter(e=>e.event==='queued'&&leases.has(e.lease));
  if(!jobs.length)return;
  for(const job of jobs){
    assert.match(job.jobId,/^[0-9a-f-]{36}$/);
    const dir=join(gateway,'jobs',job.jobId);
    const req=json(join(dir,'request.json')),result=json(join(dir,'result.json'));
    if(!same(req.owner,owner)||req.jobId!==job.jobId||req.leaseId!==job.lease||
      result.status!=='failed'||!result.preflight||result.code!=='cloud-overlap-protected'||
      !events.some(e=>e.event==='backend-settled'&&e.jobId===job.jobId&&e.ok===false)||
      ['cloud-attempt.json','cloud-receipt.json','cloud-unsettled.json'].some(f=>existsSync(join(dir,f)))||
      sha256(readFileSync(join(dir,'upload.wav')))!==req.audioSha256)return;
  }
  return jobs.map(j=>j.jobId);
}

// Keep the failed Cloud binding immutable. A separate Local piece uses the
// same owner/session/epoch and the newly acquired track, never an archived one.
export function localView(manifest,owner,source){
  const {revision,...record}=manifest;
  assert.equal(sha256(JSON.stringify(record)),revision);
  bindManifest(manifest,{...owner,taskId:localPieceId(owner.taskId)});
  assert.equal(manifest.media.sha256,source.sha256);
  assert.equal(manifest.media.id,source.identity.objectId);
  assert.equal(manifest.media.platform,source.identity.platform);
  assert.equal(manifest.source.kind,'asr');
  assert.ok(manifest.source.models?.length&&manifest.source.models.every(m=>['A','C'].includes(m.backend)));
  return buildManifest({owner,media:manifest.media,chapters:manifest.chapters,
    spans:manifest.entries.map(({from,to,status,text,timestampPrecision,words},i)=>({from,to,status,text,
      ref:'local:'+i,...(timestampPrecision&&{timestampPrecision}),...(words&&{words})})),
    source:{kind:'asr',version:'local-overlap/1',sha256:revision,analysisRanges:manifest.source.analysisRanges}});
}

export function audioFailureCode(error,fallback){
  for(let e=error,i=0;e&&i<6;e=e.cause,i++)
    if(['cloud-overlap-protected','cloud-charge-unverified'].includes(e.code))return e.code;
  return fallback(error);
}


// A locally completed piece is not a delivered report. Report its availability
// separately and leave the original failed phase and ledger untouched.
export function localEvidenceStatus(dataRoot,b,t,scope,plan){
  if(t.phases.l0.status!=='failed'||t.phases.media.status!=='ready'||plan.cloudMode!=='daily')return;
  try{
    const id=localPieceId(t.id),key=sha256(id);
    const file=join(dataRoot,'audio','tasks',key,'closed-l0.json');
    if(!existsSync(file))return;
    const owner=videoPieceOwner({...b.owner,taskId:t.id,assetId:t.logicalAssetId,linkIndex:t.linkIndex});
    const {binding}=json(join(dataRoot,'local-gateway','task-bindings',key+'.json'));
    if(binding.effective!=='Local'||binding.cloudGrant||binding.authorizationVersion!==scope.epoch||
      !same(binding.owner,{...owner,taskId:id}))return;
    const receipt=readFileSync(t.phases.media.artifact.path);
    if(sha256(receipt)!==t.phases.media.artifact.sha256)return;
    const source=JSON.parse(receipt);
    if(source.sha256!==binding.representation.digest)return;
    const view=localView(json(file),owner,source);
    selectedEvidence(view,owner,plan.requested);
    return {state:'local-evidence-ready',note:'原云端请求已停止，本地转写证据已就绪。需要分析时可继续本任务，无需重新下载或付费转写。尚未交付分析报告。'};
  }catch{return;}
}
