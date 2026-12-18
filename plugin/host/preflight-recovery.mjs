// Copyright (c) 2026 chinjason101-lang
// SPDX-License-Identifier: SUL-1.0

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function recoverProvenPreflight({ db, rows, queue, log }) {
  // Reopen only unstarted source fetches that failed before creating any media or ASR attempt.
  db.exec('CREATE TABLE IF NOT EXISTS preflight_repair(task TEXT, revision TEXT, state TEXT, PRIMARY KEY(task,revision))');
  const revision = 'extractor-preflight/v1';
  for (const b of rows()) {
    for (const t of b.tasks) {
      const previous = db.prepare('SELECT state FROM preflight_repair WHERE task=? AND revision=?').get(t.id, revision);
      if (previous?.state === 'done' || t.delivery.state !== 'pending') continue;
      if (!(t.phases.media.status === 'failed' && t.phases.media.error === 'site-extractor-unavailable' &&
          !t.phases.media.artifact && t.phases.l0.attempts === 0 && /^https:/.test(t.url))) continue;
      db.prepare("INSERT OR IGNORE INTO preflight_repair VALUES(?,?,'prepared')").run(t.id, revision);
      await queue.reopenUnstartedSource(b.id, t.id, b.owner);
      db.prepare("UPDATE preflight_repair SET state='done' WHERE task=? AND revision=?").run(t.id, revision);
      log('resumed-proven-preflight', t.id);
    }
  }
}

export async function scheduleOfflineRecovery({ db, rows, queue, dataRoot, log }) {
  db.exec('CREATE TABLE IF NOT EXISTS offline_receipt(task TEXT PRIMARY KEY, job TEXT NOT NULL, digest TEXT NOT NULL, state TEXT NOT NULL)');
  let permit;
  try { permit = JSON.parse(await readFile(join(dataRoot, 'reviewed-cloud-receipt.json'), 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return; throw e; }
  if (!/^[a-f0-9]{64}$/.test(permit.taskId) || !/^[a-f0-9-]{36}$/.test(permit.jobId) || !/^[a-f0-9]{64}$/.test(permit.receiptSha256)) {
    throw Error('Malformed offline evidence review');
  }
  for (const b of rows()) {
    const t = b.tasks.find(item => item.id === permit.taskId);
    if (!t || b.admission?.route?.effective !== 'Cloud' ||
       t.delivery.state !== 'pending' || t.phases.l0.status !== 'failed' || t.phases.result.attempts !== 0) continue;
    const row = db.prepare('SELECT * FROM offline_receipt WHERE task=?').get(t.id);
    if (row && (row.job !== permit.jobId || row.digest !== permit.receiptSha256)) throw Error('Pinned receipt changed');
    if (row?.state === 'scheduled') return;
    db.prepare("INSERT OR IGNORE INTO offline_receipt VALUES(?,?,?,'prepared')").run(t.id, permit.jobId, permit.receiptSha256);
    await queue.reopenSettledAudio(b.id, t.id, b.owner);
    db.prepare("UPDATE offline_receipt SET state='scheduled' WHERE task=?").run(t.id);
    log('offline-receipt-reopened', t.id);
  }
}
