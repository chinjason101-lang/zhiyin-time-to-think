import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { wave } from '../plugin/audio/audio-replay.mjs';
import { ffmpegPath } from '../plugin/audio/gateway/config.mjs';
import { sha256 } from '../plugin/audio/l0.mjs';
import { runSelectedAudio, sourceIdentity } from '../plugin/audio/r3/audio.mjs';
import { mediaSelector } from '../plugin/audio/r3/media.mjs';
import { processingVersion } from '../plugin/audio/r3/pipeline.mjs';
import { MediaAccessDenied } from '../plugin/audio/r3/transport.mjs';
import { preparePublicAudioSource, verifyPublicAudioResult } from '../plugin/host/media-stream.mjs';
import { VideoSourceError } from '../plugin/sources/index.mjs';

const identity = {
  platform: 'local-media-verification', objectId: 'public-route-contract', edition: '1',
  part: '1', track: 'pcm16', container: 'wav', continuous: true,
};
const etag = '"verified-pcm16-track"';
const samples = 75 * 16000;
const pcm = Buffer.alloc(samples * 2);
for (let sample = 0; sample < samples; sample++) pcm.writeInt16LE(sample % 64 < 32 ? -1200 : 1200, sample * 2);
const encoded = wave(pcm);
const proof = {
  schema: 'dsh-r3-audio-extent/1', origin: 0, sampleRate: 16000, processingVersion,
  identity, samples, bytes: encoded.length, etag, encodedSha256: sha256(encoded), pcm16Sha256: sha256(pcm),
};
const authorization = async () => {};
const route = { effective: 'Local', privacy: 'policy_required' };
const signal = new AbortController().signal;

function scoped({ rangeEtag = etag, selected = identity, refusal, materialize = async () => {} } = {}) {
  const attempted = [];
  const address = 'https://dsh.invalid/track/' + randomUUID();
  let complete = 0, probes = 0, lastByteDelivered = false;
  const item = {
    metadata: { identity: selected, audioOnly: true, durationSeconds: 75.12 },
    async openTrack({ range, ifRange, signal }) {
      signal?.throwIfAborted();
      attempted.push({ range, ifRange });
      if (refusal) throw new VideoSourceError(refusal);
      const bounds = /^bytes=(\d+)-(\d+)$/u.exec(range);
      assert.ok(bounds);
      const start = Number(bounds[1]), end = Number(bounds[2]);
      const body = encoded.subarray(start, end + 1);
      if (end === encoded.length - 1) lastByteDelivered = true;
      return new Response(body, { status: 206, headers: {
        ETag: rangeEtag, 'Content-Range': `bytes ${start}-${end}/${encoded.length}`, 'Content-Length': String(body.length),
      } });
    },
    async probeTransport({ signal }) {
      probes++;
      const initial = await item.openTrack({ range: 'bytes=0-0', signal });
      assert.equal((await initial.arrayBuffer()).byteLength, 1);
      if (!rangeEtag.startsWith('"')) return;
      return { etag: rangeEtag, url: address, bytes: encoded.length, rangeBytes: 96 * 1024,
        async request(url, { headers, signal }) {
          assert.equal(url, address);
          await delay(4, undefined, { signal });
          return item.openTrack({ range: headers.Range, ifRange: headers['If-Range'], signal });
        },
      };
    },
    async materializeTrack(target) {
      complete++;
      await materialize(target);
      return { path: target, kind: 'encoded-track', identity: selected, bytes: encoded.length, sha256: proof.encodedSha256 };
    },
  };
  return { item, attempted, get lastByteDelivered() { return lastByteDelivered; }, get probes() { return probes; },
    get complete() { return complete; } };
}

const target = resolve(import.meta.dirname, 'test-transport-output.wav');
const options = { target, route, signal, authorize: authorization };

test('duration metadata, Cloud and partial selections stay on the ordinary complete track', async () => {
  const cases = [
    { extent: undefined },
    { extent: { ...proof, origin: 1 } },
    { extent: { ...proof, identity: { ...identity, track: 'different' } } },
    { extent: proof, route: 'Cloud' },
    { extent: proof, requested: [{ from: 640000, to: 960000 }] },
  ];
  for (const selected of cases) {
    const network = scoped();
    const acquired = await preparePublicAudioSource(network.item, { ...options, ...selected });
    assert.equal(acquired.mode, 'complete');
    assert.ok(isAbsolute(acquired.source.path));
    assert.equal(network.probes, 0);
    assert.equal(network.complete, 1);
  }
  const weak = scoped({ rangeEtag: 'W/"weak"' });
  assert.equal((await preparePublicAudioSource(weak.item, { ...options, extent: proof })).mode, 'complete');
  assert.equal(weak.probes, 1);
  assert.equal(weak.complete, 1);
});

test('a previously bound stream requires the original representation and authorization', async () => {
  const source = scoped();
  const initial = await preparePublicAudioSource(source.item, { ...options, extent: proof });
  assert.equal(initial.mode, 'stream');
  const receipt = JSON.parse(JSON.stringify(initial.receipt));
  assert.doesNotMatch(JSON.stringify(receipt), /dsh\.invalid|url|authorization/iu);
  const changed = scoped({ rangeEtag: '"changed"' });
  await assert.rejects(preparePublicAudioSource(changed.item, { ...options, receipt }), {
    code: 'media-stream-binding-changed',
  });
  assert.equal(changed.complete, 0);
  const same = scoped();
  const reopened = await preparePublicAudioSource(same.item, { ...options, receipt });
  assert.equal(reopened.mode, 'stream');
  assert.deepEqual(reopened.receipt, initial.receipt);
  assert.notEqual(reopened.source.transport.url, initial.source.transport.url);

  let authorized = true;
  const revoked = scoped();
  const acquired = await preparePublicAudioSource(revoked.item, { ...options, extent: proof, authorize: async () => authorized });
  authorized = false;
  await assert.rejects(acquired.source.transport.request(acquired.source.transport.url, {
    signal, headers: { Range: 'bytes=0-0', 'If-Range': etag },
  }), MediaAccessDenied);
  assert.equal(revoked.attempted.length, 1);
});

test('provider refusal stops the source rather than changing acquisition methods', async () => {
  const denied = scoped({ refusal: 'media-http-403' });
  await assert.rejects(preparePublicAudioSource(denied.item, { ...options, extent: proof }), {
    code: 'media-http-403',
  });
  assert.equal(denied.probes, 1);
  assert.equal(denied.attempted.length, 1);
  assert.equal(denied.complete, 0);
});

test('R3 streams a checked representation before EOF and matches the canonical complete track', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'media-stream-test-'));
  const track = join(folder, 'complete.wav');
  const network = scoped({ materialize: path => writeFile(path, encoded, { flag: 'wx' }) });
  try {
    const offer = await preparePublicAudioSource(network.item, { ...options, target: track, extent: proof });
    assert.equal(offer.mode, 'stream');
    const ranges = [{ from: 0, to: samples }];
    const submissions = [];
    const run = (selected, captures) => runSelectedAudio({
      ffmpeg: ffmpegPath, source: identity, mediaSamples: samples, requested: ranges, signal, processingVersion,
      select: mediaSelector({ ffmpeg: ffmpegPath, source: identity, mediaSamples: samples, ranges, directory: folder,
        signal, onEvent() {}, ...selected }),
      async submit(piece) {
        captures.push({ from: piece.from, to: piece.to, sha256: sha256(piece.wav), eof: network.lastByteDelivered });
        return String(captures.length);
      },
    });
    const streamed = await run({ transport: offer.source.transport, completeTransport: offer.source.completeTransport }, submissions);
    assert.equal(network.complete, 0);
    assert.equal(streamed.ranges[0].route, 'stream');
    assert.equal(submissions[0].eof, false);
    assert.equal(network.lastByteDelivered, true);
    const offlineOffer = await preparePublicAudioSource(network.item, { ...options, target: track });
    const offline = [];
    const complete = await run({ cached: { path: offlineOffer.source.path, verified: { bytes: proof.bytes, sha256: proof.encodedSha256 } },
      stream: false }, offline);
    assert.equal(complete.ranges[0].route, 'complete');
    assert.deepEqual(submissions.map(({ eof, ...piece }) => piece), offline.map(({ eof, ...piece }) => piece));
    assert.equal(streamed.ranges[0].pcm16Sha256, complete.ranges[0].pcm16Sha256);
    const result = { manifest: {
      media: { samples, sha256: streamed.ranges[0].encoded.sha256, sha256Kind: 'encoded-track' },
      source: { sourceKey: sourceIdentity(identity), processingVersion, mediaEvidence: {
        encodedSha256: streamed.ranges[0].encoded.sha256, pcm16Sha256: streamed.ranges[0].pcm16Sha256,
        representation: { etag, bytes: streamed.ranges[0].encoded.bytes },
      } },
    } };
    assert.equal(verifyPublicAudioResult(offer, result), result);
    assert.throws(() => verifyPublicAudioResult(offer, { manifest: { ...result.manifest,
      source: { ...result.manifest.source, mediaEvidence: { ...result.manifest.source.mediaEvidence, pcm16Sha256: sha256('wrong') } },
    } }), { code: 'media-stream-evidence-mismatch' });
  } finally {
    await unlink(track).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(folder);
  }
});
