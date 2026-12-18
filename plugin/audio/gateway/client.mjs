import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { model as cloudModel } from '../cloud/dashscope.mjs';
import { cloudTimeouts } from '../cloud/timeouts.mjs';

export async function control(baseUrl, token, route, body) {
  const response = await fetch(baseUrl + '/internal/' + route, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const data = await response.json();
  if (!response.ok) throw new Error('Control request ' + route + ' failed: ' + response.status);
  return data;
}

// Only the trusted lease holder can renew. A failed renewal aborts the client,
// while the gateway keeps ownership of any job it has already dispatched.
export function maintainLease(request, lease, intervalMs) {
  if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0) throw new RangeError('Invalid renewal interval');
  const abort = new AbortController();
  let stopped = false;
  let timer;
  let inFlight;
  function schedule() {
    if (stopped || abort.signal.aborted) return;
    timer = setTimeout(() => {
      inFlight = request('renew',{ leaseId:lease.leaseId }).then(schedule, error=>abort.abort(error));
    },intervalMs);
    timer.unref?.();
  }
  schedule();
  return {
    signal:abort.signal,
    async stop() {
      stopped=true;
      clearTimeout(timer);
      await inFlight;
    },
  };
}

export function upload(baseUrl, taskToken, bytes, { model = 'fireredasr2-aed', signal, offset = 0, language } = {}) {
  if (model === cloudModel) return uploadCloud(baseUrl, taskToken, bytes, { model, signal, offset, language });
  const form = new FormData();
  form.append('file', new Blob([bytes], { type: 'audio/wav' }), 'audio.wav');
  form.append('model', model);
  form.append('response_format', 'verbose_json');
  if (language) form.append('language', language);
  return fetch(baseUrl + '/v1/audio/transcriptions', {
    method: 'POST', headers: { Authorization: 'Bearer ' + taskToken, 'X-DSH-Start-Sample': String(offset) },
    body: form, signal,
  });
}

// The built-in fetch client stops waiting for response headers at 300 seconds.
// Cloud may legitimately take longer. Use the explicit Host deadline on this
// one authenticated loopback route, leaving Local's HTTP behavior intact.
function uploadCloud(baseUrl, taskToken, bytes, { model, signal, offset, language }) {
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(baseUrl)) throw Error('Cloud Gateway must be private loopback');
  const boundary = 'DSH-Cloud-' + randomBytes(24).toString('hex');
  if (bytes.includes(boundary) || language?.includes(boundary)) throw Error('Unexpected multipart boundary collision');
  const field = (name, value) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  const head = Buffer.from(field('model', model) + field('response_format', 'verbose_json') +
    (language ? field('language', language) : '') + `--${boundary}\r\n` +
    'Content-Disposition: form-data; name="file"; filename="audio.wav"\r\nContent-Type: audio/wav\r\n\r\n');
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  signal ??= AbortSignal.timeout(cloudTimeouts.hostSliceMs);
  return new Promise((resolve, reject) => {
    const req = request(baseUrl + '/v1/audio/transcriptions', { method: 'POST', agent: false, signal,
      headers: { Authorization: 'Bearer ' + taskToken, 'X-DSH-Start-Sample': String(offset),
        'Content-Type': 'multipart/form-data; boundary=' + boundary, 'Content-Length': head.length + bytes.length + tail.length },
    }, async res => {
      try {
        const parts = [];
        let size = 0;
        for await (const part of res) {
          size += part.length;
          if (size > 1024 * 1024) throw Error('Cloud Gateway reply exceeds limit');
          parts.push(part);
        }
        if (!res.complete) throw Error('Cloud Gateway reply incomplete');
        const data = JSON.parse(Buffer.concat(parts).toString('utf8'));
        resolve({ status: res.statusCode, async json() { return data; } });
      } catch (error) { res.destroy(); reject(error); }
    });
    req.once('error', reject);
    req.write(head);
    req.write(bytes);
    req.end(tail);
  });
}

