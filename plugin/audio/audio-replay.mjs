import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream/promises';

export function wave(pcm) {
  const header = Buffer.alloc(44);
  header.write('RIFF');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(32000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export const audioDemuxers = 'mov,matroska,webm,wav,mp3,flac,aac,ogg,mpegts,mpeg,avi,asf';

export async function decode({ ffmpeg, input, feed, spans, signal, consume }) {
  if (!spans.length || spans.some((end, i) => {
    const from = spans[i - 1] ?? 0;
    return !Number.isSafeInteger(end) || end <= from || end - from > 120 * 16000;
  })) throw new Error('Invalid PCM window boundaries');
  const abort = new AbortController();
  signal = AbortSignal.any([signal, abort.signal]);
  const child = spawn(ffmpeg, ['-v', 'error', '-xerror', '-nostdin', '-threads', '1', '-copyts',
    '-protocol_whitelist', 'file,pipe', '-format_whitelist', audioDemuxers, '-i', input, '-map', '0:a:0', '-vn', '-sn', '-dn', '-af', 'aresample=16000:async=1:first_pts=0', '-ac', '1', '-ar', '16000',
    '-f', 's16le', 'pipe:1'], { windowsHide: true, stdio: [feed ? 'pipe' : 'ignore', 'pipe', 'pipe'], signal });
  let stderr = '';
  let processError;
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
  child.on('error', error => { processError = error; });
  const exited = new Promise(resolve => child.once('close', resolve));
  const feeding = feed ? pipeline(feed(signal), child.stdin, { signal }).catch(error => {
    abort.abort(error);
    return error;
  }) : Promise.resolve();
  const hash = createHash('sha256');
  let index = 0;
  let from = 0;
  let fill = 0;
  let window = Buffer.alloc(spans[0] * 2);
  try {
    for await (const chunk of child.stdout) {
      hash.update(chunk);
      for (let offset = 0; offset < chunk.length;) {
        if (!window) throw new Error('Decoded PCM exceeds verified sample extent');
        const count = Math.min(window.length - fill, chunk.length - offset);
        chunk.copy(window, fill, offset, offset + count);
        fill += count;
        offset += count;
        if (fill === window.length) {
          signal.throwIfAborted();
          // Awaiting the single consumer bounds both queued PCM and Gateway submissions.
          await consume(window, from, spans[index]);
          from = spans[index++];
          window = index === spans.length ? null : Buffer.alloc((spans[index] - from) * 2);
          fill = 0;
        }
      }
    }
    const [code, feedError] = await Promise.all([exited, feeding]);
    if (stderr && code) throw new Error(stderr.trim());
    if (feedError) throw feedError;
    if (processError) throw processError;
    signal.throwIfAborted();
    if (code !== 0 || window) throw new Error('Decoder failed or PCM ended before verified extent');
    return hash.digest('hex');
  } catch (error) {
    abort.abort(error);
    await Promise.all([exited, feeding]);
    throw signal.reason ?? error;
  }
}

