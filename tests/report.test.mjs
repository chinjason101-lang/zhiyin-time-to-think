import assert from 'node:assert/strict';
import { test } from 'node:test';
import { committedReport, reportInstructions } from '../plugin/host/report.mjs';
import { reportTranscript, videoQuestion } from '../plugin/host/visual-request.mjs';
import { requestVideos } from '../plugin/sources/video-request.mjs';

const stop = { type: 'finish', reason: { kind: 'stop' } };
const delta = (text, index = 0) => ({ type: 'text-delta', index, text });
const collect = async (chunks, commit, authorize = () => {}) => {
  const out = [];
  for await (const chunk of committedReport(chunks, { commit, authorize })) out.push(chunk);
  return out;
};

test('default report preserves factual figures and explicit localization or custom text instructions', () => {
  const chapters = ['内容概述', '核心结论', '详细内容梳理', '独立分析与批判性思考', '知识启发与实际应用'];
  const prompt = reportInstructions('');
  assert.deepEqual(chapters.map(chapter => prompt.indexOf(chapter)).sort((a,b) => a-b), chapters.map(chapter => prompt.indexOf(chapter)));
  assert.match(prompt, /不展示时间轴表格/);
  assert.match(prompt, /年份、价格、指标/);
  assert.match(prompt, /标题与正文的核心概念须忠实于原片表述/);
  assert.match(prompt, /未附图时正文也不得使用.*视觉化措辞/);
  for (const ask of ['只回答“压差”的定义，注明原话和时间点。', '仅分析第 10 到 20 分钟。',
    '按“结论｜证据”两列排版，请给简报。', '请提供原话和时间轴。', '请解释第29秒的画面上有哪些公式？']) {
    const owner = videoQuestion([{ type: 'text', text: 'https://www.bilibili.com/video/BV1cgCMzDEoL/ ' + ask }], { inlineReport: true });
    assert.equal(owner.question, ask);
    assert.ok(reportInstructions(owner.question).endsWith(ask));
  }
  assert.equal(videoQuestion([{ type: 'text', text: '请给我视频分镜' }], { inlineReport: true }).wantsVisual, true);
  assert.equal(videoQuestion([{ type: 'text', text: '请给我视频分镜，但只用字幕' }], { inlineReport: true }).wantsVisual, false);
  const command = ask => requestVideos([{ type: 'text', text: 'https://www.bilibili.com/video/BV1cgCMzDEoL/ ' + ask }]);
  assert.ok(command('给我时间轴')?.links.length);
  assert.ok(command('片中经销商为什么要提前囤货？')?.links.length);
  assert.ok(command('给我分镜')?.links.length);
  assert.equal(command('请不要给我时间轴'), undefined);
  assert.equal(command('我只是在记录链接，片中那一段录完了。'), undefined);
});

test('report projection retains true precision and no evidence outside the native selection', () => {
  const manifest = { entries: [
    { from: 0, to: 16000, status: 'speech', text: 'outside', timestampPrecision: 'word' },
    { from: 16000, to: 32000, status: 'speech', text: 'first', timestampPrecision: 'word' },
    { from: 32000, to: 48000, status: 'speech', text: 'second', timestampPrecision: 'sentence' },
    { from: 48000, to: 64000, status: 'speech', text: 'third', timestampPrecision: 'window' },
    { from: 64000, to: 80000, status: 'speech', text: 'crosses right boundary', timestampPrecision: 'window' },
  ] };
  assert.deepEqual(JSON.parse(reportTranscript(manifest, [{ from: 16000, to: 70000 }], true)),
    [[1, 2, 'first', 'word'], [2, 3, 'second', 'sentence'], [3, 4, 'third', 'window']]);
});

test('native assistant receives one whole body after commit, without the model reasoning stream', async () => {
  const usage = { type: 'usage', usage: { inputTokens: 42, outputTokens: 1 } };
  let file;
  const source = [delta(' 标题'), { type: 'reasoning-delta', text: 'internal', index: 1 },
    delta('·年份 2028 与指标 12:1', 2), usage, stop];
  const stream = committedReport(source, { authorize() {}, async commit(body) { file = body; } });
  const first = await stream.next();
  assert.equal(file, '标题\n·年份 2028 与指标 12:1');
  assert.deepEqual(first.value, { type: 'block-end', index: 0, block: { type: 'text', text: file } });
  assert.deepEqual((await stream.next()).value, usage);
  assert.deepEqual((await stream.next()).value, stop);
  assert.equal((await stream.next()).done, true);
});

test('incomplete output, write failure, tool proposals and revoked authority publish no report', async () => {
  const refuse = () => assert.fail('Must not commit');
  await assert.rejects(collect([delta('draft')], refuse), /incomplete/);
  await assert.rejects(collect([delta('draft'), { type: 'finish', reason: { kind: 'max-tokens' } }], refuse), /incomplete/);
  await assert.rejects(collect([delta('draft'), { type: 'tool-call-delta' }, stop], refuse), /attempted a tool call/);
  await assert.rejects(collect([delta('draft'), stop], () => { throw Error('disk write failed'); }), /disk write failed/);
  let revoked = false;
  await assert.rejects(collect([delta('draft'), stop], () => { revoked = true; },
    () => { if (revoked) throw Error('cancelled after write'); }), /cancelled/);
  const terminal = { type: 'finish', reason: { kind: 'error', failure: { code: 'STREAM_CLOSED' } } };
  assert.deepEqual(await collect([delta('draft'), terminal], refuse), [terminal]);
});
