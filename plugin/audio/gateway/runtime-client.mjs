import assert from 'node:assert/strict';
import { freemem } from 'node:os';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { existsSync, writeFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { defaults, windowsEnvironment } from './config.mjs';
import { control, maintainLease, upload } from './client.mjs';
import { inventory, journal, modelIdentity, json } from '../r3/inventory.mjs';
import { sha256 } from '../l0.mjs';
import { cloudTimeouts } from '../cloud/timeouts.mjs';
import { noWordsState } from '../cloud/rejection.mjs';

export class SettlementPending extends Error {
  constructor(cause) { super('Gateway settlement is unconfirmed', { cause }); this.name = 'SettlementPending'; }
}

export function gatewayClient({ data, node, powershell, gguf, python, localAsr, cloud }) {
  let opening;
  let peer;
  let closing = false;
  let blocked;
  const fence = join(data, 'admission-blocked.json');
  function assertAvailable() {
    if (closing) throw Error('Audio operation has closed');
    if (blocked || existsSync(fence)) throw new SettlementPending(blocked);
    if (peer?.exited) throw new SettlementPending(Error('Gateway exited during this Host lifetime'));
  }
  function block(error) {
    blocked ??= error;
    try { writeFileSync(fence, JSON.stringify({ at: new Date().toISOString(), reason: 'unconfirmed Gateway settlement' }) + '\n',
      { flag: 'wx', flush: true }); }
    catch (persistError) { if (persistError.code !== 'EEXIST') throw new SettlementPending(new AggregateError([error, persistError])); }
    throw new SettlementPending(error);
  }
  async function launch() {
    await mkdir(data, { recursive: true });
    const token = randomBytes(32).toString('base64url');
    const child = spawn(node, [join(import.meta.dirname, 'service.mjs')], {
      shell: false, windowsHide: true, env: windowsEnvironment(), stdio: ['pipe', 'pipe', 'pipe'],
    });
    const ready = Promise.withResolvers();
    const end = Promise.withResolvers();
    const reader = createInterface({ input: child.stdout });
    const service = { child, end: end.promise, exited: false };
    let diagnostic = '';
    child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-1600); });
    child.stdin.on('error', error => ready.reject(error));
    child.once('error', error => ready.reject(error));
    child.once('close', (code, signal) => {
      service.exited = true;
      end.resolve({ code, signal });
      ready.reject(Error('Audio Gateway exited before readiness' + (diagnostic ? ': ' + diagnostic.trim() : '')));
    });
    reader.once('line', line => {
      try {
        const handshake = JSON.parse(line);
        assert.equal(handshake.pid, child.pid);
        assert.match(handshake.url, /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/);
        ready.resolve(handshake.url);
      } catch (error) { ready.reject(error); }
    });
    child.stdin.write(JSON.stringify({ data, token, powershell, gguf, python, localAsr, cloud }) + '\n');
    const timer = setTimeout(() => ready.reject(Error('Audio Gateway startup timed out')), 15000);
    timer.unref();
    try {
      service.base = await ready.promise;
      service.request = (op, body) => control(service.base, token, op, body);
      service.identity = await service.request('identity');
      assert.equal(service.identity.pid, child.pid);
      return service;
    } catch (error) {
      child.stdin.end();
      if (!await Promise.race([end.promise, delay(15000, false, { ref: false })])) child.kill();
      await end.promise;
      throw error;
    } finally {
      clearTimeout(timer);
      reader.close();
    }
  }
  async function connect() {
    assertAvailable();
    if (peer) return peer;
    opening ??= launch().then(value => peer = value).finally(() => { opening = undefined; });
    return opening;
  }
  async function quiet(service, timeoutMs = cloudTimeouts.hostSliceMs) {
    const deadline = Date.now() + timeoutMs;
    do {
      const state = await service.request('identity');
      assert.equal(state.instanceId, service.identity.instanceId, 'Gateway instance changed');
      if (!state.active && !state.queued && !state.waiting && !['draining', 'starting'].includes(state.state)) return;
      await delay(120);
    } while (Date.now() < deadline);
    throw Error('Gateway did not report a quiet store');
  }
  async function authoritative(service, binding) {
    return inventory({ data, request: service.request }, binding);
  }
  return {
    data, assertAvailable,
    async run(binding, { authorize, signal, effective, allowLocalFallback, managedMixed, language, onEvent }, process) {
      await authorize();
      const service = await connect();
      // The selected backend still has to pass the service's own resource guard.
      const preferA=effective==='Local'&&allowLocalFallback&&freemem()<defaults.requiredPhysicalGiB*1024**3;
      let backend = effective === 'Cloud' ? 'DashScope' : preferA ? 'A' : 'C';
      let lease, keeper, failure, outcome;
      let dispatchedCloud = false;
      const owner = binding.owner;
      const history = async () => {
        const state = await authoritative(service, binding);
        const entries = await journal(data);
        const byJob = new Map();
        const emergency = new Set();
        for (const entry of entries) {
          if (entry.event === 'owned-worker-emergency-stop' || entry.event === 'owned-worker-job-deadline') emergency.add(entry.generation);
          if (!entry.jobId) continue;
          const item = byJob.get(entry.jobId) ?? {};
          if (entry.event === 'backend-settled') item.settled = entry.ok ? 'success' : 'failure';
          if (entry.event === 'operator-reconciled') item.reconciled = true;
          byJob.set(entry.jobId, item);
        }
        for (const attempt of state.attempts) {
          const seen = byJob.get(attempt.l0Id);
          if (['completed','recovered','settled-gap',noWordsState].includes(attempt.status) ||
              (!attempt.generation && attempt.status === 'no-final-result')) continue;
          if (attempt.status === 'failed' &&
              ((seen?.settled === 'failure' && !emergency.has(attempt.generation)) || seen?.reconciled === true)) continue;
          throw new SettlementPending(Error('Unconfirmed persisted slice attempt ' + attempt.l0Id));
        }
        return state;
      };
      async function release(disposition) {
        if (!lease) return;
        const current = lease;
        await keeper.stop();
        assert.equal((await service.request('release', { leaseId: current.leaseId, disposition })).released, true);
        lease = keeper = undefined;
      }
      async function select(next) {
        await release('done');
        await quiet(service);
        await authorize();
        const selected = await service.request('backend', { backend: next });
        assert.equal(selected.backend, next);
        backend = next;
      }
      async function submit(piece, fallback = true) {
        await authorize();
        piece.signal.throwIfAborted();
        if (!lease) {
          lease = await service.request('leases', owner);
          assert.ok(lease.leaseId && lease.taskToken);
          keeper = maintainLease(async (op, payload) => { await authorize(); return service.request(op, payload); }, lease, 15000);
        }
        const identity = await service.request('identity');
        assert.equal(identity.instanceId, service.identity.instanceId);
        assert.equal(identity.backend, backend);
        let response, body;
        try {
          if (backend === 'DashScope') dispatchedCloud = true;
          response = await upload(service.base, lease.taskToken, piece.wav, {
            offset: piece.from, model: identity.model, language,
            signal: AbortSignal.any([piece.signal,keeper.signal,AbortSignal.timeout(backend==='DashScope'?cloudTimeouts.hostSliceMs:330000)]),
          });
          body = await response.json();
        } catch (error) {
          await release('client-disconnected');
          await quiet(service);
          const state = await history();
          const settled = [...state.completed,...state.settledGaps].find(row =>
            row.from === piece.from && row.to === piece.to && row.hash === piece.hash);
          if (!settled || piece.signal.aborted) throw error;

          onEvent('asr-settlement-recovered', { from: piece.from, to: piece.to, jobId: settled.receipt });
          return settled.receipt;
        }
        if (response.status === 200) {
          assert.equal(body.model, identity.model);
          assert.equal(body.duration, (piece.to - piece.from) / 16000);
          assert.match(body.l0_id, /^[a-f0-9-]{36}$/);
          assert.equal(modelIdentity(await json(join(data, 'jobs', body.l0_id, 'model.json'))).backend, backend);
          onEvent('asr-http', { backend, from: piece.from, to: piece.to, jobId: body.l0_id });
          return body.l0_id;
        }
        if (!body.l0_id) throw Error('Gateway could not admit the audio slice');
        await release('client-disconnected');
        await quiet(service);
        const after = await history();
        if (backend === 'DashScope') {
          const recovered = [...after.completed,...after.settledGaps].find(row=>row.receipt===body.l0_id &&
            row.from===piece.from && row.to===piece.to && row.hash===piece.hash);
          if (recovered) {

            onEvent('asr-settlement-recovered',{from:piece.from,to:piece.to,jobId:recovered.receipt});
            return recovered.receipt;
          }
        }
        const rejected = after.attempts.find(row => row.l0Id === body.l0_id);
        if (backend==='DashScope' && rejected?.status==='failed' &&
            (await json(join(data,'jobs',rejected.l0Id,'result.json'))).code==='cloud-overlap-protected')
          throw Object.assign(Error('Prior Cloud request protected'),{code:'cloud-overlap-protected'});
        assert.ok(rejected && rejected.status !== 'completed' && rejected.startSample === piece.from &&
          rejected.endSample === piece.to && rejected.uploadSha256 === sha256(piece.wav), 'Gateway rejected an unverified slice');
        if (response.status === 503 && backend === 'C' && allowLocalFallback && fallback && after.spent < defaults.maxJobsPerTask) {
          piece.signal.throwIfAborted();
          onEvent('asr-backend-fallback', { from: piece.from, to: piece.to, failedJob: body.l0_id });
          await select('A');
          return submit(piece, false);
        }
        throw Error('Gateway rejected the audio slice (' + response.status + ')');
      }
      try {
        await quiet(service);
        const before = await history();
        if (effective === 'Local' && before.attempts.some(row => row.backend === 'DashScope')) {
          throw Error('This Local route has prior Cloud evidence');
        }
        await select(managedMixed ? 'C' : backend);
        outcome = await process(before, async piece => {
          if (managedMixed && piece.from >= managedMixed.from && backend !== 'DashScope') {
            assert.ok((await history()).completed.some(row => row.from === managedMixed.priorFrom && row.to === managedMixed.from &&
              before.attempts.every(attempt => attempt.backend !== 'DashScope')),
              'No authoritative successful local piece for the requested handover');
            await select('DashScope');
          }
          return submit(piece);
        }, async () => authoritative(service, binding));
      } catch (error) { failure = error; }
      try {
        await release(signal.aborted ? 'cancelled' : failure ? 'client-disconnected' : 'done');
        await quiet(service);
      } catch (error) { block(error); }
      // After the lease drains, inventory failures belong to this task.
      // An unresolved dispatch still holds its ledger reservation.
      await history();
      if (failure) {
        if (dispatchedCloud) onEvent('cloud-result-unavailable', {});
        throw failure;
      }
      return outcome;
    },
    async dispose() {
      closing = true;
      const service = peer ?? await opening;
      if (!service || service.exited) return;
      service.child.stdin.end();
      const outcome = await Promise.race([service.end,delay(cloudTimeouts.hostSliceMs+30000,false,{ref:false})]);
      if (!outcome || outcome.code !== 0) block(Error('Gateway did not confirm a clean drain'));
    },
  };
}
