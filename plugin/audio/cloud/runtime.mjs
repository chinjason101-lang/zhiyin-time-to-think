// Copyright (c) 2026 chinjason101-lang
// SPDX-License-Identifier: SUL-1.0

import assert from 'node:assert/strict';
import { verifyRenewedBinding } from './renewal.mjs';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { access, readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { basename, isAbsolute, join } from 'node:path';
import { dailyBeijingWindow, dailyEstimatedCost, dailyReserveNanoCny, readDailyCeiling } from '../../host/daily-policy.mjs';
import { writeJson } from '../r3/pipeline.mjs';
import { windowsEnvironment } from '../gateway/config.mjs';
import { canonicalSamples,envelope,hash,model,officialHost,region,transcriptReceipt,transport,
  IncompleteTransport,UnsettledResponse,isCompleteRejectionStatus,isConfirmedPreConnectFailure } from './dashscope.mjs';
import { windowSamplesFor } from './limits.mjs';
import { hasNoWordsDiagnostic, noWordsState } from './rejection.mjs';
import { assessTranscript } from "./dashscope.mjs";
import { priceIssues, unpriced, unpricedReceipt, buildHold, protectedAttempts, overlapsHold } from './unpriced.mjs';

const keyLengths = Object.freeze({ min: 16, max: 256 });
const lineFeed = 0x0a;

export async function readCredentialRecord(input) {
  const storage = Buffer.alloc(keyLengths.max + 1);
  let length = 0;
  try {
    for await (const chunk of input) {
      try {
        if (!Buffer.isBuffer(chunk) || length + chunk.length > storage.length) {
          throw Error('Invalid Bailian credential record');
        }
        chunk.copy(storage, length);
        length += chunk.length;
      } finally {
        if (Buffer.isBuffer(chunk)) chunk.fill(0);
      }
    }

    const keyLength = length - 1;
    if (keyLength < keyLengths.min || storage[keyLength] !== lineFeed) {
      throw Error('Invalid Bailian credential record');
    }
    for (let i = 0; i < keyLength; i++) {
      const byte = storage[i];
      const letter = (byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a);
      const digit = byte >= 0x30 && byte <= 0x39;
      if (!letter && !digit && byte !== 0x2d && byte !== 0x2e && byte !== 0x5f) {
        throw Error('Invalid Bailian credential record');
      }
    }
    return storage.toString('ascii', 0, keyLength);
  } finally {
    storage.fill(0);
  }
}

export async function readKey(powershell, directory) {
  const child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File',
    join(import.meta.dirname, 'credential-pipe.ps1'), '-Directory', directory], {
    shell: false, windowsHide: true, env: windowsEnvironment(),
    stdio: ['ignore', 'pipe', 'ignore'], signal: AbortSignal.timeout(15000),
  });
  const result = new Promise(resolve => {
    child.once('error', () => {});
    child.once('close', resolve);
  });
  try {
    const key = await readCredentialRecord(child.stdout);
    if (await result !== 0) throw Error('Dedicated Bailian credential is unavailable');
    return key;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await result;
  }
}

export async function createCloudWorkerRuntime({ cloud, data }, {
  credentialReader = readKey, transportFactory = transport, rehearsal = false, clock = Date.now,
} = {}) {
  const { workspace, credentialDirectory, credentialPowerShell, mode, window, releasePolicyPath } = cloud;
  officialHost(workspace);
  assert.ok([credentialDirectory, credentialPowerShell].every(path => typeof path === 'string' && isAbsolute(path)));
  assert.ok(mode === 'daily', 'Only daily Cloud billing mode is supported in Public Beta');
  const { id, maxRequests, maxSamples, estimateCeilingNanoCny, reserveNanoCny, expiresAt } = window;
  assert.ok(/^[a-zA-Z0-9_-]{1,64}$/.test(id));
  assert.ok([estimateCeilingNanoCny, reserveNanoCny, expiresAt].every(n => Number.isSafeInteger(n) && n > 0) &&
    reserveNanoCny <= estimateCeilingNanoCny);
  const expected = dailyBeijingWindow(estimateCeilingNanoCny, expiresAt - 1);
  assert.ok(cloud.enabled === true && maxRequests === undefined && maxSamples === undefined &&
    typeof releasePolicyPath === 'string' && isAbsolute(releasePolicyPath) && basename(releasePolicyPath) === 'released-scopes.json' &&
    reserveNanoCny === dailyReserveNanoCny && expected?.id === id && expected.expiresAt === expiresAt,
  'Daily Cloud requires a Beijing calendar window and an operator release record');
  await access(credentialPowerShell);
  const db = new DatabaseSync(join(data, 'bailian-' + mode + '.sqlite'));
  db.exec('PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS quota(id TEXT PRIMARY KEY, config TEXT NOT NULL);');
  db.exec('CREATE TABLE IF NOT EXISTS attempts(scope TEXT PRIMARY KEY, quota TEXT NOT NULL, state TEXT NOT NULL, row TEXT NOT NULL);');
  db.exec(`CREATE TABLE IF NOT EXISTS reconciled_attempts(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    scope TEXT NOT NULL,
    quota TEXT NOT NULL,
    jobId TEXT NOT NULL,
    disposition TEXT NOT NULL,
    priorState TEXT NOT NULL,
    priorRow TEXT NOT NULL,
    accountedNanoCny INTEGER NOT NULL,
    note TEXT NOT NULL,
    reconciledAt TEXT NOT NULL
  );`);
  const policy = hash(JSON.stringify(mode === 'daily' ? { workspace, mode, id, reserveNanoCny } :
    { workspace, mode, id, maxRequests, maxSamples, estimateCeilingNanoCny, reserveNanoCny }));
  db.prepare('INSERT OR IGNORE INTO quota VALUES (?,?)').run(id, policy);
  assert.equal(db.prepare('SELECT config FROM quota WHERE id=?').get(id).config, policy, 'Stored Cloud budget changed for this window');
  const pendingQuery = "SELECT 1 FROM attempts WHERE state='pending' LIMIT 1";
  const pending = () => db.prepare(pendingQuery).get();
  const otherLedger = join(data, 'bailian-' + (mode === 'validation' ? 'daily' : 'validation') + '.sqlite');
  function unsettledOtherWindow() {
    if (!existsSync(otherLedger)) return false;
    const other = new DatabaseSync(otherLedger, { readOnly: true });
    try { return Boolean(other.prepare(pendingQuery).get()); }
    finally { other.close(); }
  }
  function attempts() {
    return db.prepare('SELECT row FROM attempts WHERE quota=?').all(id).map(row => JSON.parse(row.row));
  }
  function reconciledCost() {
    const row = db.prepare('SELECT COALESCE(SUM(accountedNanoCny), 0) AS total FROM reconciled_attempts WHERE quota=?').get(id);
    const total = Number(row?.total ?? 0);
    assert.ok(Number.isSafeInteger(total) && total >= 0, 'Invalid reconciled Cloud ledger cost');
    return total;
  }
  function usage() {
    if (mode === 'daily') {
      const rows = db.prepare('SELECT state,row FROM attempts WHERE quota=?').all(id);
      return { requests: rows.length, samples: rows.reduce((total, { row }) => {
        const record = JSON.parse(row);
        return total + record.to - record.from;
      }, 0), estimate: dailyEstimatedCost(rows) + reconciledCost() };
    }
    const seen = attempts();
    return { requests: seen.length, samples: seen.reduce((total, row) => total + row.to - row.from, 0),
      estimate: seen.reduce((total, row) => total + (row.estimateNanoCny ?? row.reservedNanoCny), 0) + reconciledCost() };
  }
  function activeCeiling() {
    const now = clock();
    if (now >= expiresAt) return;
    if (mode === 'validation') return estimateCeilingNanoCny;
    const ceiling = readDailyCeiling(releasePolicyPath);
    if (dailyBeijingWindow(ceiling, now)?.id === id) return ceiling;
  }
  function ready(used = usage()) {
    const ceiling = activeCeiling();
    if (existsSync(join(data,'admission-blocked.json'))) return false;
    return ceiling !== undefined && !pending() && !unsettledOtherWindow() &&
      used.estimate + reserveNanoCny <= ceiling;
  }
  function verify(binding) {
    const { cloudGrant, sourceKey, owner, authorizationVersion, ranges, effective, representation } = binding;
    assert.match(representation.digest ?? '', /^[a-f0-9]{64}$/, 'Cloud requires an immutable complete track');
    assert.ok(effective === 'Cloud' && cloudGrant && cloudGrant.mode === mode &&
      cloudGrant.authorizationVersion === authorizationVersion && cloudGrant.sourceKey === sourceKey &&
      hash(JSON.stringify(owner)) === cloudGrant.ownerSha256 && Array.isArray(cloudGrant.ranges) && cloudGrant.ranges.length &&
      cloudGrant.ranges.every(({from,to}) => Number.isSafeInteger(from) && Number.isSafeInteger(to) && to > from &&
        ranges.some(range => range.from <= from && to <= range.to)),
    'Cloud grant is missing or differs from current task binding');
    if (cloud.renewalSha256 !== undefined) verifyRenewedBinding(data,binding,id,cloud.renewalSha256);
    else assert.equal(cloudGrant.windowId, id, 'Daily Cloud grant belongs to another Beijing day');
    return cloudGrant;
  }
  function reserve(row,binding) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const used = usage();
      assert.ok(ready(used), 'Cloud accounting ceiling reached');
      // A changed planner cannot send any part of a previously dispatched window again.
      const overlap = db.prepare(`SELECT 1 FROM attempts WHERE state <> 'not-sent'
        AND json_extract(row, '$.owner.taskId') = ? AND json_extract(row, '$.authorizationVersion') = ?
        AND json_extract(row, '$.sourceKey') = ? AND json_extract(row, '$.from') < ? AND json_extract(row, '$.to') > ? LIMIT 1`)
        .get(row.owner.taskId, row.authorizationVersion, row.sourceKey, row.to, row.from);
      assert.ok(!overlap, 'A prior Cloud attempt already covers this audio');
      if (mode==='daily' && protectedAttempts(db,data,a=>(a.owner.taskId===row.owner.taskId || binding.cloudGrant.redo!==true) && overlapsHold(a,binding,row)).length)
        throw Object.assign(Error('Previously dispatched audio is protected'),{code:'cloud-overlap-protected'});
      // An unresolved or settled same-piece record prevents issuing it twice.
      const scope = hash(JSON.stringify([row.owner, row.authorizationVersion, row.sourceKey, row.from, row.to]));
      const existingNotSent = db.prepare("SELECT quota,state,row FROM attempts WHERE scope=? AND state='not-sent'").get(scope);
      if (existingNotSent) {
        let priorJobId = 'unknown';
        try { priorJobId = JSON.parse(existingNotSent.row)?.jobId ?? 'unknown'; } catch {}
        db.prepare(`INSERT INTO reconciled_attempts(scope,quota,jobId,disposition,priorState,priorRow,accountedNanoCny,note,reconciledAt)
          VALUES(?,?,?,?,?,?,?,?,?)`).run(scope, existingNotSent.quota, priorJobId, 'not-sent-superseded',
          existingNotSent.state, existingNotSent.row, 0, 'superseded-by-retry', new Date().toISOString());
        db.prepare("DELETE FROM attempts WHERE scope=? AND state='not-sent'").run(scope);
      }
      db.prepare('INSERT INTO attempts VALUES(?,?,?,?)').run(scope, id, 'pending', JSON.stringify(row));
      db.exec('COMMIT');
      return scope;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  return { model, ready, verify, close: () => db.close(), launch(generation, journal) {
    let exited = false;
    const done = Promise.withResolvers();
    return { generation, ready: Promise.resolve(), exit: done.promise, get exited() { return exited; },
      async stop() { exited = true; done.resolve({ code: 0 }); },
      async run(jobId, input) {
        const { directory, startSample: from, signal } = input;
        const [request, wav] = await Promise.all([
          readFile(join(directory, 'request.json'), 'utf8').then(JSON.parse), readFile(join(directory, 'upload.wav')),
        ]);
        const { owner } = request;
        const { binding } = JSON.parse(readFileSync(join(data, 'task-bindings', hash(owner.taskId) + '.json'), 'utf8'));
        const samples = canonicalSamples(wav, windowSamplesFor(binding.processingVersion));
        const to = from + samples, wavSha256 = hash(wav);
        const preflight = async () => {
          const grant = verify(binding);
          assert.ok(JSON.stringify(binding.owner) === JSON.stringify(owner) && grant.ranges.some(range => range.from <= from && to <= range.to) &&
          jobId === request.jobId && request.startSample === from && request.originExplicit === true && request.audioSha256 === wavSha256);
        };
        const encodedSha256 = binding.representation.digest;
        const marker = { backend: 'DashScope', region, model, mode: rehearsal ? 'rehearsal' : 'live', protocol: 'sse', jobId, from, to,
          billingScope: mode, quotaId: id,
          ...(mode==='daily' && cloud.renewalSha256 && {renewalSha256:cloud.renewalSha256}),
          wavSha256, encodedSha256, pcmSha256: hash(wav.subarray(44)) };
        let send, scope;
        const pendingAttempt = { jobId, owner, from, to, wavSha256, sourceKey: binding.sourceKey,
          authorizationVersion: binding.authorizationVersion, reservedNanoCny: reserveNanoCny, quotaId: id,
          ...(marker.renewalSha256 && {renewalSha256:marker.renewalSha256}),
          ...(mode === 'validation' && { validationSample: binding.cloudGrant.sample }) };
        try {
          await preflight();
          signal.throwIfAborted();
          assert.ok(ready(), 'Cloud accounting ceiling reached');
          const credential = await credentialReader(credentialPowerShell, credentialDirectory);
          send = transportFactory({ workspace, credential });
          signal.throwIfAborted();
          scope = reserve(pendingAttempt,binding);
        } catch (error) {
          await writeJson(join(directory, 'result.json'), { status: 'failed', preflight: true,
            ...(error.code==='cloud-overlap-protected' && {code:error.code}) });
          throw error;
        }
        if (mode === 'daily') {
          try {
            await writeJson(join(directory, 'cloud-attempt.json'), marker);
            journal('cloud-asr-intent', { jobId, from, to, wavSha256, protocol: 'sse', billingScope: mode, quotaId: id });
            signal.throwIfAborted();
            const ceiling = activeCeiling();
            if(marker.renewalSha256) verifyRenewedBinding(data,binding,id,marker.renewalSha256);
            assert.ok(ceiling !== undefined && usage().estimate <= ceiling, 'Daily Cloud reservation expired or the owner lowered the limit');
          } catch (error) {
            db.prepare('UPDATE attempts SET state=?,row=? WHERE scope=?').run('not-sent',
              JSON.stringify({ ...pendingAttempt, state: 'not-sent', estimateNanoCny: 0 }), scope);
            await writeJson(join(directory, 'result.json'), { status: 'failed', preflight: true });
            throw error;
          }
        } else {
          await writeJson(join(directory, 'cloud-attempt.json'), marker);
          journal('cloud-asr-intent', { jobId, from, to, wavSha256, protocol: 'sse' });
        }
        try {
          const upstream = await send(envelope(wav), true, signal, { samples });
          await writeJson(join(directory, 'cloud-transport-sse.json'), upstream.receipt);
          let final;
          if (upstream.receipt.status === 200) {
            try {
              final = { ...upstream.receipt, ...(upstream.finalTranscript ? upstream.finalTranscript()
                : transcriptReceipt(upstream.bytes, upstream.receipt.type, samples)) };
            } catch(error) {
              // The HTTP body is complete. Only accounting issues can take this branch.
              if(mode!=='daily' || !(error instanceof UnsettledResponse) ||
                !priceIssues.has(error.diagnostics.code)) throw error;
              const saved={...marker,state:'settlement-unknown',diagnostics:error.diagnostics,replay:error.replay};
              const evidence=join(directory,'cloud-unsettled.json'),receipt=join(directory,'cloud-receipt.json');
              await writeJson(evidence,saved);
              const terminal=unpricedReceipt(marker,upstream.receipt,await readFile(evidence));
              await writeJson(receipt,terminal);
              const held=buildHold(pendingAttempt,terminal,binding,await readFile(receipt),error.diagnostics.peaks);
              const change=db.prepare("UPDATE attempts SET state=?,row=? WHERE scope=? AND state='pending' AND row=?")
                .run(unpriced,JSON.stringify(held),scope,JSON.stringify(pendingAttempt));
              assert.equal(change.changes,1);
              journal('cloud-asr-terminal-unpriced',{jobId,requestId:terminal.requestId,holdNanoCny:held.holdNanoCny});
              const {sentences}=assessTranscript(error.replay,samples);
              return await publish('completed',sentences);
            }
          }
          else if (isCompleteRejectionStatus(upstream.receipt.status)) {
            const rejectionDiagnostic = upstream.rejection?.diagnostic;
            if (upstream.rejection?.ambiguousUsage) {
              throw new UnsettledResponse({ code: 'rejection-usage-conflict', transport: upstream.receipt,
                rejectionDiagnostic });
            }
            const noWords = mode === 'daily' && upstream.receipt.status === 400 &&
              upstream.rejection?.condition === noWordsState && hasNoWordsDiagnostic(rejectionDiagnostic);
            final = { ...upstream.receipt, state: noWords ? noWordsState : 'rejected-http', rejectionDiagnostic,
              ...(noWords && { providerBilling: 'not-reported' }) };
          } else throw Error('Cloud response has no confirmed settlement');
          await writeJson(join(directory, 'cloud-receipt.json'), { ...marker, ...final });
          const { state, requestId, usage, status, providerBilling } = final;
          const estimateNanoCny = mode === 'daily' && state === 'rejected-http' ? 0 : final.estimateNanoCny;
          db.prepare('UPDATE attempts SET state=?,row=? WHERE scope=?').run(state,
            JSON.stringify({ ...pendingAttempt, state, requestId, usage, estimateNanoCny, status, providerBilling }), scope);
          journal('cloud-asr-receipt', { jobId, state, requestId, usage, estimateNanoCny, status });
          if (state !== 'completed' && state !== noWordsState) {
            await writeJson(join(directory, 'result.json'), { status: 'failed' });
            throw Error('Cloud receipt has no publishable transcript');
          }
          return await publish(state,final.sentences);
          async function publish(contentState,sentences) {
            await writeJson(join(directory,'model.json'),{backend:'DashScope',model,region});
            const response={model,duration:samples/16000,...(contentState===noWordsState
              ? {content_status:noWordsState} : {text:sentences.map(s=>s.text).join('\n')})};
            await writeJson(join(directory,'result.json'),{status:contentState,response});
            return response;
          }
        } catch (error) {
          if (pending()) {
            if (mode === 'daily' && isConfirmedPreConnectFailure(error)) {
              const notSentRecord = { ...pendingAttempt, state: 'not-sent', estimateNanoCny: 0,
                notSentReason: error.code, connected: false };
              db.prepare('UPDATE attempts SET state=?,row=? WHERE scope=?').run('not-sent',
                JSON.stringify(notSentRecord), scope);
              try {
                await writeJson(join(directory, 'cloud-not-sent.json'), { ...marker, state: 'not-sent',
                  phase: error.phase, code: error.code, connected: false, transport: error.receipt });
              } catch { /* Diagnostic write failure cannot overturn the confirmed not-sent state. */ }
              await writeJson(join(directory, 'result.json'), { status: 'failed', notSent: true, code: error.code });
              journal('cloud-asr-not-sent', { jobId, code: error.code, phase: error.phase });
              throw Object.assign(Error('Cloud ASR connection failed before any request bytes were sent (' + error.code + ')'),
                { code: 'cloud-network-not-sent' });
            }
            if(error instanceof IncompleteTransport || error instanceof UnsettledResponse){
              const partial=error instanceof UnsettledResponse
                ? {diagnostics:error.diagnostics,replay:error.replay}
                : {phase:error.phase,code:error.code,connected:error.receipt?.connected,transport:error.receipt};
              try{await writeJson(join(directory,'cloud-unsettled.json'),{...marker,state:'settlement-unknown',
                reservedNanoCny:reserveNanoCny,...partial});}
              catch{/* The outstanding reservation remains authoritative. */}
            }
            journal('cloud-asr-settlement-pending',{jobId});
          }
          throw error;
        }
      },
    };
  } };
}

