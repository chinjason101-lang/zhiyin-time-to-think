import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { noWordsState } from '../audio/cloud/rejection.mjs';
import { unpriced,chargeForHold,protectedAttempts } from '../audio/cloud/unpriced.mjs';

export const dailyReserveNanoCny = 50_000_000;
const beijingOffsetMs = 8 * 60 * 60 * 1000;
const dayMs = 24 * 60 * 60 * 1000;

export function releasedScopePath(dataRoot) {
  if (typeof dataRoot === 'string' && isAbsolute(dataRoot)) return join(dataRoot, 'released-scopes.json');
}

export function readDailyPolicy(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) return;
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size < 1 || stat.size > 65536) return;
    const { cloudDaily } = JSON.parse(readFileSync(path, 'utf8'));
    const amount = cloudDaily?.estimateCeilingNanoCny;
    if (cloudDaily?.enabled === true && Number.isSafeInteger(amount) && amount >= dailyReserveNanoCny) return cloudDaily;
  } catch {
    // Missing and unreadable operator policy both prevent a daily dispatch.
  }
}

export function readDailyCeiling(path) {
  return readDailyPolicy(path)?.estimateCeilingNanoCny;
}

export function dailyBeijingWindow(estimateCeilingNanoCny, now = Date.now()) {
  if (!Number.isSafeInteger(estimateCeilingNanoCny) || estimateCeilingNanoCny < dailyReserveNanoCny ||
      !Number.isSafeInteger(now) || now < 0 || now > 8_640_000_000_000_000 - dayMs - beijingOffsetMs) return;
  const beijingMidnight = Math.floor((now + beijingOffsetMs) / dayMs) * dayMs;
  const day = new Date(beijingMidnight).toISOString().slice(0, 10);
  return Object.freeze({
    id: 'bailian-daily-' + day,
    estimateCeilingNanoCny,
    reserveNanoCny: dailyReserveNanoCny,
    expiresAt: beijingMidnight + dayMs - beijingOffsetMs,
  });
}

export function dailyIntentAllowed(intent) {
  return intent?.preferred === 'Cloud' && intent.privacy === 'policy_required' &&
    !intent.explicitLocal && !intent.policyError && !intent.forbidEgress;
}

const grantId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const publicSites = new Set(['bilibili', 'youtube', 'douyin']);
export function dailySourceAllowed(source) {
  if (grantId.test(source?.grantId ?? '')) return source.allowCloudASR === true;
  return publicSites.has(source?.identity?.platform) && source.usedLogin === false && source.accountState === 'anonymous' && source.accessRestricted !== true;
}

export function dailyEstimatedCost(attempts) {
  let total = 0;
  for (const { state, row } of attempts) {
    const entry = JSON.parse(row);
    if (!['pending','completed','not-sent','rejected-http','incomplete-timestamps',noWordsState,unpriced].includes(state) ||
        (entry.state!==undefined && entry.state!==state)) throw Error('Unknown or inconsistent Cloud attempt');
    const cost = state===unpriced ? chargeForHold(entry) : state === 'pending' ? entry.reservedNanoCny :
      entry.estimateNanoCny ?? entry.reservedNanoCny;
    if (!Number.isSafeInteger(cost) || cost < 0 || !Number.isSafeInteger(total + cost)) {
      throw Error('Invalid daily Cloud ledger estimate');
    }
    total += cost;
  }
  return total;
}

function readReconciledSummary(db, quotaId) {
  const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='reconciled_attempts'").get();
  if (!hasTable) return { count: 0, accountedNanoCny: 0 };
  const row = db.prepare(`SELECT COUNT(*) AS cnt, COALESCE(SUM(accountedNanoCny), 0) AS total
    FROM reconciled_attempts WHERE quota=? AND disposition <> 'not-sent-superseded'`).get(quotaId);
  const accountedNanoCny = Number(row?.total ?? 0);
  if (!Number.isSafeInteger(accountedNanoCny) || accountedNanoCny < 0) throw Error('Invalid reconciled Cloud ledger estimate');
  return { count: Number(row?.cnt ?? 0), accountedNanoCny };
}

export function dailyAdmissionState(dataRoot, cloud, { now = Date.now() } = {}) {
  const release = releasedScopePath(dataRoot);
  const ceiling = readDailyCeiling(release);
  const current = dailyBeijingWindow(ceiling, now);
  if (cloud?.mode !== 'daily' || cloud.releasePolicyPath !== release || !current ||
      cloud.window?.id !== current.id || cloud.window.expiresAt !== current.expiresAt) return 'expired';
  const directory = join(dataRoot, 'audio', 'gateway');
  let estimate = 0;
  try {
    if(existsSync(join(directory,'admission-blocked.json')))return 'pending';
    for (const mode of ['validation', 'daily']) {
      const path = join(directory, 'bailian-' + mode + '.sqlite');
      if (!existsSync(path)) continue;
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        if (db.prepare("SELECT 1 FROM attempts WHERE state='pending' LIMIT 1").get()) return 'pending';
        if (mode === 'daily') {
          estimate = dailyEstimatedCost(db.prepare('SELECT state,row FROM attempts WHERE quota=?').all(current.id)) +
            readReconciledSummary(db, current.id).accountedNanoCny;
        }
      } finally { db.close(); }
    }
  } catch { return 'pending'; }
  return estimate + current.reserveNanoCny <= ceiling ? 'ready' : 'amount-limit';
}

export function dailyCloudUsage(dataRoot, { now = Date.now() } = {}) {
  const release = releasedScopePath(dataRoot);
  const current = dailyBeijingWindow(dailyReserveNanoCny, now);
  if (!release || !current) return { state: 'unavailable' };
  const directory = join(dataRoot, 'audio', 'gateway');
  const usage = { day: current.id.slice('bailian-daily-'.length), ceilingNanoCny: readDailyCeiling(release) ?? null,
    requests: 0, seconds: 0, settledEstimateNanoCny: 0, reservedNanoCny: 0, pendingRequests: 0, validationPending: false, state: 'available' };
  try {
    const validation = join(directory, 'bailian-validation.sqlite');
    if (existsSync(validation)) {
      const db = new DatabaseSync(validation, { readOnly: true });
      try { usage.validationPending = !!db.prepare("SELECT 1 FROM attempts WHERE state='pending' LIMIT 1").get(); }
      finally { db.close(); }
    }
    const daily = join(directory, 'bailian-daily.sqlite');
    if (existsSync(daily)) {
      const db = new DatabaseSync(daily, { readOnly: true });
      try {
        const settled = db.prepare(`SELECT state,row FROM attempts WHERE quota=? AND state IN
          ('completed','rejected-http','incomplete-timestamps',?)`).all(current.id, noWordsState);
        const pending = db.prepare("SELECT state,row FROM attempts WHERE state='pending'").all();
        const protectedRows=protectedAttempts(db,directory);
        const currentHolds=protectedRows.filter(a=>a.quotaId===current.id);
        const open=protectedRows.filter(a=>!a.reconciliation);
        if(protectedRows.length){
          usage.unverifiedCharges=open.length;
          usage.unverifiedToday=currentHolds.filter(a=>!a.reconciliation).length;
          usage.unverifiedTodayReserveNanoCny=currentHolds.filter(a=>!a.reconciliation).reduce((n,a)=>n+chargeForHold(a),0);
          usage.reconciledTodayNanoCny=currentHolds.filter(a=>a.reconciliation).reduce((n,a)=>n+chargeForHold(a),0);
        }
        let samples = 0;
        for (const { row } of settled) {
          const { from, to } = JSON.parse(row);
          if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || to <= from) throw Error('Invalid daily audio extent');
          samples += to - from;
        }
        usage.requests = settled.length+currentHolds.length;
        samples+=currentHolds.reduce((sum,a)=>sum+a.to-a.from,0);
        usage.seconds = samples / 16000;
        const noWords = settled.filter(row => row.state === noWordsState);
        usage.settledEstimateNanoCny = dailyEstimatedCost(settled.filter(row => row.state !== noWordsState));
        if (noWords.length) {
          usage.noWordsRequests = noWords.length;
          usage.terminalUnpricedReserveNanoCny = dailyEstimatedCost(noWords);
        }
        usage.pendingRequests = pending.length;
        usage.reservedNanoCny = dailyEstimatedCost(pending)+(usage.unverifiedTodayReserveNanoCny??0);
        const reconciled = readReconciledSummary(db, current.id);
        if (reconciled.count) {
          usage.reconciledRequests = reconciled.count;
          usage.reconciledAccountedNanoCny = reconciled.accountedNanoCny;
        }
      } finally { db.close(); }
    }
    return usage;
  } catch { return { day: usage.day, state: 'unavailable' }; }
}
