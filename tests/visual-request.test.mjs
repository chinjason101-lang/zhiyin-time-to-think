import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { ffmpegPath, ffprobePath } from '../plugin/audio/gateway/config.mjs';
import { buildManifest } from '../plugin/audio/l0.mjs';
import { sha256 } from '../plugin/host/util.mjs';
import { prepareReportEvidence, videoQuestion } from '../plugin/host/visual-request.mjs';

const run = promisify(execFile);
const text = value => [{ type: 'text', text: value }];
const workspace = tmpdir();
const bins = { ffmpeg: ffmpegPath, ffprobe: ffprobePath };
const sampleVideo = process.env.ZHIYIN_TEST_SAMPLE_VIDEO || '';
const sampleDigest = process.env.ZHIYIN_TEST_SAMPLE_SHA256 || 'a4813a83c5c2a34dc0212ae391fd611a435598b488d0f2a999a56649009c37a8';
const hasFfmpeg = [ffmpegPath, ffprobePath].every(p => Boolean(p) && existsSync(p));

test('only explicit visual questions in original text request image evidence', () => {
  assert.deepEqual(videoQuestion(text('https://example.com/?title=look%20at%20screen')), { question: '', wantsVisual: false });
  const cases = [
    ['视频链接 https://example.com/plot 请总结视频', false],
    ['请总结这段视频讲了什么。\n> 画面上的图表是什么？', false],
    ['引用：请检查画面上的按钮\n请听听讲者的结论。', false],
    ['他说“请看看屏幕上的公式”，请整理台词。', false],
    ['请总结 [读出屏幕上的图表](https://example.com/visual) 所关联的视频。', false],
    ['```\n请读出屏幕上的公式\n```\n总结视频', false],
    ['<blockquote>画面上有几个按钮？</blockquote>请总结', false],
    ['请总结，即使提到图表也只参考转写。', false],
    ['请不要看画面，只听讲者说什么。', false],
    ['看看第29秒的画面，屏幕上出现了什么？ https://example.com/visual', true],
    ['请读出屏幕上的公式。', true],
    ['请核对界面上的操作步骤和按钮。', true],
    ['What is the chart showing at 00:29?', true],
    ['Describe the on-screen chart, but use the transcript only.', false],
    ["Don't look at the screen. What is the video about?", false],
    ['这段提到一张图表。帮我听讲者怎么说。', false],
    ['请核对操作演示。', true],
  ];
  for (const [question, wantsVisual] of cases) assert.equal(videoQuestion(text(question)).wantsVisual, wantsVisual, question);
  const explicit = videoQuestion(text('看看第29秒的画面，屏幕上出现了什么？ dsh-video-local:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'));
  assert.equal(explicit.atSeconds, 29);
  assert.doesNotMatch(explicit.question, /dsh-video-local/);
  assert.equal(videoQuestion(text('Which button is visible at 00:29.5?')).atSeconds, 29.5);
  assert.equal(videoQuestion([{ type: 'image', text: '请看看图表' }]).wantsVisual, false);
});

function session(digest = sampleDigest) {
  const taskId = sha256('test-report-evidence'),
    assetId = sha256('approved-ted-report-asset');
  const owner = {
    taskId, assetId, kind: 'ordinary', workspaceId: randomUUID(), sessionId: 'session-' + randomUUID(),
    messageId: randomUUID(), requestId: randomUUID(), linkIndex: 0,
  };
  const task = { id: taskId, logicalAssetId: assetId, linkIndex: 0 };
  const model = { provider: 'native-provider-selected-by-owner', model: 'selected-vision-model' };
  const agent = { id: owner.sessionId, model: { current: () => model } };
  const manifest = buildManifest({
    owner, media: { platform: 'local', id: 'sample', version: 'verified-clip', samples: 19254944, sha256: digest },
    source: { kind: 'asr', version: 'test', sha256: sha256('owner-approved speech'),
      analysisRanges: [{ from: 384000, to: 576000 }] },
    spans: [{ from: 384000, to: 456000, status: 'speech',
      text: 'Good morning. The audio evidence says hello.', ref: 'ted-approved-test' }],
  });
  return { task, agent, manifest, model, signal: new AbortController().signal, authorize: async () => {} };
}

test('audio, visual scope, private instructions and model capability fail closed without opening media', async () => {
  const situation = session();
  const task = { ...situation, intent: videoQuestion(text('请读出屏幕上的公式')),
    source: { path: resolve(workspace, 'must-not-open.mkv'), sha256: sampleDigest } };
  let modelLookups = 0;
  let attachments = 0;
  const ctx = {
    llm: { async resolveModelInfo(provider, model) {
      modelLookups++;
      assert.deepEqual({ provider, model }, situation.model);
      return { inputModalities: ['text'] };
    } },
    attachments: { async saveImage() { attachments++; throw Error('Unexpected image'); } },
  };
  const normal = await prepareReportEvidence({ ...task, ctx, intent: videoQuestion(text('请总结语音内容')) });
  assert.equal(normal.provenance.visual.state, 'not-requested');
  assert.match(normal.content[0].text, /请总结语音内容/);
  assert.match(normal.content[1].text, /Good morning/);
  assert.equal(modelLookups, 0);
  const hidden = await prepareReportEvidence({ ...task, ctx, intent: { ...task.intent, privacy: 'local_only' } });
  assert.equal(hidden.provenance.visual.state, 'private-task');
  assert.equal(modelLookups, 0);
  const audio = await prepareReportEvidence({ ...task, ctx, source: { kind: 'encoded-track' } });
  assert.equal(audio.provenance.visual.state, 'audio-only');
  assert.equal(audio.content.at(-1).type, 'text');
  const withoutMedia = await prepareReportEvidence({ ...task, ctx, source: undefined });
  assert.equal(withoutMedia.provenance.visual.state, 'no-visual-track');
  const wrongWindow = await prepareReportEvidence({ ...task, ctx, intent: { ...task.intent, atSeconds: 13 } });
  assert.equal(wrongWindow.provenance.visual.state, 'out-of-scope');
  assert.equal(modelLookups, 0);
  const unsupported = await prepareReportEvidence({ ...task, ctx });
  assert.equal(unsupported.provenance.visual.state, 'model-text-only');
  assert.equal(unsupported.content.filter(block => block.type === 'image').length, 0);
  assert.equal(modelLookups, 1);
  const unknown = await prepareReportEvidence({ ...task, ctx: { llm: { async resolveModelInfo() { return {}; } } } });
  assert.equal(unknown.provenance.visual.state, 'model-capability-unverified');
  assert.equal(attachments, 0);
  await assert.rejects(prepareReportEvidence({ ...task, ctx, agent: { ...task.agent, id: 'different-session' } }), /authorized task/u);
  await assert.rejects(prepareReportEvidence({ ...task, ctx, authorize: async () => false }), /authority changed/u);
});

test('real local sample frame evidence and original question share one prepared native report message', {
  skip: !hasFfmpeg && 'requires ffmpeg and ffprobe',
}, async () => {
  const root = await mkdtemp(join(workspace, 'visual-request-test-'));
  assert.ok(root.startsWith(join(workspace, 'visual-request-test-')));
  try {
    let videoPath = sampleVideo && existsSync(sampleVideo) ? sampleVideo : '';
    let videoDigest = sampleDigest;
    if (!videoPath) {
      videoPath = join(root, 'synthetic-sample.mp4');
      await run(ffmpegPath, [
        '-v', 'error', '-nostdin', '-y',
        '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=5:duration=38',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000:duration=38',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-movflags', '+faststart', videoPath,
      ], { windowsHide: true, timeout: 30000 });
      videoDigest = sha256(await readFile(videoPath));
    }
    const situation = session(videoDigest);
    const directory = join(root, situation.task.id);
    await mkdir(directory);
    const source = { path: videoPath, sha256: videoDigest, bytes: (await stat(videoPath)).size };
    const intent = { ...videoQuestion(text('第29秒的画面里出现了什么？')), requested: [{ from: 432000, to: 528000 }] };
    const grants = new Map();
    let generated = 0, asserted = 0;
    const attachment = {
      attachmentId: 'sha256:' + sha256('synthetic normalized native image'), mediaType: 'image/jpeg',
      bytes: 5000, width: 630, height: 472,
    };
    const ctx = {
      llm: { async resolveModelInfo(provider, model) {
        assert.deepEqual({ provider, model }, situation.model);
        return { inputModalities: ['text', 'image'] };
      } },
      attachments: { async saveImage({ data, mediaType, name }) {
        generated++;
        assert.equal(mediaType, 'image/png');
        assert.equal(data.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
        assert.match(name, /^video-[a-f0-9]+-report\.png$/u);
        return { ...attachment, internalPath: 'must not be projected' };
      } },
    };
    const boundary = {
      recordImage(session, task, ref) {
        assert.equal(session, situation.agent.id);
        assert.equal(task, situation.task.id);
        assert.deepEqual(ref, attachment);
        asserted++;
        grants.set(ref.attachmentId, { session, task });
      },
      canReadImage(session, id) { return grants.get(id)?.session === session; },
    };
    const args = { ...situation, source, intent, ctx, boundary, bins, directory };
    const first = await prepareReportEvidence(args);
    const frames = first.provenance.visual.frames;
    assert.equal(first.provenance.visual.state, 'attached');
    assert.equal(first.content.filter(block => block.type === 'image').length, 1);
    assert.match(first.content[0].text, /第29秒的画面里出现了什么/u);
    assert.match(first.content[1].text, /Good morning/u);
    assert.ok(frames.length <= 3 && frames.every(frame => frame.at >= 27 && frame.at < 33));
    assert.deepEqual(first.provenance.visual.window, { from: 27, to: 33 });
    assert.equal(first.provenance.visual.attachment.attachmentId, attachment.attachmentId);
    assert.notEqual(first.provenance.visual.pngSha256, attachment.attachmentId.slice(7));
    assert.ok(!JSON.stringify(first.content).includes('internalPath'));
    assert.equal(generated, 1);
    assert.equal(asserted, 1);
    const bytes = await readFile(first.provenance.receipt.path);
    assert.equal(sha256(bytes), first.provenance.receipt.sha256);
    assert.ok(!bytes.includes(videoPath));
    assert.ok(!bytes.includes(intent.question));
    assert.deepEqual(await readdir(directory), ['report-visual-v1.json']);
    const second = await prepareReportEvidence(args);
    assert.deepEqual(second, first);
    assert.equal(generated, 1);
    assert.equal(asserted, 2);
    await assert.rejects(prepareReportEvidence({ ...args, intent: { ...intent, question: '另一问题' } }), /different report/u);
    assert.equal(generated, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});
