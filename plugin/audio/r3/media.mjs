import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { open, rename, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { decode } from '../audio-replay.mjs';
import { pacedFile } from '../r1/audio.mjs';
import { downloadRanges } from './transport.mjs';

export async function materializeTrack(transport, target, options) {
  const hash = createHash('sha256');
  const part = target + '.part';
  let bytes = 0;
  await pipeline(downloadRanges(transport, options), async function* (chunks) {
    for await (const chunk of chunks) {
      hash.update(chunk);
      bytes += chunk.length;
      yield chunk;
    }
  }, createWriteStream(part, { flags: 'wx', flush: true }), { signal: options.signal });
  await rename(part, target);
  return { bytes, sha256: hash.digest('hex') };
}

// One canonical decode for an unfragmented source with known sample origin.
// Only selected samples are written. Skipped bytes never reach the ASR planner.
async function extractSelected({ ffmpeg, path, mediaSamples, ranges, directory, signal }) {
  const paths = ranges.map(({ from }) => join(directory, `${from}.pcm`));
  const boundaries = [];
  let cursor = 0;
  for (const endpoint of [...ranges.flatMap(({ from, to }) => [from, to]), mediaSamples]) {
    while (cursor < endpoint) {
      cursor = Math.min(endpoint, cursor + 16000);
      boundaries.push(cursor);
    }
  }
  let index = 0;
  let output;
  try {
    const pcm16Sha256 = await decode({ ffmpeg, input: path, spans: boundaries, signal, async consume(block, from, to) {
      const range = ranges[index];
      if (!range || from < range.from || to > range.to) return;
      output ??= await open(paths[index], 'wx');
      await output.writeFile(block);
      if (to === range.to) {
        await output.sync();
        await output.close();
        output = undefined;
        index++;
      }
    } });
    if (index !== ranges.length) throw new Error('Canonical decode did not cover requested samples');
    return { paths: new Map(ranges.map(({ from }, index) => [from, paths[index]])), pcm16Sha256 };
  } finally { await output?.close(); }
}

function readPcm(path) {
  return async ({ spans, signal, consume }) => {
    const hash = createHash('sha256');
    let index = 0;
    let from = 0;
    let size = 0;
    let buffer = Buffer.alloc(spans[0] * 2);
    for await (const chunk of createReadStream(path, { signal })) {
      hash.update(chunk);
      for (let offset = 0; offset < chunk.length;) {
        if (!buffer) throw new Error('Mapped PCM exceeds its declared extent');
        const take = Math.min(buffer.length - size, chunk.length - offset);
        chunk.copy(buffer, size, offset, offset + take);
        size += take;
        offset += take;
        if (size === buffer.length) {
          await consume(buffer, from, spans[index]);
          from = spans[index++];
          buffer = index === spans.length ? null : Buffer.alloc((spans[index] - from) * 2);
          size = 0;
        }
      }
    }
    if (buffer) throw new Error('Mapped PCM ended before its declared extent');
    return hash.digest('hex');
  };
}

// Media mapping is trusted metadata. A partial selection without a verified
// sequential byte mapping uses the same seekable representation, decoded once.
export function mediaSelector({ ffmpeg, source, mediaSamples, ranges, directory, signal,
  cached, transport, completeTransport = transport, singleBody, stream = true, policy, onEvent, encodedSha256 }) {
  const full = ranges.length === 1 && ranges[0].from === 0 && ranges[0].to === mediaSamples;
  if (singleBody) {
    if (!full || cached || source.continuous !== true) throw Error('Local single-body processing requires a continuous full track');
    return () => ({ feed: singleBody.feed, complete: singleBody.complete, integrity: { bytes: transport.bytes, sha256: encodedSha256 } });
  }
  let complete;
  const network = stage => ({ signal, policy, onEvent: (event, details) => onEvent(event, { stage, ...details }) });
  async function verifiedComplete() {
    const path = cached?.path ?? join(directory, 'complete-track');
    let verified;
    if (cached) {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
      if (hash.digest('hex') !== cached.verified.sha256) throw new Error('Cached complete track digest changed');
      verified = cached.verified;
    } else verified = await materializeTrack(completeTransport, path, network('complete'));
    if ((await stat(path)).size !== verified.bytes) throw new Error('Complete track extent changed');
    if (encodedSha256 && encodedSha256 !== verified.sha256) throw new Error('Encoded track SHA-256 mismatch');
    onEvent('media-source-ready', { stage: 'complete', ...verified });
    const mapped = full ? undefined : await extractSelected({ ffmpeg, path, mediaSamples, ranges, directory, signal });
    return { path, source, verified, mapped };
  }
  return range => {
    const integrity = { bytes: cached?.verified.bytes ?? transport?.bytes ?? completeTransport?.bytes };
    const feed = full && stream && source.continuous === true && (cached || transport) ? inputSignal => cached
      ? pacedFile(cached.path, 0)(inputSignal)
      : downloadRanges(transport, { ...network('stream'), signal: inputSignal }) : undefined;
    return { feed, integrity: { ...integrity, sha256: encodedSha256 ?? cached?.verified.sha256 },
      async complete() {
        complete ??= verifiedComplete();
        const { mapped, ...file } = await complete;
        return { ...file, readPcm: mapped && readPcm(mapped.paths.get(range.from)), pcm16Sha256: mapped?.pcm16Sha256 };
      } };
  };
}
