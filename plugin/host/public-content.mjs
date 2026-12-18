import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { analysisRanges, maxSamples, sampleRate } from '../audio/r2/scope.mjs';
import { buildManifest } from '../audio/l0.mjs';
import { sourceIdentity } from '../audio/r3/audio.mjs';
import { processingVersion as localProcessingVersion } from '../audio/r3/pipeline.mjs';
import { digestFile } from '../audio/source.mjs';
import { model, region } from '../audio/cloud/dashscope.mjs';
import { artifact, same, sha256 } from './util.mjs';

const hash = /^[a-f0-9]{64}$/u;
const etag = /^"[\x21\x23-\x7e\x80-\xff]{1,512}"$/u;
const tracks = new Set(['bilibili', 'youtube']);
const precisions = new Set(['word', 'sentence', 'window']);
const wholeTrackLimit = 384 * 1024 * 1024;
const l0BytesLimit = 32 * 1024 * 1024;
const evidenceStates = new Set(['speech', 'silence', 'empty', 'vad_skipped', 'no_recognizable_words']);
const pathKey = value => process.platform === 'win32' ? resolve(value).toLowerCase() : resolve(value);

function qualifies(input) {
  return !!input && input.publiclyListed === true && input.accessRestricted !== true && input.usedLogin === false && input.accountState === 'anonymous' &&
    tracks.has(input.identity?.platform) && input.identity.continuous === true;
}

function representation(value) {
  if (Number.isSafeInteger(value?.bytes) && value.bytes > 0 && value.bytes <= wholeTrackLimit && etag.test(value.etag ?? ''))
    return { bytes: value.bytes, validator: sha256(value.etag) };
}

async function trustedFile(path) {
  const metadata = await lstat(path);
  if (!metadata.isFile() || pathKey(await realpath(path)) !== pathKey(path)) throw Error('Public content path changed');
  return metadata;
}

async function optionalJson(path, limit) {
  try {
    const info = await trustedFile(path);
    if (info.size < 1 || info.size > limit) return;
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function sharedWords(row) {
  if (row.timestampPrecision !== 'word' || !Array.isArray(row.words) || !row.words.length) return;
  let next = row.from;
  const words = [];
  for (const { from, to, text, punctuation } of row.words) {
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < next || to <= from || to > row.to ||
        typeof text !== 'string' || !text.trim() || !text.isWellFormed() ||
        typeof punctuation !== 'string' || !punctuation.isWellFormed()) return;
    words.push({ from, to, text, punctuation });
    next = to;
  }
  return words;
}

function contentRows(entries, samples) {
  if (!Array.isArray(entries) || !entries.length) return;
  const spans = [];
  let past = 0;
  for (const row of entries) {
    if (row.from !== past || !Number.isSafeInteger(row.to) || row.to <= past || row.to > samples ||
        !evidenceStates.has(row.status) || typeof row.text !== 'string' || !row.text.isWellFormed()) return;
    const words = sharedWords(row);
    const precision = row.timestampPrecision === 'word' && !words ? 'sentence' : row.timestampPrecision;
    spans.push({ from: row.from, to: row.to, status: row.status, text: row.text, ref: `public-content:${spans.length + 1}`,
      ...(precisions.has(precision) && { timestampPrecision: precision }), ...(words && { words }) });
    past = row.to;
  }
  if (past === samples && spans.some(row => row.status === 'speech')) return spans;
}

// New task owners are checked at the Host. Cache records contain public media
// bytes or projected evidence only, never another task, receipt, or report.
export function createPublicContentCache(root) {
  const mediaDirectory = join(root, 'media');
  const evidenceDirectory = join(root, 'l0');
  const extentDirectory = join(root, 'extents');

  async function check({ signal, authorize }) {
    signal?.throwIfAborted();
    if (typeof authorize !== 'function' || await authorize() === false) throw Error('Video task authorization is unavailable');
    signal?.throwIfAborted();
  }

  const mediaKey = (identity, current) => sha256(JSON.stringify(['public-track/1', sourceIdentity(identity), current]));
  const extentPath = identity => join(extentDirectory, sha256(sourceIdentity(identity)) + '.json');

  async function reuseExtent(item, options) {
    const metadata = item.metadata;
    if (!qualifies(metadata) || metadata.audioOnly !== true) return;
    await check(options);
    const extent = await optionalJson(extentPath(metadata.identity), 4096);
    await check(options);
    return extent;
  }

  async function publishExtent(source, manifest, options) {
    if (!qualifies(source) || source.kind !== 'encoded-track' || manifest?.schema !== 'dsh-l0/1' ||
        manifest.source?.kind !== 'asr' || manifest.sampleRate !== sampleRate || manifest.coverage !== 'complete') return;
    const { revision, ...body } = manifest;
    const { media, source: { mediaEvidence: evidence, sourceKey, analysisRanges: ranges } } = body;
    // File input records the demuxer's container name. The media receipt
    // identifies the same rendition using the extractor's container name.
    const rendition = JSON.parse(sourceIdentity(source.identity)).slice(0, 5);
    if (!Number.isSafeInteger(media.samples) || media.samples < 1 || media.samples > maxSamples ||
        !same(JSON.parse(sourceKey).slice(0, 5), rendition) || !same(ranges, analysisRanges(media.samples)) ||
        media.sha256Kind !== 'encoded-track' || media.sha256 !== source.sha256 ||
        evidence?.encodedSha256 !== source.sha256 || !hash.test(source.sha256 ?? '') ||
        !hash.test(evidence.pcm16Sha256 ?? '') || !(same(evidence.representation, source.representation) ||
          same(evidence.representation, { bytes: source.bytes, digest: source.sha256 })) ||
        !representation(source.representation) || source.bytes !== source.representation.bytes) return;
    if (revision !== sha256(JSON.stringify(body))) return;
    await check(options);
    await mkdir(extentDirectory, { recursive: true });
    if (pathKey(await realpath(extentDirectory)) !== pathKey(extentDirectory)) throw Error('Public extent directory changed');
    const path = extentPath(source.identity);
    const temporary = path + '.' + randomUUID() + '.tmp';
    const extent = {
      schema: 'dsh-r3-audio-extent/1', identity: source.identity, processingVersion: localProcessingVersion,
      sampleRate, origin: 0, samples: media.samples, bytes: source.bytes, etag: source.representation.etag,
      encodedSha256: evidence.encodedSha256, pcm16Sha256: evidence.pcm16Sha256,
    };
    try {
      await writeFile(temporary, JSON.stringify(extent), { flag: 'wx', flush: true });
      await check(options);
      await rename(temporary, path);
    } finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
  }

  async function reuseMedia(item, options) {
    const { metadata } = item;
    if (!qualifies(metadata) || metadata.audioOnly !== true || typeof item.probeTransport !== 'function') return;
    await check(options);
    // Content variants are indexed by identity. Avoid a probe when the cache is empty for this source.
    const index = join(mediaDirectory, sha256(sourceIdentity(metadata.identity)));
    try { if (!(await lstat(index)).isDirectory()) return; }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    const probe = await item.probeTransport({ signal: options.signal });
    await check(options);
    const current = representation(probe);
    if (!current) return;
    const row = await optionalJson(join(index, mediaKey(metadata.identity, current) + '.json'), 4096);
    if (!same(row?.representation, current) || !hash.test(row?.sha256 ?? '')) return;
    const path = join(index, row.sha256 + '.media');
    const info = await trustedFile(path);
    if (info.size !== current.bytes || !same(await digestFile(path, options.signal), { bytes: current.bytes, sha256: row.sha256 }))
      throw Error('Shared public audio bytes changed');
    await check(options);
    return { path, bytes: current.bytes, sha256: row.sha256, kind: 'encoded-track', identity: metadata.identity,
      usedLogin: false, accountState: 'anonymous', publiclyListed: true, durationSeconds: metadata.durationSeconds,
      representation: { bytes: current.bytes, etag: probe.etag } };
  }

  async function publishMedia(metadata, source, options) {
    if (!qualifies(metadata) || metadata.audioOnly !== true || !qualifies(source) || source.kind !== 'encoded-track' ||
        !same(metadata.identity, source.identity) || !hash.test(source.sha256 ?? '')) return;
    const current = representation(source.representation);
    if (!current || current.bytes !== source.bytes) return;
    await check(options);
    const index = join(mediaDirectory, sha256(sourceIdentity(source.identity)));
    await mkdir(index, { recursive: true });
    if (pathKey(await realpath(index)) !== pathKey(index)) throw Error('Public cache directory changed');
    const existing = await trustedFile(source.path);
    if (existing.size !== current.bytes || !same(await digestFile(source.path, options.signal), { bytes: current.bytes, sha256: source.sha256 }))
      throw Error('Shared source bytes changed');
    await check(options);
    const path = join(index, source.sha256 + '.media');
    try { await link(source.path, path); }
    catch (error) { if (error.code !== 'EEXIST') throw error; await trustedFile(path); }
    return artifact(join(index, mediaKey(source.identity, current) + '.json'), JSON.stringify({ representation: current, sha256: source.sha256 }));
  }

  function evidenceKey(source, { effective, processingVersion, requested, redo }) {
    if (redo || !qualifies(source) || !hash.test(source.sha256 ?? '') || effective !== 'Cloud' ||
        !processingVersion || requested !== undefined) return;
    const current = representation(source.representation);
    if (current && current.bytes === source.bytes)
      return sha256(JSON.stringify(['public-l0/1', mediaKey(source.identity, current), source.sha256, effective, model, region, processingVersion, 'full']));
  }

  async function publishL0(source, manifest, options) {
    const key = evidenceKey(source, options);
    if (!key || manifest?.schema !== 'dsh-l0/1' || manifest.sampleRate !== 16000 || manifest.coverage !== 'complete' ||
        manifest.source?.kind !== 'asr' || manifest.source.processingVersion !== options.processingVersion ||
        !manifest.source.models?.length || !manifest.source.models.every(row => row.backend === 'DashScope' &&
          row.stable?.backend === 'DashScope' && row.stable.model === model && row.stable.region === region) ||
        manifest.media?.sha256Kind !== 'encoded-track' || manifest.media.sha256 !== source.sha256 ||
        manifest.media.platform !== source.identity.platform || manifest.media.id !== source.identity.objectId ||
        manifest.media.version !== source.identity.edition ||
        !same(manifest.source.analysisRanges, analysisRanges(manifest.media.samples))) return;
    const { revision, ...body } = manifest;
    if (sha256(JSON.stringify(body)) !== revision) return;
    const spans = contentRows(manifest.entries, manifest.media.samples);
    if (!spans) return;
    const content = { media: { platform: manifest.media.platform, id: manifest.media.id, version: manifest.media.version,
      samples: manifest.media.samples, sha256: manifest.media.sha256, sha256Kind: 'encoded-track' }, spans };
    const serialized = JSON.stringify(content);
    if (Buffer.byteLength(serialized) + 128 > l0BytesLimit) return;
    await check(options);
    await mkdir(evidenceDirectory, { recursive: true });
    if (pathKey(await realpath(evidenceDirectory)) !== pathKey(evidenceDirectory)) throw Error('Public cache directory changed');
    return artifact(join(evidenceDirectory, key + '.json'), JSON.stringify({ content, sha256: sha256(serialized) }));
  }

  async function reuseL0(source, options) {
    const key = evidenceKey(source, options);
    if (!key) return;
    await check(options);
    const row = await optionalJson(join(evidenceDirectory, key + '.json'), l0BytesLimit);
    if (!row?.content?.media || sha256(JSON.stringify(row.content)) !== row.sha256) return;
    const { media, spans: saved } = row.content;
    const spans = contentRows(saved, media.samples);
    if (!spans || media.sha256 !== source.sha256 || media.sha256Kind !== 'encoded-track' || media.platform !== source.identity.platform ||
        media.id !== source.identity.objectId || media.version !== source.identity.edition) return;
    await check(options);
    return buildManifest({ owner: options.owner, media, spans, source: { kind: 'asr', version: 'verified-public-content/1',
      sha256: row.sha256, processingVersion: options.processingVersion, analysisRanges: analysisRanges(media.samples) } });
  }

  return { reuseMedia, publishMedia, reuseL0, publishL0, reuseExtent, publishExtent };
}
