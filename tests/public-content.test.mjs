import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { bindManifest, buildManifest } from '../plugin/audio/l0.mjs';
import { model, region } from '../plugin/audio/cloud/dashscope.mjs';
import { createPublicContentCache } from '../plugin/host/public-content.mjs';
import { eligibleLocalSingleBody } from '../plugin/host/local-single-body.mjs';
import { sourceIdentity } from '../plugin/audio/r3/audio.mjs';
import { sha256 } from '../plugin/host/util.mjs';

const root = resolve(tmpdir());
const media = { platform: 'bilibili', id: 'public-sample', version: 'edition', samples: 16000, sha256Kind: 'encoded-track' };
const identity = { platform: media.platform, objectId: media.id, edition: media.version, part: '1', track: '30280', container: 'm4a', continuous: true };
const metadata = { identity, audioOnly: true, usedLogin: false, accountState: 'anonymous', publiclyListed: true, durationSeconds: 1 };
const options = { effective: 'Cloud', processingVersion: 'fixture-cloud-180/1', authorize: () => true };
const owner = key => ({ kind: 'ordinary', taskId: sha256(key), assetId: sha256('content'), workspaceId: randomUUID(),
  sessionId: 'session-' + randomUUID(), messageId: randomUUID(), requestId: randomUUID(), linkIndex: 0 });

async function setup(t) {
  await mkdir(root, { recursive: true });
  const path = await mkdtemp(join(root, 'public-content-test-'));
  t.after(async () => {
    assert.equal(dirname(resolve(path)), root);
    await rm(path, { recursive: true, force: true });
  });
  const bytes = Buffer.from('immutable fixture media');
  const persisted = join(path, 'prior.media');
  await writeFile(persisted, bytes);
  const cachePath = join(path, 'media-cache');
  const cache = createPublicContentCache(cachePath);
  const representation = { bytes: bytes.length, etag: '"stable-entity"' };
  const source = { ...metadata, path: persisted, kind: 'encoded-track', bytes: bytes.length, sha256: sha256(bytes), representation };
  const firstOwner = owner('one'), secondOwner = owner('two');
  const sourceRecord = { kind: 'asr', version: 'fixture', sha256: sha256('old-private-receipt'),
    originals: [{ job: 'prior-private-job' }], processingVersion: options.processingVersion,
    analysisRanges: [{ from: 0, to: media.samples }], models: [{ backend: 'DashScope', stable: { backend: 'DashScope', model, region },
      authority: 'prior-private-policy' }] };
  const spans = [{ from: 0, to: media.samples, status: 'speech', text: 'Public content only.', ref: 'prior-private-job',
    timestampPrecision: 'word', words: [{ from: 0, to: 4000, text: 'Public', punctuation: '', unneeded: 'prior-private-attachment' },
      { from: 4500, to: 8500, text: 'content', punctuation: '' }, { from: 10000, to: 14000, text: 'only', punctuation: '.' }] }];
  const firstL0 = buildManifest({ owner: firstOwner, media: { ...media, sha256: source.sha256 }, spans, source: sourceRecord,
    chapters: [{ kind: 'ai', from: 0, to: media.samples, title: 'prior-private-question' }] });
  return { cache, cachePath, metadata, representation, source, firstOwner, secondOwner, firstL0 };
}

test('an anonymous public track hit uses only a 1-byte proof and rebinds only verified shared evidence', async t => {
  const f = await setup(t);
  let probes = 0;
  const item = { metadata, async probeTransport() { probes++; return f.representation; }, materializeTrack() { assert.fail('No media body on the second task'); } };
  assert.equal(await f.cache.reuseMedia(item, options), undefined);
  assert.equal(probes, 0);
  await f.cache.publishMedia(metadata, f.source, options);
  await f.cache.publishL0(f.source, f.firstL0, options);
  const reused = await f.cache.reuseMedia(item, options);
  assert.equal(probes, 1);
  assert.equal(reused.sha256, f.source.sha256);
  assert.equal(await readFile(reused.path, 'utf8'), await readFile(f.source.path, 'utf8'));
  const second = await f.cache.reuseL0(reused, { ...options, owner: f.secondOwner });
  assert.equal(bindManifest(second, f.secondOwner).coverage, 'complete');
  assert.throws(() => bindManifest(second, f.firstOwner), /access denied/);
  assert.equal(second.entries[0].text, 'Public content only.');
  assert.equal(second.entries[0].timestampPrecision, 'word');
  assert.deepEqual(second.entries[0].words[0], { from: 0, to: 4000, text: 'Public', punctuation: '' });
  assert.doesNotMatch(JSON.stringify(second), /prior-private|stable-entity|models|originals/);
  const [file] = await readdir(join(f.cachePath, 'l0'));
  const shared = await readFile(join(f.cachePath, 'l0', file), 'utf8');
  assert.doesNotMatch(shared, /prior-private|owner|workspace|authority|session|requestId/);
});

test('cookies, private metadata, changed identities, redo, partial ranges and wrong versions never reuse evidence', async t => {
  const f = await setup(t);
  let probes = 0;
  const item = input => ({ metadata: input, async probeTransport() { probes++; return { ...f.representation, etag: '"changed"' }; } });
  assert.equal(await f.cache.publishMedia({ ...metadata, publiclyListed: false }, f.source, options), undefined);
  await f.cache.publishMedia(metadata, f.source, options);
  await f.cache.publishL0(f.source, f.firstL0, options);
  assert.equal(await f.cache.reuseMedia(item({ ...metadata, publiclyListed: false }), options), undefined);
  assert.equal(await f.cache.reuseMedia(item({ ...metadata, usedLogin: true }), options), undefined);
  assert.equal(await f.cache.reuseMedia(item({ ...metadata, identity: { ...identity, track: 'other-track' } }), options), undefined);
  assert.equal(probes, 0);
  assert.equal(await f.cache.reuseMedia(item(metadata), options), undefined);
  assert.equal(probes, 1);
  for (const change of [{ effective: 'Local' }, { redo: true }, { processingVersion: 'different' }, { requested: [{ from: 2, to: 8000 }] }])
    assert.equal(await f.cache.reuseL0(f.source, { ...options, ...change, owner: f.secondOwner }), undefined);
  assert.equal(await f.cache.reuseL0({ ...f.source, usedLogin: true }, { ...options, owner: f.secondOwner }), undefined);
  await assert.rejects(f.cache.reuseL0(f.source, { ...options, owner: f.secondOwner, authorize: () => false }), /authorization/);
});

test('verified complete-file L0 supplies the exact extent for an ordinary new Local task', async t => {
  const f = await setup(t);
  const sourceKey = sourceIdentity({ ...identity, continuous: false, container: 'mov,mp4,m4a,3gp,3g2,mj2' });
  const pcm16Sha256 = sha256('measured-pcm');
  const { owner, entries, media: input } = f.firstL0;
  const source = { ...f.firstL0.source, sourceKey, mediaEvidence: { pcm16Sha256, encodedSha256: f.source.sha256,
    representation: { bytes: f.source.bytes, digest: f.source.sha256 } } };
  const item = { metadata, openTrack() {} };
  const complete = buildManifest({ owner, media: input, spans: entries, source });
  const partial = buildManifest({ owner, media: input, spans: entries,
    source: { ...source, analysisRanges: [{ from: 1, to: media.samples }] } });
  await f.cache.publishExtent(f.source, partial, options);
  assert.equal(await f.cache.reuseExtent(item, options), undefined);
  await f.cache.publishExtent(f.source, complete, options);
  const extent = await f.cache.reuseExtent(item, options);
  const route = { effective: 'Local', privacy: 'policy_required' };
  assert.deepEqual(eligibleLocalSingleBody(item, { route, extent }), extent);
  assert.equal(extent.pcm16Sha256, pcm16Sha256);
  assert.equal(extent.samples, media.samples);
  assert.equal(eligibleLocalSingleBody(item, { route, extent, requested: [{ from: 1, to: 8000 }] }), undefined);
  assert.equal(eligibleLocalSingleBody(item, { route: 'Cloud', extent }), undefined);
  assert.equal(await f.cache.reuseExtent({ metadata: { ...metadata, usedLogin: true } }, options), undefined);
  assert.equal(await f.cache.reuseExtent({ metadata: { ...metadata, identity: { ...identity, track: 'new' } } }, options), undefined);
  await assert.rejects(f.cache.reuseExtent(item, { authorize: () => false }), /authorization/);
  assert.doesNotMatch(JSON.stringify(extent), /owner|session|transcript|prior-private|requestId/);
});
