import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { wave } from '../plugin/audio/audio-replay.mjs';
import { authorizationHeader, envelope, hash } from '../plugin/audio/cloud/dashscope.mjs';
import { createCloudWorkerRuntime, readCredentialRecord, readKey } from '../plugin/audio/cloud/runtime.mjs';
import { dailyBeijingWindow } from '../plugin/host/daily-policy.mjs';

async function* emitted(chunks) {
  yield* chunks;
}
const erased = chunk => chunk.every(byte => byte === 0);
const shortest = 'fake-key.test_16';
const longest = 'fixture-key.' + 'x'.repeat(244);

test('credential records require a single LF after 16–256 permitted ASCII bytes and erase consumed chunks', async () => {
  assert.equal(shortest.length, 16);
  assert.equal(longest.length, 256);
  for (const key of [shortest, longest]) {
    const chunks = [Buffer.from(key.slice(0, 2)), Buffer.from(key.slice(2)), Buffer.from([0x0a])];
    assert.equal(hash(await readCredentialRecord(emitted(chunks))), hash(key));
    assert.ok(chunks.every(erased));
  }

  for (const invalid of [
    Buffer.from(shortest), Buffer.from(shortest + '\r\n'), Buffer.from(shortest + '\n\n'),
    Buffer.from(shortest + '\nsecond\n'), Buffer.from(shortest.slice(1) + '\n'),
    Buffer.from(longest + 'x\n'), Buffer.from(' ' + shortest + '\n'),
    Buffer.concat([Buffer.from(shortest), Buffer.from([0x80, 0x0a])]),
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(shortest + '\n')]),
  ]) {
    const chunks = [invalid.subarray(0, 2), invalid.subarray(2)];
    await assert.rejects(readCredentialRecord(emitted(chunks)), /Invalid Bailian credential record/);
    assert.ok(chunks.every(erased));
  }
});

const provider = fileURLToPath(new URL('../plugin/settings/bailian-store.psm1', import.meta.url));
const powershell = process.env.DSH_TEST_CREDENTIAL_PWSH;

async function provisionFake(directory, value) {
  const command = [
    "$ErrorActionPreference = 'Stop'",
    'Import-Module $env:DSH_TEST_BAILIAN_MODULE',
    '$key = ConvertTo-SecureString ([Console]::In.ReadToEnd()) -AsPlainText -Force',
    'try { Set-BailianCredential $env:DSH_TEST_BAILIAN_DIR $key } finally { $key.Dispose() }',
  ].join('; ');
  const child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-Command', command], {
    env: { ...process.env, DSH_TEST_BAILIAN_MODULE: provider, DSH_TEST_BAILIAN_DIR: directory },
    windowsHide: true, shell: false, stdio: ['pipe', 'ignore', 'ignore'], signal: AbortSignal.timeout(15000),
  });
  const exit = new Promise(resolve => {
    child.stdin.once('error', () => {});
    child.once('error', () => {});
    child.once('close', resolve);
  });
  child.stdin.end(value);
  assert.equal(await exit, 0, 'The scratch CurrentUser DPAPI store could not be provisioned');
}

test('actual Windows PowerShell DPAPI pipe reaches the production worker and authorization header without any network', {
  skip: (process.platform !== 'win32' || !powershell) && 'set DSH_TEST_CREDENTIAL_PWSH to an existing PowerShell 7 executable',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'cloud-credential-test-'));
  const credentialDirectory = join(root, 'synthetic-dpapi');
  const bindingFolder = join(root, 'task-bindings');
  const directory = join(root, 'synthetic-job');
  let runtime, worker;
  try {
    await provisionFake(credentialDirectory, shortest);
    const fromPipe = await readKey(powershell, credentialDirectory);
    assert.equal(hash(authorizationHeader(fromPipe)), hash('Bearer ' + shortest));
    await provisionFake(credentialDirectory, longest);

    await mkdir(bindingFolder);
    await mkdir(directory);
    const owner = { taskId: hash('synthetic-task') };
    const wav = wave(Buffer.alloc(2 * 16000));
    const from = 640000, to = from + 16000;
    const ranges = [{ from, to }];
    const jobId = 'synthetic-credential-job';
    const sourceKey = 'authorized-synthetic-source';
    const authorizationVersion = 'test-authorized-v1';
    const mode = 'daily';
    const releasePolicyPath = join(root, 'released-scopes.json');
    const window = dailyBeijingWindow(1_000_000_000);
    await writeFile(releasePolicyPath, JSON.stringify({ cloudDaily: { enabled: true, estimateCeilingNanoCny: 1_000_000_000 } }));
    const binding = {
      owner, sourceKey, authorizationVersion, ranges, effective: 'Cloud', representation: { digest: hash(wav) },
      cloudGrant: { mode, windowId: window.id, authorizationVersion, sourceKey, ownerSha256: hash(JSON.stringify(owner)), ranges },
    };
    await writeFile(join(bindingFolder, hash(owner.taskId) + '.json'), JSON.stringify({ binding }));
    await writeFile(join(directory, 'upload.wav'), wav);
    await writeFile(join(directory, 'request.json'), JSON.stringify({
      jobId, owner, startSample: from, originExplicit: true, audioSha256: hash(wav),
    }));
    const journals = [];
    let syntheticCalls = 0;
    let verifiedHeader = false;
    runtime = await createCloudWorkerRuntime({
      data: root, cloud: { workspace: 'local-synthetic', credentialDirectory, credentialPowerShell: powershell, mode, enabled: true,
        releasePolicyPath, window },
    }, {
      rehearsal: true,
      transportFactory({ workspace, credential }) {
        assert.equal(workspace, 'local-synthetic');
        assert.equal(hash(authorizationHeader(credential)), hash('Bearer ' + longest));
        verifiedHeader = true;
        return async (body, sse) => {
          syntheticCalls++;
          assert.ok(sse && body.equals(envelope(wav)));
          const sentence = { sentence_id: 1, begin_time: 100, end_time: 500, text: 'Synthetic.', channel_id: 0,
            sentence_end: true, words: [{ begin_time: 100, end_time: 500, text: 'Synthetic', punctuation: '.', fixed: true }] };
          const event = { request_id: 'synthetic-credential-proof', output: { sentence, text: sentence.text },
            usage: { duration: 1, input_tokens: 4, output_tokens: 1, total_tokens: 5 } };
          const bytes = Buffer.from('data: ' + JSON.stringify(event) + '\n\ndata: [DONE]\n\n');
          return { bytes, receipt: { status: 200, type: 'text/event-stream', destination: 'synthetic-in-process',
            requestSha256: hash(body), responseSha256: hash(bytes) } };
        };
      },
    });
    worker = runtime.launch('synthetic-generation', (event, fields) => journals.push({ event, ...fields }));
    const result = await worker.run(jobId, { directory, startSample: from, signal: new AbortController().signal });
    assert.equal(result.text, 'Synthetic.');
    assert.equal(syntheticCalls, 1);
    assert.ok(verifiedHeader);
    const receipt = JSON.parse(await readFile(join(directory, 'cloud-receipt.json'), 'utf8'));
    assert.equal(receipt.mode, 'rehearsal');
    assert.equal(receipt.destination, 'synthetic-in-process');
    assert.equal(receipt.state, 'completed');
    assert.equal(receipt.from, from);
    assert.equal(receipt.to, to);
    assert.ok(journals.some(row => row.event === 'cloud-asr-receipt' && row.state === 'completed'));
    assert.equal(JSON.stringify(journals).includes(longest), false);
    const ledger = new DatabaseSync(join(root, 'bailian-daily.sqlite'), { readOnly: true });
    try { assert.deepEqual(ledger.prepare('SELECT state FROM attempts').all().map(row => row.state), ['completed']); }
    finally { ledger.close(); }
    console.log(JSON.stringify({ credentialLengths: [16, 256], realPowerShellAndDpapi: true, authorizationHeaderVerified: true,
      syntheticCalls, supplierRequests: 0, settledLedgerRows: 1 }));
  } finally {
    await worker?.stop();
    runtime?.close();
    for (const folder of [directory, bindingFolder, credentialDirectory, root]) {
      const entries = await readdir(folder).catch(error => { if (error.code !== 'ENOENT') throw error; return []; });
      for (const name of entries) await unlink(join(folder, name));
      await rmdir(folder).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
  }
});
