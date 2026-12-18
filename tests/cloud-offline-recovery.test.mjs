import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { wave } from '../plugin/audio/audio-replay.mjs';
import { assessTranscript, envelope, hash, model, recoverCumulativeFormatting, region, transcriptReceipt } from '../plugin/audio/cloud/dashscope.mjs';
import { recoverSettledCloudAudio } from '../plugin/audio/cloud/offline-recovery.mjs';
import { createCloudWorkerRuntime } from '../plugin/audio/cloud/runtime.mjs';
import { bindManifest } from '../plugin/audio/l0.mjs';
import { videoPieceOwner } from '../plugin/audio/task-owner.mjs';
import { dailyBeijingWindow } from '../plugin/host/daily-policy.mjs';

const token = (text, begin_time, end_time, punctuation = '') => ({ text, begin_time, end_time, punctuation, fixed: true });
function exactReplay() {
  const first = [token('Al', 80, 140), token(' ', 140, 160), token('pha', 160, 230, '.')];
  const second = [...first, token(' ', 230, 260), token('Beta', 260, 420, '.')];
  const row = (sentence_id, end_time, text, words) =>
    ({ sentence_id, begin_time: 80, end_time, text, words, channel_id: 0, sentence_end: true });
  return {
    text: 'Alpha.  Beta.', pendingIds: [], cumulativeValid: true, invalidSentence: false, updatedFinals: 0,
    finalSentences: [row(1, 230, 'Alpha. ', first), row(2, 420, 'Alpha.  Beta.', second)],
  };
}
test('offline cumulative recovery keeps fixed lexical intervals and leaves formatting gaps untranscribed', () => {
  const result = recoverCumulativeFormatting(exactReplay(), 320000);
  assert.equal(result.formattingTokens, 2);
  assert.deepEqual(result.sentences.map(({ beginMs, endMs, words }) => ({ beginMs, endMs, words: words.length })),
    [{ beginMs: 80, endMs: 230, words: 2 }, { beginMs: 260, endMs: 420, words: 1 }]);
  assert.equal(result.sentences[1].words[0].beginMs, 260);
  assert.equal(result.sentences[1].words[0].endMs, 420);
  const synthetic = exactReplay();
  const frames = synthetic.finalSentences.map((sentence, i) => ({
    request_id: 'synthetic-english-spacing',
    output: { sentence, text: sentence.text },
    ...(i === synthetic.finalSentences.length - 1 && { usage: { duration: 20, input_tokens: 4, output_tokens: 1, total_tokens: 5 } }),
  }));
  const sse = Buffer.from(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('') + 'data: [DONE]\n\n');
  const live = transcriptReceipt(sse, 'text/event-stream', 320000);
  assert.equal(live.state, 'completed');
  assert.equal(live.precision, 'word');
  assert.equal(live.validation.formattingTokensExcluded, 2);
  assert.deepEqual(live.sentences, result.sentences);
  const rejects = [
    data => { data.pendingIds = [2]; },
    data => { data.finalSentences[0].words[0] = token('Different', 80, 140); },
    data => { data.finalSentences[1].words[3].punctuation = '!'; },
    data => { data.finalSentences[1].words[3].fixed = false; },
    data => { data.finalSentences[0].words[0] = null; },
    data => { data.finalSentences[1].words[3].begin_time = 229; },
    data => { data.finalSentences[1].end_time = 421; },
    data => { data.finalSentences[1].text += ' unaligned'; data.text = data.finalSentences[1].text; },
  ];
  for (const [index, alter] of rejects.entries()) {
    const data = structuredClone(exactReplay());
    alter(data);
    assert.throws(() => recoverCumulativeFormatting(data, 320000));
    const fallback = assessTranscript(data, 320000);
    if (index === 0) assert.equal(fallback.state, 'incomplete-timestamps');
    else {
      assert.equal(fallback.state, 'completed');
      assert.equal(fallback.precision, 'sentence');
      assert.equal(fallback.sentences.length, 1);
      assert.equal(fallback.sentences[0].wordPrecision, 'sentence');
    }
  }
});

test('append-only recovery reopens a settled daily Cloud slice without allowing another task to resend it', async () => {
  const work = tmpdir();
  const root = await mkdtemp(join(work, 'cloud-offline-recovery-test-'));
  assert.equal(dirname(root), work);
  const gateway = join(root, 'gateway');
  const taskId = hash('recovery-test-task');
  const directory = join(root, 'tasks', hash(taskId));
  const jobId = randomUUID();
  const job = join(gateway, 'jobs', jobId);
  const ledgerPath = join(gateway, 'bailian-daily.sqlite');
  const releasePolicyPath = join(root, 'released-scopes.json');
  const now = Date.parse('2026-12-13T04:00:00Z');
  const dailyWindow = dailyBeijingWindow(2_000_000_000, now);
  const quotaId = dailyWindow.id;
  let runtime;
  try {
    const owner = videoPieceOwner({
      taskId, assetId: hash('synthetic-recovery-asset'), kind: 'ordinary', workspaceId: randomUUID(), sessionId: 'session-' + randomUUID(),
      messageId: randomUUID(), requestId: randomUUID(), linkIndex: 0,
    });
    const authorizationVersion = 'test-daily-recovery-v1';
    const sourceKey = 'local-test-synthetic-source';
    const from = 640000, to = 960000;
    const ranges = [{ from, to }];
    const audio = wave(Buffer.alloc((to - from) * 2, 0x11));
    const wavSha256 = hash(audio);
    const media = { platform: 'local', id: 'test-sample', version: 'synthetic-source', samples: 1600000 };
    const representation = { digest: hash('test-encoded-source'), bytes: audio.length };
    const cloudGrant = { mode: 'daily', windowId: quotaId, ranges, authorizationVersion, sourceKey,
      ownerSha256: hash(JSON.stringify(owner)) };
    const binding = { owner, effective: 'Cloud', origin: { sha256: hash('origin-fixture') }, cloudGrant,
      authorizationVersion, sourceKey, ranges, media, representation };
    const marker = { backend: 'DashScope', region, model, mode: 'live', protocol: 'sse', jobId, from, to,
      billingScope: 'daily', quotaId, wavSha256, encodedSha256: representation.digest, pcmSha256: hash(audio.subarray(44)) };
    const transport = { destination: 'official-https', status: 200, type: 'text/event-stream',
      requestSha256: hash(envelope(audio)), responseSha256: hash('synthetic'),
      tls: { verified: true, protocol: 'TLSv1.3', certificateSha256: hash('synthetic') } };
    const usage = { duration: 20, input_tokens: 4, output_tokens: 1, total_tokens: 5 };
    const receipt = { ...marker, ...transport, requestId: 'synthetic-credential-proof', usage,
      state: 'incomplete-timestamps', estimateNanoCny: 5900, replay: exactReplay() };
    const files = {
      'request.json': JSON.stringify({ owner, jobId, originExplicit: true, startSample: from, audioSha256: wavSha256, uploadedFile: 'upload.wav' }),
      'cloud-attempt.json': JSON.stringify(marker), 'cloud-transport-sse.json': JSON.stringify(transport),
      'cloud-receipt.json': JSON.stringify(receipt), 'result.json': JSON.stringify({ status: 'failed' }), 'upload.wav': audio,
    };
    await mkdir(job, { recursive: true });
    await mkdir(directory, { recursive: true });
    await mkdir(join(gateway, 'task-bindings'));
    await writeFile(releasePolicyPath, JSON.stringify({ cloudDaily: { enabled: true, estimateCeilingNanoCny: 2_000_000_000 } }));
    await writeFile(join(gateway, 'task-bindings', hash(taskId) + '.json'), JSON.stringify({ taskDirectory: directory, binding }));
    await Promise.all(Object.entries(files).map(([name, bytes]) => writeFile(join(job, name), bytes)));
    const scope = hash(JSON.stringify([owner, authorizationVersion, sourceKey, from, to]));
    const state = new DatabaseSync(ledgerPath);
    try {
      state.exec('CREATE TABLE attempts(scope TEXT PRIMARY KEY, quota TEXT NOT NULL, state TEXT NOT NULL, row TEXT NOT NULL);');
      const row = { jobId, owner, sourceKey, authorizationVersion, from, to, wavSha256,
        quotaId, state: receipt.state, status: receipt.status, requestId: receipt.requestId, usage, estimateNanoCny: receipt.estimateNanoCny };
      state.prepare('INSERT INTO attempts VALUES (?,?,?,?)').run(scope, quotaId, receipt.state, JSON.stringify(row));
    } finally { state.close(); }
    const originalLedger = hash(await readFile(ledgerPath));
    const expectedReceiptSha256 = hash(files['cloud-receipt.json']);
    const args = { audioRoot: root, taskId, owner, jobId, expectedReceiptSha256, authorize: async () => {} };
    const open = await recoverSettledCloudAudio({ ...args, readOnly: true });
    assert.deepEqual(await readdir(directory), []);
    assert.equal(open.supplement.originalSettlement.state, 'incomplete-timestamps');
    assert.equal(open.supplement.recovery.recoveredWords, 3);

    const first = await recoverSettledCloudAudio(args);
    const mtime = (await stat(first.path, { bigint: true })).mtimeNs;
    const second = await recoverSettledCloudAudio(args);
    assert.deepEqual(first, second);
    assert.equal((await stat(second.path, { bigint: true })).mtimeNs, mtime);
    assert.equal(hash(await readFile(ledgerPath)), originalLedger);
    assert.deepEqual((await readdir(directory)).sort(),
      ['cloud-recovered-l0-' + jobId + '.json', 'cloud-recovery-' + jobId + '.json'].sort());
    const records = bindManifest(first.manifest, owner).page({ from, to, budget: 2000 }).records;
    assert.deepEqual(records.map(row => row.status), ['empty', 'speech', 'empty', 'speech', 'empty']);
    for (const [name, bytes] of Object.entries(files)) assert.equal(hash(await readFile(join(job, name))), hash(bytes));
    await assert.rejects(recoverSettledCloudAudio({ ...args, expectedReceiptSha256: hash('wrong') }), /receipt changed/);
    await assert.rejects(recoverSettledCloudAudio({ ...args, authorize: async () => false }), /task authority/);

    runtime = await createCloudWorkerRuntime({
      data: gateway, cloud: { workspace: 'synthetic', credentialDirectory: root, credentialPowerShell: process.execPath, mode: 'daily',
        enabled: true, releasePolicyPath, window: dailyWindow },
    }, {
      clock: () => now,
      credentialReader: async () => 'fixture-key-not-sent',
      transportFactory: () => () => { throw Error('No network call may occur'); },
    });
    const worker = runtime.launch('recovery-dedupe-check', () => {});
    const retryJobId = randomUUID();
    const retryJob = join(gateway, 'jobs', retryJobId);
    await mkdir(retryJob, { recursive: true });
    await writeFile(join(retryJob, 'request.json'), JSON.stringify({ owner, jobId: retryJobId, originExplicit: true, startSample: from, audioSha256: wavSha256, uploadedFile: 'upload.wav' }));
    await writeFile(join(retryJob, 'upload.wav'), audio);
    try {
      await assert.rejects(
        worker.run(retryJobId, { directory: retryJob, startSample: from, signal: new AbortController().signal }),
        /already covers this audio/,
      );
    } finally { await worker.stop(); }
  } finally {
    runtime?.close();
    await rm(root, { recursive: true, force: true });
  }
});
