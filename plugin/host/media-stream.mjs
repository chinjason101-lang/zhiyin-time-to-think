import { isAbsolute } from 'node:path';
import { maxSamples, analysisRanges, sampleRate } from '../audio/r2/scope.mjs';
import { sourceIdentity } from '../audio/r3/audio.mjs';
import { processingVersion } from '../audio/r3/pipeline.mjs';
import { MediaAccessDenied } from '../audio/r3/transport.mjs';
import { VideoSourceError } from '../sources/index.mjs';

const extentSchema = 'dsh-r3-audio-extent/1';
const strongEtag = /^"[\x21\x23-\x7e\x80-\xff]{1,512}"$/u;
const digest = /^[a-f0-9]{64}$/u;
const transportAddress = /^https:\/\/dsh\.invalid\/track\/[a-f0-9-]{36}$/u;

function sameIdentity(a, b) {
  try { return sourceIdentity(a) === sourceIdentity(b); }
  catch { return false; }
}

function matchesExtent(extent, identity) {
  return extent?.schema === extentSchema && extent.processingVersion === processingVersion &&
    extent.sampleRate === sampleRate && extent.origin === 0 &&
    Number.isSafeInteger(extent.samples) && extent.samples > 0 && extent.samples <= maxSamples &&
    Number.isSafeInteger(extent.bytes) && extent.bytes > 0 && strongEtag.test(extent.etag ?? '') &&
    digest.test(extent.encodedSha256 ?? '') && digest.test(extent.pcm16Sha256 ?? '') &&
    sameIdentity(identity, extent.identity);
}

function receiptFor(identity, extent) {
  return Object.freeze({
    schema: extentSchema, identity: Object.freeze({ ...identity }),
    processingVersion, sampleRate, origin: 0,
    samples: extent.samples, bytes: extent.bytes, etag: extent.etag,
    encodedSha256: extent.encodedSha256, pcm16Sha256: extent.pcm16Sha256,
  });
}

export function publicAudioStreamReceipt(item, { route, extent } = {}) {
  const effective = typeof route === 'string' ? route : route?.effective ?? route?.route;
  const identity = item?.metadata?.identity;
  if (effective !== 'Local' || route?.privacy === 'local_only' || item?.metadata?.audioOnly !== true ||
      identity?.continuous !== true || !matchesExtent(extent, identity)) return;
  return receiptFor(identity, extent);
}

// An extent must come from a trusted measurement of this very representation
// or an equally precise, independently verified sample contract. A resumed
// receipt keeps the same representation across the media and L0 phases.
export async function preparePublicAudioSource(item, {
  target, route, requested, signal, authorize, extent, receipt, pilot,
} = {}) {
  if (typeof authorize !== 'function' || !isAbsolute(target ?? '')) throw new TypeError('Trusted media target and authorization required');
  const check = async current => {
    signal?.throwIfAborted();
    current?.throwIfAborted();
    if (await authorize() === false) throw new VideoSourceError('media-task-authorization-denied');
    signal?.throwIfAborted();
    current?.throwIfAborted();
  };
  await check();
  if (route?.privacy === 'local_only') throw new VideoSourceError('video-egress-forbidden');
  const effective = typeof route === 'string' ? route : route?.effective ?? route?.route;
  const identity = item?.metadata?.identity;
  try { sourceIdentity(identity); }
  catch { throw new VideoSourceError('site-video-identity-mismatch'); }

  async function complete() {
    if (receipt) throw new VideoSourceError('media-stream-binding-changed');
    await check();
    const whole=effective==='Cloud'&&identity.platform==='bilibili'&&item.metadata.audioOnly===true&&pilot;
    if(whole)await pilot.begin(target);
    const track = await item.materializeTrack(target, { signal,
      ...(whole&&{wholeTrack:{authorize:check,onTrace:pilot.onTrace}}) });
    await check();
    if (!sameIdentity(track?.identity, identity)) throw new VideoSourceError('site-video-identity-mismatch');
    return { mode: 'complete', source: { ...track, durationSeconds: item.metadata.durationSeconds } };
  }

  const proof = receipt ?? extent;
  if (effective !== 'Local' || item.metadata.audioOnly !== true || identity.continuous !== true ||
      typeof item.probeTransport !== 'function' || !matchesExtent(proof, identity)) return complete();
  const ranges = analysisRanges(proof.samples, requested);
  if (ranges.length !== 1 || ranges[0].from !== 0 || ranges[0].to !== proof.samples) return complete();

  // probeTransport goes through this item's openTrack and validates the first
  // complete 206. A denial from that scoped request propagates unchanged.
  const found = await item.probeTransport({ signal });
  await check();
  if (found?.etag !== proof.etag || found.bytes !== proof.bytes || !transportAddress.test(found.url ?? '') ||
      typeof found.request !== 'function') return complete();

  const binding = receiptFor(identity, proof);
  const transport = Object.freeze({
    url: found.url, bytes: found.bytes, etag: found.etag, rangeBytes: found.rangeBytes,
    async request(address, options) {
      if (address !== found.url) throw new VideoSourceError('media-range-invalid');
      try { await check(options?.signal); }
      catch (error) { throw new MediaAccessDenied('Media task authorization is unavailable', { cause: error }); }
      return found.request(address, options);
    },
  });
  return {
    mode: 'stream', receipt: binding,
    source: {
      identity: binding.identity, samples: binding.samples, transport,
      // R3 can reopen a decoder against the same checked bytes for complete-track fallback.
      completeTransport: transport,
    },
  };
}

export function verifyPublicAudioResult(prepared, result) {
  if (prepared.mode !== 'stream') return result;
  const receipt = prepared.receipt;
  const { media, source } = result.manifest ?? {};
  const evidence = source?.mediaEvidence;
  if (media?.samples !== receipt.samples || media.sha256Kind !== 'encoded-track' || media.sha256 !== receipt.encodedSha256 ||
      source?.sourceKey !== sourceIdentity(receipt.identity) || source.processingVersion !== processingVersion ||
      evidence?.encodedSha256 !== receipt.encodedSha256 || evidence?.pcm16Sha256 !== receipt.pcm16Sha256 ||
      evidence?.representation?.etag !== receipt.etag || evidence?.representation?.bytes !== receipt.bytes) {
    throw new VideoSourceError('media-stream-evidence-mismatch');
  }
  return result;
}
