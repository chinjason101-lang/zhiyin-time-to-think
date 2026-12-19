// Copyright (c) 2026 chinjason101-lang
// SPDX-License-Identifier: SUL-1.0

// A complete HTTP response can prove dispatch and transcript provenance without
// establishing its price. Never manufacture a usage vector or a zero estimate.
import assert from 'node:assert/strict';
import {readFileSync, lstatSync} from 'node:fs';
import {join} from 'node:path';
import {hash,model,region,assessTranscript} from './dashscope.mjs';

export const priceIssues = new Set(['nonmonotone-token-usage','no-final-usage','invalid-terminal-usage','inconsistent-intermediate-usage','contradictory-terminal-usage']);
export const unpriced = 'terminal-unpriced';
export const mediaKey = (media,key) => {
  assert.ok(media?.platform && media.id);
  // A different CDN / audio bitrate of the same part is still the same source.
  const source=JSON.parse(key);
  assert.ok(Array.isArray(source) && source[0]===media.platform && source[1]===media.id && typeof source[2]==='string' && source[2]);
  return hash(JSON.stringify([media.platform,media.id,source[2]]));
};
const digest = /^[0-9a-f]{64}$/;
const valid = value => Number.isSafeInteger(value) && value>=0;
const job = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export function unpricedReceipt(marker, transport, bytes, { reviewedLegacy=false }={}) {
  const {diagnostics:d, replay, state, ...intent}=JSON.parse(bytes);
  assert.deepEqual(intent,marker);
  assert.ok(state==='settlement-unknown' && marker.billingScope==='daily' && marker.protocol==='sse' &&
    marker.backend==='DashScope' && marker.model===model && marker.region===region && job.test(marker.jobId));
  assert.ok(transport.type==='text/event-stream' && transport.status===200 &&
    digest.test(transport.requestSha256) && digest.test(transport.responseSha256) &&
    valid(transport.responseBytes) && transport.responseBytes>0);
  assert.ok(marker.mode==='live' ? transport.destination==='official-https' && transport.tls?.verified===true &&
    /^TLSv1\.[23]$/.test(transport.tls.protocol) && digest.test(transport.tls.certificateSha256) :
    marker.mode==='rehearsal' && transport.destination==='loopback');
  assert.ok(/^[A-Za-z0-9_-]{1,160}$/.test(d.requestId??'') && valid(d.frameCount) && d.frameCount>=1 && (priceIssues.has(d.code)||!d.firstConflict));
  if(reviewedLegacy) {
    assert.ok(d.code==='nonmonotone-usage' && marker.mode==='live' && !d.terminalUsage);
  } else if(d.code!=='nonmonotone-token-usage') {
    assert.ok(priceIssues.has(d.code));
  } else {
    const u=d.terminalUsage;
    assert.ok(d.code==='nonmonotone-token-usage' && u && valid(u.duration) &&
      valid(u.input_tokens) && u.input_tokens>0 && valid(u.output_tokens) && u.output_tokens>0 &&
      valid(u.total_tokens) && u.total_tokens===u.input_tokens+u.output_tokens &&
      ['input_tokens','output_tokens','total_tokens'].some(k=>d.peaks[k]>u[k]));
  }
  assert.ok(d.pendingSentences===0 && d.finalSentences===replay.finalSentences.length &&
    d.finalSentences>0 && replay.cumulativeValid===true && !replay.invalidSentence &&
    replay.pendingIds.length===0 && replay.text.trim());
  const assessed=assessTranscript(replay,marker.to-marker.from);
  assert.ok(assessed.state==='completed' && assessed.textCoverage==='complete' &&
    ['word','sentence'].includes(assessed.precision) && assessed.sentences.length>0);
  return {...marker,...transport,state:unpriced,providerBilling:'unverified',requestId:d.requestId,
    evidenceSha256:hash(bytes),issue:d.code,precision:assessed.precision,textCoverage:'complete'};
}

export function buildHold(original,receipt,binding,receiptBytes,observed) {
  const amount=observed.input_tokens*800+observed.output_tokens*2700;
  assert.ok(valid(amount) && valid(original.reservedNanoCny) && original.reservedNanoCny>0);
  assert.equal(receipt.state,unpriced);
  assert.equal(receipt.encodedSha256,binding.representation.digest);
  assert.equal(receipt.jobId,original.jobId);
  assert.deepEqual(JSON.parse(JSON.stringify(receipt)),JSON.parse(receiptBytes));
  return {...original,state:unpriced,status:200,providerBilling:'unverified',requestId:receipt.requestId,
    mediaKey:mediaKey(binding.media,binding.sourceKey),encodedSha256:receipt.encodedSha256,receiptSha256:hash(receiptBytes),
    holdNanoCny:Math.max(original.reservedNanoCny,amount)};
}

export function chargeForHold(a) {
  assert.ok(a.state===unpriced && a.providerBilling==='unverified' && a.status===200 &&
    a.usage===undefined && a.estimateNanoCny===undefined &&
    valid(a.holdNanoCny) && a.holdNanoCny>=a.reservedNanoCny && valid(a.reservedNanoCny) && a.reservedNanoCny>0);
  if(!a.reconciliation)return a.holdNanoCny;
  const r=a.reconciliation;
  assert.ok(r.requestId===a.requestId && r.jobId===a.jobId && digest.test(r.evidenceSha256) &&
    valid(r.chargedNanoCny) && r.model===model && r.region===region);
  const {evidenceSha256,...review}=r;
  assert.equal(r.basis,'operator-verified');
  assert.equal(evidenceSha256,hash(JSON.stringify([a.receiptSha256,review])));
  return r.chargedNanoCny;
}

export function verifyHold(data, row) {
  const a=JSON.parse(row.row);
  chargeForHold(a);
  assert.ok(job.test(a.jobId) && a.quotaId===row.quota && digest.test(a.mediaKey) &&
    a.from<a.to && valid(a.from) && valid(a.to) && digest.test(a.encodedSha256));
  assert.equal(hash(JSON.stringify([a.owner,a.authorizationVersion,a.sourceKey,a.from,a.to])),row.scope);
  const dir=join(data,'jobs',a.jobId);
  const raw=readFileSync(join(dir,'cloud-receipt.json'));
  assert.equal(hash(raw),a.receiptSha256);
  const receipt=JSON.parse(raw);
  for(const key of ['jobId','state','requestId','quotaId','providerBilling','status','from','to','wavSha256','encodedSha256'])
    assert.equal(receipt[key],a[key]);
  assert.equal(receipt.state,unpriced);
  const evidence=join(dir,'cloud-unsettled.json');
  assert.ok(digest.test(receipt.evidenceSha256) && lstatSync(evidence).isFile());
  assert.equal(hash(readFileSync(evidence)),receipt.evidenceSha256);
  const {binding}=JSON.parse(readFileSync(join(data,'task-bindings',hash(a.owner.taskId)+'.json')));
  assert.deepEqual(binding.owner,a.owner);
  assert.equal(binding.authorizationVersion,a.authorizationVersion);
  assert.equal(binding.sourceKey,a.sourceKey);
  assert.equal(binding.representation.digest,a.encodedSha256);
  assert.equal(mediaKey(binding.media,binding.sourceKey),a.mediaKey);
  return a;
}
export function protectedAttempts(db,data,match) {
  const rows=db.prepare("SELECT * FROM attempts WHERE state=?").all(unpriced);
  return rows.filter(row=>!match||match(JSON.parse(row.row))).map(row=>verifyHold(data,row));
}
export function overlapsHold(a,binding,row){
  if(a.owner.taskId===row.owner.taskId)return a.from<row.to && row.from<a.to;
  if(a.wavSha256===row.wavSha256)return true;
  return a.from<row.to && row.from<a.to && (a.owner.taskId===row.owner.taskId ||
    a.encodedSha256===binding.representation.digest || a.sourceKey===row.sourceKey ||
    a.mediaKey===mediaKey(binding.media,binding.sourceKey));
}
