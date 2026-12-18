import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recoverProvenPreflight, scheduleOfflineRecovery } from '../plugin/host/preflight-recovery.mjs';

test('preflight recovery reopens only unstarted source failures once and never touches started tasks', async () => {
  const db = new DatabaseSync(':memory:');
  const owner = { kind: 'ordinary', sessionId: 'session-demo', workspaceId: 'ws', messageId: 'm', requestId: 'r' };
  const unstarted = {
    id: 'a'.repeat(64), logicalAssetId: 'asset-1', linkIndex: 0, url: 'https://www.bilibili.com/video/BV1test12345/',
    delivery: { state: 'pending' },
    phases: { media: { status: 'failed', error: 'site-extractor-unavailable' }, l0: { attempts: 0 }, result: { attempts: 0 } },
  };
  const alreadyStarted = {
    id: 'b'.repeat(64), logicalAssetId: 'asset-2', linkIndex: 1, url: 'https://www.bilibili.com/video/BV1test67890/',
    delivery: { state: 'pending' },
    phases: { media: { status: 'failed', error: 'site-extractor-unavailable' }, l0: { attempts: 1 }, result: { attempts: 0 } },
  };
  const batch = { id: 'batch-1', requestId: 'r', owner, tasks: [unstarted, alreadyStarted], admission: { route: { effective: 'Cloud' } } };
  const reopened = [];
  try {
    const args = {
      db, rows: () => [batch],
      queue: { reopenUnstartedSource: async (id, taskId, original) => { reopened.push([id, taskId, original]); } },
      log() {},
    };
    await recoverProvenPreflight(args);
    await recoverProvenPreflight(args);
    assert.equal(reopened.length, 1);
    assert.equal(reopened[0][0], 'batch-1');
    assert.equal(reopened[0][1], unstarted.id);
    assert.deepEqual(reopened[0][2], owner);
  } finally { db.close(); }
});

test('offline recovery schedules reviewed Cloud receipts once and rejects tampered pins', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'offline-recovery-test-'));
  const db = new DatabaseSync(':memory:');
  const owner = { kind: 'ordinary', sessionId: 'session-demo', workspaceId: 'ws', messageId: 'm', requestId: 'r' };
  const taskId = 'c'.repeat(64);
  const jobId = '11111111-2222-3333-4444-555555555555';
  const receiptSha256 = 'd'.repeat(64);
  const task = {
    id: taskId, logicalAssetId: 'asset-3', linkIndex: 0, url: 'dsh-video-local:test',
    delivery: { state: 'pending' },
    phases: { media: { status: 'ready' }, l0: { status: 'failed' }, result: { attempts: 0 } },
  };
  const batch = { id: 'batch-2', requestId: 'r', owner, tasks: [task], admission: { route: { effective: 'Cloud' } } };
  let restored = 0;
  try {
    const args = {
      db, rows: () => [batch], dataRoot,
      queue: { reopenSettledAudio: async (id, tid, original) => { assert.equal(id, 'batch-2'); assert.equal(tid, taskId); assert.deepEqual(original, owner); restored++; } },
      log() {},
    };
    await scheduleOfflineRecovery(args);
    assert.equal(restored, 0);
    await writeFile(join(dataRoot, 'reviewed-cloud-receipt.json'), JSON.stringify({ taskId, jobId, receiptSha256 }));
    await scheduleOfflineRecovery(args);
    await scheduleOfflineRecovery(args);
    assert.equal(restored, 1);
    await writeFile(join(dataRoot, 'reviewed-cloud-receipt.json'), JSON.stringify({ taskId, jobId, receiptSha256: 'e'.repeat(64) }));
    await assert.rejects(scheduleOfflineRecovery(args), /Pinned receipt changed/);
  } finally {
    db.close();
    await rm(dataRoot, { recursive: true, force: true });
  }
});
