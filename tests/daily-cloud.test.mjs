import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { wave } from '../plugin/audio/audio-replay.mjs';
import { hash } from '../plugin/audio/cloud/dashscope.mjs';
import { createCloudWorkerRuntime } from '../plugin/audio/cloud/runtime.mjs';
import { allowedGrant, cloudConfig } from '../plugin/host/cloud-policy.mjs';
import { dailyAdmissionState, dailyBeijingWindow, dailyCloudUsage, dailyReserveNanoCny } from '../plugin/host/daily-policy.mjs';

const billion = 1_000_000_000;
const beforeMidnight = Date.parse('2026-12-08T15:59:59Z');
const afterMidnight = beforeMidnight + 1000;
const ordinaryIntent = { preferred: 'Cloud', privacy: 'policy_required' };

async function scratch(t) {
  const root = await mkdtemp(join(tmpdir(), 'daily-policy-test-'));
  const ownerDirectory = join(root, 'owner'), audio = join(root, 'audio'), data = join(audio, 'gateway');
  const bindings = join(data, 'task-bindings'), jobDirectory = join(data, 'job');
  const policyPath = join(root, 'released-scopes.json');
  await mkdir(bindings, { recursive: true });
  await mkdir(ownerDirectory);
  await mkdir(jobDirectory);
  const config = { pwshPath: process.execPath, cloudReleased: true, validationUntil: afterMidnight + 60_000 };
  const settings = { status: async () => ({ bailian: 'configured' }), stores: { bailianDirectory: ownerDirectory } };
  await writeFile(join(ownerDirectory, 'beijing-workspace.json'), JSON.stringify({ workspace: 'fixture-local' }));
  const cloud = (mode, now, windowId, overrides) =>
    cloudConfig(settings, ownerDirectory, { ...config, ...overrides }, { mode, now, dataRoot: root, windowId });
  const limit = (amount, enabled = true) =>
    writeFile(policyPath, JSON.stringify({ cloudDaily: { enabled, estimateCeilingNanoCny: amount } }));
  t.after(async () => {
    for (const folder of [jobDirectory, bindings, data, audio, ownerDirectory, root]) {
      for (const entry of await readdir(folder)) await unlink(join(folder, entry));
      await rmdir(folder);
    }
  });
  return { root, data, bindings, jobDirectory, policyPath, cloud, limit, config };
}

function addAttempts(path, quota, rows) {
  const db = new DatabaseSync(path);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS attempts(scope TEXT PRIMARY KEY, quota TEXT NOT NULL, state TEXT NOT NULL, row TEXT NOT NULL)');
    const insert = db.prepare('INSERT INTO attempts VALUES(?,?,?,?)');
    for (const [scope, state, entry] of rows) insert.run(scope, quota, state, JSON.stringify(entry));
  } finally { db.close(); }
}

test('an explicit daily mode uses the current Beijing day and exact owner media authorization', async t => {
  const f = await scratch(t);
  assert.equal(await f.cloud('daily', beforeMidnight), undefined);
  assert.equal(await f.cloud('validation', beforeMidnight), undefined);
  await f.limit(20 * billion);
  assert.equal(await f.cloud('daily', beforeMidnight, undefined, { cloudReleased: false }), undefined);
  const day1 = await f.cloud('daily', beforeMidnight);
  const day2 = await f.cloud('daily', afterMidnight);
  assert.deepEqual(day1.window, { id: 'bailian-daily-2026-12-08', expiresAt: afterMidnight,
    estimateCeilingNanoCny: 20 * billion, reserveNanoCny: dailyReserveNanoCny });
  assert.equal(day2.window.id, 'bailian-daily-2026-12-09');
  assert.equal(await f.cloud('daily', afterMidnight, day1.window.id), undefined);
  assert.equal(await f.cloud('validation', afterMidnight, day1.window.id), undefined);

  const local = { grantId: '315fe590-6c94-4aef-a3c1-001854662e52' };
  const publicTrack = { identity: { platform: 'bilibili' }, usedLogin: false, accountState: 'anonymous' };
  const grant = (source, intent = ordinaryIntent) => allowedGrant(day1, intent, source, 'fictional-owner', f.config);
  assert.deepEqual(grant([{ ...local, allowCloudASR: true }]), { mode: 'daily', fullSource: true, windowId: day1.window.id });
  assert.deepEqual(grant([publicTrack]), grant([{ ...local, allowCloudASR: true }]));
  assert.equal(grant([local]), undefined);
  assert.equal(grant([{ ...local, allowCloudASR: 'true' }]), undefined);
  assert.equal(grant([{ ...publicTrack, usedLogin: true, accountState: 'authenticated' }]), undefined);
  assert.equal(grant([{ ...publicTrack, usedLogin: undefined }]), undefined);
  assert.equal(grant([publicTrack, publicTrack]), undefined);
  assert.equal(grant([publicTrack], { ...ordinaryIntent, privacy: 'local_only' }), undefined);
  assert.equal(grant([publicTrack], { ...ordinaryIntent, explicitLocal: true }), undefined);
  await f.limit(20 * billion, false);
  assert.equal(await f.cloud('daily', beforeMidnight), undefined);
});

test('amount-only daily ledger preserves usage when raising the owner limit from ¥1 to ¥20', async t => {
  const f = await scratch(t);
  await f.limit(billion);
  const admitted = await f.cloud('daily', beforeMidnight);
  const ledger = join(f.data, 'bailian-daily.sqlite');
  addAttempts(ledger, admitted.window.id, Array.from({ length: 300 }, (_, index) => [
    'settled-' + index, 'completed', { from: 0, to: 45 * 16000,
      estimateNanoCny: index ? 0 : 970_000_000, reservedNanoCny: dailyReserveNanoCny },
  ]));
  assert.equal(dailyAdmissionState(f.root, admitted, { now: beforeMidnight }), 'amount-limit');
  assert.equal(dailyCloudUsage(f.root, { now: beforeMidnight }).seconds, 13500);
  assert.equal(dailyCloudUsage(f.root, { now: beforeMidnight }).requests, 300);
  const workerConfig = {
    ...admitted, credentialDirectory: f.root, credentialPowerShell: process.execPath,
  };
  let requests = 0;
  const runtime = await createCloudWorkerRuntime({ cloud: workerConfig, data: f.data }, {
    rehearsal: true, clock: () => beforeMidnight, credentialReader: async () => 'fixture-asr-no-network',
    transportFactory: () => async body => {
      requests++;
      const sentence = { sentence_id: 1, begin_time: 100, end_time: 500, text: 'Fixture.', channel_id: 0,
        sentence_end: true, words: [{ begin_time: 100, end_time: 500, text: 'Fixture', punctuation: '.', fixed: true }] };
      const packet = { request_id: 'daily-fixture-only', output: { sentence, text: sentence.text },
        usage: { duration: 1, input_tokens: 4, output_tokens: 1, total_tokens: 5 } };
      const bytes = Buffer.from('data: ' + JSON.stringify(packet) + '\n\ndata: [DONE]\n\n');
      return { bytes, receipt: { status: 200, type: 'text/event-stream', destination: 'in-process-fixture',
        requestSha256: hash(body), responseSha256: hash(bytes) } };
    },
  });
  let worker;
  try {
    assert.equal(runtime.ready(), false);
    await f.limit(20 * billion);
    assert.equal(dailyAdmissionState(f.root, admitted, { now: beforeMidnight }), 'ready');
    assert.equal(runtime.ready(), true);
    const owner = { taskId: hash('daily-fixture-task') };
    const authorizationVersion = 'fixture-approval';
    const sourceKey = 'fixture-source';
    const wav = wave(Buffer.alloc(32000));
    const ranges = [{ from: 0, to: 16000 }];
    const binding = { owner, sourceKey, authorizationVersion, ranges, effective: 'Cloud', representation: { digest: hash(wav) },
      cloudGrant: { mode: 'daily', windowId: admitted.window.id, authorizationVersion, sourceKey, ownerSha256: hash(JSON.stringify(owner)), ranges } };
    await writeFile(join(f.bindings, hash(owner.taskId) + '.json'), JSON.stringify({ binding }));
    await writeFile(join(f.jobDirectory, 'upload.wav'), wav);
    await writeFile(join(f.jobDirectory, 'request.json'), JSON.stringify({ owner, jobId: 'budget-fixture', startSample: 0, originExplicit: true, audioSha256: hash(wav) }));
    worker = runtime.launch('fixture-generation', () => {});
    const outcome = await worker.run('budget-fixture', { directory: f.jobDirectory, startSample: 0, signal: new AbortController().signal });
    assert.equal(outcome.text, 'Fixture.');
    assert.equal(requests, 1);
    const receipt = JSON.parse(await readFile(join(f.jobDirectory, 'cloud-receipt.json')));
    assert.equal(receipt.billingScope, 'daily');
    assert.equal(receipt.quotaId, admitted.window.id);
    const usage = dailyCloudUsage(f.root, { now: beforeMidnight });
    assert.equal(usage.requests, 301);
    assert.equal(usage.seconds, 13501);
    assert.ok(usage.settledEstimateNanoCny >= 970_000_000);
    assert.equal(usage.reservedNanoCny, 0);
    assert.equal(usage.ceilingNanoCny, 20 * billion);
    await f.limit(billion);
    assert.equal(runtime.ready(), false);
  } finally {
    await worker?.stop();
    runtime.close();
  }
});

test('a pending prior Beijing day or validation reservation continues blocking daily dispatch', async t => {
  const f = await scratch(t);
  await f.limit(20 * billion);
  const day1 = await f.cloud('daily', beforeMidnight);
  const day2 = await f.cloud('daily', afterMidnight);
  const daily = join(f.data, 'bailian-daily.sqlite');
  const pending = { from: 0, to: 16000, reservedNanoCny: dailyReserveNanoCny };
  addAttempts(daily, day1.window.id, [['prior-pending', 'pending', pending]]);
  assert.equal(dailyAdmissionState(f.root, day1, { now: afterMidnight }), 'expired');
  assert.equal(dailyAdmissionState(f.root, day2, { now: afterMidnight }), 'pending');
  const usage = dailyCloudUsage(f.root, { now: afterMidnight });
  assert.equal(usage.requests, 0);
  assert.equal(usage.pendingRequests, 1);
  assert.equal(usage.reservedNanoCny, dailyReserveNanoCny);
  const runtime = await createCloudWorkerRuntime({ cloud: day2, data: f.data },
    { clock: () => afterMidnight, credentialReader: () => assert.fail('Read secret during unresolved settlement') });
  try { assert.equal(runtime.ready(), false); } finally { runtime.close(); }
  const db = new DatabaseSync(daily);
  try {
    db.prepare("UPDATE attempts SET state='completed',row=? WHERE scope=?")
      .run(JSON.stringify({ ...pending, estimateNanoCny: 2_000_000 }), 'prior-pending');
  } finally { db.close(); }
  assert.equal(dailyAdmissionState(f.root, day2, { now: afterMidnight }), 'ready');
  addAttempts(join(f.data, 'bailian-validation.sqlite'), dailyBeijingWindow(20 * billion, beforeMidnight).id,
    [['validation-pending', 'pending', pending]]);
  assert.equal(dailyAdmissionState(f.root, day2, { now: afterMidnight }), 'pending');
  assert.equal(dailyCloudUsage(f.root, { now: afterMidnight }).validationPending, true);
});
