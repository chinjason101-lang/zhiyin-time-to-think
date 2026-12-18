import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createVideoSettings, findLocalVideoGrants } from '../plugin/settings/index.mjs';

const execute = promisify(execFile);
const panel = fileURLToPath(new URL('../plugin/settings/open-panel.ps1', import.meta.url));
const fixture = fileURLToPath(new URL('./settings.fixture.ps1', import.meta.url));
const localModule = fileURLToPath(new URL('../plugin/settings/local-settings.psm1', import.meta.url));
const verificationRoot = process.env.DSH_VIDEO_SETTINGS_TEST_ROOT;
const pwshPath = process.env.DSH_VIDEO_SETTINGS_TEST_PWSH;

const localPaths = { skip: !verificationRoot || !pwshPath || process.platform !== 'win32' };
test('Windows settings and local media authorization use only isolated fixtures', localPaths, async () => {
  await mkdir(verificationRoot, { recursive: true });
  const trial = await mkdtemp(join(verificationRoot, 'isolated-'));
  const dataRoot = join(trial, 'private');
  const settings = createVideoSettings({ dataRoot, pwshPath });
  const run = (action, expected = []) => execute(pwshPath, ['-NoProfile', '-NonInteractive', '-Sta', '-File', fixture,
    '-Action', action, '-TestRoot', trial, '-SettingsModule', localModule, '-NodePath', process.execPath, ...expected],
  { windowsHide: true });

  const panelCheckZh = await execute(pwshPath, ['-NoProfile', '-Sta', '-File', panel, '-DataRoot', dataRoot, '-Language', 'zh-CN', '-VerifyLayout'],
    { windowsHide: true });
  assert.equal(panelCheckZh.stdout.trim(), 'panel-layout-ok');
  const panelCheckEn = await execute(pwshPath, ['-NoProfile', '-Sta', '-File', panel, '-DataRoot', dataRoot, '-Language', 'en', '-VerifyLayout'],
    { windowsHide: true });
  assert.equal(panelCheckEn.stdout.trim(), 'panel-layout-ok');
  await run('i18n-and-workspace');
  assert.deepEqual(await settings.status(), {
    pwshAvailable: true, bailian: 'unconfigured', sites: { bilibili: 'unconfigured', youtube: 'unconfigured', douyin: 'unconfigured' },
  });
  await run('configure');
  assert.deepEqual(await settings.status(), {
    pwshAvailable: true, bailian: 'configured', sites: { bilibili: 'configured-unverified', youtube: 'configured-unverified', douyin: 'configured-unverified' },
  });
  await settings.withCookieFile('youtube', async path => {
    assert.match(await readFile(path, 'utf8'), /\tSID\ttest-for-youtube-first\n/);
  });
  const releasePath = join(trial, 'released-scopes.json');
  const fixtureWorkspace = { 'fixture-owner-workspace': ['local', 'youtube'] };
  await writeFile(releasePath, JSON.stringify({ cloudDaily: { enabled: true, estimateCeilingNanoCny: 20_000_000_000 },
    workspaces: fixtureWorkspace }));
  await run('budget');
  assert.deepEqual(JSON.parse(await readFile(releasePath, 'utf8')), {
    cloudDaily: { enabled: false, estimateCeilingNanoCny: 1_000_000_000 }, workspaces: fixtureWorkspace,
  });
  const cipher = await readFile(join(settings.stores.bailianDirectory, 'bailian.dpapi'));
  assert.equal(cipher.includes('sk-fixture-never-a-real-token-01'), false);
  await run('consume', ['-ExpectedKey', 'first']);
  await run('replace');
  await run('consume', ['-ExpectedKey', 'second']);

  let lease;
  await settings.withCookieFile('youtube', async path => {
    lease = path;
    const cookie = await readFile(path, 'utf8');
    assert.match(cookie, /\.youtube\.com/);
    assert.match(cookie, /test-for-youtube-second/);
    assert.match(cookie, /\t0\t\tfixture-nameless-youtube\n/);
    assert.doesNotMatch(cookie, /bilibili|douyin/);
  });
  await assert.rejects(readFile(lease), { code: 'ENOENT' });
  await assert.rejects(settings.withCookieFile('douyin', async path => {
    lease = path;
    assert.match(await readFile(path, 'utf8'), /#HttpOnly_\.douyin\.com\tTRUE\t\/\tTRUE\t0\t\tfixture-nameless-douyin\n/);
    throw Error('fixture consumer canceled');
  }), /fixture consumer canceled/);
  await assert.rejects(readFile(lease), { code: 'ENOENT' });
  assert.deepEqual(await readdir(dirname(lease)), []);

  await run('disable');
  assert.deepEqual(await settings.status(), {
    pwshAvailable: true, bailian: 'unconfigured', sites: { bilibili: 'configured-unverified', youtube: 'unconfigured', douyin: 'configured-unverified' },
  });
  await assert.rejects(settings.withCookieFile('youtube', () => assert.fail('Disabled cookie supplied')));

  const owner = {
    kind: 'ordinary', canonicalPath: trial, workspaceId: randomUUID(), sessionId: 'session-' + randomUUID(),
    approvalId: 'a'.repeat(64), label: '本机隔离验线',
  };
  const other = { ...owner, sessionId: 'session-' + randomUUID() };
  await settings.publishSessions([owner, other]);
  const sampleRate = 16000;
  const sampleCount = 4000;
  const sample = Buffer.alloc(44 + sampleCount * 2);
  sample.write('RIFF', 0);
  sample.writeUInt32LE(sample.length - 8, 4);
  sample.write('WAVEfmt ', 8);
  sample.writeUInt32LE(16, 16);
  sample.writeUInt16LE(1, 20);
  sample.writeUInt16LE(1, 22);
  sample.writeUInt32LE(sampleRate, 24);
  sample.writeUInt32LE(sampleRate * 2, 28);
  sample.writeUInt16LE(2, 32);
  sample.writeUInt16LE(16, 34);
  sample.write('data', 36);
  sample.writeUInt32LE(sampleCount * 2, 40);
  for (let frame = 0; frame < sampleCount; frame++) {
    sample.writeInt16LE(Math.round(1500 * Math.sin(2 * Math.PI * 440 * frame / sampleRate)), 44 + frame * 2);
  }
  const media = join(trial, 'fixture-sound.wav');
  await writeFile(media, sample);
  const published = await run('grant', ['-TestSessionId', owner.sessionId]);
  const [id] = findLocalVideoGrants([{ type: 'text', text: '请分析使用本地 ASR：' + published.stdout.trim() }]);
  assert.ok(id, 'The actual panel module should make a parseable grant token');
  assert.deepEqual(findLocalVideoGrants([{ type: 'text', text: '> ' + published.stdout.trim() }]), []);
  const ticket = { ...owner, messageId: randomUUID(), requestId: randomUUID() };
  await assert.rejects(settings.resolveLocalSource(id, { ...ticket, sessionId: other.sessionId }));
  await assert.rejects(settings.resolveLocalSource(id, { ...ticket, approvalId: 'b'.repeat(64) }));
  const expectedHash = createHash('sha256').update(sample).digest('hex');
  const legacyPath = join(dataRoot, 'media', id + '.json');
  const legacy = JSON.parse(await readFile(legacyPath, 'utf8'));
  delete legacy.allowCloudASR;
  await writeFile(legacyPath, JSON.stringify(legacy));
  const mediaClaim = await settings.resolveLocalSource(id, ticket);
  assert.deepEqual(await readFile(mediaClaim.path), sample);
  assert.equal(mediaClaim.sha256, expectedHash);
  assert.equal(mediaClaim.bytes, sample.length);
  assert.equal(mediaClaim.extension, '.wav');
  assert.equal(mediaClaim.allowCloudASR, false);
  const receipt = await readFile(legacyPath, 'utf8');
  assert.doesNotMatch(receipt, /fixture-sound\.wav/);
  const restarted = createVideoSettings({ dataRoot, pwshPath });
  assert.deepEqual(await restarted.resolveLocalSource(id, ticket), mediaClaim);
  await assert.rejects(restarted.resolveLocalSource(id, { ...ticket, messageId: randomUUID(), requestId: randomUUID() }));

  const secondPublished = await run('grant', ['-TestSessionId', owner.sessionId, '-AllowCloudASR']);
  const [secondId] = findLocalVideoGrants([{ type: 'text', text: secondPublished.stdout.trim() }]);
  const competingTicket = { ...ticket, messageId: randomUUID(), requestId: randomUUID() };
  const claims = await Promise.allSettled([
    settings.resolveLocalSource(secondId, ticket), settings.resolveLocalSource(secondId, competingTicket),
  ]);
  assert.equal(claims.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(claims.find(result => result.status === 'fulfilled').value.allowCloudASR, true);
});
