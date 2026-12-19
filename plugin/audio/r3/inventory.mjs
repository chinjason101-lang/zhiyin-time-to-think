import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaults } from '../gateway/config.mjs';
import { importAsr, sha256 } from '../l0.mjs';
import { videoPieceOwner } from '../task-owner.mjs';
import { wave } from '../audio-replay.mjs';
import { model as cloudModel, region as cloudRegion } from '../cloud/dashscope.mjs';
import { wavPcm } from '../wav-pcm.mjs';
import { windowSamplesFor } from '../cloud/limits.mjs';
import { noWordsState } from '../cloud/rejection.mjs';
export const json = async path => JSON.parse(await readFile(path, 'utf8'));
const receipt = await json(new URL('../gateway/model-verification.json', import.meta.url));
const nativeFiles = receipt.nativeFiles;
const sourceWeight = receipt.aed.files['model.pth.tar'].sha256;
export const ownerIdentity = videoPieceOwner;

export function modelIdentity(model) {
  if (model.backend === 'DashScope') {
    assert.deepEqual(model, { backend: 'DashScope', model: cloudModel, region: cloudRegion });
    return { backend: 'DashScope', stable: model };
  }
  assert.equal(model.revision, defaults.expectedRevision);
  if (model.backend === 'CrispASR') {
    assert.equal(model.candidate, 'OPT-0C-R1');
    assert.deepEqual(model.nativeFilesSha256, nativeFiles);
    assert.equal(model.ggufSha256, receipt.gguf.sha256);
    assert.equal(model.sourceWeightSha256, sourceWeight);
    assert.deepEqual([model.precision, model.beam, model.nbest, model.threads, model.batch], ['FP32', 3, 1, 8, 1]);
    const { nativePid, nativeInitSeconds, ...stable } = model;
    return { backend: 'C', stable, nativePid, nativeInitSeconds };
  }
  assert.deepEqual(model.verified, receipt.aed.files);
  assert.ok(model.torch && model.assignedLoad && model.inferenceMode);
  assert.deepEqual([model.intraOp, model.interOp, model.windowTargetSeconds, model.windowMaxSeconds], [8, 1, 18, 22]);
  assert.deepEqual([model.decoderConfig.use_gpu, model.decoderConfig.use_half, model.decoderConfig.beam_size,
    model.decoderConfig.return_timestamp], [false, false, 3, true]);
  return { backend: 'A', stable: model };
}

async function verifyContent(directory, from, pcm, backend) {
  const [input, plan, vadRaw, result, raw] = await Promise.all([
    readFile(join(directory, 'input.wav')), json(join(directory, 'plan.json')),
    readFile(join(directory, 'vad.json')), json(join(directory, 'result.json')),
    readFile(join(directory, 'windows.jsonl'), 'utf8').catch(error => {
      if (error.code === 'ENOENT') return '';
      throw error;
    }),
  ]);
  assert.ok(wavPcm(input).equals(pcm), 'Normalized input PCM differs from the uploaded bytes');
  const vad = JSON.parse(vadRaw);
  assert.equal(vad.originSample, from);
  assert.equal(vad.enabled, true);
  assert.ok(Array.isArray(vad.probabilities) && vad.probabilities.length &&
    vad.probabilities.every(p => Number.isFinite(p) && p >= 0 && p <= 1), 'Invalid VAD probabilities');
  assert.equal(vad.model.revision, receipt.vad.revision);
  assert.deepEqual(vad.model.verified, receipt.vad.files);
  assert.deepEqual(vad.model.protection, defaults.vad);
  if (vad.fallback) {
    const samples = pcm.length / 2;
    assert.equal(vad.fallback, 'no_reliable_speech_but_signal_present');
    assert.equal(backend, 'C');
    assert.deepEqual(vad.detectedSeconds, []);
    assert.equal(vad.probabilityFrameSeconds, 0.01);
    assert.ok(samples >= 400 && vad.probabilities.length === 1 + Math.floor((samples - 400) / 160) &&
      vad.probabilities.every(p => p < defaults.vad.uncertainPosterior), 'VAD did not establish a negative detection');
    assert.ok(pcm.some(byte => byte !== 0), 'Digital silence cannot use the nonzero PCM fallback');
    assert.deepEqual(vad.retainedSamples, [[0, samples]]);
    assert.deepEqual(vad.skippedSamples, []);
  }
  assert.deepEqual(vad.skippedSamples.map(([start, end, reason]) => [start + from, end + from, reason]),
    plan.skipped.map(row => [row.startSample, row.endSample, row.reason]));
  const windows = raw.trim().split('\n').filter(Boolean).map(JSON.parse);
  assert.deepEqual(windows.map(row => [row.startSample, row.endSample]), plan.windows);
  assert.deepEqual([result.status, result.failedWindows], ['completed', 0]);
  if (backend === 'C') {
    assert.equal(result.response?.duration, pcm.length / 32000);
    assert.equal(result.response.model, defaults.model);
    assert.equal(result.response.text, windows.map(row => row.text).filter(text => text && text !== '<sil>').join('\n'));
    assert.equal(result.response.segments?.length, windows.filter(row => row.text && row.text !== '<sil>').length);
  }
  if (vad.fallback) assert.ok(windows.length > 0, 'Retained VAD range has no decode receipt');
  for (const row of windows) {
    assert.equal(row.status, 'recognized');
    assert.equal(typeof row.text, 'string');
    assert.ok(!row.error, 'Recognized window includes an error');
    if (backend === 'C') {
      const sample = pcm.subarray((row.startSample - from) * 2, (row.endSample - from) * 2);
      assert.equal(row.pcmSha256, sha256(sample));
      if (row.text === '') {
        assert.equal(row.inputStatus, 'decoded', 'No-word receipt lacks native decode evidence');
        assert.equal(row.error, null);
        assert.equal(row.trace?.modelError, null);
        assert.equal(row.officialResult?.text, '');
        assert.ok(row.trace.hypotheses?.[0]?.[0] && Array.isArray(row.trace.hypotheses[0][0].yseq));
        assert.ok(Number.isFinite(row.timingsSeconds?.encoder) && row.timingsSeconds.encoder > 0);
      }
    }
    if (!row.text || row.text === '<sil>') continue;
    if (backend === 'A' && row.timestampSource === 'uniform_estimate') {
      assert.ok(Array.isArray(row.trace?.alignment) && row.trace.alignment.length > 0 &&
        row.trace.alignment.every(trace => typeof trace.error === 'string' && trace.error.length > 0),
        'Uniform-estimate fallback requires a recorded alignment failure trace');
      assert.ok(Array.isArray(row.absoluteTimestamps) && row.absoluteTimestamps.length > 0,
        'Uniform-estimate fallback requires absoluteTimestamps');
      continue;
    }
    assert.equal(row.timestampSource, 'native_ctc');
    assert.ok(row.trace.alignment.length && row.trace.alignment.every(trace => trace.path[0]?.length &&
      trace.path[0].length === trace.scores[0]?.length && trace.scores[0].every(Number.isFinite)));
  }
  return { inputSha256: sha256(input), vadSha256: sha256(vadRaw) };
}

export async function journal(data) {
  return (await readFile(join(data, 'events.jsonl'), 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse);
}

export async function inventory(g, binding) {
  const { owner, media, ranges, sourceKey, processingVersion, representation } = binding;
  const recovery = await g.request('recovery?taskId=' + encodeURIComponent(owner.taskId));
  const events = await journal(g.data);
  const dispatched = new Map(events.filter(event => event.event === 'dispatched').map(event => [event.jobId, event]));
  const queued = new Map(events.filter(event => event.event === 'queued').map(event => [event.jobId, event]));
  const leases = new Map(events.filter(event => event.event === 'reserved').map(event => [event.lease, event]));
  const settled = new Map(events.filter(event => ['backend-settled', 'recovery-result-preserved'].includes(event.event))
    .map(event => [event.jobId, event]));
  const completed = [];
  const settledGaps = [];
  const attempts = [];
  // A temporary manifest validates an individual job and is never published.
  // A first encounter can have a trusted representation before its byte hash.
  const validationMedia = media.sha256 ? media : { ...media, sha256: sha256(JSON.stringify([sourceKey, representation])) };
  for (const item of recovery.jobs) {
    assert.match(item.jobId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
    const directory = join(g.data, 'jobs', item.jobId);
    const [request, wav] = await Promise.all([json(join(directory, 'request.json')), readFile(join(directory, 'upload.wav'))]);
    const from = request.startSample;
    const pcm = wav.subarray(44);
    const to = from + pcm.length / 2;
    assert.deepEqual(item.owner, owner);
    assert.deepEqual(request.owner, owner);
    assert.equal(request.jobId, item.jobId);
    assert.equal(request.originExplicit, true);
    assert.equal(request.audioSha256, sha256(wav));
    assert.ok(wav.equals(wave(pcm)), 'Stored upload must be the canonical 16 kHz PCM WAV');
    assert.ok(Number.isSafeInteger(from) && Number.isSafeInteger(to) && from < to && to - from <= windowSamplesFor(processingVersion) &&
      ranges.some(range => range.from <= from && to <= range.to), 'Upload lies outside bound analysis ranges');
    const attempt = { l0Id: item.jobId, startSample: from, endSample: to, status: item.status,
      uploadSha256: request.audioSha256, generation: dispatched.get(item.jobId)?.generation,
      instanceId: dispatched.get(item.jobId)?.instanceId };
    attempts.push(attempt);
    if (['failed', 'no-final-result'].includes(item.status) && binding.cloudGrant?.mode === 'daily') {
      const receipt = await json(join(directory,'cloud-receipt.json')).catch(error=>{
        if(error.code!=='ENOENT')throw error;
      });
      if (['completed', 'incomplete-timestamps', noWordsState,'terminal-unpriced'].includes(receipt?.state)) attempt.recoveredDaily = true;
      if (receipt?.state==='terminal-unpriced') attempt.unpriced = true;
    }
    if (!['completed', noWordsState].includes(item.status) && !attempt.recoveredDaily) continue;
    assert.ok(attempt.generation && attempt.instanceId, 'Successful job has no dispatch provenance');
    const model = modelIdentity(attempt.recoveredDaily ? {backend:'DashScope',model:cloudModel,region:cloudRegion} :
      await json(join(directory, 'model.json')));
    if (model.backend === 'C') {
      const dispatch = dispatched.get(item.jobId);
      const admitted = queued.get(item.jobId);
      assert.ok(admitted?.lease && admitted.instanceId === dispatch.instanceId);
      assert.equal(request.leaseId, admitted.lease);
      assert.deepEqual(leases.get(admitted.lease)?.owner, owner);
      const final = settled.get(item.jobId);
      assert.ok(final?.event === 'recovery-result-preserved' ||
        final?.ok === true && final.instanceId === dispatch.instanceId, 'Native decode has no successful settlement');
    }
    const provenance = await importAsr({root:join(g.data,'jobs'),owner,media:validationMedia,slices:[attempt],cloudBinding:binding});
    const entries = provenance.entries.filter(entry => entry.from < to && from < entry.to);
    assert.equal(entries[0]?.from, from);
    assert.equal(entries.at(-1)?.to, to);
    assert.ok(entries.every(entry => entry.ref?.startsWith(item.jobId)));
    const unavailable = entries.some(entry=>['failed','missing'].includes(entry.status));
    assert.ok(!unavailable || attempt.recoveredDaily, 'Completed job failed L0 validation');
    assert.ok(![...completed,...settledGaps].some(piece => piece.from < to && from < piece.to), 'Duplicate or overlapping settled jobs');
    const content = model.backend === 'DashScope' ? {} : await verifyContent(directory, from, pcm, model.backend);
    Object.assign(attempt, model, { originals: { ...provenance.source.originals[0], ...content } });
    if (attempt.recoveredDaily) attempt.status = unavailable ? 'settled-gap' : 'recovered';
    (unavailable ? settledGaps : completed).push({from,to,hash:sha256(pcm),sourceKey,processingVersion,receipt:item.jobId});
  }
  return { spent: attempts.length, completed, settledGaps, attempts };
}

