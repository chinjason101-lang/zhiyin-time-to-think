import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { allowedGrant } from '../plugin/host/cloud-policy.mjs';
import { loadDomainLibraries } from '../plugin/host/host-libs.mjs';
import { limitToReleasedSources } from '../plugin/host/release-scope.mjs';
import { videoBatchOwner, videoOwnerSchema, videoPieceOwner } from '../plugin/host/task-owner.mjs';
import { getVideoPrivacy, requestVideos, resolveVideoRequest, resolveVideoRoute } from '../plugin/sources/video-request.mjs';

const receipt = 'dsh-video-local:315fe590-6c94-4aef-a3c1-001854662e52';
const youtube = 'https://www.youtube.com/watch?v=AbCdEf12345';
const shortShare = 'https://v.douyin.com/fixtureShare/';
const blocks = text => [{ type: 'text', text }];
const stagedReceipt = { type: 'file', receiptId: 'fixture-session-upload' };

test('operator release defaults to public sites when absent and honors explicit workspace scoping when present', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'owner-scope-'));
  const state = join(folder, 'released-scopes.json');
  const plan = requestVideos(blocks(`分析这三条 ${receipt} ${youtube} ${shortShare}`));
  const scope = { workspaceId: 'fixture-approved-workspace', sessionId: 'fixture-ordinary-chat' };
  const config = {};
  try {
    const defaultOpen = await limitToReleasedSources(plan, scope, config, folder);
    assert.deepEqual(defaultOpen.links, [receipt, youtube]);
    assert.equal(defaultOpen.items.find(item => item.site === 'douyin').code, 'source-not-released');
    const explicitOptIn = await limitToReleasedSources(plan, scope, { enabledSites: ['local', 'bilibili', 'youtube', 'douyin'] }, folder);
    assert.equal(explicitOptIn.items.find(item => item.site === 'douyin').status, 'pending');
    await writeFile(state, JSON.stringify({ workspaces: { 'fixture-approved-workspace': ['local', 'youtube'] } }));
    const admitted = await limitToReleasedSources(plan, scope, config, folder);
    assert.deepEqual(admitted.links, [receipt, youtube]);
    assert.equal(admitted.items.find(item => item.site === 'douyin').code, 'source-not-released');
    const other = await limitToReleasedSources(plan, { ...scope, workspaceId: 'fixture-other-workspace' }, config, folder);
    assert.equal(other.items.find(item => item.site === 'youtube').status, 'failed');
    await writeFile(state, JSON.stringify({ defaultSites: ['local', 'bilibili'], workspaces: { 'fixture-approved-workspace': ['local', 'youtube'] } }));
    const fallbackSites = await limitToReleasedSources(plan, { ...scope, workspaceId: 'fixture-other-workspace' }, config, folder);
    assert.equal(fallbackSites.items.find(item => item.site === 'youtube').code, 'source-not-released');
    const resolved = await resolveVideoRequest(admitted, { resolveShare: () => assert.fail('Unreleased share reached network resolution') });
    assert.deepEqual(resolved.links, [receipt, youtube]);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('Cloud daily grant enforces explicit release, enabled window, single allowed source, and owner privacy', () => {
  const publicSource = { identity: { platform: 'bilibili' }, usedLogin: false, accountState: 'anonymous' };
  const localAllowed = { grantId: '315fe590-6c94-4aef-a3c1-001854662e52', allowCloudASR: true };
  const dailyCloud = { mode: 'daily', enabled: true, window: { id: 'bailian-daily-2026-12-13' } };
  const intent = { preferred: 'Cloud', privacy: 'policy_required' };
  const config = { cloudReleased: true };
  assert.equal(allowedGrant({ mode: 'validation', enabled: true, window: { id: 'dev' } }, intent, [publicSource], 'fixture', config), undefined);
  assert.deepEqual(allowedGrant(dailyCloud, intent, [publicSource], 'fixture', config), { mode: 'daily', fullSource: true, windowId: dailyCloud.window.id });
  assert.deepEqual(allowedGrant(dailyCloud, intent, [localAllowed], 'fixture', config), { mode: 'daily', fullSource: true, windowId: dailyCloud.window.id });
  assert.equal(allowedGrant(dailyCloud, intent, [publicSource, publicSource], 'fixture', config), undefined);
  assert.equal(allowedGrant(dailyCloud, intent, [{ ...publicSource, usedLogin: true }], 'fixture', config), undefined);
  assert.equal(allowedGrant(dailyCloud, { ...intent, explicitLocal: true }, [publicSource], 'fixture', config), undefined);
  assert.equal(allowedGrant(dailyCloud, { ...intent, privacy: 'local_only' }, [publicSource], 'fixture', config), undefined);
  assert.equal(allowedGrant(dailyCloud, intent, [publicSource], 'fixture', { cloudReleased: false }), undefined);
});

test('direct no-egress owner instructions precede transport and Cloud routing', async () => {
  const intent = requestVideos(blocks(`分析这段视频，但请勿外发 ${shortShare}`));
  assert.equal(intent.privacy, 'local_only');
  assert.equal(getVideoPrivacy([...blocks('请分析附件，不得上传'), stagedReceipt]), 'local_only');
  const result = await resolveVideoRequest(intent, { resolveShare: () => assert.fail('Private share reached transport') });
  assert.equal(result.items[0].code, 'video-egress-forbidden');
  assert.equal(resolveVideoRoute(intent, { cloudEnabled: true, cloudPermitted: true, localReady: false }).route, 'Blocked');
  const localAsr = requestVideos(blocks(`请分析，使用本地 ASR ${receipt}`));
  assert.equal(localAsr.privacy, 'policy_required');
  assert.equal(resolveVideoRoute(localAsr, { cloudEnabled: true, cloudPermitted: true, localReady: true }).route, 'Local');
});

test('explicit common owner restrictions are recognized for a link and a native receipt', () => {
  const restrictions = ['不允许上传', '严禁上传', '只允许在本机处理', '不可发送到任何第三方'];
  const missed = restrictions.filter(rule =>
    requestVideos(blocks(`请分析，但${rule} ${youtube}`))?.privacy !== 'local_only' ||
    getVideoPrivacy([...blocks(`请分析附件，${rule}`), stagedReceipt]) !== 'local_only');
  assert.deepEqual(missed, []);
});

test('persisted legacy role shapes and ordinary owners remain distinct', async () => {
  const { z } = await loadDomainLibraries();
  const schema = videoOwnerSchema(z);
  const legacy = { role: 'role-alpha', workspaceId: 'workspace-existing', sessionId: 'older-chat-key', messageId: 'prior-message' };
  assert.deepEqual(videoBatchOwner(legacy), legacy);
  assert.deepEqual(schema.parse(legacy), legacy);
  assert.deepEqual(videoPieceOwner({ ...legacy, taskId: 'legacy-task', assetId: 'legacy-asset', linkIndex: 5 }),
    { ...legacy, taskId: 'legacy-task', assetId: 'legacy-asset', linkIndex: 5 });
  const ordinary = { kind: 'ordinary', workspaceId: '608517fc-9558-4f33-bb99-be27dfc3f5ba', sessionId: 'session-315fe590-6c94-4aef-a3c1-001854662e52',
    messageId: '3622450a-17be-4772-9152-36c597acdc3b', requestId: 'a985d47e-10b6-4573-9c9e-b60a7acc34b5' };
  assert.deepEqual(schema.parse(ordinary), ordinary);
  assert.deepEqual(videoBatchOwner(ordinary), ordinary);
  assert.equal(schema.safeParse({ ...legacy, requestId: ordinary.requestId }).success, false);
  assert.equal(schema.safeParse({ ...ordinary, role: legacy.role }).success, false);
  assert.throws(() => videoBatchOwner({ ...ordinary, role: legacy.role }), /Invalid video owner/);
  assert.throws(() => videoPieceOwner({ ...ordinary, taskId: 'legacy-task', assetId: 'legacy-asset', linkIndex: 0 }), /Invalid video task identity/);
});
