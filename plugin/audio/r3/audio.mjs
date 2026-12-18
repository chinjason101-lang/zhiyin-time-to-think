import { createHash } from 'node:crypto';
import { sha256 } from '../l0.mjs';
import { decode, wave } from '../audio-replay.mjs';
import { pacedFile, windowPlanner } from '../r1/audio.mjs';
import { analysisRanges, sampleRate } from '../r2/scope.mjs';
import { MediaAccessDenied } from './transport.mjs';
import { windowSamplesFor } from '../cloud/limits.mjs';

const rate = sampleRate;
const step = rate / 2;
export const taskJobLimit = 512;

class UploadFailure extends Error {}

export function sourceIdentity(source) {
  const fields = [source?.platform, source?.objectId, source?.part, source?.edition, source?.track, source?.container];
  if (!fields.every(value => typeof value === 'string' && value.trim())) throw new Error('Unverified media identity');
  return JSON.stringify(fields);
}

async function* checkedBytes(read, integrity, signal, onComplete) {
  if (!Number.isSafeInteger(integrity?.bytes) || integrity.bytes < 1) throw new Error('Unverified transport extent');
  let bytes = 0;
  const hash = createHash('sha256');
  for await (const chunk of read(signal)) {
    signal.throwIfAborted();
    bytes += chunk.length;
    if (bytes > integrity.bytes) throw new Error('Encoded source exceeds verified extent');
    hash.update(chunk);
    yield chunk;
  }
  const digest = hash.digest('hex');
  if (bytes !== integrity.bytes || (integrity.sha256 !== undefined && digest !== integrity.sha256)) {
    throw new Error('Encoded source extent or identity changed');
  }
  onComplete({ bytes, sha256: digest });
}

export async function runSelectedAudio({ ffmpeg, source, mediaSamples, requested, select, signal, submit,
  processingVersion, recovery = { spent: 0, completed: [] }, onEvent = () => {} }) {
  signal.throwIfAborted();
  const sourceKey = sourceIdentity(source);
  const ranges = analysisRanges(mediaSamples, requested);
  const max = windowSamplesFor(processingVersion);
  const settled = [...recovery.completed,...(recovery.settledGaps??[])];
  if (!processingVersion || !Number.isSafeInteger(recovery.spent) || recovery.spent < settled.length ||
      recovery.spent > taskJobLimit) throw new Error('Invalid recovery state');
  let spent = recovery.spent;
  const prior = new Map();
  for (const piece of settled) {
    if (piece.sourceKey !== sourceKey || piece.processingVersion !== processingVersion) continue;
    const range = ranges.find(item => item.from <= piece.from && piece.to <= item.to);
    if (!range || !Number.isSafeInteger(piece.from) || !Number.isSafeInteger(piece.to) ||
        piece.to <= piece.from || piece.to - piece.from > max || !/^[0-9a-f]{64}$/.test(piece.hash) ||
        typeof piece.receipt !== 'string' || !piece.receipt) continue;
    const previous = prior.get(piece.from);
    if (previous && (previous.to !== piece.to || previous.hash !== piece.hash)) throw new Error('Conflicting recovery receipts');
    prior.set(piece.from, piece);
  }
  if (ranges.reduce((total, row) => total + Math.ceil((row.to - row.from) / max), 0) + spent - prior.size > taskJobLimit) {
    throw new Error('Task ASR job capacity exceeded');
  }
  const results = [];
  for (const range of ranges) {
    signal.throwIfAborted();
    const { feed, complete, integrity } = await select(range, signal);
    const run = await audioRun({ ffmpeg, source, sourceKey, range, signal, complete, feed, integrity,
      prior, processingVersion, max, onEvent, async submit(piece) {
        if (spent >= taskJobLimit) throw new Error('Task ASR job capacity exceeded');
        spent++;
        return submit(piece);
      } });
    results.push({ ...range, ...run });
  }
  return { closed: true, ranges: results, spent };
}

async function audioRun({ ffmpeg, source, sourceKey, range, complete, feed, integrity, signal, submit,
  prior, processingVersion, max, onEvent }) {
  const samples = range.to - range.from;
  const receipts = new Map();
  let pending;
  let peakBytes = 0;
  const started = performance.now();
  const mark = (event, fields = {}) => onEvent({ event, ms: performance.now() - started, ...fields });

  async function process(input, sourceFeed, offlineSpans, readPcm) {
    const planner = windowPlanner(samples, max);
    const bufferLimit = 2 * max + 2 * rate;
    let offlineIndex = 0, seen = 0;
    let blocks = [], bytes = 0;
    const next = eof => {
      if (!offlineSpans) return planner.next(eof);
      const span = offlineSpans[offlineIndex];
      if (!span || span[1] > seen || (span[1] === samples && !eof)) return null;
      offlineIndex++;
      return span;
    };
    const stage = async eof => {
      for (let span; (span = next(eof));) {
        const [low, high] = span;
        const from = range.from + low;
        const to = range.from + high;
        const length = (high - low) * 2;
        const window = Buffer.allocUnsafe(length);
        for (let filled = 0; filled < length;) {
          const head = blocks[0];
          if (!head) throw new Error('Insufficient PCM for planned window');
          const take = Math.min(length - filled, head.length);
          head.copy(window, filled, 0, take);
          if (take === head.length) blocks.shift();
          else blocks[0] = head.subarray(take);
          filled += take;
        }
        bytes -= length;
        mark('window-ready', { from, to, previousActive: Boolean(pending && !pending.finished) });
        await pending?.result;
        signal.throwIfAborted();
        const hash = sha256(window);
        const cached = receipts.get(from) ?? prior.get(from);
        if (cached && cached.to === to && cached.hash === hash) {
          receipts.set(from, cached);
          mark('window-reused', { from, to });
          continue;
        }
        if ([...receipts.values(), ...prior.values()].some(piece => piece.from < to && from < piece.to)) {
          throw new UploadFailure('Provisional or recovered PCM differs from verified fallback or source');
        }
        const identity = { from, to, hash, sourceKey, processingVersion };
        const entry = { finished: false };
        pending = entry;
        mark('window-start', { from, to });
        entry.result = Promise.resolve().then(() => submit({ ...identity, wav: wave(window), signal })).then(receipt => {
          if (typeof receipt !== 'string' || !receipt) throw new Error('Missing Gateway receipt');
          receipts.set(from, { ...identity, receipt });
          mark('window-result', { from, to });
        }).catch(error => { throw new UploadFailure(`Gateway upload not confirmed: ${error.message}`, { cause: error }); })
          .finally(() => { entry.finished = true; });
        entry.result.catch(() => {});
      }
    };
    const strides = Array.from({ length: Math.ceil(samples / step) }, (_, i) => Math.min((i + 1) * step, samples));
    const read = readPcm ?? (options => decode({ ffmpeg, input, feed: sourceFeed, ...options }));
    const digest = await read({ spans: strides, signal,
      async consume(block) {
        if (pending?.finished) await pending.result;
        blocks.push(block);
        bytes += block.length;
        peakBytes = Math.max(peakBytes, bytes);
        if (bytes > bufferLimit * 2) throw new Error('PCM lookahead budget exceeded');
        seen += block.length / 2;
        if (!offlineSpans) planner.push(block);
        await stage(false);
      } });
    await stage(true);
    if (bytes !== 0) throw new Error('Unassigned PCM');
    await pending?.result;
    return digest;
  }

  let digest, encoded, route, pcm16Sha256;
  if (feed && source.continuous === true && integrity?.bytes) {
    try {
      route = 'stream';
      // A bounded pull generator hashes exactly the bytes fed to the one decoder.
      const verifiedFeed = inputSignal => checkedBytes(feed, integrity, inputSignal, value => { encoded = value; });
      digest = await process('pipe:0', verifiedFeed);
      if (!encoded) throw new Error('Encoded transfer did not complete');
    } catch (error) {
      await pending?.result;
      signal.throwIfAborted();
      if (error instanceof UploadFailure || error instanceof MediaAccessDenied) throw error;
      digest = undefined;
      mark('stream-fallback', { reason: error.message });
    }
  }
  if (!digest) {
    route = 'complete';
    const streamEncoded = encoded;
    const file = await complete(signal);
    const { path, spans, verified, readPcm } = file;
    pcm16Sha256 = file.pcm16Sha256;
    if (sourceIdentity(file.source) !== sourceKey) throw new Error('Fallback track identity changed');
    if (verified) encoded = verified;
    else {
      for await (const _ of checkedBytes(pacedFile(path, 0), file.integrity, signal, value => { encoded = value; })) {
        // Hash a cached file once when its verified acquisition record is unavailable.
      }
    }
    if (integrity?.bytes && integrity.bytes !== encoded.bytes) throw new Error('Fallback encoded extent changed');
    if (integrity?.sha256 && integrity.sha256 !== encoded.sha256) throw new Error('Fallback encoded source changed');
    if (streamEncoded && streamEncoded.sha256 !== encoded.sha256) throw new Error('Fallback differs from the verified stream');
    let from = 0;
    for (const span of spans ?? []) {
      if (span[0] !== from || !Number.isSafeInteger(span[1]) || span[1] <= from || span[1] - from > max) {
        throw new Error('Invalid offline plan');
      }
      from = span[1];
    }
    if (spans && from !== samples) throw new Error('Incomplete offline plan');
    mark('audio-verified');
    try { digest = await process(path, undefined, spans, readPcm); }
    catch (error) {
      await pending?.result;
      throw error;
    }
  }
  const canPublish = [...receipts.values()].sort((a, b) => a.from - b.from);
  // A different fallback windowing invalidates the provisional run instead of
  // silently publishing overlapping jobs.
  let cursor = range.from;
  for (const piece of canPublish) {
    if (piece.from !== cursor) throw new Error('Conflicting provisional ASR coverage');
    cursor = piece.to;
  }
  if (cursor !== range.to) throw new Error('Missing ASR coverage');
  return { closed: true, route, digest, encoded, pcm16Sha256: pcm16Sha256 ?? digest, peakBytes, slices: canPublish };
}
