import { setTimeout as delay } from 'node:timers/promises';

export const recoveryPolicy = Object.freeze({ stallMs: 90000, budgetMs: 240000, retries: 3 });

class RepresentationChanged extends Error {}
export class MediaAccessDenied extends Error {}

// The clock only runs while acquiring a bounded block. Decoder and Gateway
// backpressure occur between yields and are outside the recovery budget.
export async function* downloadRanges({ url, etag, bytes, rangeBytes = 128 * 1024, request = fetch }, {
  signal, policy = recoveryPolicy, onEvent = () => {},
}) {
  const { stallMs, budgetMs, retries } = policy;
  if (!/^"[^"\r\n]+"$/.test(etag) || ![bytes, rangeBytes, stallMs, budgetMs, retries].every(Number.isSafeInteger) ||
      bytes < 1 || rangeBytes < 1 || rangeBytes > 2 * 1024 * 1024 || stallMs < 1 || budgetMs <= stallMs || retries < 1 || retries > 5) {
    throw new Error('Invalid transport identity, extent or recovery policy');
  }
  let from = 0;
  while (from < bytes) {
    const end = Math.min(from + rangeBytes, bytes);
    const block = Buffer.allocUnsafe(end - from);
    let position = from;
    let deadline = Infinity;
    let attempt = 0;
    while (position < end) {
      signal.throwIfAborted();
      const controller = new AbortController();
      const requestSignal = AbortSignal.any([signal, controller.signal]);
      let timer;
      let waitedSince;
      let progressedAt = position;
      const watch = () => {
        clearTimeout(timer);
        waitedSince = performance.now();
        progressedAt = position;
        timer = setTimeout(() => controller.abort(new Error('Network download stalled')),
          Math.max(0, Math.min(stallMs, deadline - waitedSince)));
      };
      const start = position;
      let reader;
      try {
        watch();
        const response = await request(url, { signal: requestSignal, redirect: 'error', headers: {
          Range: `bytes=${start}-${end - 1}`, 'If-Range': etag, 'Accept-Encoding': 'identity',
        } });
        reader = response.body?.getReader();
        if ([400, 401, 403, 410, 412, 418, 429, 451].includes(response.status)) throw new MediaAccessDenied(`Media host refused this access path (HTTP ${response.status})`);
        if ([408, 500, 502, 503, 504].includes(response.status)) throw new Error(`Transient HTTP ${response.status}`);
        if (response.status !== 206 || response.headers.get('etag') !== etag ||
            response.headers.get('content-range') !== `bytes ${start}-${end - 1}/${bytes}` ||
            response.headers.get('content-length') !== String(end - start) ||
            ![null, 'identity'].includes(response.headers.get('content-encoding')) || !reader) {
          throw new RepresentationChanged(`Unverified Range or source identity (HTTP ${response.status})`);
        }
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (!value.length) continue;
          if (position + value.length > end) throw new RepresentationChanged('Range exceeded verified extent');
          block.set(value, position - from);
          position += value.length;
          onEvent('network-bytes', { bytes: value.length, position, total: bytes });
          // Isolated drips cannot postpone recovery. A verified block (or its
          // final tail) closes the episode, while the time budget caps retries.
          if (position - progressedAt >= 4096 || position === end) watch();
        }
        if (position !== end) throw new Error('Truncated Range body');
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof RepresentationChanged || error instanceof MediaAccessDenied) throw error;
        if (/^media-http-(?:400|401|403|410|412|418|429|451)$/.test(error?.code ?? '')) {
          throw new MediaAccessDenied('Media host refused this access path');
        }
        if (position === end) position = start;
        const reason = controller.signal.aborted ? 'Network download stalled' : 'Media transfer interrupted';
        if (!Number.isFinite(deadline)) {
          deadline = waitedSince + budgetMs;
          onEvent('network-interrupted', { position, reason });
        }
        if (attempt >= retries || performance.now() >= deadline) {
          throw new Error(`Network recovery exhausted at byte ${position}: ${reason}`, { cause: error });
        }
        onEvent('network-retry', { attempt: ++attempt, position, reason });
      } finally {
        clearTimeout(timer);
        controller.abort();
        await reader?.cancel().catch(() => {});
      }
      if (position < end) {
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw new Error(`Network recovery budget expired at byte ${position}`);
        await delay(Math.min(100 * attempt, remaining), undefined, { signal });
      }
    }
    if (attempt) onEvent('network-recovered', { position, attempts: attempt });
    from = end;
    yield block;
  }
}
