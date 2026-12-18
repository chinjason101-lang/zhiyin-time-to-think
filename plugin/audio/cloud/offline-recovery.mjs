// Copyright (c) 2026 chinjason101-lang
// SPDX-License-Identifier: SUL-1.0

// Generic offline recovery for settled DashScope receipts with incomplete timestamps.
// Uses only verified on-disk evidence and never triggers a duplicate paid request.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildManifest } from '../l0.mjs';
import { selectedEvidence } from '../r2/scope.mjs';
import { writeJson } from '../r3/pipeline.mjs';
import { videoPieceOwner } from '../task-owner.mjs';
import { canonicalSamples, envelope, hash, model, region, recoverCumulativeFormatting } from './dashscope.mjs';

const digest = /^[a-f0-9]{64}$/u;
const jobKey = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const json = bytes => JSON.parse(bytes.toString('utf8'));
const shaOfJson = value => hash(JSON.stringify(value, null, 2) + '\n');

async function append(path, value) {
  let bytes = await readFile(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (!bytes) {
    try { await writeJson(path, value); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    bytes = await readFile(path);
  }
  const sha256 = hash(bytes);
  assert.equal(sha256, shaOfJson(value), 'Existing offline Cloud evidence differs');
  return { path, sha256 };
}

function readSettledLedger(path, scope) {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return db.prepare('SELECT quota,state,row FROM attempts WHERE scope = ?').get(scope); }
  finally { db.close(); }
}

export async function recoverSettledCloudAudio({
  audioRoot, taskId, owner, jobId, expectedReceiptSha256, signal, authorize, readOnly = false,
}) {
  assert.ok(typeof authorize === 'function' && isAbsolute(audioRoot) && digest.test(taskId) &&
    jobKey.test(jobId) && digest.test(expectedReceiptSha256), 'Exact task, job and original reviewed Cloud receipt are required');
  const check = async () => {
    signal?.throwIfAborted();
    assert.notEqual(await authorize(), false, 'Cloud recovery is outside the current task authority');
    signal?.throwIfAborted();
  };
  await check();
  const identity = videoPieceOwner({ ...owner, taskId });
  assert.equal(owner.taskId, taskId);
  const gateway = join(audioRoot, 'gateway');
  const taskDirectory = join(audioRoot, 'tasks', hash(taskId));
  const jobDirectory = join(gateway, 'jobs', jobId);
  const bindingBytes = await readFile(join(gateway, 'task-bindings', hash(taskId) + '.json'));
  const task = json(bindingBytes);
  const binding = task.binding;
  assert.equal(resolve(task.taskDirectory), resolve(taskDirectory), 'Task directory differs from the trusted audio root');
  assert.deepEqual(binding.owner, identity);
  assert.equal(binding.effective, 'Cloud');
  assert.ok(digest.test(binding.representation?.digest));
  const { cloudGrant, sourceKey, authorizationVersion, media, representation } = binding;
  assert.equal(cloudGrant?.mode, 'daily');
  await check();

  const files = ['request.json', 'cloud-attempt.json', 'cloud-transport-sse.json', 'cloud-receipt.json', 'result.json', 'upload.wav'];
  const loaded = await Promise.all(files.map(name => readFile(join(jobDirectory, name))));
  const [requestBytes, intentBytes, transportBytes, receiptBytes, resultBytes, audio] = loaded;
  assert.equal(hash(receiptBytes), expectedReceiptSha256, 'Original reviewed Cloud receipt changed');
  const request = json(requestBytes), marker = json(intentBytes), transport = json(transportBytes), receipt = json(receiptBytes);
  const from = request.startSample;
  const samples = canonicalSamples(audio);
  const to = from + samples;
  const ranges = [{ from, to }];
  assert.deepEqual(request.owner, identity);
  assert.equal(request.jobId, jobId);
  assert.equal(request.originExplicit, true);
  assert.equal(request.audioSha256, hash(audio));
  assert.equal(request.uploadedFile, 'upload.wav');
  assert.deepEqual(json(resultBytes), { status: 'failed' });
  for (const [key, value] of Object.entries({ ...marker, ...transport })) assert.deepEqual(receipt[key], value);
  assert.ok(receipt.destination === 'official-https' && receipt.status === 200 && receipt.type?.startsWith('text/event-stream') &&
    receipt.tls?.verified === true && /^TLSv1\.[23]$/u.test(receipt.tls.protocol) && digest.test(receipt.tls.certificateSha256) &&
    /^[A-Za-z0-9_-]{1,160}$/u.test(receipt.requestId) && digest.test(receipt.responseSha256));
  assert.equal(receipt.requestSha256, hash(envelope(audio)));
  assert.equal(receipt.state, 'incomplete-timestamps');
  const usage = receipt.usage;
  assert.ok(Object.values(usage).every(value => Number.isSafeInteger(value) && value >= 0));
  assert.equal(usage.total_tokens, usage.input_tokens + usage.output_tokens);
  assert.equal(receipt.estimateNanoCny, usage.input_tokens * 800 + usage.output_tokens * 2700);

  const ledgerKey = hash(JSON.stringify([identity, authorizationVersion, sourceKey, from, to]));
  const ledger = readSettledLedger(join(gateway, 'bailian-daily.sqlite'), ledgerKey);
  assert.equal(ledger?.state, receipt.state);
  const paid = JSON.parse(ledger.row);
  assert.equal(paid.jobId, jobId);
  assert.equal(paid.requestId, receipt.requestId);

  const recovered = recoverCumulativeFormatting(receipt.replay, samples);
  const offset = ms => from + ms * 16;
  const spans = [];
  let cursor = from;
  function gap(limit) {
    if (limit > cursor) spans.push({ from: cursor, to: limit, status: 'empty', text: '', ref: jobId, reason: 'provider-no-transcript' });
  }
  for (const sentence of recovered.sentences) {
    const start = offset(sentence.beginMs), end = offset(sentence.endMs);
    gap(start);
    spans.push({
      from: start, to: end, status: 'speech', text: sentence.text, timestampPrecision: 'word',
      words: sentence.words.map(word => ({ ...word, from: offset(word.beginMs), to: offset(word.endMs) })),
      ref: `${jobId}:${sentence.sentenceId}`, alignment: 'dashscope-fixed-ms',
      alignmentSource: sentence.alignmentSource,
    });
    cursor = end;
  }
  gap(to);

  const hashes = { taskBinding: hash(bindingBytes), ...Object.fromEntries(files.map((name, i) => [name, hash(loaded[i])])) };
  const supplement = {
    schema: 'dsh-video-cloud-offline-recovery/1', owner: identity, authorizationVersion, sourceKey,
    selected: ranges, originalJobId: jobId,
    originalSettlement: {
      state: ledger.state, status: 200, requestId: receipt.requestId, usage, estimateNanoCny: receipt.estimateNanoCny,
      ledgerKey, ledgerRowSha256: hash(ledger.row), requestSha256: receipt.requestSha256, responseSha256: receipt.responseSha256,
    },
    sourceProof: { providerEvidence: 'retained-final-sse-projection', originals: hashes },
    recovery: {
      method: 'strict-cumulative-fixed-word-formatting/1', textCoverage: 'complete', timestampPrecision: 'word',
      formattingTokensExcluded: recovered.formattingTokens, recoveredWords: recovered.sentences.reduce((n, row) => n + row.words.length, 0),
      speechRanges: spans.filter(row => row.status === 'speech').map(({ from: a, to: b }) => ({ from: a, to: b })),
      untranscribedRanges: spans.filter(row => row.status === 'empty').map(({ from: a, to: b }) => ({ from: a, to: b })),
      supplierRequests: 0,
    },
  };
  const manifest = buildManifest({
    owner: identity, media: { ...media, sha256: representation.digest, sha256Kind: 'encoded-track' }, spans,
    source: {
      kind: 'asr', version: 'stage2-l0/cloud-offline-recovery/1', sha256: shaOfJson(supplement),
      analysisRanges: ranges, sourceKey, models: [{ backend: 'DashScope', l0Id: jobId, model, region }],
      recovery: { originalJobId: jobId, supplementSha256: shaOfJson(supplement), state: 'recovered-from-settled-receipt' },
    },
  });
  selectedEvidence(manifest, identity, ranges);
  await check();
  if (readOnly) return { manifest, supplement };
  const proof = await append(join(taskDirectory, 'cloud-recovery-' + jobId + '.json'), supplement);
  await check();
  const output = await append(join(taskDirectory, 'cloud-recovered-l0-' + jobId + '.json'), manifest);
  await check();
  return { ...output, manifest, supplement: proof, backend: 'DashScope', route: 'cloud-offline-recovery', closed: true };
}
