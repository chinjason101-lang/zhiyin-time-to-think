import { createReadStream } from 'node:fs';

const rate = 16000;
const max = 45 * rate;
const step = rate / 2;
const bufferLimit = 92 * rate;
const round = n => Number(Number((n / rate).toPrecision(6)).toFixed(2));

// The admission contract is continuous, zero-origin 16 kHz mono PCM, decoded
// with the same normalization as the offline input. Unknown extent stays on
// the file path. Only closed silence intervals may provide midpoint candidates.
export function windowPlanner(samples, maxWindow = max) {
  let seen = 0, cursor = 0, quiet = null, closed = [];
  return {
    push(block) {
      for (let i = 0; i < block.length; i += 2, seen++) {
        // FFmpeg's signed-16 threshold at -40 dB is truncated before comparison.
        if (Math.abs(block.readInt16LE(i)) < 327) quiet ??= seen;
        else if (quiet !== null) {
          if (seen - quiet >= 9600) closed.push([quiet, seen]);
          quiet = null;
        }
      }
    },
    next(eof) {
      if (cursor === samples) return null;
      if (samples - cursor <= maxWindow) {
        if (!eof) return null;
        const span = [cursor, samples];
        cursor = samples;
        return span;
      }
      const horizon = cursor + maxWindow;
      if (seen < horizon) return null;
      if (!eof && quiet !== null && Math.round((round(quiet) + round(seen)) * rate / 2) <= horizon) return null;
      const intervals = eof && quiet !== null && seen - quiet >= 9600 ? [...closed, [quiet, seen]] : closed;
      const lower = cursor + maxWindow / 2;
      const mids = intervals.map(([from, to]) => (round(from) + round(to)) / 2);
      const chosen = mids.filter(mid => mid > lower / rate && mid <= horizon / rate).at(-1);
      const to = chosen === undefined ? horizon : Math.round(chosen * rate);
      const span = [cursor, to];
      cursor = to;
      closed = closed.filter(([from, end]) => (round(from) + round(end)) * rate / 2 > cursor);
      return span;
    },
  };
}

class UploadFailure extends Error {}

export function pacedFile(path, ms, onEnd) {
  return async function* (signal) {
    for await (const chunk of createReadStream(path, { highWaterMark: 128 * 1024, signal })) {
      if (ms) await new Promise(resolve => setTimeout(resolve, ms));
      signal.throwIfAborted();
      yield chunk;
    }
    onEnd?.();
  };
}
