import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as audioOwner from '../plugin/audio/task-owner.mjs';
import { loadDomainLibraries } from '../plugin/host/host-libs.mjs';
import * as hostOwner from '../plugin/host/task-owner.mjs';
import { isNativeVideoRequestId } from '../plugin/native-request-id.mjs';
import { createVideoSettings } from '../plugin/settings/index.mjs';

const { z } = await loadDomainLibraries();

const remotePrefix = 'aa.0123456789aBcDeF.';
const remote = remotePrefix + 'Ab_9-z'.repeat(9);
const desktop = '517111cd-40b1-4735-b2e1-9ca0806c6a3b';
const ordinary = { kind: 'ordinary', workspaceId: randomUUID(), sessionId: 'session-' + randomUUID(), messageId: randomUUID() };
const role = { role: 'role-alpha', workspaceId: ordinary.workspaceId, sessionId: ordinary.sessionId, messageId: ordinary.messageId };

test('native Desktop and bounded opaque Remote IDs retain case and bytes', () => {
  assert.equal(remote.length, 74);
  for (const input of [desktop, remote, remotePrefix + 'Ab-_', remotePrefix + 'X'.repeat(236)]) {
    assert.equal(isNativeVideoRequestId(input), true);
  }
  for (const input of [null, [], [remote], { toString: () => remote }, remote.toUpperCase(), desktop.toUpperCase(), remote + '\n',
    ' ' + remote, remote + '=', remotePrefix + 'A', remotePrefix + 'A/B', remotePrefix + 'A+B', remotePrefix + 'A.B',
    remotePrefix + 'X'.repeat(237), 'aa.0123456789abcde.Abcd', 'aa.0123456789abXdef.Abcd', 'bb.0123456789abcdef.Abcd']) {
    assert.equal(isNativeVideoRequestId(input), false);
  }
});

test('both owner modules use the same native contract while ordinary owner fields and legacy role encoding stay strict', () => {
  for (const module of [hostOwner, audioOwner]) {
    const schema = module.videoOwnerSchema(z);
    for (const requestId of [desktop, remote]) {
      const input = { ...ordinary, requestId };
      assert.deepEqual(module.videoBatchOwner(input), input);
      assert.deepEqual(schema.parse(input), input);
      const piece = { taskId: 'a'.repeat(64), assetId: 'b'.repeat(64), ...input, linkIndex: 0 };
      assert.deepEqual(module.videoPieceOwner(piece), piece);
      assert.equal(module.isStrictOrdinaryPiece(piece), true);
    }
    for (const input of [
      { ...ordinary, requestId: remote + '=' },
      { ...ordinary, requestId: remote, messageId: remote },
      { ...ordinary, requestId: remote, workspaceId: remote },
      { ...ordinary, requestId: remote, sessionId: 'session-' + remote },
      { ...ordinary, requestId: remote, role: 'role-alpha' },
      { ...role, requestId: remote },
    ]) {
      assert.throws(() => module.videoBatchOwner(input), /Invalid video owner/);
      assert.equal(schema.safeParse(input).success, false);
    }
    assert.deepEqual(module.videoBatchOwner(role), role);
    assert.deepEqual(schema.parse(role), role);
  }
});

test('ordinary and role local-media claims persist and reopen with the exact native IDs', { skip: process.platform !== 'win32' }, async () => {
  const folder = await mkdtemp(join(tmpdir(), 'remote-media-contract-'));
  const media = join(folder, 'media');
  const options = { dataRoot: folder, pwshPath: join(folder, 'not-invoked', 'pwsh.exe') };
  await mkdir(media);
  const files = [];
  try {
    const settings = createVideoSettings(options);
    const bindings = [
      [{ ...ordinary, canonicalPath: folder.toLowerCase() }, remote],
      [{ ...role, kind: 'role', canonicalPath: folder.toLowerCase(), approvalId: 'role-approval-proof' }, remote],
      [{ ...ordinary, canonicalPath: folder.toLowerCase() }, desktop],
    ];
    for (const [owner, requestId] of bindings) {
      const grantId = randomUUID();
      const path = join(media, grantId + '.wav');
      const receiptPath = join(media, grantId + '.json');
      const claimPath = join(media, grantId + '.claim.json');
      files.push(path, receiptPath, claimPath);
      const sample = Buffer.from('opaque fixture for the grant byte check');
      const hash = createHash('sha256').update(sample).digest('hex');
      const expiresAt = Date.now() + 60000;
      await writeFile(path, sample);
      await writeFile(receiptPath, JSON.stringify({ version: 1, owner, grantId, extension: '.wav', sha256: hash, bytes: sample.length, expiresAt }));
      const ticket = { ...owner, messageId: randomUUID(), requestId };
      await assert.rejects(settings.resolveLocalSource(grantId, { ...ticket, messageId: remote }));
      await assert.rejects(settings.resolveLocalSource(grantId, { ...ticket, requestId: remote + '=' }));
      const claimed = await settings.resolveLocalSource(grantId, ticket);
      assert.equal(claimed.sha256, hash);
      const stored = JSON.parse(await readFile(claimPath, 'utf8'));
      assert.equal(stored.requestId, requestId);
      assert.equal(stored.messageId, ticket.messageId);
      const reopened = createVideoSettings(options);
      assert.deepEqual(await reopened.resolveLocalSource(grantId, ticket), claimed);
      await assert.rejects(reopened.resolveLocalSource(grantId, { ...ticket, requestId: requestId === remote ? desktop : remote }));
      await assert.rejects(reopened.resolveLocalSource(grantId, { ...ticket, ...(owner.kind === 'role' ? { role: 'role-beta' } : { role: 'role-alpha' }) }));
    }
  } finally {
    for (const file of files) await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(media);
    await rmdir(folder);
  }
});
