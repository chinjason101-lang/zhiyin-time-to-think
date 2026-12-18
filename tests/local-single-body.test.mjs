import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createSingleBodyTransfer, eligibleLocalSingleBody, localSingleBodyBinding, runLocalSingleBody } from '../plugin/host/local-single-body.mjs';
import { decode } from '../plugin/audio/audio-replay.mjs';
import { ffmpegPath, ffprobePath } from '../plugin/audio/gateway/config.mjs';
import { sourceIdentity } from '../plugin/audio/r3/audio.mjs';
import { processingVersion } from '../plugin/audio/r3/pipeline.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');
const bytes = Buffer.from('authorized synthetic media block');
const identity = { platform: 'bilibili', objectId: 'sandbox-test', part: '1', edition: 'v1', track: '30280', container: 'm4a', continuous: true };
const receipt = {
  identity, schema: 'dsh-r3-audio-extent/1', processingVersion, sampleRate: 16000, origin: 0,
  bytes: bytes.length, samples: 48000, etag: '"trusted-local-fixture"', encodedSha256: hash(bytes), pcm16Sha256: hash('fixture PCM'),
};
const check = signal => async () => signal.throwIfAborted();
const owner = () => ({ kind: 'ordinary', workspaceId: randomUUID(), sessionId: 'session-' + randomUUID(),
  taskId: hash(randomUUID()), assetId: hash(randomUUID()), linkIndex: 0, messageId: randomUUID(), requestId: randomUUID() });
const hasFfmpeg = Boolean(ffmpegPath && ffprobePath && existsSync(ffmpegPath) && existsSync(ffprobePath));
async function working(t) {
  const path = await mkdtemp(join(tmpdir(), 'local-single-body-'));
  t?.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

async function validTrack(directory) {
  const path = join(directory, 'fixture.m4a');
  execFileSync(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=480:sample_rate=16000:duration=4',
    '-c:a', 'aac', '-movflags', '+faststart', path], { windowsHide: true });
  const encoded = await readFile(path);
  return { encoded, extent: { ...receipt, bytes: encoded.length, encodedSha256: hash(encoded) } };
}

function trackReply(extent, stream) {
  return { length: extent.bytes, total: extent.bytes, status: 206, etag: extent.etag, stream, close() {} };
}

test('only an exact continuous Local full-axis extent enters the new path', () => {
  const item = { metadata: { identity, audioOnly: true }, openTrack() {} };
  const opts = { route: 'Local', extent: receipt };
  assert.deepEqual(eligibleLocalSingleBody(item, opts), receipt);
  assert.equal(eligibleLocalSingleBody(item, { ...opts, requested: [{ from: 8000, to: 16000 }] }), undefined);
  assert.equal(eligibleLocalSingleBody(item, { ...opts, route: 'Cloud' }), undefined);
  assert.equal(eligibleLocalSingleBody(item, { ...opts, route: { effective: 'Local', privacy: 'local_only' } }), undefined);
  assert.equal(eligibleLocalSingleBody(item, { ...opts, extent: { ...receipt, etag: 'W/"weak"' } }), undefined);
  assert.equal(eligibleLocalSingleBody({ ...item, metadata: { identity, audioOnly: false } }, opts), undefined);
  assert.equal(eligibleLocalSingleBody(item, { ...opts, extent: { ...receipt, identity: { ...identity, part: '2' } } }), undefined);
});

test('cancellation stops the outstanding body and FFmpeg before owned temporary deletion', {
  skip: !hasFfmpeg && 'requires ffmpeg and ffprobe',
}, async t => {
  const directory = await working(t), path = join(directory, 'complete.media'), part = join(directory, 'owned.part');
  const abort = new AbortController();
  const entered = Promise.withResolvers();
  let getCount = 0, bodyStopped = false;
  const transfer = createSingleBodyTransfer({ path, part, receipt, ffprobe: ffprobePath, signal: abort.signal, authorize: check(abort.signal),
    onEvent() {}, item: { async openTrack({ signal }) {
      getCount++;
      return { total: bytes.length, length: bytes.length, status: 206, etag: receipt.etag, close() {},
        stream: (async function* () {
          entered.resolve();
          try { await delay(10000, undefined, { signal }); yield bytes; }
          finally { bodyStopped = true; }
        })() };
    } } });
  const decoding = decode({ ffmpeg: ffmpegPath, input: 'pipe:0', feed: transfer.feed, spans: [32000], signal: abort.signal, consume() {} });
  const rejected = assert.rejects(decoding);
  await entered.promise;
  abort.abort(new Error('fixture-owner-cancellation'));
  await rejected;
  await transfer.close();
  assert.equal(getCount, 1);
  assert.equal(bodyStopped, true);
  assert.equal(transfer.verified(), false);
  await assert.rejects(access(path), { code: 'ENOENT' });
  await assert.rejects(access(part), { code: 'ENOENT' });
});

test('Windows exclusive-file failure leaves the preexisting file intact and launches no body', async t => {
  const directory = await working(t), path = join(directory, 'complete.media'), part = join(directory, 'owned.part');
  const signal = new AbortController().signal;
  let getCount = 0;
  await writeFile(part, 'existing owned fixture', { flag: 'wx' });
  const transfer = createSingleBodyTransfer({ path, part, receipt, ffprobe: ffprobePath, signal, authorize: check(signal),
    onEvent() {}, item: { async openTrack() { getCount++; throw Error('Unexpected GET'); } } });
  try {
    await assert.rejects(transfer.feed(signal).next(), error => error.cause?.code === 'EEXIST');
    await transfer.close();
    await assert.rejects(access(path), { code: 'ENOENT' });
    assert.equal(getCount, 0);
    assert.equal(await readFile(part, 'utf8'), 'existing owned fixture');
  } finally { await unlink(part); }
});

test('independent Windows writer reaches verified EOF while its FFmpeg feed is paused at a prior disk watermark', {
  skip: !hasFfmpeg && 'requires ffmpeg and ffprobe',
}, async t => {
  const directory = await working(t), path = join(directory, 'complete.media'), part = join(directory, 'owned.part');
  const { encoded, extent } = await validTrack(directory);
  const first = 8192, release = Promise.withResolvers(), event = [];
  const signal = AbortSignal.timeout(5000);
  let getCount = 0;
  const transfer = createSingleBodyTransfer({ path, part, receipt: extent, ffprobe: ffprobePath, signal, authorize: check(signal),
    onEvent: row => event.push(row), item: { async openTrack() {
      getCount++;
      return trackReply(extent, (async function* () {
        yield encoded.subarray(0, first);
        await release.promise;
        yield encoded.subarray(first);
      })());
    } } });
  try {
    const chunks = [];
    const reader = transfer.feed(signal);
    // The reader starts before the writer supplies bytes and must wait for the watermark.
    const initial = await reader.next();
    assert.equal(initial.done, false);
    assert.equal(initial.value.length, first);
    chunks.push(initial.value);
    assert.equal(transfer.verified(), false);
    await assert.rejects(access(path), { code: 'ENOENT' });
    release.resolve();
    // A consumer still paused on its first chunk cannot impede the download or sync.
    const verified = await transfer.complete();
    assert.equal(event.find(row => row.event === 'local-single-body-write-eof').pulled, first);
    assert.equal(verified.verified.sha256, extent.encodedSha256);
    assert.equal(hash(await readFile(path)), extent.encodedSha256);
    for await (const chunk of reader) chunks.push(chunk);
    assert.equal(hash(Buffer.concat(chunks)), extent.encodedSha256);
    assert.equal(getCount, 1);
  } finally { release.resolve(); await transfer.close(); }
  await assert.rejects(access(part), { code: 'ENOENT' });
});

test('truncation interrupts an already-open disk reader without exposing its partial body', async t => {
  const directory = await working(t), path = join(directory, 'complete.media'), part = join(directory, 'owned.part');
  const release = Promise.withResolvers(), signal = AbortSignal.timeout(5000);
  const transfer = createSingleBodyTransfer({ path, part, receipt, ffprobe: ffprobePath, signal, authorize: check(signal),
    onEvent() {}, item: { async openTrack() {
      return trackReply(receipt, (async function* () { yield bytes.subarray(0, 5); await release.promise; })());
    } } });
  try {
    const reader = transfer.feed(signal);
    assert.equal((await reader.next()).value.length, 5);
    const rejected = assert.rejects(reader.next(), error => error.cause?.code === 'media-stream-evidence-mismatch');
    release.resolve();
    await rejected;
    assert.equal(transfer.failureSignal.aborted, true);
    assert.equal(transfer.verified(), false);
    await assert.rejects(access(path), { code: 'ENOENT' });
  } finally { release.resolve(); await transfer.close(); }
  await assert.rejects(access(part), { code: 'ENOENT' });
});

test('an encoded asset verified before an ASR failure reopens for the same binding without a new GET', {
  skip: !hasFfmpeg && 'requires ffmpeg and ffprobe',
}, async t => {
  const directory = await working(t), take = owner();
  const { encoded, extent } = await validTrack(directory);
  const signal = AbortSignal.timeout(5000);
  let gets = 0;
  const recovery = { directory, receipt: extent, owner: take, authorizationVersion: 'test-positive-epoch', signal,
    ffprobe: ffprobePath, authorize: check(signal),
    async openSource() { return { metadata: { identity, audioOnly: true }, async openTrack({ range }) {
      gets++;
      if (range === 'bytes=0-0') return { ...trackReply(extent, [encoded.subarray(0, 1)]), length: 1 };
      return trackReply(extent, [encoded]);
    }, close() {} }; },
    async createRuntime() { return { async dispose() {} }; } };
  await assert.rejects(runLocalSingleBody({ ...recovery, async recognize(_runtime, source) {
    await source.singleBody.complete();
    throw Error('synthetic ASR failure after committed media');
  } }), /synthetic ASR failure/);
  const location = join(directory, 'local-single-body');
  await assert.rejects(access(join(location, 'owned-track.part')), { code: 'ENOENT' });
  await assert.rejects(access(join(location, 'audio', 'tasks', hash(take.taskId), 'closed-l0.json')), { code: 'ENOENT' });
  const result = await runLocalSingleBody({ ...recovery, async recognize(_runtime, source, verify) {
    const retained = await source.singleBody.complete();
    assert.equal(retained.path, join(location, 'verified-track.media'));
    assert.equal(hash(await readFile(retained.path)), extent.encodedSha256);
    const manifest = { coverage: 'complete', media: { samples: extent.samples, sha256Kind: 'encoded-track', sha256: extent.encodedSha256 },
      source: { sourceKey: sourceIdentity(extent.identity), processingVersion,
        mediaEvidence: { encodedSha256: extent.encodedSha256, pcm16Sha256: extent.pcm16Sha256,
          representation: { etag: extent.etag, bytes: extent.bytes } } }, entries: [{ from: 0, to: extent.samples, status: 'speech' }] };
    const decision = { manifest };
    await verify(decision);
    return decision;
  } });
  assert.equal(result.manifest.coverage, 'complete');
  assert.equal(gets, 2);
  await assert.rejects(runLocalSingleBody({ ...recovery, authorizationVersion: 'changed-epoch' }), { code: 'media-local-stream-claim-invalid' });
  assert.equal(gets, 2);
});

test('a dead owner keeps its media budget closed and removes only its private orphan', async t => {
  const directory = await working(t), privateRoot = join(directory, 'local-single-body');
  const take = owner(), signal = new AbortController().signal;
  const authorizationVersion = 'test-owner-grant-epoch';
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true });
  await once(child, 'close');
  const pid = child.pid;
  await mkdir(privateRoot);
  await writeFile(join(privateRoot, 'attempt.json'), JSON.stringify({ schema: 'dsh-local-single-body/1',
    binding: localSingleBodyBinding(take, receipt, authorizationVersion), pid }));
  const orphan = join(privateRoot, 'owned-track.part'), independent = join(directory, 'previous-verified.media');
  await writeFile(orphan, 'orphan body');
  await writeFile(independent, 'previous verified bytes');
  let opened = 0;
  await assert.rejects(runLocalSingleBody({ directory, receipt, owner: take, authorizationVersion, signal, authorize: check(signal),
    openSource() { opened++; throw Error('Unexpected network restart'); } }), { code: 'media-local-stream-interrupted' });
  assert.equal(opened, 0);
  await assert.rejects(access(orphan), { code: 'ENOENT' });
  assert.equal(await readFile(independent, 'utf8'), 'previous verified bytes');
  await access(join(privateRoot, 'attempt.json'));
});
