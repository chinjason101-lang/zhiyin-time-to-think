import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { wave } from '../plugin/audio/audio-replay.mjs';
import { importCloudSlice } from '../plugin/audio/cloud/cloud-l0.mjs';
import { endpoint, hash, transport } from '../plugin/audio/cloud/dashscope.mjs';
import { noWordsState, projectRejection } from '../plugin/audio/cloud/rejection.mjs';
import { createCloudWorkerRuntime } from '../plugin/audio/cloud/runtime.mjs';
import { createFailureNotices, isVideoFailureNotice } from '../plugin/host/failure-notice.mjs';
import { dailyBeijingWindow, dailyCloudUsage, dailyReserveNanoCny } from '../plugin/host/daily-policy.mjs';

const providerId = '12345678-1234-1234-1234-123456789abc';
const differentId = '12345678-1234-1234-1234-123456789abd';
const fixtureSecret = 'KeyMaterial.FixtureSecret_012345'; // gitleaks:allow
const ignoredMessage = 'DUMMY PRIVATE FIXTURE https://example.com/audio?token=synthetic';
const json = row => Buffer.from(JSON.stringify(row));
const sse = row => `data: ${JSON.stringify(row)}\n\n`;
const allowed = { code: 'InvalidParameter', message: 'Invalid sample rate', request_id: providerId };
const zero = { duration: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0 };

test('rejection projector covers the advisory fixtures and bounds provider data', () => {
  const variants = [
    ['flat', json(allowed), {}, { kind: 'classified', code: 'InvalidParameter', providerRequestId: providerId, description: '采样率参数被拒绝' }],
    ['nested', json({ error: { code: 'Unknown.NewProviderCode', message: ignoredMessage }, request_id: providerId }), {},
      { kind: 'classified', code: 'Unknown.NewProviderCode', providerRequestId: providerId, discardedFields: ['unrecognized-provider-message'] }],
    ['multiline SSE', Buffer.from(': heartbeat\r\n\r\nevent: error\r\ndata: {"code":"InvalidParameter",\r\n' +
      `data: "message":"Invalid audio format","request_id":"${providerId}"}\r\n\r\ndata: [DONE]\r\n\r\n`),
      { type: 'text/event-stream', headerIds: [providerId] },
      { kind: 'classified', code: 'InvalidParameter', providerRequestId: providerId, description: '音频格式被拒绝' }],
    ['events conflict', Buffer.from(sse(allowed) + sse({ code: 'AccessDenied' })), { type: 'text/event-stream' }, { kind: 'conflicting-evidence' }],
    ['header and body conflict', json(allowed), { headerIds: [differentId] }, { kind: 'conflicting-evidence' }],
    ['nested and flat IDs conflict', json({ ...allowed, error: { requestId: differentId } }), {}, { kind: 'conflicting-evidence' }],
    ['duplicate ID key', Buffer.from(`{"request_id":"${providerId}","request\\u005fid":"${differentId}"}`), {}, { kind: 'conflicting-evidence' }],
    ['multiple ID headers', json(allowed), { headerIds: [providerId, providerId] }, { kind: 'conflicting-evidence' }],
    ['body ID alone', json({ request_id: providerId }), {}, { kind: 'unclassified', providerRequestId: providerId }],
    ['preserve provider ID spelling', json({ request_id: providerId.toUpperCase() }), { headerIds: [providerId] },
      { kind: 'unclassified', providerRequestId: providerId.toUpperCase() }],
    ['unknown conventional code', json({ code: 'Unavailable' }), {}, { kind: 'classified', code: 'Unavailable' }],
    ['known no-words detail', json({ code: 'CLIENT_ERROR', message: 'ASR_RESPONSE_HAVE_NO_WORDS', request_id: providerId }), {},
      { kind: 'classified', code: 'CLIENT_ERROR', providerRequestId: providerId, description: '供应商未返回可识别词语' }],
    ['no-words detail with unreviewed suffix', json({ code: 'CLIENT_ERROR', message: 'ASR_RESPONSE_HAVE_NO_WORDS DUMMY' }), {},
      { kind: 'classified', code: 'CLIENT_ERROR', discardedFields: ['unrecognized-provider-message'] }],
    ['header alone', json({}), { headerIds: [providerId] }, { kind: 'unclassified' }],
    ['unclosed event', Buffer.from(`data:${JSON.stringify(allowed)}`), { type: 'text/event-stream' }, { kind: 'unclosed-frame' }],
    ['event after done', Buffer.from('data:[DONE]\n\n' + sse(allowed)), { type: 'text/event-stream' }, { kind: 'event-after-sse-done' }],
    ['invalid UTF-8', Buffer.from([0xff]), {}, { kind: 'invalid-utf8' }],
    ['HTML', Buffer.from(`<p>${ignoredMessage}</p>`), { type: 'text/html' }, { kind: 'unsupported-type' }],
    ['malformed JSON', Buffer.from('{"code":'), {}, { kind: 'invalid-structure' }],
    ['nonobject', json([allowed]), {}, { kind: 'invalid-structure' }],
    ['detail size', Buffer.alloc(8193), {}, { kind: 'detail-size-limit' }],
    ['frame count', Buffer.from(': heartbeat\n\n'.repeat(65)), { type: 'text/event-stream' }, { kind: 'frame-limit' }],
    ['message and ID untrusted', json({ ...allowed, message: ignoredMessage, request_id: ignoredMessage }), {},
      { kind: 'classified', code: allowed.code, description: '参数校验未通过', discardedFields: ['request-id-shape-or-reflection', 'unrecognized-provider-message'] }],
    ['reflected credential', json({ code: fixtureSecret }), { credential: fixtureSecret },
      { kind: 'unclassified', discardedFields: ['code-shape-or-reflection'] }],
    ['reflected request ID', json(allowed), { credential: `prefix-${providerId}` },
      { kind: 'classified', code: allowed.code, description: '采样率参数被拒绝', discardedFields: ['request-id-shape-or-reflection'] }],
    ['reflected request data', json({ code: 'FixtureAudioEcho' }), { requestBody: Buffer.from('data:audio/wav;base64,FixtureAudioEcho') },
      { kind: 'unclassified', discardedFields: ['code-shape-or-reflection'] }],
    ['newline suffix', json({ code: 'UnknownCode\n', request_id: `${providerId}\n` }), {},
      { kind: 'unclassified', discardedFields: ['code-shape-or-reflection', 'request-id-shape-or-reflection'] }],
    ['nonprotocol nesting', json({ data: allowed }), {}, { kind: 'unclassified' }],
    ['compatible frames', Buffer.from(sse(allowed) + sse(allowed)), { type: 'text/event-stream' },
      { kind: 'classified', code: allowed.code, providerRequestId: providerId, description: '采样率参数被拒绝' }],
  ];
  for (const [name, bytes, options, diagnostic] of variants) {
    const projected = projectRejection(bytes, { type: 'application/json', ...options });
    assert.deepEqual(projected, { diagnostic, ambiguousUsage: false,
      ...(name === 'known no-words detail' && { condition: noWordsState }) }, name);
    assert.ok(!JSON.stringify(projected).includes(fixtureSecret), name);
    assert.ok(!JSON.stringify(projected).includes(ignoredMessage), name);
  }
  const conflict = { ...zero, input_tokens: 40, total_tokens: 40 };
  assert.equal(projectRejection(json({ ...allowed, usage: zero }), { type: 'application/json' }).ambiguousUsage, false);
  for (const bytes of [json({ ...allowed, usage: conflict }), json({ error: { ...allowed, usage: { input_tokens: 0 } } }),
    Buffer.from(`{"usage":${JSON.stringify(conflict)},"usage":null}`)]) {
    assert.equal(projectRejection(bytes, { type: 'application/json' }).ambiguousUsage, true);
  }
  assert.deepEqual(projectRejection(Buffer.from(sse({ ...allowed, usage: conflict }) + 'data: {'), { type: 'text/event-stream' }),
    { diagnostic: { kind: 'unclosed-frame' }, ambiguousUsage: true });
});

const now = Date.parse('2026-12-09T03:00:00Z');
const ceiling = 100_000_000;
const asrOutcome = { request_id: providerId, output: { text: 'Fixture.' },
  usage: { duration: 1, input_tokens: 4, output_tokens: 1, total_tokens: 5 } };

async function fixture(t, respond) {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, 'cloud-rejection-test-'));
  const data = join(root, 'audio', 'gateway'), bindings = join(data, 'task-bindings');
  const releasePolicyPath = join(root, 'released-scopes.json');
  const window = dailyBeijingWindow(ceiling, now);
  const wav = wave(Buffer.alloc(32_000));
  const events = [];
  let posts = 0, runtime, worker;
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) { /* Wait until the client has submitted the request. */ }
    assert.equal(req.method, 'POST');
    assert.equal(req.url, endpoint);
    assert.equal(req.headers.authorization, undefined);
    posts++;
    respond(res);
  });
  t.after(async () => {
    await worker?.stop(); runtime?.close();
    if (server.listening) await new Promise((done, reject) => server.close(error => error ? reject(error) : done()));
    const scratch = await realpath(root);
    assert.equal(dirname(scratch), parent);
    assert.match(basename(scratch), /^cloud-rejection-test-/);
    await rm(scratch, { recursive: true, force: true });
  });
  await new Promise((done, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', done);
  });
  await mkdir(bindings, { recursive: true });
  await writeFile(releasePolicyPath, json({ cloudDaily: { enabled: true, estimateCeilingNanoCny: ceiling } }));
  runtime = await createCloudWorkerRuntime({ data, cloud: { workspace: 'fixture', credentialDirectory: root,
    credentialPowerShell: process.execPath, mode: 'daily', enabled: true, window, releasePolicyPath } },
  { rehearsal: true, clock: () => now, credentialReader: async () => undefined,
    transportFactory: () => transport({ rehearsalPort: server.address().port }) });
  worker = runtime.launch('fixture-generation', (name, detail) => events.push({ name, detail }));
  async function run(jobId, beforeRequest) {
    const directory = join(root, jobId);
    await mkdir(directory);
    const owner = { taskId: hash('cloud-rejection-fixture') }, ranges = [{ from: 0, to: 16000 }];
    const identity = { authorizationVersion: 'fixture', sourceKey: 'fixture-source' };
    const binding = { owner, ...identity, ranges, effective: 'Cloud', representation: { digest: hash(wav) },
      cloudGrant: { mode: 'daily', windowId: window.id, ...identity, ownerSha256: hash(JSON.stringify(owner)), ranges } };
    await writeFile(join(bindings, hash(owner.taskId) + '.json'), json({ binding }));
    await writeFile(join(directory, 'request.json'), json({ owner, jobId, startSample: 0, originExplicit: true, audioSha256: hash(wav) }));
    await writeFile(join(directory, 'upload.wav'), wav);
    await beforeRequest?.(directory);
    return worker.run(jobId, { directory, startSample: 0, signal: AbortSignal.timeout(5000) });
  }
  return { root, run, events, ready: runtime.ready, count: () => posts, usage: () => dailyCloudUsage(root, { now }),
    read: (id, name) => readFile(join(root, id, `${name}.json`)).then(JSON.parse) };
}

test('complete 400 keeps diagnostic private, settles once and produces one fixed Host notice', async t => {
  const raw = 'event: error\r\ndata: {"error": {"code":"Unknown.NewProviderCode",\r\n' +
    `data: "message":${JSON.stringify(ignoredMessage)}},"request_id":"${providerId}"}\r\n\r\n`;
  const f = await fixture(t, res => {
    res.writeHead(400, { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Request-Id': providerId });
    res.write(raw.slice(0, 21));
    setImmediate(() => res.end(raw.slice(21)));
  });
  await assert.rejects(f.run('first'), /no publishable transcript/);
  await assert.rejects(f.run('duplicate'));
  const receipt = await f.read('first', 'cloud-receipt');
  assert.deepEqual(receipt.rejectionDiagnostic, { kind: 'classified', code: 'Unknown.NewProviderCode',
    providerRequestId: providerId, discardedFields: ['unrecognized-provider-message'] });
  assert.equal(receipt.status, 400);
  assert.equal(receipt.responseBytes, Buffer.byteLength(raw));
  assert.equal(receipt.responseSha256, hash(raw));
  assert.equal(receipt.state, 'rejected-http');
  assert.equal(receipt.requestId, undefined);
  assert.equal(receipt.usage, undefined);
  assert.equal(f.count(), 1);
  assert.equal((await f.read('duplicate', 'result')).preflight, true);
  assert.equal(f.usage().settledEstimateNanoCny, 0);
  assert.equal(f.usage().pendingRequests, 0);
  const db = new DatabaseSync(join(f.root, 'audio', 'gateway', 'bailian-daily.sqlite'), { readOnly: true });
  const rows = db.prepare('SELECT state,row FROM attempts').all();
  db.close();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, 'rejected-http');
  const summary = await f.read('first', 'cloud-transport-sse');
  assert.equal(summary.rejectionDiagnostic, undefined);
  assert.equal(summary.responseSha256, hash(raw));

  const events = [], dbNotice = new DatabaseSync(':memory:');
  t.after(() => dbNotice.close());
  const session = { id: 'owner', inheritedEventCount: 0, get seq() { return events.length; },
    append(type, data, options) { assert.equal(options.surfaceOp, 'append'); events.push({ type, data, seq: events.length }); },
    snapshotEvents: from => events.slice(from) };
  const agent = { id: session.id, session };
  const ctx = { agents: new Map([[agent.id, agent]]), sessions: { flush: async () => true } };
  const failedTask = { id: hash('cloud-rejection-fixture'), delivery: { state: 'pending' },
    phases: { media: { status: 'completed' }, l0: { status: 'failed', attempts: 1, error: 'Audio processing paused' } } };
  const publish = () => createFailureNotices(ctx, dbNotice)({ agent, task: failedTask, live: () => true });
  await publish();
  await publish();
  assert.equal(events.length, 1);
  assert.ok(isVideoFailureNotice(events[0].data));
  assert.match(events[0].data.content[0].text, /转写未完成/u);
  for (const visible of [summary, rows, f.events, events, await f.read('first', 'result')]) {
    assert.doesNotMatch(JSON.stringify(visible), /12345678-1234|NewProviderCode|DUMMY PRIVATE FIXTURE/);
  }
  assert.doesNotMatch(JSON.stringify(receipt), /DUMMY PRIVATE FIXTURE/);
});

test('400 protocol defects retain the coarse diagnosis without changing known rejection settlement', async t => {
  const variants = [
    ['unclosed-frame', 'text/event-stream', Buffer.from('data:' + JSON.stringify(allowed))],
    ['invalid-utf8', 'application/json', Buffer.from([0xff])],
    ['unsupported-type', 'text/html', Buffer.from(`<p>${ignoredMessage}</p>`)],
    ['unsupported-type', 'application/Vendor-FakeSecretHeader', json(allowed)],
    ['detail-size-limit', 'application/json', Buffer.alloc(8193, 0x78)],
    ['conflicting-evidence', 'application/json', json({ ...allowed, error: { request_id: differentId } })],
  ];
  for (const [kind, type, bytes] of variants) await t.test(`${kind}: ${type}`, async subtest => {
    const f = await fixture(subtest, res => { res.writeHead(400, { 'Content-Type': type }); res.end(bytes); });
    await assert.rejects(f.run('first'), /no publishable transcript/);
    const receipt = await f.read('first', 'cloud-receipt');
    assert.deepEqual(receipt.rejectionDiagnostic, { kind });
    assert.equal(receipt.responseSha256, hash(bytes));
    assert.equal(f.count(), 1);
    assert.equal(f.usage().pendingRequests, 0);
    assert.doesNotMatch(JSON.stringify(receipt), /FakeSecretHeader/i);
  });
});

test('truncation, contradictory usage and failed receipt writes leave the original reserve pending', async t => {
  const failureCases = [
    ['truncated transport', res => {
      const bytes = json(allowed);
      res.writeHead(400, { 'Content-Type': 'application/json', 'Content-Length': bytes.length + 16 });
      res.write(bytes);
      setImmediate(() => res.destroy());
    }, undefined, 'response-body'],
    ['contradictory usage', res => {
      res.writeHead(400, { 'Content-Type': 'text/event-stream' });
      res.end(sse({ ...allowed, usage: asrOutcome.usage }));
    }, undefined, 'rejection-usage-conflict'],
    ['complete response with no usable terminal usage', res => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(sse(asrOutcome) + sse({ request_id: providerId, output: { text: 'Fixture.' } }));
    }, undefined, 'no-final-usage'],
    ['receipt collision', res => {
      res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(json(allowed));
    }, directory => mkdir(join(directory, 'cloud-receipt.json'))],
  ];
  for (const [name, respond, injectFailure, evidence] of failureCases) await t.test(name, async subtest => {
    const f = await fixture(subtest, respond);
    await assert.rejects(f.run('first', injectFailure));
    await assert.rejects(f.run('duplicate'));
    assert.equal(f.count(), 1);
    assert.equal(f.ready(), false);
    assert.equal(f.usage().pendingRequests, 1);
    assert.equal(f.usage().reservedNanoCny, dailyReserveNanoCny);
    assert.equal(f.usage().settledEstimateNanoCny, 0);
    assert.equal(f.events.filter(event => event.name === 'cloud-asr-settlement-pending').length, 1);
    if (evidence) {
      const unsettled = await f.read('first', 'cloud-unsettled');
      assert.equal(unsettled.state, 'settlement-unknown');
      assert.equal(unsettled.phase ?? unsettled.diagnostics.code, evidence);
      assert.equal(unsettled.requestId, undefined);
      assert.equal(unsettled.usage, undefined);
    }
  });
});

test('explicit authentication and rate errors stop even if the server uses the no-words text', async t => {
  for (const status of [401, 403, 429]) await t.test(String(status), async subtest => {
    const f = await fixture(subtest, res => {
      res.writeHead(status, { 'Content-Type': 'text/event-stream' });
      res.end(sse({ request_id: providerId, code: 'CLIENT_ERROR', message: 'ASR_RESPONSE_HAVE_NO_WORDS' }));
    });
    await assert.rejects(f.run('first'), /no publishable transcript/);
    await assert.rejects(f.run('second'));
    assert.equal((await f.read('first', 'cloud-receipt')).state, 'rejected-http');
    assert.equal(f.count(), 1);
    assert.equal(f.usage().pendingRequests, 0);
  });
});

test('successful HTTP 200 JSON and SSE still publish success usage and reusable receipts', async t => {
  for (const type of ['application/json', 'text/event-stream']) await t.test(type, async subtest => {
    const f = await fixture(subtest, res => {
      res.writeHead(200, { 'Content-Type': type });
      res.end(type === 'application/json' ? json(asrOutcome) : sse(asrOutcome) + 'data: [DONE]\n\n');
    });
    const outcome = await f.run('first');
    assert.equal(outcome.text, 'Fixture.');
    const receipt = await f.read('first', 'cloud-receipt');
    assert.equal(receipt.state, 'completed');
    assert.equal(receipt.requestId, providerId);
    assert.deepEqual(receipt.usage, asrOutcome.usage);
    assert.equal(receipt.rejectionDiagnostic, undefined);
    assert.equal(f.count(), 1);
    assert.equal(f.usage().pendingRequests, 0);
    assert.equal(f.usage().settledEstimateNanoCny, 5900);
    const dir = join(f.root, 'first');
    const [audio, modelData, resultData] = await Promise.all(['upload.wav', 'model.json', 'result.json']
      .map(name => readFile(join(dir, name))));
    const imported = await importCloudSlice({ dir, l0Id: 'first', startSample: 0, endSample: 16000,
      audio, upload: hash(audio), modelData, resultData });
    assert.deepEqual(imported.spans.map(({ from, to, text }) => ({ from, to, text })),
      [{ from: 0, to: 16000, text: 'Fixture.' }]);
  });
});
