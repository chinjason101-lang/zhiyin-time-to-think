import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { link, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { bindManifest, importAsr, saveManifest, sha256 } from '../l0.mjs';
import { chooseAudio } from '../r2/captions.mjs';
import { analysisRanges, selectedEvidence } from '../r2/scope.mjs';
import { runSelectedAudio, sourceIdentity } from './audio.mjs';
import { json, ownerIdentity } from './inventory.mjs';
import { mediaSelector } from './media.mjs';
import { cloudPlannerVersion, isCloudPlanner, windowSamplesFor } from '../cloud/limits.mjs';
import { noWordsState } from '../cloud/rejection.mjs';

export const processingVersion = 'opt-1c-r3/pcm16-outer45-fireredvad-18-22-native-ctc/1';
export async function writeJson(path, value) {
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', flush: true });
    await link(temp, path);
  } finally { await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
}

const digest = /^[0-9a-f]{64}$/;
const strongEtag = /^"[^"\r\n]+"$/;
const digestFields = { 'encoded-track': 'encodedSha256', 'normalized-pcm16': 'pcm16Sha256' };
const gates = new WeakMap();

function mediaBasis({ platform, id, version, samples }) {
  return { platform, id, version, samples };
}

function claim(media) {
  const field = Object.hasOwn(digestFields, media.sha256Kind) ? digestFields[media.sha256Kind] : undefined;
  if (!field && media.sha256 === undefined && media.sha256Kind === undefined) return {};
  assert.ok(field && digest.test(media.sha256), 'ASR media SHA-256 requires an explicit digest kind');
  return { [field]: media.sha256 };
}

function representationFor({ cached, transport, completeTransport }) {
  const inputs = [transport, completeTransport].filter(Boolean);
  if (cached) {
    assert.ok(digest.test(cached.verified?.sha256), 'Unverified encoded cache digest');
    assert.ok(cached.etag === undefined || strongEtag.test(cached.etag), 'Invalid cache ETag');
    // When an immutable cache is supplied it is the only media used by this run.
    return { bytes: cached.verified.bytes, ...(cached.etag ? { etag: cached.etag } : { digest: cached.verified.sha256 }) };
  }
  const first = inputs[0];
  assert.ok(first && strongEtag.test(first.etag), 'Unverified transport ETag');
  assert.ok(inputs.every(input => input.bytes === first.bytes && input.etag === first.etag), 'Fallback representation changed');
  return { bytes: first.bytes, etag: first.etag };
}

async function optionalJson(path) {
  return json(path).catch(error => { if (error.code !== 'ENOENT') throw error; return undefined; });
}

async function writeOrRead(path, value) {
  try { await writeJson(path, value); return value; }
  catch (error) { if (error.code !== 'EEXIST') throw error; return json(path); }
}

function verifyClaims(evidence, expected) {
  for (const [field, value] of Object.entries(expected)) {
    assert.equal(evidence[field], value, `${field} differs from the trusted media digest`);
  }
}

async function prepareMediaEvidence(options, binding) {
  const { taskDirectory, media, cached } = options;
  const observedPath = join(taskDirectory, 'media-evidence.json');
  const expected = claim(media);
  const old = await writeOrRead(join(taskDirectory, 'binding.json'), binding);
  assert.deepEqual({ ...old, media: mediaBasis(old.media) }, binding, 'Task owner, media, representation or analysis contract changed');
  const legacy = old.media.sha256;
  assert.ok(legacy === undefined || digest.test(legacy), 'Invalid historical media digest');
  const observed = await optionalJson(observedPath);
  if (observed) {
    assert.deepEqual(observed.representation, binding.representation, 'Stored media evidence representation changed');
    assert.ok(Object.values(digestFields).every(field => digest.test(observed[field])), 'Invalid stored media evidence');
    verifyClaims(observed, expected);
  }
  for (const field of Object.values(digestFields)) {
    const path = join(taskDirectory, `${field}.json`);
    const previous = expected[field] === undefined ? await optionalJson(path) : await writeOrRead(path, expected[field]);
    if (previous === undefined) continue;
    assert.ok(digest.test(previous), 'Invalid stored media claim');
    assert.equal(expected[field] ?? previous, previous, `${field} changed for this task`);
    expected[field] = previous;
  }
  if (observed) verifyClaims(observed, expected);
  const encodedSha256 = observed?.encodedSha256 ?? expected.encodedSha256 ?? cached?.verified.sha256;
  if (cached && encodedSha256) assert.equal(cached.verified.sha256, encodedSha256, 'Encoded cache SHA-256 mismatch');
  return { encodedSha256, async confirm(audio) {
    const first = audio.ranges[0];
    const evidence = { representation: binding.representation, encodedSha256: first.encoded.sha256,
      pcm16Sha256: first.pcm16Sha256 };
    assert.ok(audio.ranges.every(range => range.encoded.sha256 === evidence.encodedSha256 &&
      range.pcm16Sha256 === evidence.pcm16Sha256), 'Selected ranges use different source bytes');
    verifyClaims(evidence, expected);
    if (legacy) assert.ok([evidence.encodedSha256, evidence.pcm16Sha256].includes(legacy), 'Historical media digest matched neither verified domain');
    assert.deepEqual(await writeOrRead(observedPath, evidence), evidence, 'Verified media content changed for this task');
    return evidence;
  } };
}

export function createAudioEntry(gateway) {
  if (!gates.has(gateway)) gates.set(gateway, { tail: Promise.resolve(), current: new Map() });
  const gate = gates.get(gateway);
  return async function analyze(input) {
    await input.authorize();
    const owner = ownerIdentity(input.owner);
    const { media, requested, signal, language, captions, saveCaption } = input;
    const track = ['platform', 'objectId', 'part', 'edition', 'track', 'container'].map(key => input.source?.[key]);
    const offered = input.cached ?? input.transport ?? input.completeTransport;
    const signature = sha256(JSON.stringify([owner, media, language, track, input.authorizationVersion, input.effective, offered?.etag,
      offered?.verified ?? offered?.bytes,
      analysisRanges(media.samples, requested)]));
    const active = gate.current.get(owner.taskId);
    if (active) {
      assert.equal(active.signature, signature, 'Active audio task identity or scope changed');
      return active.result;
    }
    const choose = async () => {
      signal.throwIfAborted();
      const candidate = await verifiedExisting(input, owner);
      if (candidate) return candidate;
      return chooseAudio({ owner, media, requested, signal, language, captions, saveCaption,
        acquire() {
          // The Host owns persistent order. This gate covers the entire ASR phase.
          const active = gate.tail.then(() => {
            gateway.assertAvailable();
            return processAudio(gateway, { ...input, owner });
          });
          gate.tail = active.catch(() => {});
          return active;
        },
      });
    };
    const result = choose().finally(() => gate.current.delete(owner.taskId));
    gate.current.set(owner.taskId, { signature, result });
    return result;
  };
}

async function verifiedExisting(input, owner) {
  const { media, existing, signal, requested } = input;
  const candidate = await existing?.();
  signal.throwIfAborted();
  if (!candidate?.closed) return;
  const { revision, ...record } = candidate.manifest;
  assert.ok(record.schema === 'dsh-l0/1' && record.sampleRate === 16000 &&
    sha256(JSON.stringify(record)) === revision, 'Cached L0 integrity mismatch');
  bindManifest(candidate.manifest, owner);
  if (JSON.stringify(mediaBasis(record.media)) !== JSON.stringify(mediaBasis(media))) return;
  if (record.source.processingVersion === processingVersion || isCloudPlanner(record.source.processingVersion)) {
    const evidence = record.source.mediaEvidence;
    if (!evidence || !input.source || record.source.sourceKey !== sourceIdentity(input.source) ||
        JSON.stringify(evidence.representation) !== JSON.stringify(representationFor(input))) return;
    verifyClaims(evidence, claim(media));
    if (input.cached) verifyClaims(evidence, { encodedSha256: input.cached.verified.sha256 });
    assert.equal(record.media.sha256Kind, 'encoded-track');
    assert.equal(record.media.sha256, evidence.encodedSha256);
    assert.ok(Object.values(digestFields).every(field => digest.test(evidence[field])), 'Invalid cached media evidence');
  } else if (record.media.sha256Kind !== media.sha256Kind || record.media.sha256 !== media.sha256) return;
  const ranges = analysisRanges(media.samples, requested);
  try { selectedEvidence(candidate.manifest, owner, ranges); }
  catch { return; }
  return { ...candidate, ranges, route: 'verified-l0' };
}

async function processAudio(g, options) {
  const { ffmpeg, owner, media, source, requested, signal, directory, taskDirectory, authorizationVersion, effective, cloudGrant, origin } = options;
  signal.throwIfAborted();
  const ranges = analysisRanges(media.samples, requested);
  const bindingPath = join(taskDirectory, 'binding.json');
  const existing = await optionalJson(bindingPath);
  const longCloud = effective === 'Cloud' && cloudGrant?.mode === 'daily';
  const version = existing?.processingVersion ?? (longCloud ? cloudPlannerVersion(options.cloudWindowSeconds) : processingVersion);
  assert.ok(version === processingVersion || longCloud && isCloudPlanner(version), 'Unknown task ASR processing contract');
  // Server v1 accepts an absolute start of at most 960,000,000 samples.
  if (ranges.some(range => range.from > 960000000 || range.to > 960000000 + windowSamplesFor(version))) {
    throw new Error('Requested range exceeds frozen Gateway absolute origin limit');
  }
  assert.equal(source.platform, media.platform);
  assert.equal(source.objectId, media.id);
  assert.equal(source.edition, media.version);
  const sourceKey = sourceIdentity(source);
  const representation = representationFor(options);
  assert.ok(Number.isSafeInteger(representation.bytes) && representation.bytes > 0, 'Unverified media extent');
  const binding = { owner, media: mediaBasis(media), ranges, sourceKey, processingVersion: version, representation,
    authorizationVersion, effective, ...(origin && { origin }), ...(cloudGrant && { cloudGrant }) };
  await mkdir(taskDirectory, { recursive: true });
  await mkdir(directory);
  const mediaEvidence = await prepareMediaEvidence(options, binding);
  const taskIndex = join(g.data, 'task-bindings');
  await mkdir(taskIndex, { recursive: true });
  const taskRecord = { taskDirectory: resolve(taskDirectory), binding };
  assert.deepEqual(await writeOrRead(join(taskIndex, sha256(owner.taskId) + '.json'), taskRecord), taskRecord,
    'Gateway task binding or evidence directory changed');
  const trace = [];
  const startNs = process.hrtime.bigint();
  const statusFile = join(taskDirectory, 'notifications.jsonl');
  const notified = new Set((await readFile(statusFile, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return '';
  })).trim().split('\n').filter(Boolean).map(line => JSON.parse(line).key));
  function event(name, fields = {}) {
    const { event: _, ms: ignored, ...payload } = fields;
    const row = { event: name, ms: Number(process.hrtime.bigint() - startNs) / 1e6, ...payload };
    trace.push(row);
    appendFileSync(join(directory, 'trace.jsonl'), JSON.stringify(row) + '\n');
    if (['network-interrupted', 'network-recovered', 'stream-fallback', 'failed-released', 'settlement-unconfirmed'].includes(name)) {
      const phase = fields.stage ?? (name === 'stream-fallback' ? 'stream' : 'task');
      const key = JSON.stringify([owner.taskId, phase, name]);
      if (!notified.has(key)) {
        appendFileSync(statusFile, JSON.stringify({ key, owner, phase, ...row }) + '\n', { flush: true });
        notified.add(key);
      }
    }
    options.onEvent?.(row);
  }
  event('task-acquired');
  const result = await g.run(binding, { ...options, onEvent: event }, async (recovery, submit, inventory) => {
    const select = mediaSelector({ ...options, ranges, mediaSamples: media.samples, onEvent: event,
      encodedSha256: mediaEvidence.encodedSha256 });
    const audio = await runSelectedAudio({ ffmpeg, source, mediaSamples: media.samples, requested: ranges,
      select, signal, processingVersion: version, recovery, submit, onEvent: row => event(row.event, row) });
    const ledger = await inventory();
    const slices = audio.ranges.flatMap(range => range.slices.map(slice => {
      const attempt = ledger.attempts.find(row => row.l0Id === slice.receipt &&
        ['completed', 'recovered', 'settled-gap', noWordsState].includes(row.status));
      assert.ok(attempt && attempt.startSample === slice.from && attempt.endSample === slice.to);
      return attempt;
    }));
    assert.equal(slices.length, ledger.completed.length + ledger.settledGaps.length, 'Stored settlements differ from the processed partition');
    if (effective === 'Local') assert.ok(slices.every(slice => ['C', 'A'].includes(slice.backend)));
    const evidence = await mediaEvidence.confirm(audio);
    const verifiedMedia = { ...mediaBasis(media), sha256: evidence.encodedSha256, sha256Kind: 'encoded-track' };
    const imported = await importAsr({root:join(g.data,'jobs'),slices,owner,media:verifiedMedia,cloudBinding:binding});
    const { revision, ...record } = imported;
    record.source = { ...record.source, sourceKey, analysisRanges: ranges, processingVersion: version, mediaEvidence: evidence,
      parts: audio.ranges.map(({ from, to, digest, encoded }) => ({ from, to, digest, encoded })),
      models: slices.map(({ l0Id, backend, stable, instanceId, generation, originals }) =>
        ({l0Id,backend,stable,instanceId,generation,inputSha256:originals.inputSha256,vadSha256:originals.vadSha256,
          ...(originals.recovery&&{recovery:originals.recovery})})) };
    const manifest = { ...record, revision: sha256(JSON.stringify(record)) };
    selectedEvidence(manifest,owner,ranges,{allowIncomplete:effective==='Cloud'});
    const path = join(directory, 'l0.json');
    return { ...audio, spent: ledger.spent, attempts: ledger.attempts, path, manifest, trace,
      route: 'asr', startNs: String(startNs) };
  });
  await options.authorize();
  if (options.beforeCommit) {
    await options.beforeCommit(result);
    await options.authorize();
  }
  signal.throwIfAborted();
  await saveManifest(result.path, result.manifest);
  const endNs = process.hrtime.bigint();
  event('l0-ready');
  event('task-released');
  return { ...result, endNs: String(endNs) };
}
