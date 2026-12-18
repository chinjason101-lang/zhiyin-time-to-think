import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { wave } from '../plugin/audio/audio-replay.mjs';
import { defaults } from '../plugin/audio/gateway/config.mjs';
import { sha256 } from '../plugin/audio/l0.mjs';
import { inventory, json } from '../plugin/audio/r3/inventory.mjs';
import { processingVersion } from '../plugin/audio/r3/pipeline.mjs';
import { videoPieceOwner } from '../plugin/audio/task-owner.mjs';

const modelProof = await json(new URL('../plugin/audio/gateway/model-verification.json', import.meta.url));
const scratch = tmpdir();
const samples = 2000;

async function setup(t) {
  await mkdir(scratch, { recursive: true });
  const data = await mkdtemp(join(scratch, 'local-receipt-'));
  t.after(async () => {
    assert.equal(dirname(data), scratch);
    await rm(data, { recursive: true, force: true });
  });
  const owner = videoPieceOwner({ taskId: sha256(randomUUID()), assetId: sha256('receipt'),
    kind: 'ordinary', workspaceId: randomUUID(), sessionId: 'session-' + randomUUID(),
    messageId: randomUUID(), requestId: randomUUID(), linkIndex: 0 });
  const binding = { owner, effective: 'Local', authorizationVersion: 'fixture-epoch', processingVersion,
    sourceKey: 'fixture-representation', ranges: [{ from: 0, to: samples * 4 }],
    media: { platform: 'local', id: 'receipt', version: 'test', samples: samples * 4 },
    representation: { bytes: 1000, digest: sha256('fixture') } };
  const jobs = [], events = [];
  async function add(index, kind, mutate = () => {}) {
    const jobId = randomUUID(), leaseId = randomUUID(), instanceId = randomUUID();
    const from = index * samples, to = from + samples;
    const silence = kind === 'skip';
    const text = kind === 'speech' ? 'Test words' : '';
    const pcm = Buffer.alloc(samples * 2, silence ? 0 : 1);
    const input = wave(pcm);
    const skipped = silence ? [[0, samples, 'digital_zero_and_negative_vad']] : [];
    const request = { owner, jobId, leaseId, startSample: from, audioSha256: sha256(input), originExplicit: true };
    const vad = { enabled: true, originSample: from, probabilityFrameSeconds: 0.01, detectedSeconds: [],
      probabilities: Array(11).fill(kind === 'speech' ? 0.5 : 0.01), retainedSamples: silence ? [] : [[0, samples]],
      skippedSamples: skipped, model: { revision: modelProof.vad.revision, protection: defaults.vad, verified: modelProof.vad.files },
      fallback: kind === 'empty' ? 'no_reliable_speech_but_signal_present' : null };
    const plan = { startSample: from, endSample: to, sampleRate: 16000, windows: silence ? [] : [[from, to]],
      skipped: skipped.map(([a, b, reason]) => ({ startSample: a + from, endSample: b + from, reason })) };
    const model = { backend: 'CrispASR', candidate: 'OPT-0C-R1', revision: defaults.expectedRevision,
      nativeFilesSha256: modelProof.nativeFiles, ggufSha256: modelProof.gguf.sha256,
      sourceWeightSha256: modelProof.aed.files['model.pth.tar'].sha256, precision: 'FP32', beam: 3, nbest: 1, threads: 8, batch: 1 };
    const row = { id: 'window-001', startSample: from, endSample: to, text, status: 'recognized', error: null,
      inputStatus: 'decoded', pcmSha256: sha256(pcm), timestampSource: text ? 'native_ctc' : 'unknown',
      officialResult: { text }, timingsSeconds: { encoder: 0.1 },
      trace: { modelError: null, hypotheses: [[{ yseq: text ? [1] : [] }]],
        alignment: text ? [{ path: [[1]], scores: [[-0.1]] }] : [] } };
    const result = { status: 'completed', failedWindows: 0, response: { text, model: defaults.model,
      duration: samples / 16000, segments: text ? [{}] : [] } };
    const item = { jobId, owner, status: 'completed' };
    const settled = { event: 'backend-settled', instanceId, jobId, ok: true };
    const artifacts = { request, vad, plan, row, model, result, item, settled, input, keepWindow: !silence };
    mutate(artifacts);
    const job = join(data, 'jobs', jobId);
    await mkdir(job, { recursive: true });
    for (const [name, body] of Object.entries({ request, vad, plan, model, result })) {
      await writeFile(join(job, name + '.json'), JSON.stringify(body));
    }
    await writeFile(join(job, 'upload.wav'), input);
    await writeFile(join(job, 'input.wav'), artifacts.input);
    if (artifacts.keepWindow) await writeFile(join(job, 'windows.jsonl'), JSON.stringify(row) + '\n');
    jobs.push(item);
    events.push({ event: 'reserved', instanceId, owner, lease: leaseId },
      { event: 'queued', instanceId, lease: leaseId, jobId },
      { event: 'dispatched', instanceId, jobId, generation: randomUUID() }, settled);
  }
  async function read() {
    await writeFile(join(data, 'events.jsonl'), events.map(row => JSON.stringify(row)).join('\n'));
    return inventory({ data, request: () => ({ jobs }) }, binding);
  }
  return { add, read };
}

test('native empty results in middle and tail keep their extent with speech and true VAD skips', async t => {
  const { add, read } = await setup(t);
  await add(0, 'skip');
  await add(1, 'empty');
  await add(2, 'speech');
  await add(3, 'empty');
  const first = await read();
  assert.deepEqual(first.completed.map(({ from, to }) => [from, to]), [[0, 2000], [2000, 4000], [4000, 6000], [6000, 8000]]);
  assert.deepEqual(await read(), first);
});

test('all-no-word task settles its complete coverage', async t => {
  const { add, read } = await setup(t);
  for (let i = 0; i < 4; i++) await add(i, 'empty');
  assert.equal((await read()).completed.length, 4);
});

for (const [name, mutate] of [
  ['unknown VAD fallback', f => { f.vad.fallback = 'model-load-failed'; }],
  ['invalid or missing VAD probabilities', f => { f.vad.probabilities[0] = null; }],
  ['contradictory positive VAD probability', f => { f.vad.probabilities[0] = 0.2; }],
  ['retained samples do not match', f => { f.vad.retainedSamples[0][0] = 1; }],
  ['empty without native execution', f => { f.row.inputStatus = 'insufficient_feature_samples'; }],
  ['missing native decode receipt', f => { f.keepWindow = false; }],
  ['actual native error with empty text', f => { f.row.error = 'native decode failed'; }],
  ['unknown model identity', f => { f.model.ggufSha256 = sha256('wrong'); }],
  ['mismatched PCM', f => { f.row.pcmSha256 = sha256('wrong'); }],
  ['mismatched normalized input', f => { f.input = wave(Buffer.alloc(samples * 2)); }],
  ['mismatched identity', f => { f.request.owner = { ...f.request.owner, requestId: randomUUID() }; }],
  ['mismatched input boundary', f => { f.row.endSample--; }],
  ['unconfirmed terminal settlement', f => { f.settled.ok = false; }],
  ['contradictory terminal response', f => { f.result.response.text = 'wrong'; }],
]) {
  test('rejects ' + name, async t => {
    const { add, read } = await setup(t);
    await add(0, 'empty', mutate);
    await assert.rejects(read);
  });
}

test('failed, unknown and absent settlements cannot supply coverage', async t => {
  const { add, read } = await setup(t);
  await add(0, 'empty', f => { f.item.status = 'failed'; });
  await add(1, 'empty', f => { f.item.status = 'unrecognized-state'; });
  await add(2, 'empty', f => { f.item.status = 'no-final-result'; });
  assert.deepEqual((await read()).completed, []);
});

test('rejects a duplicate settled range', async t => {
  const { add, read } = await setup(t);
  await add(0, 'empty');
  await add(0, 'empty');
  await assert.rejects(read, /Duplicate or overlapping/);
});
