import assert from 'node:assert/strict';
import { verifyRenewedBinding } from './renewal.mjs';
import { unpriced, unpricedReceipt, verifyHold } from './unpriced.mjs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { assessTranscript, canonicalSamples, envelope, hash, model, region, sameTranscript } from './dashscope.mjs';
import { hasNoWordsDiagnostic, noWordsState } from './rejection.mjs';

const digest = /^[a-f0-9]{64}$/;

async function bindDailyReceipt(dir, binding, marker, receipt, l0Id, startSample, endSample, upload) {
  const { owner, authorizationVersion, sourceKey, cloudGrant } = binding;
  assert.ok(binding.effective === 'Cloud' && cloudGrant?.mode === 'daily' && marker.billingScope === 'daily' &&
    marker.protocol === 'sse' &&
    cloudGrant.authorizationVersion === authorizationVersion && cloudGrant.sourceKey === sourceKey &&
    cloudGrant.ownerSha256 === hash(JSON.stringify(owner)) && marker.encodedSha256 === binding.representation.digest &&
    cloudGrant.ranges.some(r=>r.from<=startSample&&endSample<=r.to));
  if(marker.renewalSha256!==undefined)verifyRenewedBinding(dirname(dirname(dir)),binding,marker.quotaId,marker.renewalSha256,false);
  else assert.equal(marker.quotaId,cloudGrant.windowId);
  const [request, transport] = await Promise.all(['request.json', 'cloud-transport-sse.json'].map(async name =>
    JSON.parse(await readFile(join(dir, name), 'utf8'))));
  assert.deepEqual(request.owner, owner);
  assert.equal(request.jobId, l0Id);
  assert.equal(request.startSample, startSample);
  assert.equal(request.originExplicit, true);
  assert.equal(request.audioSha256, upload);
  for (const [key, value] of Object.entries({ ...marker, ...transport })) assert.deepEqual(receipt[key], value);
  assert.ok(['text/event-stream', 'application/json'].includes(transport.type));
  assert.ok(Number.isSafeInteger(transport.responseBytes) && transport.responseBytes > 0);
  const scope = hash(JSON.stringify([owner, authorizationVersion, sourceKey, startSample, endSample]));
  const ledger = new DatabaseSync(join(dirname(dirname(dir)), 'bailian-daily.sqlite'), { readOnly: true });
  try {
    ledger.exec('PRAGMA query_only=ON');
    const settlement = ledger.prepare('SELECT quota,state,row FROM attempts WHERE scope=?').get(scope);
    assert.equal(settlement?.state, receipt.state);
    assert.equal(settlement.quota, marker.quotaId);
    const paid = JSON.parse(settlement.row);
    if(receipt.state===unpriced) verifyHold(dirname(dirname(dir)),{...settlement,scope});
    assert.equal(paid.renewalSha256,marker.renewalSha256);
    for (const [key, value] of Object.entries({ owner, authorizationVersion, sourceKey, jobId: l0Id,
      from: startSample, to: endSample, wavSha256: upload, quotaId: marker.quotaId, state: receipt.state,
      status: receipt.status, requestId: receipt.requestId, usage: receipt.usage, estimateNanoCny: receipt.estimateNanoCny,
      providerBilling: receipt.providerBilling })) assert.deepEqual(paid[key], value);
  } finally { ledger.close(); }
}

export async function importCloudSlice({ dir, l0Id, startSample, endSample, audio, upload, modelData, resultData,
  recoveryBinding, cloudBinding = recoveryBinding }) {
  const [intent, bytes] = await Promise.all(['cloud-attempt.json', 'cloud-receipt.json'].map(name => readFile(join(dir, name))));
  const receipt = JSON.parse(bytes), marker = JSON.parse(intent);
  const resultStatus = resultData && JSON.parse(resultData).status;
  const variant = { backend: 'DashScope', model, region };
  if (modelData) assert.deepEqual(JSON.parse(modelData), variant);
  if (!recoveryBinding) {
    assert.ok(modelData);
    assert.equal(resultStatus, receipt.state === noWordsState ? noWordsState : 'completed');
  }
  assert.equal(canonicalSamples(audio), endSample - startSample);
  for (const [key, value] of Object.entries({ ...variant, jobId: l0Id, from: startSample, to: endSample,
    wavSha256: upload, pcmSha256: hash(audio.subarray(44)), mode: marker.mode, encodedSha256: marker.encodedSha256 })) {
    assert.equal(marker[key], value);
    assert.equal(receipt[key], value);
  }
  assert.match(marker.encodedSha256, digest);
  assert.ok(['json', 'sse'].includes(marker.protocol) && ['live', 'rehearsal'].includes(marker.mode));
  if (receipt.protocol !== marker.protocol) {
    assert.deepEqual([marker.protocol, receipt.protocol], ['json', 'sse']);
    const probe = await readFile(join(dir, 'cloud-probe-receipt.json'));
    assert.equal(hash(probe), receipt.jsonProbeReceiptSha256);
    const event = JSON.parse(probe);
    assert.equal(event.state, 'incomplete-timestamps');
    assert.equal(event.requestSha256, receipt.requestSha256);
    assert.equal(event.jobId, l0Id);
    assert.notEqual(event.requestId, receipt.requestId);
  }
  assert.equal(receipt.destination, marker.mode === 'live' ? 'official-https' : 'loopback');
  if (marker.mode === 'live') {
    assert.equal(receipt.tls.verified, true);
    assert.match(receipt.tls.protocol, /^TLSv1\.[23]$/);
    assert.match(receipt.tls.certificateSha256, digest);
  }
  assert.match(receipt.responseSha256, digest);
  assert.equal(receipt.requestSha256, hash(envelope(audio)));
  const originals = { l0Id, upload, pcmSha256: receipt.pcmSha256, cloudReceiptSha256: hash(bytes),
    model: modelData ? hash(modelData) : null, result: resultData ? hash(resultData) : null, inputSha256: upload };
  if (receipt.state === noWordsState) {
    assert.ok(cloudBinding && receipt.status === 400 && receipt.providerBilling === 'not-reported' &&
      hasNoWordsDiagnostic(receipt.rejectionDiagnostic) && receipt.requestId === undefined &&
      receipt.usage === undefined && receipt.estimateNanoCny === undefined && receipt.sentences === undefined &&
      receipt.replay === undefined, 'Invalid Cloud no-words settlement');
    if (recoveryBinding) assert.ok(resultStatus === null || resultStatus === 'failed');
    await bindDailyReceipt(dir, cloudBinding, marker, receipt, l0Id, startSample, endSample, upload);
    return { originals, stable: receipt, spans: [{ from: startSample, to: endSample, status: noWordsState,
      text: '', ref: l0Id, reason: 'provider-no-recognizable-words' }] };
  }
  assert.match(receipt.requestId, /^[A-Za-z0-9_-]{1,160}$/);
  assert.equal(receipt.status, 200);
  let recovered;
  if (receipt.state===unpriced && !recoveryBinding) {
    assert.ok(cloudBinding && resultStatus==='completed');
    recoveryBinding=cloudBinding;
  }
  if (recoveryBinding) {
    assert.ok((receipt.state===unpriced && resultStatus==='completed') || resultStatus === 'failed' || resultStatus === null);
    assert.ok(['completed','incomplete-timestamps',unpriced].includes(receipt.state) && (marker.mode === 'live'||(receipt.state===unpriced&&marker.mode==='rehearsal')));
    await bindDailyReceipt(dir, recoveryBinding, marker, receipt, l0Id, startSample, endSample, upload);
    if(receipt.state===unpriced){
      const raw=await readFile(join(dir,'cloud-unsettled.json'));
      const transport=JSON.parse(await readFile(join(dir,'cloud-transport-sse.json')));
      assert.deepEqual(unpricedReceipt(marker,transport,raw,{reviewedLegacy:receipt.issue==='nonmonotone-usage'}),receipt);
      recovered=assessTranscript(JSON.parse(raw).replay,endSample-startSample);
      if(resultStatus==='completed')assert.equal(JSON.parse(resultData).response.text,recovered.sentences.map(s=>s.text).join('\n'));
    } else recovered = receipt.replay && assessTranscript(receipt.replay,endSample-startSample);
  } else assert.equal(receipt.state,'completed');
  if (receipt.replay && !recoveryBinding) {
    assert.equal(receipt.textCoverage, 'complete');
    assert.equal(receipt.replay.cumulativeValid, true);
    assert.equal(receipt.replay.invalidSentence, false);
    assert.deepEqual(receipt.replay.pendingIds, []);
    assert.ok(typeof receipt.replay.text === 'string' && receipt.replay.text.isWellFormed());
    assert.ok(receipt.replay.finalSentences.every(row => row.sentence_end === true && row.channel_id === 0));
    const verified = assessTranscript(receipt.replay, endSample - startSample);
    assert.equal(verified.state, 'completed');
    assert.equal(receipt.precision, verified.precision);
    assert.deepEqual(receipt.sentences, verified.sentences);
  }
  if(receipt.state!==unpriced){
    const usage = receipt.usage;
    assert.ok([usage.duration, usage.input_tokens, usage.output_tokens, usage.total_tokens].every(n => Number.isSafeInteger(n) && n >= 0));
    assert.equal(usage.total_tokens, usage.input_tokens + usage.output_tokens);
    assert.equal(receipt.estimateNanoCny, usage.input_tokens * 800 + usage.output_tokens * 2700);
  }

  const spans = [];
  let at = startSample;
  let lastId = 0;
  // A successful provider result with no timestamped words in a gap is untranscribed audio.
  // This does not establish acoustic silence or VAD evidence.
  function gap(to) {
    if (at < to) spans.push({ from: at, to, status: 'empty', text: '', ref: l0Id, reason: 'provider-no-transcript' });
  }
  const sentencesToImport = recoveryBinding ? (recovered?.state==='completed' ? recovered.sentences : []) : receipt.sentences;
  if (recoveryBinding && recovered?.state!=='completed') {
    spans.push({from:startSample,to:endSample,status:'failed',text:'',ref:l0Id,reason:'settled-cloud-no-verifiable-transcript'});
    at=endSample;
  }
  for (const sentence of sentencesToImport) {
    const timestampPrecision = sentence.wordPrecision ?? 'word';
    const from = timestampPrecision==='window' ? startSample : startSample + sentence.beginMs * 16;
    const to = timestampPrecision==='window' ? endSample : startSample + sentence.endMs * 16;
    assert.ok(Number.isSafeInteger(from) && Number.isSafeInteger(to) && at <= from && from < to && to <= endSample);
    assert.ok(Number.isSafeInteger(sentence.sentenceId) && sentence.sentenceId > lastId);
    lastId = sentence.sentenceId;
    assert.ok(['word', 'sentence', 'window'].includes(timestampPrecision));
    assert.ok(typeof sentence.text === 'string' && sentence.text.trim() && Array.isArray(sentence.words));
    if (timestampPrecision === 'word') {
      assert.ok(sentence.words.length && sameTranscript(sentence.words.map(word => word.text + word.punctuation).join(''), sentence.text));
    }
    if (timestampPrecision === 'window') assert.equal(sentence.words.length,0);
    let wordEnd = from;
    const words = sentence.words.map(word => {
      const from = startSample + word.beginMs * 16, end = startSample + word.endMs * 16;
      assert.ok(Number.isSafeInteger(from) && Number.isSafeInteger(end) && wordEnd <= from && from < end && end <= to &&
        typeof word.text === 'string' && word.text.trim() && typeof word.punctuation === 'string');
      wordEnd = end;
      return { ...word, from, to: end };
    });
    gap(from);
    spans.push({ from, to, status: 'speech', text: sentence.text, words, timestampPrecision,
      ...(sentence.alignmentSource && { alignmentSource: sentence.alignmentSource }),
      ref: `${l0Id}:${sentence.sentenceId}`, alignment: timestampPrecision === 'word' ? 'dashscope-fixed-ms' :
        timestampPrecision === 'sentence' ? 'dashscope-sentence-ms' : 'dashscope-request-window' });
    at = to;
  }
  gap(endSample);
  if (recoveryBinding) originals.recovery = { originalState: receipt.state,
    precision: recovered?.state === 'completed' ? recovered.precision : 'gap' };
  const { sentences, replay, ...stable } = receipt;
  return { spans, originals, stable };
}
