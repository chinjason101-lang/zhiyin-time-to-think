// Copyright (c) 2026 chinjason101-lang
// SPDX-License-Identifier: SUL-1.0

import { unpriced, verifyHold, chargeForHold } from '../audio/cloud/unpriced.mjs';
import { model, region, hash } from '../audio/cloud/dashscope.mjs';
import { randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, constants, existsSync, fsyncSync, linkSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, unlinkSync, writeSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { dailyCloudUsage } from './daily-policy.mjs';
import { noWordsState } from '../audio/cloud/rejection.mjs';

const jobIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const validDispositions = new Set(['unbilled', 'billed-external', 'abandoned']);
const settledReceiptStates = new Set(['completed', 'incomplete-timestamps', noWordsState, unpriced]);
const nanoPerYuan = 1_000_000_000;

function readJsonStrict(path) {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if (error?.code === 'ENOENT') return { state: 'missing', value: undefined };
    return { state: 'corrupted', value: undefined, error };
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    return { state: 'corrupted', value: undefined };
  }
  try {
    return { state: 'ok', value: JSON.parse(readFileSync(path, 'utf8')) };
  } catch (error) {
    return { state: 'corrupted', value: undefined, error };
  }
}

function readJsonSafe(path) {
  const res = readJsonStrict(path);
  return res.state === 'ok' ? res.value : undefined;
}

function formatSec(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function formatYuan(nanoCny) {
  if (!Number.isFinite(nanoCny) || nanoCny < 0) return '¥0.000';
  return '¥' + (nanoCny / nanoPerYuan).toFixed(4).replace(/0$/, '');
}

function readJournal(gatewayDir, { strict = false } = {}) {
  const path = join(gatewayDir, 'events.jsonl');
  if (!existsSync(path)) return [];
  let raw;
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.isSymbolicLink()) throw Error('Gateway journal is not a regular file');
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    if (strict) throw Object.assign(Error('Gateway events.jsonl is unreadable: ' + (error?.message ?? error)), { code: 'journal-corrupted' });
    return [];
  }
  if (raw && !raw.endsWith('\n')) {
    if (strict) throw Object.assign(Error('Gateway events.jsonl has an incomplete tail line; refusing to mutate recovery state.'), { code: 'journal-corrupted' });
    return [];
  }
  const rows = [];
  for (const line of raw.trimEnd().split('\n')) {
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object' || typeof parsed.event !== 'string') {
        throw Error('Invalid journal record');
      }
      rows.push(parsed);
    } catch (error) {
      if (strict) throw Object.assign(Error('Gateway events.jsonl contains corrupted JSON; refusing to mutate recovery state.'), { code: 'journal-corrupted' });
      return [];
    }
  }
  return rows;
}

function ensureReconciledTable(db) {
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
}

function isLockBusyError(error) {
  return /locked|busy/i.test(String(error?.message ?? ''));
}

function gatewayLockBusy(gatewayDir) {
  const ownerSqlite = join(gatewayDir, 'owner.sqlite');
  if (!existsSync(ownerSqlite)) return false;
  let db;
  try {
    db = new DatabaseSync(ownerSqlite, { timeout: 100 });
    db.exec('BEGIN IMMEDIATE');
    db.exec('ROLLBACK');
    return false;
  } catch (error) {
    return isLockBusyError(error);
  } finally {
    try { db?.close(); } catch {}
  }
}

/**
 * Reuses Audio Gateway's authoritative owner.sqlite RESERVED lock (BEGIN IMMEDIATE)
 * across the entire reconciliation transaction.
 * - Eliminates the TOCTOU window between gateway check and reconciliation work.
 * - Mutually excludes both Audio Gateway startup and concurrent recovery invocations.
 * - OS-backed SQLite file locks are automatically released by the kernel on process crash
 *   (no stale PID lock files and no PID reuse deadlocks).
 */
function withGatewayExclusiveLock(gatewayDir, fn) {
  const ownerSqlite = join(gatewayDir, 'owner.sqlite');
  let db;
  let locked = false;
  try {
    db = new DatabaseSync(ownerSqlite, { timeout: 100 });
    db.exec('BEGIN IMMEDIATE');
    locked = true;
  } catch (error) {
    try { db?.close(); } catch {}
    if (isLockBusyError(error)) {
      throw Object.assign(
        Error('Audio Gateway or another recovery process currently holds owner.sqlite. Wait for active tasks to settle or close DSH NEXT before reconciling.'),
        { code: 'gateway-active' }
      );
    }
    throw error;
  }
  try {
    return fn();
  } finally {
    if (locked) {
      try { db.exec('ROLLBACK'); } catch {}
    }
    try { db.close(); } catch {}
  }
}

function writeJsonAtomicNoOverwrite(targetPath, payload, { onAfterTmpWrite } = {}) {
  const dir = dirname(targetPath);
  const base = basename(targetPath);
  // Clean up any orphaned temp files from previously crashed reconcile runs (safe under owner.sqlite lock)
  for (const name of readdirSync(dir)) {
    if (name === base + '.reconcile.tmp' || (name.startsWith(base + '.') && name.endsWith('.reconcile.tmp'))) {
      try { unlinkSync(join(dir, name)); } catch {}
    }
  }
  const tmpPath = `${targetPath}.${randomUUID()}.reconcile.tmp`;
  const data = Buffer.from(JSON.stringify(payload, null, 2) + '\n', 'utf8');
  let fd;
  try {
    fd = openSync(tmpPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY);
    let offset = 0;
    while (offset < data.length) {
      offset += writeSync(fd, data, offset, data.length - offset);
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    if (typeof onAfterTmpWrite === 'function') onAfterTmpWrite(tmpPath);
    // linkSync fails with EEXIST if targetPath appeared concurrently, and never produces partial target bytes
    linkSync(tmpPath, targetPath);
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
    try { unlinkSync(tmpPath); } catch {}
  }
}

function listPendingAttempts(gatewayDir) {
  const pending = [];
  for (const mode of ['daily', 'validation']) {
    const dbPath = join(gatewayDir, `bailian-${mode}.sqlite`);
    if (!existsSync(dbPath)) continue;
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec('PRAGMA query_only=ON');
      const rows = db.prepare("SELECT scope, quota, state, row FROM attempts WHERE state='pending'").all();
      for (const item of rows) {
        const parsed = JSON.parse(item.row);
        const jobDir = join(gatewayDir, 'jobs', parsed.jobId);
        const unsettled = readJsonSafe(join(jobDir, 'cloud-unsettled.json'));
        const result = readJsonSafe(join(jobDir, 'result.json'));
        const receipt = readJsonSafe(join(jobDir, 'cloud-receipt.json'));
        const fromSec = parsed.from / 16000;
        const toSec = parsed.to / 16000;
        const observedBytes = unsettled?.transport?.responseBytesObserved;
        const billingRisk = observedBytes > 0
          ? 'high-provider-charge-possible'
          : unsettled?.connected === false
            ? 'low-not-connected'
            : 'unknown-check-provider-bill';
        pending.push({
          ledgerMode: mode,
          scope: item.scope,
          quota: item.quota,
          jobId: parsed.jobId,
          taskId: parsed.owner?.taskId ?? null,
          sessionId: parsed.owner?.sessionId ?? null,
          fromSample: parsed.from,
          toSample: parsed.to,
          rangeLabel: `${formatSec(fromSec)}–${formatSec(toSec)}`,
          reservedNanoCny: parsed.reservedNanoCny ?? 50_000_000,
          reservedYuan: formatYuan(parsed.reservedNanoCny ?? 50_000_000),
          phase: unsettled?.phase ?? 'unknown',
          code: unsettled?.code ?? null,
          connected: unsettled?.connected ?? unsettled?.transport?.connected ?? null,
          httpStatus: unsettled?.transport?.status ?? null,
          responseBytesObserved: observedBytes ?? null,
          billingRisk,
          hasSettledCloudReceipt: Boolean(receipt && settledReceiptStates.has(receipt.state)),
          hasResultJson: result !== undefined,
          resultStatus: result?.status ?? 'no-final-result',
        });
      }
    } finally { db.close(); }
  }
  return pending;
}

function listUnconfirmedGatewayJobs(gatewayDir, events = readJournal(gatewayDir)) {
  const jobsDir = join(gatewayDir, 'jobs');
  if (!existsSync(jobsDir)) return [];
  const byJob = new Map();
  const emergency = new Set();
  for (const entry of events) {
    if (entry.event === 'owned-worker-emergency-stop' || entry.event === 'owned-worker-job-deadline') {
      emergency.add(entry.generation);
    }
    if (!entry.jobId) continue;
    const rec = byJob.get(entry.jobId) ?? { dispatched: false };
    if (entry.event === 'dispatched') { rec.dispatched = true; rec.generation = entry.generation; }
    if (entry.event === 'backend-settled') rec.settled = entry.ok ? 'success' : 'failure';
    if (entry.event === 'operator-reconciled') { rec.reconciled = true; rec.reconciledDisposition = entry.disposition; }
    if (entry.event === 'recovery-interrupted') rec.interrupted = true;
    byJob.set(entry.jobId, rec);
  }
  const unconfirmed = [];
  for (const id of readdirSync(jobsDir)) {
    if (!jobIdPattern.test(id)) continue;
    const jobDir = join(jobsDir, id);
    const request = readJsonSafe(join(jobDir, 'request.json'));
    if (!request) continue;
    const resultInfo = readJsonStrict(join(jobDir, 'result.json'));
    const result = resultInfo.state === 'ok' ? resultInfo.value : undefined;
    const seen = byJob.get(id);
    const status = resultInfo.state === 'corrupted' ? 'corrupted-result' : (result?.status ?? 'no-final-result');
    if (['completed', noWordsState].includes(status)) continue;
    if (!seen?.dispatched && status === 'no-final-result') continue;
    // A reconciled result.json is only confirmed once operator-reconciled is also recorded in events.jsonl
    if (status === 'failed' && (seen?.reconciled === true || (!result?.reconciled && seen?.settled === 'failure' && !emergency.has(seen.generation)))) {
      continue;
    }
    const unsettled = readJsonSafe(join(jobDir, 'cloud-unsettled.json'));
    const receipt = readJsonSafe(join(jobDir, 'cloud-receipt.json'));
    unconfirmed.push({
      jobId: id,
      taskId: request.owner?.taskId ?? null,
      startSample: request.startSample,
      status,
      settled: seen?.settled ?? null,
      interrupted: Boolean(seen?.interrupted),
      emergency: Boolean(seen?.generation && emergency.has(seen.generation)),
      hasCloudUnsettled: Boolean(unsettled),
      hasSettledCloudReceipt: Boolean(receipt && settledReceiptStates.has(receipt.state)),
      reconciledResultPendingJournal: Boolean(result?.reconciled && !seen?.reconciled),
      phase: unsettled?.phase ?? null,
      code: unsettled?.code ?? null,
    });
  }
  return unconfirmed;
}

function listIncompleteReconciliations(gatewayDir, events = readJournal(gatewayDir)) {
  const reconciledEvents = new Map();
  for (const entry of events) {
    if (entry.event === 'operator-reconciled' && entry.jobId) {
      reconciledEvents.set(entry.jobId, entry);
    }
  }
  const incomplete = [];
  const seenJobs = new Set();
  for (const mode of ['daily', 'validation']) {
    const dbPath = join(gatewayDir, `bailian-${mode}.sqlite`);
    if (!existsSync(dbPath)) continue;
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec('PRAGMA query_only=ON');
      const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='reconciled_attempts'").get();
      if (!hasTable) continue;
      const rows = db.prepare("SELECT jobId, disposition, accountedNanoCny, reconciledAt FROM reconciled_attempts WHERE disposition <> 'not-sent-superseded' ORDER BY id DESC").all();
      for (const row of rows) {
        if (seenJobs.has(row.jobId)) continue;
        seenJobs.add(row.jobId);
        const resultInfo = readJsonStrict(join(gatewayDir, 'jobs', row.jobId, 'result.json'));
        const hasResult = resultInfo.state === 'ok' && resultInfo.value?.status === 'failed';
        const hasJournal = reconciledEvents.has(row.jobId);
        if (!hasResult || !hasJournal) {
          incomplete.push({
            jobId: row.jobId,
            ledgerMode: mode,
            disposition: row.disposition,
            accountedNanoCny: Number(row.accountedNanoCny ?? 0),
            missingResult: !hasResult,
            missingJournal: !hasJournal,
            reconciledAt: row.reconciledAt,
          });
        }
      }
    } finally { db.close(); }
  }
  return incomplete;
}

function findAuthoritativeReconciliation(gatewayDir, jobId, existingResult, events) {
  const records = [];
  for (const mode of ['daily', 'validation']) {
    const dbPath = join(gatewayDir, `bailian-${mode}.sqlite`);
    if (!existsSync(dbPath)) continue;
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec('PRAGMA query_only=ON');
      const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='reconciled_attempts'").get();
      if (!hasTable) continue;
      const row = db.prepare("SELECT disposition, accountedNanoCny, reconciledAt, note FROM reconciled_attempts WHERE jobId=? AND disposition <> 'not-sent-superseded' ORDER BY id DESC LIMIT 1").get(jobId);
      if (row) {
        records.push({
          source: `ledger:${mode}`,
          ledgerMode: mode,
          disposition: row.disposition,
          accountedNanoCny: Number(row.accountedNanoCny ?? 0),
          at: row.reconciledAt,
          note: row.note,
        });
      }
    } finally { db.close(); }
  }
  if (existingResult?.reconciled?.disposition) {
    records.push({
      source: 'result.json',
      disposition: existingResult.reconciled.disposition,
      accountedNanoCny: Number(existingResult.reconciled.accountedNanoCny ?? 0),
      at: existingResult.reconciled.at,
      note: existingResult.reconciled.note,
    });
  }
  const journalEvent = events.find(e => e.jobId === jobId && e.event === 'operator-reconciled');
  if (journalEvent?.disposition) {
    records.push({
      source: 'events.jsonl',
      disposition: journalEvent.disposition,
      accountedNanoCny: Number(journalEvent.accountedNanoCny ?? 0),
      at: journalEvent.at,
      note: journalEvent.note,
    });
  }
  return records;
}

function hasSettledLedgerRow(gatewayDir, jobId) {
  for (const mode of ['daily', 'validation']) {
    const dbPath = join(gatewayDir, `bailian-${mode}.sqlite`);
    if (!existsSync(dbPath)) continue;
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec('PRAGMA query_only=ON');
      const rows = db.prepare("SELECT state, row FROM attempts WHERE state <> 'pending' AND state <> 'not-sent'").all();
      for (const r of rows) {
        try {
          if (JSON.parse(r.row)?.jobId === jobId && settledReceiptStates.has(r.state)) return { mode, state: r.state };
        } catch {}
      }
    } finally { db.close(); }
  }
  return null;
}

function summarizeTaskAssets(dataRoot, gatewayDir) {
  const tasksDir = join(dataRoot, 'tasks');
  if (!existsSync(tasksDir)) return [];
  const completedByTask = new Map();
  const dailyDbPath = join(gatewayDir, 'bailian-daily.sqlite');
  if (existsSync(dailyDbPath)) {
    const db = new DatabaseSync(dailyDbPath, { readOnly: true });
    try {
      db.exec('PRAGMA query_only=ON');
      for (const { state, row } of db.prepare('SELECT state, row FROM attempts').all()) {
        const parsed = JSON.parse(row);
        const tid = parsed.owner?.taskId;
        if (!tid) continue;
        const cur = completedByTask.get(tid) ?? { completed: 0, completedSamples: 0, settledNanoCny: 0, pending: 0, notSent: 0 };
        if (state === 'completed' || state === unpriced) {
          cur.completed++;
          cur.completedSamples += Math.max(0, (parsed.to ?? 0) - (parsed.from ?? 0));
          cur.settledNanoCny += parsed.reconciliation?.chargedNanoCny ?? parsed.estimateNanoCny ?? 0;
        } else if (state === 'pending') {
          cur.pending++;
        } else if (state === 'not-sent') {
          cur.notSent++;
        }
        completedByTask.set(tid, cur);
      }
    } finally { db.close(); }
  }
  const tasks = [];
  for (const tid of readdirSync(tasksDir)) {
    if (!/^[a-f0-9]{64}$/u.test(tid)) continue;
    const tdir = join(tasksDir, tid);
    const source = readJsonSafe(join(tdir, 'source.json'));
    const reportExists = existsSync(join(tdir, `video-${tid}.md`));
    const stats = completedByTask.get(tid);
    if (!source && !stats) continue;
    const mediaPreserved = Boolean(source?.path && existsSync(source.path));
    tasks.push({
      taskId: tid,
      shortId: tid.slice(0, 10),
      platform: source?.identity?.platform ?? null,
      mediaPreserved,
      mediaBytes: source?.bytes ?? null,
      reportDeliveredFileExists: reportExists,
      cloudCompletedSlices: stats?.completed ?? 0,
      cloudCompletedSeconds: Number(((stats?.completedSamples ?? 0) / 16000).toFixed(1)),
      cloudSettledEstimateYuan: formatYuan(stats?.settledNanoCny ?? 0),
      cloudPendingSlices: stats?.pending ?? 0,
      cloudNotSentSlices: stats?.notSent ?? 0,
    });
  }
  return tasks;
}

export function inspectRecoveryState(dataRoot) {
  if (typeof dataRoot !== 'string' || !isAbsolute(dataRoot)) {
    throw Error('dataRoot must be an absolute path');
  }
  const gatewayDir = join(dataRoot, 'audio', 'gateway');
  const fencePath = join(gatewayDir, 'admission-blocked.json');
  const fence = existsSync(fencePath) ? (readJsonSafe(fencePath) ?? { present: true }) : null;
  let journalCorrupted = false;
  let events = [];
  if (existsSync(gatewayDir)) {
    try {
      events = readJournal(gatewayDir, { strict: true });
    } catch {
      journalCorrupted = true;
    }
  }
  const pendingAttempts = existsSync(gatewayDir) ? listPendingAttempts(gatewayDir) : [];
  const unconfirmedJobs = existsSync(gatewayDir) && !journalCorrupted ? listUnconfirmedGatewayJobs(gatewayDir, events) : [];
  const incompleteReconciliations = existsSync(gatewayDir) && !journalCorrupted ? listIncompleteReconciliations(gatewayDir, events) : [];
  const usage = dailyCloudUsage(dataRoot);
  const tasks = summarizeTaskAssets(dataRoot, gatewayDir);
  const gatewayBusy = existsSync(gatewayDir) ? gatewayLockBusy(gatewayDir) : false;
  const needsReconciliation = Boolean(fence || pendingAttempts.length || unconfirmedJobs.length || incompleteReconciliations.length || journalCorrupted);
  return {
    dataRoot: resolve(dataRoot),
    gatewayBusy,
    fenceActive: Boolean(fence),
    fence,
    journalCorrupted,
    needsReconciliation,
    completedCharges: completedCharges(gatewayDir),
    pendingAttempts,
    unconfirmedJobs,
    incompleteReconciliations,
    dailyUsage: usage,
    tasks,
  };
}

// This branch only records an operator's bill check. Completed content,
// dispatch identity, held amount and all original receipts remain intact.
function reviewCompletedCharge(gatewayDir, jobId, disposition, amountCny, note) {
  const path = join(gatewayDir, 'bailian-daily.sqlite');
  if (!existsSync(path)) return;
  const db = new DatabaseSync(path);
  try {
    db.exec('BEGIN IMMEDIATE');
    const rows = db.prepare('SELECT * FROM attempts WHERE state=? AND json_extract(row, ?) = ?')
      .all(unpriced, '$.jobId', jobId);
    if (!rows.length) return;
    if (rows.length !== 1) throw Error('Ambiguous completed job');
    const [row] = rows;
    const held = verifyHold(gatewayDir, row);
    const amount = disposition === 'unbilled' && amountCny == null ? '0' : String(amountCny ?? '');
    if (!/^(?:0|[1-9]\d{0,6})(?:\.\d{1,9})?$/.test(amount) || disposition === 'abandoned')
      throw Error('A completed transcript needs a verified bill amount in CNY, or leave its reservation intact.');
    const [whole, fraction = ''] = amount.split('.');
    const chargedNanoCny = Number(whole) * nanoPerYuan + Number(fraction.padEnd(9, '0'));
    if (!Number.isSafeInteger(chargedNanoCny) || (chargedNanoCny === 0) !== (disposition === 'unbilled'))
      throw Error('Charge does not match the bill disposition');
    const existing = held.reconciliation;
    if (existing && existing.chargedNanoCny !== chargedNanoCny) throw Error('Conflicting prior bill verification');
    if (!existing) {
      const reconciliation = { jobId, requestId: held.requestId, chargedNanoCny, model, region,
        disposition, basis: 'operator-verified', note, reviewedAt: new Date().toISOString() };
      reconciliation.evidenceSha256 = hash(JSON.stringify([held.receiptSha256, reconciliation]));
      const next = { ...held, reconciliation };
      chargeForHold(next);
      const change = db.prepare('UPDATE attempts SET row=? WHERE scope=? AND state=? AND row=?')
        .run(JSON.stringify(next), row.scope, unpriced, row.row);
      if (change.changes !== 1) throw Error('Charge changed while recording the review');
    }
    db.exec('COMMIT');
    return { ok: true, jobId, taskId: held.owner.taskId, disposition, contentPreserved: true,
      accountedNanoCny: chargedNanoCny, accountedYuan: formatYuan(chargedNanoCny),
      ledgerAction: existing ? 'already-verified' : 'operator-verified',
      resultAction: 'unchanged', journalAction: 'unchanged',
      nextStep: 'Only the budget was updated. The transcript is preserved. No redispatch is needed.' };
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK');
    db.close();
  }
}

function completedCharges(gatewayDir) {
  const path = join(gatewayDir, 'bailian-daily.sqlite');
  if (!existsSync(path)) return [];
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare('SELECT row FROM attempts WHERE state=?').all(unpriced).map(({row}) => {
      const a = JSON.parse(row);
      return { jobId: a.jobId, requestId: a.requestId, day: a.quotaId, taskId: a.owner?.taskId,
        reservedNanoCny: a.holdNanoCny, reviewed: !!a.reconciliation, accountedNanoCny: chargeForHold(a) };
    });
  } finally { db.close(); }
}

export function reconcileUnsettledJob(dataRoot, { jobId, disposition, amountCny, note = '', confirm = false, _onCheckpoint } = {}) {
  if (typeof dataRoot !== 'string' || !isAbsolute(dataRoot)) {
    throw Object.assign(Error('dataRoot must be an absolute path'), { code: 'invalid-data-root' });
  }
  if (confirm !== true) {
    throw Object.assign(Error('Explicit confirmation (--confirm) is required before reconciling unsettled billing state.'), { code: 'confirmation-required' });
  }
  if (!jobIdPattern.test(jobId ?? '')) {
    throw Object.assign(Error('Invalid jobId format (expected UUID).'), { code: 'invalid-job-id' });
  }
  if (!validDispositions.has(disposition)) {
    throw Object.assign(Error('Invalid disposition. Expected one of: unbilled, billed-external, abandoned.'), { code: 'invalid-disposition' });
  }
  const cleanNote = String(note ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 300) || `operator-${disposition}`;
  const gatewayDir = join(dataRoot, 'audio', 'gateway');
  if (!existsSync(gatewayDir)) {
    throw Object.assign(Error('Audio gateway store does not exist.'), { code: 'gateway-store-missing' });
  }
  const checkpoint = typeof _onCheckpoint === 'function' ? _onCheckpoint : () => {};

  return withGatewayExclusiveLock(gatewayDir, () => {
    checkpoint('lock-acquired');
    const jobDir = join(gatewayDir, 'jobs', jobId);
    const requestInfo = readJsonStrict(join(jobDir, 'request.json'));
    const request = requestInfo.state === 'ok' ? requestInfo.value : undefined;
    if (!request || request.jobId !== jobId) {
      throw Object.assign(Error('Job request evidence not found; refusing to reconcile without evidence.'), { code: 'job-evidence-missing' });
    }
    const events = readJournal(gatewayDir, { strict: true });
    const bill = reviewCompletedCharge(gatewayDir,jobId,disposition,amountCny,cleanNote);
    if (bill) return bill;
    if (amountCny !== undefined) throw Error('Verified amounts apply only to completed unpriced transcripts');
    if (events.some(e => e.jobId === jobId && e.event === 'backend-settled' && e.ok === true)) {
      throw Object.assign(Error('Refusing to reconcile a job that already settled successfully.'), { code: 'job-already-succeeded' });
    }
    const resultInfo = readJsonStrict(join(jobDir, 'result.json'));
    if (resultInfo.state === 'corrupted') {
      throw Object.assign(Error('Job result.json exists but is corrupted or unreadable; refusing to overwrite evidence.'), { code: 'job-result-corrupted' });
    }
    const existingResult = resultInfo.value;
    if (existingResult && ['completed', noWordsState].includes(existingResult.status)) {
      throw Object.assign(Error('Refusing to overwrite a completed job result.'), { code: 'job-already-succeeded' });
    }
    const receiptInfo = readJsonStrict(join(jobDir, 'cloud-receipt.json'));
    if (receiptInfo.state === 'ok' && settledReceiptStates.has(receiptInfo.value?.state)) {
      throw Object.assign(Error('Job already has a settled cloud-receipt.json; recover the paid receipt instead of marking it failed.'), { code: 'job-already-settled-receipt' });
    }
    const settledLedger = hasSettledLedgerRow(gatewayDir, jobId);
    if (settledLedger) {
      throw Object.assign(Error(`Job already settled in bailian-${settledLedger.mode}.sqlite (${settledLedger.state}); refusing to mark failed.`), { code: 'job-already-settled-receipt' });
    }

    // Check prior authoritative reconciliation across ledger, result.json, and events.jsonl
    const priorRecords = findAuthoritativeReconciliation(gatewayDir, jobId, existingResult, events);
    const distinctPriorDispositions = [...new Set(priorRecords.map(r => r.disposition))];
    if (distinctPriorDispositions.length > 1) {
      throw Object.assign(
        Error(`Inconsistent prior reconciliation state detected for ${jobId} (${distinctPriorDispositions.join(' vs ')}); manual audit required.`),
        { code: 'reconciliation-state-inconsistent' }
      );
    }
    if (distinctPriorDispositions.length === 1 && distinctPriorDispositions[0] !== disposition) {
      throw Object.assign(
        Error(`Job ${jobId} was already reconciled with disposition "${distinctPriorDispositions[0]}"; refusing conflicting replay with "${disposition}".`),
        { code: 'reconciliation-disposition-conflict', priorDisposition: distinctPriorDispositions[0] }
      );
    }

    const pendingBefore = listPendingAttempts(gatewayDir);
    const unconfirmedBefore = listUnconfirmedGatewayJobs(gatewayDir, events);
    const incompleteBefore = listIncompleteReconciliations(gatewayDir, events);
    const fencePath = join(gatewayDir, 'admission-blocked.json');
    const isPending = pendingBefore.some(p => p.jobId === jobId);
    const isUnconfirmed = unconfirmedBefore.some(u => u.jobId === jobId);
    const isIncomplete = incompleteBefore.some(i => i.jobId === jobId);
    const isAlreadyReconciled = priorRecords.length > 0;
    if (!isPending && !isUnconfirmed && !isIncomplete && !(isAlreadyReconciled && existsSync(fencePath))) {
      throw Object.assign(
        Error(`Job ${jobId} is not pending or unconfirmed and requires no reconciliation.`),
        { code: 'job-not-unsettled' }
      );
    }

    const authoritativePrior = priorRecords[0];
    const now = new Date().toISOString();
    let ledgerAction = 'none';
    let accountedNanoCny = authoritativePrior ? authoritativePrior.accountedNanoCny : 0;
    let matchedLedgerMode = authoritativePrior?.ledgerMode ?? null;

    for (const mode of ['daily', 'validation']) {
      const dbPath = join(gatewayDir, `bailian-${mode}.sqlite`);
      if (!existsSync(dbPath)) continue;
      const db = new DatabaseSync(dbPath);
      try {
        db.exec('PRAGMA synchronous=FULL;');
        ensureReconciledTable(db);
        db.exec('BEGIN IMMEDIATE');
        try {
          const pendingRows = db.prepare("SELECT scope, quota, state, row FROM attempts WHERE state='pending'").all();
          const match = pendingRows.find(r => {
            try { return JSON.parse(r.row)?.jobId === jobId; } catch { return false; }
          });
          if (match) {
            const parsed = JSON.parse(match.row);
            const reserved = Number.isSafeInteger(parsed.reservedNanoCny) && parsed.reservedNanoCny >= 0 ? parsed.reservedNanoCny : 50_000_000;
            accountedNanoCny = disposition === 'unbilled' ? 0 : reserved;
            db.prepare(`INSERT INTO reconciled_attempts(scope,quota,jobId,disposition,priorState,priorRow,accountedNanoCny,note,reconciledAt)
              VALUES(?,?,?,?,?,?,?,?,?)`).run(match.scope, match.quota, jobId, disposition, match.state, match.row,
              accountedNanoCny, cleanNote, now);
            db.prepare('DELETE FROM attempts WHERE scope=?').run(match.scope);
            db.exec('COMMIT');
            ledgerAction = 'reconciled';
            matchedLedgerMode = mode;
            break;
          }
          const already = db.prepare("SELECT disposition, accountedNanoCny FROM reconciled_attempts WHERE jobId=? AND disposition <> 'not-sent-superseded' ORDER BY id DESC LIMIT 1").get(jobId);
          db.exec('COMMIT');
          if (already) {
            if (already.disposition !== disposition) {
              throw Object.assign(
                Error(`Job ${jobId} was already reconciled with disposition "${already.disposition}"; refusing conflicting replay with "${disposition}".`),
                { code: 'reconciliation-disposition-conflict', priorDisposition: already.disposition }
              );
            }
            ledgerAction = 'already-reconciled';
            accountedNanoCny = Number(already.accountedNanoCny ?? 0);
            matchedLedgerMode = mode;
            break;
          }
        } catch (error) {
          try { db.exec('ROLLBACK'); } catch {}
          throw error;
        }
      } finally { db.close(); }
    }
    checkpoint('after-ledger-commit');

    // Write result.json durably & atomically if missing (fsync + hardlink, never overwrites existing result.json)
    const resultPath = join(jobDir, 'result.json');
    let resultAction = 'preserved';
    if (!existingResult) {
      const payload = {
        status: 'failed',
        reconciled: {
          schema: 'dsh-operator-reconciliation/1',
          jobId,
          disposition,
          accountedNanoCny,
          note: cleanNote,
          at: now,
        },
      };
      writeJsonAtomicNoOverwrite(resultPath, payload, {
        onAfterTmpWrite: () => checkpoint('after-tmp-write'),
      });
      resultAction = 'written';
    }
    checkpoint('after-result-write');

    // Append auditable event to events.jsonl if not already recorded
    const journalPath = join(gatewayDir, 'events.jsonl');
    let journalAction = 'preserved';
    if (!events.some(e => e.jobId === jobId && e.event === 'operator-reconciled')) {
      appendFileSync(journalPath, JSON.stringify({
        at: now,
        instanceId: 'operator-reconcile',
        event: 'operator-reconciled',
        jobId,
        disposition,
        accountedNanoCny,
        note: cleanNote,
      }) + '\n', { flush: true });
      journalAction = 'appended';
    }
    checkpoint('after-journal-append');

    // Append permanent human-readable reconciliation audit log
    appendFileSync(join(gatewayDir, 'reconciliation-audit.jsonl'), JSON.stringify({
      at: now,
      jobId,
      taskId: request.owner?.taskId ?? null,
      ledgerMode: matchedLedgerMode,
      disposition,
      accountedNanoCny,
      note: cleanNote,
      ledgerAction,
      resultAction,
      journalAction,
      replay: isAlreadyReconciled,
    }) + '\n', { flush: true });

    // Remove admission-blocked.json ONLY when zero pending ledger rows, zero unconfirmed jobs, AND zero incomplete reconciliations remain
    const freshEvents = readJournal(gatewayDir, { strict: true });
    const remainingPending = listPendingAttempts(gatewayDir);
    const remainingUnconfirmed = listUnconfirmedGatewayJobs(gatewayDir, freshEvents);
    const remainingIncomplete = listIncompleteReconciliations(gatewayDir, freshEvents);
    let fenceCleared = false;
    if (!remainingPending.length && !remainingUnconfirmed.length && !remainingIncomplete.length && existsSync(fencePath)) {
      unlinkSync(fencePath);
      fenceCleared = true;
    }

    return {
      ok: true,
      jobId,
      taskId: request.owner?.taskId ?? null,
      disposition,
      accountedNanoCny,
      accountedYuan: formatYuan(accountedNanoCny),
      ledgerAction,
      resultAction,
      journalAction,
      fenceCleared,
      remainingPendingCount: remainingPending.length,
      remainingUnconfirmedCount: remainingUnconfirmed.length,
      remainingIncompleteCount: remainingIncomplete.length,
      nextStep: fenceCleared
        ? `Settlement fence cleared. Original evidence preserved. Send "继续视频任务 ${request.owner?.taskId ?? ''}" in your original DSH chat to resume from cached slices.`
        : `Reconciled ${jobId}, but ${remainingPending.length} pending ledger row(s), ${remainingUnconfirmed.length} unconfirmed job(s), and ${remainingIncomplete.length} incomplete reconciliation(s) remain.`,
    };
  });
}

// Direct CLI entrypoint for plugin/scripts/recover-task.ps1 & scripts/recover-task.ps1
// Use realpathSync so invoking through a pnpm/DSH node_modules junction still matches import.meta.url.
function sameModulePath(a, b) {
  if (!a || !b) return false;
  try { return realpathSync(a).toLowerCase() === realpathSync(b).toLowerCase(); }
  catch { return resolve(a).toLowerCase() === resolve(b).toLowerCase(); }
}
const isMain = sameModulePath(fileURLToPath(import.meta.url), process.argv[1]);
if (isMain) {
  const args = process.argv.slice(2);
  const flag = name => {
    const idx = args.indexOf(name);
    return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
  };
  const has = name => args.includes(name);
  const dataRoot = flag('--data-root');
  try {
    if (has('--reconcile')) {
      const out = reconcileUnsettledJob(dataRoot, {
        jobId: flag('--job'),
        disposition: flag('--disposition'),
        amountCny: flag('--amount-cny'),
        note: flag('--note') ?? '',
        confirm: args.at(-1) === '--confirm' && !['--note','--amount-cny'].includes(args.at(-2)),
      });
      console.log(JSON.stringify(out, null, 2));
    } else {
      const out = inspectRecoveryState(dataRoot);
      console.log(JSON.stringify(out, null, 2));
    }
  } catch (error) {
    console.error(JSON.stringify({ ok: false, code: error?.code ?? 'recovery-error', message: error?.message ?? String(error) }));
    process.exitCode = 1;
  }
}
