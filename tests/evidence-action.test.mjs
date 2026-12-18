import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installEvidenceActionApproval } from '../plugin/host/evidence-action.mjs';

test('only new tool actions after evidence use rely on native one-call approval', async () => {
  let policy, tainted = false, exactExport = false;
  const ctx = { on(event, fn, options) {
    assert.equal(event, 'tools/pre-execute');
    assert.deepEqual(options, { global: true, prepend: true });
    policy = fn;
  } };
  installEvidenceActionApproval(ctx, { used: () => tainted, isVideo: name => name.startsWith('video_'), reserved: () => exactExport });
  const allow = { kind: 'allow' };
  const exec = name => ({ name, agent: {} });
  assert.equal(await policy(exec('pwsh'), () => allow), allow);
  tainted = true;
  assert.equal(await policy(exec('video_subtitles'), () => allow), allow);
  assert.equal((await policy(exec('pwsh'), () => allow)).kind, 'ask');
  const nativeDeny = { kind: 'deny', reason: 'fixture sandbox policy' };
  const nativeAsk = { kind: 'ask', reason: 'earlier native approval' };
  assert.equal(await policy(exec('pwsh'), () => nativeDeny), nativeDeny);
  assert.equal(await policy(exec('pwsh'), () => nativeAsk), nativeAsk);
  exactExport = true;
  assert.equal(await policy(exec('write'), () => allow), allow);
});
