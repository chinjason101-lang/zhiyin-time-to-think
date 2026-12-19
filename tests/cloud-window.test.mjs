import assert from 'node:assert/strict';
import {inspectRecoveryState,reconcileUnsettledJob} from '../plugin/host/recovery.mjs';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readdir, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { wave } from '../plugin/audio/audio-replay.mjs';
import { canonicalSamples, endpoint, envelope, hash, model, transport } from '../plugin/audio/cloud/dashscope.mjs';
import { cloudMaxWindowSamples, cloudPlannerVersion, localWindowSamples } from '../plugin/audio/cloud/limits.mjs';
import { noWordsState } from '../plugin/audio/cloud/rejection.mjs';
import { createCloudWorkerRuntime } from '../plugin/audio/cloud/runtime.mjs';
import { cloudTimeouts } from '../plugin/audio/cloud/timeouts.mjs';
import { control, upload } from '../plugin/audio/gateway/client.mjs';
import { defaults, ffmpegPath } from '../plugin/audio/gateway/config.mjs';
import { createGateway } from '../plugin/audio/gateway/server.mjs';
import { windowPlanner } from '../plugin/audio/r1/audio.mjs';
import { sourceIdentity } from '../plugin/audio/r3/audio.mjs';
import { inventory, json } from '../plugin/audio/r3/inventory.mjs';
import { createAudioEntry, processingVersion, writeJson } from '../plugin/audio/r3/pipeline.mjs';
import { videoPieceOwner } from '../plugin/audio/task-owner.mjs';
import { dailyBeijingWindow, dailyCloudUsage, dailyReserveNanoCny } from '../plugin/host/daily-policy.mjs';

const hz = 16_000;
const day = Date.parse('2026-12-09T03:00:00Z');
const duration = 180;
const source = { platform: 'local', objectId: 'r2-fixture', part: '1', edition: 'verified-pcm', track: '0', container: 'wav' };
const sourceKey = sourceIdentity(source);
const frame = row => `data: ${JSON.stringify(row)}\r\n\r\n`;
const primaryVersion = cloudPlannerVersion();

async function fixture(t, { seconds, responses }) {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, 'r2-cloud-window-test-'));
  const data = join(root, 'audio', 'gateway');
  await mkdir(join(data, 'task-bindings'), { recursive: true });
  const releasePolicyPath = join(root, 'released-scopes.json');
  const window = dailyBeijingWindow(2_000_000_000, day);
  await writeJson(releasePolicyPath, { cloudDaily: { enabled: true, estimateCeilingNanoCny: window.estimateCeilingNanoCny } });
  const owner = videoPieceOwner({ taskId: hash(randomUUID()), assetId: hash(randomUUID()), kind: 'ordinary',
    workspaceId: randomUUID(), sessionId: 'session-' + randomUUID(), requestId: randomUUID(), messageId: randomUUID(), linkIndex: 0 });
  const samples = hz * seconds;
  const pcm = Buffer.alloc(samples * 2, 0x13);
  const encoded = wave(pcm), path = join(root, 'audio.wav');
  await writeFile(path, encoded);
  const sha256 = hash(encoded);
  const media = { platform: source.platform, id: source.objectId, version: source.edition, samples, sha256, sha256Kind: 'encoded-track' };
  const ranges = [{ from: 0, to: samples }], authorizationVersion = 'fixture';
  const cloudGrant = { mode: 'daily', windowId: window.id, sourceKey, authorizationVersion,
    ownerSha256: hash(JSON.stringify(owner)), ranges };
  const posts = [];
  const asr = createServer(async (req, res) => {
    try {
      const parts = [];
      for await (const part of req) parts.push(part);
      const body = Buffer.concat(parts);
      assert.equal(req.method, 'POST');
      assert.equal(req.url, endpoint);
      assert.equal(req.headers['x-dashscope-sse'], 'enable');
      assert.equal(req.headers.authorization, undefined);
      const dataUri = JSON.parse(body).input.messages[0].content[0].input_audio.data;
      const wav = Buffer.from(dataUri.slice('data:audio/wav;base64,'.length), 'base64');
      const samples = canonicalSamples(wav);
      const row = { samples, requestBytes: body.length, pcmSha256: hash(wav.subarray(44)), requestId: randomUUID() };
      const response = responses[posts.length];
      posts.push(row);
      assert.ok(response, 'Unexpected second POST for a settled window');
      if (response === 'no-words-result-write-failure') {
        const jobs = await readdir(join(data, 'jobs'));
        assert.equal(jobs.length, 1);
        await writeJson(join(data, 'jobs', jobs[0], 'result.json'), { status: 'failed' });
      }
      if (['no-words', 'no-words-result-write-failure'].includes(response)) {
        res.writeHead(400, { 'Content-Type': 'text/event-stream' });
        res.end(frame({ code: 'CLIENT_ERROR', message: 'ASR_RESPONSE_HAVE_NO_WORDS', request_id: row.requestId }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (typeof response === 'object') {
        const text='Testing.', sentence={sentence_id:1,channel_id:0,begin_time:0,end_time:900,
          sentence_end:true,text,words:[{begin_time:0,end_time:900,text:'Testing',punctuation:'.',fixed:true}]};
        const event=(usage,output)=>frame({request_id:row.requestId,output,usage});
        const usage=(duration,n)=>({duration,input_tokens:100,output_tokens:n,total_tokens:100+n});
        res.write(event(usage(3,response.peak),{text:''}));
        res.end(event(response.missing?undefined:usage(1,response.final),{text,sentence})+'data: [DONE]\r\n\r\n');
        return;
      }
      if (response === 'large') {
        for (let i = 0; i < 64; i++) {
          if (!res.write(`:${'x'.repeat(40_000)}\r\n\r\n`)) await once(res, 'drain');
        }
      }
      const text = 'Long-window fixture.';
      const event = frame({ request_id: row.requestId, output: { text }, usage: {
        duration: Math.floor(samples / hz), input_tokens: 100, output_tokens: 10, total_tokens: 110,
      } });
      res.write(event.slice(0, -3));
      setImmediate(() => res.end(event.slice(-3) + 'data: [DONE]\r\n\r\n'));
    } catch { res.destroy(); }
  });
  asr.listen(0, '127.0.0.1');
  await once(asr, 'listening');
  const runtime = await createCloudWorkerRuntime({ data, cloud: { workspace: 'fixture', credentialDirectory: root,
    credentialPowerShell: process.execPath, mode: 'daily', enabled: true, window, releasePolicyPath } },
  { rehearsal: true, clock: () => day, credentialReader: async () => undefined,
    transportFactory: () => transport({ rehearsalPort: asr.address().port }) });
  const token = randomBytes(32).toString('base64url');
  const taskDirectory = join(root, 'task');
  let gateway, request, base;
  async function start() {
    gateway = createGateway({ config: { ...defaults, backend: 'DashScope', model }, data, controlToken: token,
      admit: () => runtime.ready(), launch: runtime.launch, verifyLease(actor) {
        assert.deepEqual(actor, owner);
        runtime.verify(bound);
        return bound;
      } });
    base = await gateway.listen();
    request = (route, args) => control(base, token, route, args);
  }
  t.after(async () => {
    if (gateway?.server.listening) await gateway.close();
    runtime.close();
    if (asr.listening) { asr.close(); await once(asr, 'close'); }
    const target = await realpath(root);
    assert.equal(dirname(target), parent);
    assert.match(basename(target), /^r2-cloud-window-test-/);
    await rm(target, { recursive: true, force: true });
  });
  let bound;
  await start();
  async function submit(from, to, wav = wave(pcm.subarray(from * 2, to * 2))) {
    const lease = await request('leases', owner);
    try {
      const response = await upload(base, lease.taskToken, wav, { model, offset: from, signal: AbortSignal.timeout(20_000) });
      return { status: response.status, body: await response.json() };
    } finally { await request('release', { leaseId: lease.leaseId, disposition: 'done' }); }
  }
  function history() { return inventory({ data, request }, bound); }
  const analyze = createAudioEntry({ data, assertAvailable() {}, async run(binding, _opts, callback) {
    bound = binding;
    return callback(await history(), async ({ from, to, wav }) => {
      const reply = await submit(from, to, wav);
      assert.equal(reply.status, 200);
      return reply.body.l0_id;
    }, history);
  } });
  return { data, root, releasePolicyPath, posts, history, submit, closeGateway:()=>gateway.close(), ready:()=>runtime.ready(), usage: () => dailyCloudUsage(root, { now: day }),
    async recognize() {
      return analyze({ owner, media, source, cached: { path, verified: { bytes: encoded.length, sha256 } },
        effective: 'Cloud', authorizationVersion, cloudGrant, taskDirectory, directory: join(root, randomUUID()),
        ffmpeg: ffmpegPath, authorize: async () => {}, signal: AbortSignal.timeout(45_000) });
    },
    async seed(version, to) {
      bound = { owner, media: { platform: media.platform, id: media.id, version: media.version, samples },
        ranges, sourceKey, processingVersion: version, representation: { bytes: encoded.length, digest: sha256 },
        authorizationVersion, effective: 'Cloud', cloudGrant };
      await mkdir(taskDirectory);
      await writeJson(join(taskDirectory, 'binding.json'), bound);
      await writeJson(join(data, 'task-bindings', hash(owner.taskId) + '.json'), { binding: bound, taskDirectory });
      return submit(0, to);
    },
    async restart() { await gateway.close(); await start(); },
  };
}

test('180 second Cloud slices traverse real multipart Gateway, HTTP worker, streaming SSE, ledger and closed L0', async t => {
  const f = await fixture(t, { seconds: 361, responses: ['large', 'no-words', 'speech'] });
  const first = await f.recognize();
  assert.equal(first.manifest.source.processingVersion, primaryVersion);
  assert.deepEqual(first.manifest.entries.map(({ from, to, status }) => [from, to, status]), [
    [0, duration * hz, 'speech'], [duration * hz, 2 * duration * hz, noWordsState], [2 * duration * hz, 361 * hz, 'speech'],
  ]);
  assert.equal(first.manifest.coverage, 'complete');
  assert.deepEqual(f.posts.map(row => row.samples), [duration * hz, duration * hz, hz]);
  assert.ok(f.posts[0].requestBytes > 7_600_000);
  const jobs = first.attempts;
  const head = await json(join(f.data, 'jobs', jobs[0].l0Id, 'cloud-receipt.json'));
  assert.ok(head.responseBytes > 2 * 1024 * 1024);
  assert.equal(head.precision, 'window');
  const rejected = await json(join(f.data, 'jobs', jobs[1].l0Id, 'cloud-receipt.json'));
  assert.equal(rejected.status, 400);
  assert.equal(rejected.state, noWordsState);
  assert.equal(rejected.rejectionDiagnostic.providerRequestId, f.posts[1].requestId);
  assert.equal(rejected.providerBilling, 'not-reported');
  assert.equal(rejected.requestId, undefined);
  assert.equal(rejected.usage, undefined);
  assert.equal(rejected.estimateNanoCny, undefined);
  assert.equal(f.usage().requests, 3);
  assert.equal(f.usage().noWordsRequests, 1);
  assert.equal(f.usage().terminalUnpricedReserveNanoCny, dailyReserveNanoCny);
  assert.equal(f.usage().settledEstimateNanoCny, 214_000);
  assert.equal(f.usage().pendingRequests, 0);
  await f.restart();
  assert.equal((await f.recognize()).manifest.revision, first.manifest.revision);
  assert.equal((await f.submit(180 * hz, 180 * hz + 16000)).status, 503);
  assert.equal(f.posts.length, 3);
});

test('all-no-words preserves a readable content axis, ledger facts, and exact resumability', async t => {
  const f = await fixture(t, { seconds: 6, responses: ['no-words'] });
  const result = await f.recognize();
  assert.equal(result.manifest.coverage, 'complete');
  assert.deepEqual(result.manifest.entries.map(({ status, text }) => [status, text]), [[noWordsState, '']]);
  assert.notEqual(f.posts[0].pcmSha256, hash(Buffer.alloc(6 * hz * 2)));
  const db = new DatabaseSync(join(f.data, 'bailian-daily.sqlite'), { readOnly: true });
  try {
    const ledger = db.prepare('SELECT state,row FROM attempts').get();
    assert.equal(ledger.state, noWordsState);
    const row = JSON.parse(ledger.row);
    assert.equal(row.status, 400);
    assert.equal(row.providerBilling, 'not-reported');
  } finally { db.close(); }
});

test('legacy 45 second binding and verified paid window are reused without a new overlapping POST', async t => {
  const f = await fixture(t, { seconds: 46, responses: ['speech', 'speech'] });
  const seeded = await f.seed(processingVersion, localWindowSamples);
  assert.equal(seeded.status, 200);
  const result = await f.recognize();
  assert.equal(result.manifest.source.processingVersion, processingVersion);
  assert.deepEqual(f.posts.map(row => row.samples), [45 * hz, hz]);
  assert.equal(result.attempts[0].l0Id, seeded.body.l0_id);
});

test('result write collision after terminal no-words accounting recovers after Gateway restart', async t => {
  const f = await fixture(t, { seconds: 6, responses: ['no-words-result-write-failure'] });
  const interrupted = await f.seed(primaryVersion, 6 * hz);
  assert.equal(interrupted.status, 503);
  await unlink(join(f.data, 'jobs', interrupted.body.l0_id, 'result.json'));
  await f.restart();
  const result = await f.recognize();
  assert.deepEqual(result.manifest.entries.map(row => row.status), [noWordsState]);
  assert.equal(result.attempts[0].status, 'recovered');
  assert.equal(f.posts.length, 1);
  assert.equal(f.usage().pendingRequests, 0);
});

test('300 second hard bound, 180 second silence planning, and unchanged local defaults', () => {
  const longest = wave(Buffer.alloc(2 * cloudMaxWindowSamples));
  assert.equal(canonicalSamples(longest), cloudMaxWindowSamples);
  assert.throws(() => canonicalSamples(wave(Buffer.alloc(2 * (cloudMaxWindowSamples + 1)))));
  assert.throws(() => cloudPlannerVersion(301));
  assert.equal(envelope(longest).length, 12_800_270);
  assert.deepEqual([cloudTimeouts.progressIdleMs, cloudTimeouts.requestMs, cloudTimeouts.hostSliceMs], [240_000, 600_000, 720_000]);
  const samples = hz * 181;
  const voice = Buffer.alloc(samples * 2, 0x13);
  voice.fill(0, hz * 170 * 2, hz * 171 * 2);
  const cloud = windowPlanner(samples, hz * 180), local = windowPlanner(samples);
  cloud.push(voice);
  local.push(voice);
  assert.deepEqual(cloud.next(false), [0, hz * 170.5]);
  assert.deepEqual(local.next(false), [0, hz * 45]);
});

test('coherent final usage wins over duration and small token corrections', async t => {
  for(const [peak,final] of [[10,10],[341,340],[553,552],[20,16],[500,490]]){
    const f=await fixture(t,{seconds:1,responses:[{peak,final}]});
    const first=await f.recognize();
    const receipt=await json(join(f.data,'jobs',first.attempts[0].l0Id,'cloud-receipt.json'));
    assert.equal(receipt.state,'completed');
    assert.equal(receipt.usage.duration,1);
    assert.equal(receipt.usageDiagnostics.durationPeak,3);
    if(peak!==final)assert.equal(receipt.usageDiagnostics.basis,'final-usage-estimate');
    assert.equal(receipt.estimateNanoCny,100*800+final*2700);
    assert.equal(f.usage().pendingRequests,0);
    assert.equal(f.posts.length,1);
  }
});

test('valid transcript with uncertain cost survives restart, reserves conservatively and advances', async t => {
  for(const correction of [{peak:25000,final:10},{peak:13,missing:true}]){
    const f=await fixture(t,{seconds:181,responses:[correction,'speech']});
    const first=await f.recognize();
    const receipt=await json(join(f.data,'jobs',first.attempts[0].l0Id,'cloud-receipt.json'));
    assert.equal(receipt.state,'terminal-unpriced');
    assert.equal(receipt.providerBilling,'unverified');
    assert.equal(receipt.estimateNanoCny,undefined);
    assert.equal(receipt.usage,undefined);
    assert.equal(first.manifest.coverage,'complete');
    assert.ok(first.manifest.entries.some(e=>e.text==='Testing.'));
    assert.equal(f.usage().unverifiedCharges,1);
    assert.equal(f.usage().reservedNanoCny,Math.max(dailyReserveNanoCny,100*800+correction.peak*2700));
    assert.equal(f.usage().pendingRequests,0);
    assert.equal(f.ready(),true);
    await f.restart();
    assert.equal((await f.history()).completed.length,2);
    const next=await f.recognize();
    assert.equal(next.manifest.coverage,'complete');
    assert.deepEqual(f.posts.map(p=>p.samples),[180*hz,hz]);
  }
});

test('closed billing review preserves the L0 receipt, remains idempotent and never authorizes a second POST', async t => {
  const f=await fixture(t,{seconds:1,responses:[{peak:502,missing:true}]});
  const first=await f.recognize();
  const jobId=first.attempts[0].l0Id;
  const before=await json(join(f.data,'jobs',jobId,'cloud-receipt.json'));
  const status=inspectRecoveryState(f.root);
  assert.equal(status.completedCharges.length,1);
  assert.equal(status.completedCharges[0].reviewed,false);
  assert.equal(status.pendingAttempts.length,0);
  const opts={jobId,disposition:'billed-external',amountCny:'0.012345678',note:'synthetic bill',confirm:true};
  assert.throws(()=>reconcileUnsettledJob(f.root,{...opts,confirm:false}),{code:'confirmation-required'});
  await f.closeGateway();
  assert.throws(()=>reconcileUnsettledJob(f.root,{...opts,amountCny:'-1'}));
  const firstReview=reconcileUnsettledJob(f.root,opts);
  assert.equal(firstReview.accountedNanoCny,12345678);
  assert.equal(reconcileUnsettledJob(f.root,opts).ledgerAction,'already-verified');
  assert.throws(()=>reconcileUnsettledJob(f.root,{...opts,amountCny:'0.03'}));
  assert.equal(f.usage().reservedNanoCny,0);
  assert.equal(f.usage().reconciledTodayNanoCny,12345678);
  assert.deepEqual(await json(join(f.data,'jobs',jobId,'cloud-receipt.json')),before);
  assert.equal(f.posts.length,1);
});

test('a completed unpriced request keeps its budget even though its content is available', async t => {
  const f=await fixture(t,{seconds:1,responses:[{peak:900,missing:true}]});
  await f.recognize();
  await writeFile(f.releasePolicyPath,JSON.stringify({cloudDaily:{enabled:true,estimateCeilingNanoCny:dailyReserveNanoCny}}));
  assert.equal(f.ready(),false);
  assert.equal(f.usage().pendingRequests,0);
  assert.equal(f.usage().reservedNanoCny,dailyReserveNanoCny);
  await writeFile(f.releasePolicyPath,JSON.stringify({cloudDaily:{enabled:true,estimateCeilingNanoCny:dailyReserveNanoCny*2}}));
  assert.equal(f.ready(),true);
  assert.notEqual((await f.submit(0,hz)).status,200);
  assert.equal(f.posts.length,1);
});
