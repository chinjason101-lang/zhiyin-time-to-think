import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, stat, unlink, writeFile, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { ffmpegPath, ffprobePath } from '../plugin/audio/gateway/config.mjs';
import { installVideoTools } from '../plugin/host/tools.mjs';
import { sha256 } from '../plugin/host/util.mjs';

const oldVideo = process.env.ZHIYIN_TEST_SAMPLE_VIDEO || '';
const run = promisify(execFile);
const oldL0 = process.env.ZHIYIN_TEST_SAMPLE_L0 || '';
const sourceHash = process.env.ZHIYIN_TEST_SAMPLE_SHA256 || 'a4813a83c5c2a34dc0212ae391fd611a435598b488d0f2a999a56649009c37a8';
const hasFfmpeg = [ffmpegPath, ffprobePath].every(p => Boolean(p) && existsSync(p));
const hasExplicitSample = [oldVideo, oldL0].every(p => Boolean(p) && existsSync(p));
const sessionId = 'session-' + randomUUID();
const agent = { id: sessionId };
const outsider = { id: 'session-' + randomUUID() };

async function generateSyntheticSample(folder) {
  const videoPath = join(folder, 'synthetic-cuts.mp4');
  const l0Path = join(folder, 'synthetic-l0.json');
  await run(ffmpegPath, [
    '-v', 'error', '-nostdin', '-y',
    '-f', 'lavfi', '-i', 'color=c=red:s=320x240:r=15:d=28.5',
    '-f', 'lavfi', '-i', 'color=c=green:s=320x240:r=15:d=3.4',
    '-f', 'lavfi', '-i', 'color=c=blue:s=320x240:r=15:d=6.1',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000:duration=38',
    '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]',
    '-map', '[v]', '-map', '3:a',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '15', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-movflags', '+faststart', videoPath,
  ], { windowsHide: true, timeout: 30000 });
  const digest = sha256(await readFile(videoPath));
  const speech = 'Good morning. How are you?';
  const record = {
    schema: 'dsh-l0/1',
    sampleRate: 16000,
    owner: { taskId: 'placeholder', assetId: 'placeholder', kind: 'ordinary', workspaceId: 'placeholder', sessionId: 'placeholder', messageId: 'placeholder', requestId: 'placeholder', linkIndex: 0 },
    media: { platform: 'local', id: 'synthetic', version: '1', samples: 38 * 16000, sha256: digest },
    source: { kind: 'asr', version: 'synthetic', sha256: sha256(speech), analysisRanges: [{ from: 384000, to: 576000 }] },
    entries: [
      { id: 1, from: Math.round(27.103 * 16000), to: Math.round(29.678 * 16000), status: 'speech', text: speech, textSha256: sha256(speech), ref: 'synthetic-1' },
    ],
  };
  const l0 = { ...record, revision: sha256(JSON.stringify(record)) };
  await writeFile(l0Path, JSON.stringify(l0));
  return { videoPath, l0Path, digest };
}

function mount({ task, source }, visualFor) {
  const definitions = new Map();
  const stored = [];
  const registered = [];
  let sourceCalls = 0;
  const ctx = {
    tools: {
      register(def) {
        assert.ok(!definitions.has(def.name));
        definitions.set(def.name, def);
        return () => definitions.delete(def.name);
      },
    },
    attachments: {
      async saveImage({ data, mediaType, name }) {
        assert.equal(mediaType, 'image/png');
        assert.equal(data.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
        const attachment = { attachmentId: 'sha256:' + sha256(data) };
        stored.push({ width: data.readUInt32BE(16), height: data.readUInt32BE(20), name, attachment });
        return attachment;
      },
    },
  };
  const allow = async (caller, candidate) => {
    if (caller?.id !== sessionId || candidate?.id !== task.id) throw Error('Video evidence unavailable in this session');
  };
  const close = installVideoTools(ctx, {
    async owned(caller, input) { await allow(caller, { id: input }); return task; },
    allow, visualFor, async readSource() { sourceCalls++; return source; },
    bins: { ffmpeg: ffmpegPath, ffprobe: ffprobePath },
    settings: { status: async () => ({ bailian: 'unconfigured' }) },
    status: () => 'Local', listStatus: async () => [{ task: task.id }], onUse() {},
    boundary: { recordImage(session, id, ref) {
      assert.equal(session, sessionId);
      assert.equal(id, task.id);
      registered.push(ref.attachmentId);
    } },
  });
  return {
    definitions, close, stored, registered, get sourceCalls() { return sourceCalls; },
    call(name, args = {}, caller = agent) { return definitions.get(name).execute(args, { agent: caller }); },
  };
}

async function evidence() {
  const folder = await mkdtemp(join(tmpdir(), 'visual-tools-test-'));
  const synthetic = hasExplicitSample ? null : await generateSyntheticSample(folder);
  const videoPath = synthetic ? synthetic.videoPath : oldVideo;
  const l0SourcePath = synthetic ? synthetic.l0Path : oldL0;
  const videoDigest = synthetic ? synthetic.digest : sourceHash;
  const mediaPath = join(folder, 'source.json'), manifestPath = join(folder, 'closed-l0.json'), reportPath = join(folder, 'report.txt');
  const source = { path: videoPath, sha256: videoDigest, bytes: (await stat(videoPath)).size };
  const taskId = sha256('true-ted-visual-tool-test'), assetId = sha256('ted');
  const owner = { taskId, assetId, kind: 'ordinary', workspaceId: randomUUID(), sessionId,
    messageId: randomUUID(), requestId: randomUUID(), linkIndex: 0 };
  const oldBytes = await readFile(l0SourcePath);
  const { revision: _prior, ...record } = JSON.parse(oldBytes);
  record.owner = owner;
  record.source = { ...record.source, analysisRanges: [{ from: 384000, to: 576000 }] };
  const manifest = { ...record, revision: sha256(JSON.stringify(record)) };
  async function save(path, value) {
    const bytes = typeof value === 'string' ? value : JSON.stringify(value);
    await writeFile(path, bytes, { flag: 'wx' });
    return { status: 'ready', artifact: { path, sha256: sha256(bytes) } };
  }
  const task = { id: taskId, logicalAssetId: assetId, linkIndex: 0,
    phases: { media: await save(mediaPath, source), l0: await save(manifestPath, manifest),
      result: await save(reportPath, '只读取既有报告。') },
    delivery: { state: 'delivered' } };
  const cellsPath = join(folder, 'last-storyboard.json');
  return { folder, cellsPath, source, task, manifest, videoPath, l0SourcePath, oldDigest: sha256(oldBytes), async cleanup() {
    for (const file of [cellsPath, manifestPath, mediaPath, reportPath, ...(synthetic ? [synthetic.videoPath, synthetic.l0Path] : [])]) {
      await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
    await rmdir(folder);
  } };
}

const mediaPresent = hasFfmpeg;

test('an owner may render a local frame without projecting or storing an external image', { skip: !mediaPresent }, async () => {
  const e = await evidence();
  const host = mount(e, async (_task, source) => ({...source, localFramesOnly:true}));
  try {
    const result = await host.call('video_zoom',{ input:e.task.id, from:28, to:30, maxFrames:1 });
    assert.equal(JSON.parse(result.text).localFramesOnly,true);
    assert.deepEqual(result.images,[]);
    assert.equal(host.stored.length,0);
    assert.equal(host.registered.length,0);
    await assert.rejects(host.call('video_zoom',{input:e.task.id,from:23,to:30}),/授权/);
  } finally { host.close(); await e.cleanup(); }
});

test('the real TED storyboard and Zoom preserve its original time and use the latest task-private numbered cells', {
  skip: !mediaPresent && 'requires pinned FFmpeg and the authorized project-local TED sample',
}, async () => {
  const e = await evidence();
  let host = mount(e);
  const args = { input: e.task.id, from: 24, to: 36, strategy: 'auto', detail: 'high', maxFrames: 6 };
  try {
    const definition = host.definitions.get('video_zoom');
    assert.ok(definition.parameters.properties.cellId && definition.parameters.properties.strategy && definition.parameters.properties.detail);
    const probe = JSON.parse((await host.call('video_probe', { input: e.task.id })).text);
    assert.ok(probe.width > 0 && probe.height > 0 && probe.duration > 36 && probe.hasAudio);
    await assert.rejects(host.call('video_zoom', { input: e.task.id, cellId: 1 }), /最近一次分镜/);
    await assert.rejects(host.call('video_storyboard', { ...args, from: 23 }), /已授权的原轴/);
    const board = await host.call('video_storyboard', args);
    const index = JSON.parse(board.text);
    assert.deepEqual(index.window, { from: 24, to: 36 });
    assert.ok(index.cuts.some(t => Math.abs(t - 28.467) < 0.15));
    assert.ok(index.cuts.some(t => Math.abs(t - 31.900) < 0.15));
    assert.ok(index.cells.some(cell => /Good morning/.test(cell.text ?? '')));
    assert.equal(index.revision, e.manifest.revision);
    assert.equal(index.cells[0].from, 24);
    assert.equal(index.cells.at(-1).to, 36);
    assert.ok(index.cells.every(cell => cell.from <= cell.t && cell.t <= cell.to));
    assert.equal(board.images.length, index.sheetCount);
    assert.ok(host.stored.every(x => x.width > 100 && x.height > 100));
    assert.deepEqual(host.registered, board.images.map(row => row.attachmentId));

    const recent = await readFile(e.cellsPath, 'utf8');
    const diagnostic = JSON.parse((await host.call('video_storyboard', {
      input: e.task.id, from: 26, segment: 5, strategy: 'balanced', dryRun: true,
    })).text);
    assert.equal(diagnostic.strategy, 'standard');
    assert.equal(diagnostic.dryRun, true);
    assert.deepEqual(diagnostic.window, { from: 26, to: 31 });
    assert.equal(await readFile(e.cellsPath, 'utf8'), recent);
    assert.ok(!recent.includes(e.videoPath));

    const picked = index.cells.find(cell => cell.cut && cell.from > 28 && cell.from < 29);
    assert.ok(picked);
    host.close();
    host = mount(e);
    const zoom = await host.call('video_zoom', { input: e.task.id, cellId: picked.cellId, maxFrames: 1, detail: 'low' });
    const result = JSON.parse(zoom.text);
    assert.deepEqual(result.window, { from: picked.from, to: picked.to });
    assert.equal(result.zoomOf, picked.cellId);
    assert.equal(result.strategy, 'full');
    assert.equal(zoom.images.length, 1);
    assert.ok(host.stored[0].width > picked.width);
    assert.equal(await readFile(e.cellsPath, 'utf8'), recent);
    await assert.rejects(host.call('video_zoom', { input: e.task.id, cellId: picked.cellId }, outsider), /unavailable/i);
    await assert.rejects(host.call('video_zoom', { input: e.videoPath, cellId: picked.cellId }), /unavailable/i);
    assert.equal(host.stored.length, 1);
    assert.equal(sha256(await readFile(e.l0SourcePath)), e.oldDigest);
    console.log(JSON.stringify({ realTed: { window: index.window, cutTimes: index.cuts, initialPngs: board.images.length,
      zoom: result.window, zoomPng: { width: host.stored[0].width, height: host.stored[0].height } } }));
  } finally {
    host.close();
    await e.cleanup();
  }
});

test('owner-selected audio-only files report actual stream duration and have no storyboard or Zoom', {
  skip: ![ffmpegPath, ffprobePath].every(p => Boolean(p) && existsSync(p)) && 'requires ffmpeg and ffprobe',
}, async () => {
  const folder = await mkdtemp(join(tmpdir(), 'visual-audio-test-'));
  const wav = join(folder, 'authorized.wav'), mp4 = join(folder, 'audio-only.mp4');
  try {
    await run(ffmpegPath, ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000',
      '-t', '0.5', '-c:a', 'pcm_s16le', wav], { windowsHide: true, timeout: 12000 });
    await run(ffmpegPath, ['-v', 'error', '-nostdin', '-i', wav, '-c:a', 'aac', mp4],
      { windowsHide: true, timeout: 12000 });
    for (const [path, codec] of [[wav, 'pcm_s16le'], [mp4, 'aac']]) {
      const raw = await readFile(path);
      const source = { path, sha256: sha256(raw), bytes: raw.length,
        grantId: randomUUID(), extension: path.slice(-4) };
      const task = { id: sha256(path), phases: { media: { status: 'ready' } } };
      const host = mount({ task, source });
      const args = { input: task.id };
      try {
        await assert.rejects(host.call('video_probe', args, outsider), /unavailable/i);
        assert.equal(host.sourceCalls, 0);
        const body = JSON.parse((await host.call('video_probe', args)).text);
        assert.equal(body.audioOnly, true);
        assert.equal(body.origin, 0);
        assert.equal(body.audioCodec, codec);
        assert.equal(body.bytes, raw.length);
        assert.ok(Math.abs(body.duration - 0.5) < 0.02);
        await assert.rejects(host.call('video_storyboard', args), /没有视频轨/u);
        await assert.rejects(host.call('video_zoom', { ...args, cellId: 1 }), /没有视频轨/u);
        assert.equal(host.stored.length, 0);
        assert.equal(host.registered.length, 0);
      } finally { host.close(); }
    }
  } finally {
    for (const path of [wav, mp4]) await unlink(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(folder);
  }
});

test('Locate, Subtitles, Prefetch and Report consume task evidence without opening a media file', {
  skip: !mediaPresent && 'requires the authorized project-local TED caption evidence',
}, async () => {
  const e = await evidence();
  const host = mount(e);
  try {
    const inTask = { input: e.task.id };
    const found = await host.call('video_locate', { ...inTask, query: 'Good morning how are you', max: 1, from: 24, to: 36 });
    assert.match(found.text, /matches for .*\(1 of \d+ segments\)/u);
    assert.match(found.text, /00:27\.10.*00:29\.68/u);
    assert.ok(found.text.includes('from=27.103 to=29.678'));
    assert.ok(found.text.includes(e.manifest.revision));
    assert.equal(found.images, undefined);
    const noMatch = await host.call('video_locate', { ...inTask, query: 'Good morning how are you', from: 31, to: 35 });
    assert.match(noMatch.text, /no line matched/u);
    const page = JSON.parse((await host.call('video_subtitles', { ...inTask, from: 24, to: 36 })).text);
    assert.ok(page.entries.some(row => row.text === 'Good morning. How are you?'));
    assert.equal(page.revision, e.manifest.revision);
    assert.equal(JSON.parse((await host.call('video_prefetch', inTask)).text).phases.l0, 'ready');
    assert.equal((await host.call('video_report', inTask)).text, '只读取既有报告。');
    const limits = await host.call('video_help', { topic: 'text' });
    assert.match(limits.text, /上限 20/u);
    assert.equal(host.sourceCalls, 0);
    assert.deepEqual(host.stored, []);
    await assert.rejects(host.call('video_locate', { ...inTask, query: 'Good morning' }, outsider), /unavailable/i);
    const artifact = e.task.phases.l0.artifact;
    e.task.phases.l0.artifact = { ...artifact, sha256: sha256('unmatched') };
    await assert.rejects(host.call('video_subtitles', inTask), /证据已变化/u);
    assert.equal(sha256(await readFile(e.l0SourcePath)), e.oldDigest);
  } finally {
    host.close();
    await e.cleanup();
  }
});

