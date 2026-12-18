import { createServer } from 'node:http';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { appendFileSync, readFileSync, mkdirSync, readdirSync } from 'node:fs';
import { writeFile, rename, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canonicalSamples } from '../cloud/dashscope.mjs';
import { cloudMaxUploadBytes, localWindowSamples, windowSamplesFor } from '../cloud/limits.mjs';
import { noWordsState } from '../cloud/rejection.mjs';
import { videoPieceOwner } from '../task-owner.mjs';
import { Lifecycle, ServiceError } from './lifecycle.mjs';

function evidenceJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw new ServiceError(503, 'Gateway evidence is unreadable');
  }
}

const digest = value => createHash('sha256').update(value).digest();
function ownerIdentity(owner) {
  try { return videoPieceOwner(owner); }
  catch { throw new ServiceError(400, 'Task origin is incomplete'); }
}

async function atomicJson(path, data) {
  await writeFile(path + '.tmp', JSON.stringify(data) + '\n', { flag: 'wx', flush: true });
  await rename(path + '.tmp', path);
}

async function readBody(req, maxBytes) {
  const size = Number(req.headers['content-length']);
  if (!Number.isSafeInteger(size) || size <= 0) throw new ServiceError(411, 'Content-Length required');
  if (size > maxBytes) throw new ServiceError(413, 'Request exceeds upload limit');
  const body = Buffer.allocUnsafe(size);
  let received = 0;
  for await (const chunk of req) {
    if (received + chunk.length > size) throw new ServiceError(400, 'Body exceeds declared length');
    chunk.copy(body, received);
    received += chunk.length;
  }
  if (received !== size) throw new ServiceError(400, 'Incomplete upload');
  return body;
}

function send(res, status, body) {
  if (res.destroyed) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

export function createGateway({ config, data, controlToken, launch, admit, clock, selectBackend, verifyLease, onShutdown }) {
  if (config.bind !== '127.0.0.1' || typeof controlToken !== 'string' || controlToken.length < 32) {
    throw new Error('Loopback and a private control token are required');
  }
  const controlDigest = digest(controlToken);
  const journalPath = join(data, 'events.jsonl');
  const instanceId = randomUUID();
  const successful = new Set();
  const preservedResults = new Set();
  const journal = (event, fields = {}) => {
    appendFileSync(journalPath, JSON.stringify({ at: new Date().toISOString(), instanceId, event, ...fields }) +
      '\n', { flush: true });
    if (event === 'backend-settled' && fields.ok === true) successful.add(fields.jobId);
  };
  const lifecycle = new Lifecycle({ config, launch: generation => launch(generation, journal), journal, admit, clock });
  const capabilities = new Map();
  const interrupted = new Map();
  let uploads = 0;
  let changingBackend = false;
  let inFlight = 0;
  let directoryLock;
  let reservedJobs = 0;
  const jobsByTask = new Map();
  const jobOwners = new Map();
  const indexedJobs = new Set();

  function recordOwner(owner) {
    const prior = jobOwners.get(owner.taskId);
    if (prior && JSON.stringify(prior) !== JSON.stringify(owner)) throw new Error('Gateway task owner conflict');
    jobOwners.set(owner.taskId, owner);
  }

  function indexJob(id, owner) {
    recordOwner(owner);
    const ids = jobsByTask.get(owner.taskId) ?? [];
    ids.push(id);
    indexedJobs.add(id);
    jobsByTask.set(owner.taskId, ids);
  }

  function readResult(id) {
    const result = evidenceJson(join(data, 'jobs', id, 'result.json'));
    if ((result !== undefined && !['completed', 'failed', noWordsState].includes(result?.status)) ||
        (successful.has(id) && !['completed', noWordsState].includes(result?.status)) ||
        (preservedResults.has(id) && !result)) {
      throw new ServiceError(503, 'Gateway result contradicts the settlement journal');
    }
    return result;
  }

  function indexEvidence() {
    const ids = readdirSync(join(data, 'jobs'));
    reservedJobs = ids.length;
    for (const id of ids) {
      if (!/^[a-f0-9-]{36}$/.test(id)) continue;
      const directory = join(data, 'jobs', id);
      const request = evidenceJson(join(directory, 'request.json'));
      if (request === undefined) {
        if (readResult(id) !== undefined) throw new Error('Gateway result has no request evidence');
        continue; // A partial upload may have left a directory before dispatch.
      }
      if (request?.jobId !== id) throw new Error('Gateway request identity mismatch');
      indexJob(id, ownerIdentity(request.owner));
    }
  }

  function recover() {
    let raw;
    try {
      raw = readFileSync(journalPath, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT' && !indexedJobs.size) return;
      throw error;
    }
    if (raw && !raw.endsWith('\n')) throw new Error('Gateway journal has an incomplete tail');
    let rows;
    try {
      rows = raw.trimEnd().split('\n').filter(Boolean).map(line => JSON.parse(line));
    } catch {
      throw new Error('Gateway journal is unreadable');
    }
    if (!rows.length && indexedJobs.size) throw new Error('Gateway journal is empty for an indexed store');
    const pending = new Map();
    const reserved = new Map();
    for (const row of rows) {
      if (!row || typeof row.event !== 'string') throw new Error('Invalid Gateway journal record');
      if (row.event === 'reserved') {
        recordOwner(ownerIdentity(row.owner));
        reserved.set(row.lease, row);
      }
      if (['released', 'lease-expired', 'gateway-closed-lease', 'recovery-lease-interrupted'].includes(row.event)) reserved.delete(row.lease);
      if (row.event === 'recovery-lease-interrupted') interrupted.set(row.owner.taskId, row.owner);
      if (['queued', 'dispatched', 'backend-settled', 'queue-cancelled', 'startup-rejected',
        'recovery-interrupted', 'recovery-result-preserved', 'operator-reconciled'].includes(row.event) && !indexedJobs.has(row.jobId)) {
        throw new Error('Gateway journal refers to a job without request evidence');
      }
      if (row.event === 'queued' || row.event === 'dispatched') pending.set(row.jobId, row);
      if (row.event === 'backend-settled' && row.ok === true) successful.add(row.jobId);
      if (row.event === 'recovery-result-preserved' || row.event === 'operator-reconciled') preservedResults.add(row.jobId);
      if (['backend-settled', 'queue-cancelled', 'startup-rejected', 'recovery-interrupted',
        'recovery-result-preserved', 'operator-reconciled'].includes(row.event)) pending.delete(row.jobId);
    }
    const results = new Map([...indexedJobs].map(id => [id, readResult(id)]));
    for (const [id, row] of reserved) {
      interrupted.set(row.owner.taskId, row.owner);
      journal('recovery-lease-interrupted', { lease: id, owner: row.owner, priorInstanceId: row.instanceId });
    }
    for (const [jobId, row] of pending) {
      const stored = results.get(jobId) !== undefined;
      journal(stored ? 'recovery-result-preserved' : 'recovery-interrupted',
        { jobId, priorInstanceId: row.instanceId });
      if (stored) preservedResults.add(jobId);
    }
  }

  function bearer(req) {
    const match = /^Bearer ([a-zA-Z0-9_-]{32,128})$/.exec(req.headers.authorization ?? '');
    if (!match) throw new ServiceError(401, 'Bearer token required');
    return match[1];
  }

  function taskLease(req) {
    if (changingBackend) throw new ServiceError(503, 'Model selection is in progress');
    const token = bearer(req);
    const id = capabilities.get(token);
    return lifecycle.lease(id);
  }

  function authenticate(req) {
    if (!timingSafeEqual(controlDigest, digest(bearer(req)))) throw new ServiceError(403, 'Control authorization denied');
  }

  const server = createServer({ headersTimeout: 10000, requestTimeout: 30000, maxHeaderSize: 8192 },
    async (req, res) => {
      inFlight++;
      const signal = new AbortController();
      res.once('close', () => {
        if (!res.writableFinished) signal.abort();
      });
      try {
        if (req.headers.host !== '127.0.0.1:' + server.address().port || req.headers.origin) {
          throw new ServiceError(403, 'Direct loopback requests only');
        }
        if (req.method === 'GET' && req.url === '/health') {
          return send(res, 200, { status: 'ok' });
        }
        if (req.method === 'GET' && req.url === '/v1/models') {
          return send(res, 200, { object: 'list', data: [{ id: config.model, object: 'model' }] });
        }
        if (req.method === 'GET' && req.url === '/internal/identity') {
          authenticate(req);
          const worker = lifecycle.worker;
          return send(res, 200, { instanceId, pid: process.pid, state: lifecycle.state,
            model: config.model, backend: config.backend, generation: worker?.generation, workerPid: worker?.pid,
            waiting: lifecycle.leases.size, queued: lifecycle.queue.length, active: !!lifecycle.active });
        }
        if (req.method === 'GET' && req.url?.startsWith('/internal/recovery?')) {
          authenticate(req);
          const taskId = new URL(req.url, 'http://127.0.0.1').searchParams.get('taskId');
          if (!taskId || taskId.length > 256) throw new ServiceError(400, 'Task identity required');
          const jobs = [];
          for (const id of jobsByTask.get(taskId) ?? []) {
            const directory = join(data, 'jobs', id);
            const request = evidenceJson(join(directory, 'request.json'));
            if (!request || request.jobId !== id ||
                Object.entries(jobOwners.get(taskId)).some(([key, value]) => request.owner?.[key] !== value)) {
              throw new ServiceError(503, 'Gateway request evidence contradicts the task index');
            }
            const result = readResult(id);
            jobs.push({ jobId: id, owner: request.owner, status: result?.status ?? 'no-final-result' });
          }
          return send(res, 200, { interrupted: interrupted.get(taskId) ?? null, jobs });
        }
        if (lifecycle.closed) throw new ServiceError(503, 'Gateway is closing');
        if (req.method === 'POST' && req.url === '/internal/shutdown' && onShutdown) {
          authenticate(req);
          lifecycle.closed = true;
          send(res, 202, { status: 'draining' });
          queueMicrotask(onShutdown);
          return;
        }
        if (req.method === 'POST' && req.url === '/internal/backend') {
          authenticate(req);
          const { backend } = JSON.parse((await readBody(req, 4096)).toString('utf8'));
          if (changingBackend || lifecycle.pumping || lifecycle.leases.size || uploads) {
            throw new ServiceError(409, 'Gateway must be quiet before model selection');
          }
          changingBackend = true;
          try {
            await selectBackend(backend, lifecycle);
            return send(res, 200, { backend: config.backend, model: config.model });
          } finally { changingBackend = false; }
        }
        if (req.method === 'POST' && req.url === '/internal/leases') {
          authenticate(req);
          const request = JSON.parse((await readBody(req, 4096)).toString('utf8'));
          for (const [token, id] of capabilities) {
            if (!lifecycle.leases.has(id)) capabilities.delete(token);
          }
          if (changingBackend) throw new ServiceError(409, 'Model selection is in progress');
          const owner = ownerIdentity(request);
          verifyLease(owner, config.backend);
          const recordedOwner = jobOwners.get(owner.taskId);
          if (recordedOwner && JSON.stringify(recordedOwner) !== JSON.stringify(owner)) {
            throw new ServiceError(409, 'Task evidence already belongs to another origin');
          }
          if (lifecycle.active?.lease.owner.taskId === owner.taskId ||
              [...lifecycle.leases.values()].some(lease => lease.owner.taskId === owner.taskId)) {
            throw new ServiceError(409, 'Task already holds a lease');
          }
          const lease = lifecycle.reserve(owner);
          recordOwner(owner);
          const token = randomUUID();
          capabilities.set(token, lease.id);
          return send(res, 201, { taskToken: token, leaseId: lease.id, expires: lease.expires });
        }
        if (req.method === 'POST' && req.url === '/internal/renew') {
          authenticate(req);
          const request = JSON.parse((await readBody(req, 4096)).toString('utf8'));
          return send(res, 200, { expires: lifecycle.renew(request.leaseId) });
        }
        if (req.method === 'POST' && req.url === '/internal/release') {
          authenticate(req);
          const request = JSON.parse((await readBody(req, 4096)).toString('utf8'));
          const disposition = request.disposition ?? 'done';
          if (!['done', 'cancelled', 'client-timeout', 'client-disconnected', 'prep-failed', 'cache-hit', 'asr-not-required'].includes(disposition)) {
            throw new ServiceError(400, 'Invalid release disposition');
          }
          journal('trusted-lease-release-requested', { lease: request.leaseId, disposition });
          lifecycle.release(request.leaseId);
          return send(res, 200, { released: true });
        }
        if (req.method === 'POST' && req.url === '/v1/audio/transcriptions') {
          const lease = taskLease(req);
          if (uploads >= config.maxUploads || inFlight > config.maxQueue + config.maxUploads + 1) {
            throw new ServiceError(429, 'Upload or request slots exhausted');
          }
          if (!/^multipart\/form-data;/i.test(req.headers['content-type'] ?? '')) {
            throw new ServiceError(415, 'Multipart audio upload required');
          }
          uploads++;
          let directory, jobId, input;
          try {
            const cloud = config.backend === 'DashScope';
            const binding = verifyLease(lease.owner, config.backend);
            const maximum = cloud ? windowSamplesFor(binding.processingVersion) : localWindowSamples;
            const body = await readBody(req, cloud ? cloudMaxUploadBytes : config.maxUploadBytes);
            const form = await new Request('http://127.0.0.1/', { method: 'POST',
              headers: { 'content-type': req.headers['content-type'] }, body }).formData();
            const wav = form.get('file');
            const allowed = new Set(['file', 'model', 'response_format', 'language', 'hotword']);
            if ([...form].some(([key, value]) => !allowed.has(key) || form.getAll(key).length !== 1 ||
                (key !== 'file' && (typeof value !== 'string' || value.length > 4096))) ||
                !(wav instanceof File) || wav.size < 44) {
              throw new ServiceError(400, 'Expected a single WAV file and supported scalar fields');
            }
            if (form.get('model') !== config.model || ![null, 'json', 'verbose_json'].includes(form.get('response_format'))) {
              throw new ServiceError(400, 'Unsupported model or response format');
            }
            const buffer = Buffer.from(await wav.arrayBuffer());
            if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
              throw new ServiceError(415, 'Expected RIFF WAV');
            }
            const startSample = Number(req.headers['x-dsh-start-sample'] ?? 0);
            if (!Number.isSafeInteger(startSample) || startSample < 0 || startSample > 960000000) {
              throw new ServiceError(400, 'Invalid audio origin');
            }
            let extent;
            try { extent = canonicalSamples(buffer, maximum); }
            catch { throw new ServiceError(400, 'Invalid canonical audio window'); }
            if (!binding.ranges.some(({ from, to }) => from <= startSample && startSample + extent <= to)) {
              throw new ServiceError(403, 'Audio slice is outside its authorized task scope');
            }
            lifecycle.lease(lease.id);
            if (reservedJobs >= config.maxJobs ||
                (jobsByTask.get(lease.owner.taskId)?.length ?? 0) >= config.maxJobsPerTask) {
              throw new ServiceError(507, 'Store or task evidence quota reached');
            }
            jobId = randomUUID();
            directory = join(data, 'jobs', jobId);
            mkdirSync(directory);
            reservedJobs++;
            await writeFile(join(directory, 'upload.wav'), buffer, { flag: 'wx', flush: true });
            input = { directory, startSample, requestLanguage: form.get('language'),
              localPrefix: () => (jobsByTask.get(lease.owner.taskId) ?? []).some(id => {
                if (id === jobId || readResult(id)?.status !== 'completed') return false;
                const dir = join(data, 'jobs', id);
                const prior = evidenceJson(join(dir, 'request.json'));
                const priorPlan = evidenceJson(join(dir, 'plan.json'));
                const priorModel = evidenceJson(join(dir, 'model.json'));
                return prior?.startSample === 0 && priorPlan?.endSample === 720000 && priorModel?.backend === 'CrispASR';
              }), signal: signal.signal, hotwordProvided: !!form.get('hotword'), useVad: config.useVad, maxAudioSeconds: config.maxAudioSeconds };
            await atomicJson(join(directory, 'request.json'), { jobId, leaseId: lease.id, owner: lease.owner,
              audioSha256: digest(buffer).toString('hex'), startSample, originExplicit: 'x-dsh-start-sample' in req.headers,
              uploadedFile: 'upload.wav', requestLanguage: input.requestLanguage, hotwordApplied: false });
            indexJob(jobId, lease.owner);
          } finally {
            uploads--;
          }
          try {
            const result = await lifecycle.submit(lease, jobId, input, signal.signal);
            return send(res, 200, { ...result, l0_id: jobId });
          } catch (error) {
            const status = error.status ?? 503;
            journal('http-error', { method: req.method, status, jobId, error: error.message });
            return send(res, status, { l0_id: jobId,
              error: { message: status === 503 ? 'ASR request failed. See local service evidence.' : error.message } });
          }
        }
        throw new ServiceError(404, 'Route unavailable');
      } catch (error) {
        const status = error.status ?? (error instanceof SyntaxError || error instanceof TypeError ? 400 : 503);
        journal('http-error', { method: req.method, status, error: error.message });
        send(res, status, { error: { message: status === 503 ? 'ASR request failed. See local service evidence.' : error.message } });
      } finally {
        inFlight--;
      }
    });
  server.maxConnections = 32;
  server.maxRequestsPerSocket = 64;

  return {
    server, lifecycle, journal,
    async listen(port = 0) {
      mkdirSync(join(data, 'jobs'), { recursive: true });
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen({ host: config.bind, port, exclusive: true }, resolve);
      });
      try {
        directoryLock = new DatabaseSync(join(data, 'owner.sqlite'));
        directoryLock.exec('BEGIN IMMEDIATE');
        indexEvidence();
        recover();
        journal('gateway-listening', { pid: process.pid, port: server.address().port });
        await stat(data);
      } catch (error) {
        directoryLock?.close();
        server.close();
        throw error;
      }
      return 'http://127.0.0.1:' + server.address().port;
    },
    async close() {
      lifecycle.closed = true;
      lifecycle.clearIdle();
      for (const id of lifecycle.leases.keys()) lifecycle.release(id, 'gateway-closed-lease');
      const closed = new Promise(resolve => server.close(resolve));
      while (lifecycle.pumping) await new Promise(resolve => setTimeout(resolve, 25));
      await lifecycle.drain('gateway-close');
      await closed;
      journal('gateway-closed');
      directoryLock?.close();
    },
  };
}

