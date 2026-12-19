import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { audioDemuxers } from '../audio/audio-replay.mjs';
import { sampleRate } from '../audio/r2/scope.mjs';
import { probeVideo } from '../upstream/probe.js';
import { defineToolCompat } from '../upstream/define-tool.js';
import { renderSelection, verifyVisualSource } from './visual.mjs';
import { sha256 } from './util.mjs';
import { taskProgress } from './media-status.mjs';
import { isRepetitionAnomalyRow } from '../audio/repetition-guard.mjs';

const str = { type: 'string' };
const number = { type: 'number' };
const integer = { type: 'integer' };
const boolean = { type: 'boolean' };
const input = { ...str, required: true, description: 'video_status 返回的任务或分析 ID，或本人已授权的视频链接。' };
const requiredPhase = Object.freeze({video_report:'result',video_locate:'l0',video_subtitles:'l0'});
const windowFields = {
  from: { ...number, description: '原轴起点（秒）。' },
  to: { ...number, description: '原轴终点（秒）。' },
};
const visualFields = {
  input, ...windowFields,
  maxFrames: { ...integer, description: '每次 1–16 格；0 采用最大值。' },
  maxSheets: { ...integer, description: '每次 1–4 张；0 采用最大值。Zoom 默认一张。' },
  strategy: { ...str, description: 'auto、compact、standard、native、full、skim、brief；接受上游旧名。' },
  detail: { ...str, enum: ['low', 'med', 'high'], description: '每格 L0 原文摘录 60、120 或 400 字符。' },
  pick: { ...str, enum: ['mid', 'sharp', 'thumb'] },
  burn: { ...str, enum: ['index', 'none'] },
  integral: boolean,
  integralSeconds: { ...number, description: '每个补帧所需积累的变化量，取 1–30，默认 6。' },
  scanGap: { ...number, description: '切点最小间隔（秒），0 表示不预先合并。' },
  cutFloor: { ...integer, description: '切点灵敏度 0–255。' },
  transcript: { ...str, enum: ['auto', 'off'], description: '从本任务已有 L0 摘录或关闭摘录。' },
};
const detailChars = Object.freeze({ low: 60, med: 120, high: 400 });
const textOutput = {
  schema: { type: 'object', properties: { text: { type: 'string' }, images: { type: 'array', items: { type: 'object' } } }, required: ['text'] },
  render: (_args, value) => [{ type: 'text', text: value.text }, ...(value.images ?? []).map(attachment => ({ type: 'image', attachment }))],
};
const localProbeInput = ['-protocol_whitelist', 'file,pipe', '-format_whitelist', audioDemuxers + ',flv'];

async function probeLocalStreams(source, ffprobe, signal) {
  await verifyVisualSource(source, signal);
  let parsed;
  try {
    const stdout = await new Promise((resolve, reject) => {
      execFile(ffprobe, ['-v', 'error', ...localProbeInput,
        '-show_entries', 'stream=codec_type,codec_name,duration:stream_disposition=attached_pic:format=duration', '-of', 'json', source.path],
      { signal, timeout: 15000, maxBuffer: 65536, windowsHide: true }, (error, value) => error ? reject(error) : resolve(value));
    });
    parsed = JSON.parse(stdout);
    if (!Array.isArray(parsed?.streams)) throw Error('missing media streams');
  } catch {
    signal?.throwIfAborted();
    throw Error('无法读取当前任务媒体的流信息。');
  }
  const video = parsed.streams.find(stream => stream.codec_type === 'video' && !stream.disposition?.attached_pic);
  const audio = parsed.streams.find(stream => stream.codec_type === 'audio');
  const hasSubtitle = parsed.streams.some(stream => stream.codec_type === 'subtitle');
  const duration = [audio?.duration, parsed.format?.duration].map(Number).find(value => Number.isFinite(value) && value > 0);
  return { video, audio, hasSubtitle, duration };
}

const help = Object.freeze({
  order: '用户可以在当前对话按链接、BV 号或完整任务 ID 查找本人授权的视频。入口自动登记或复用。以 video_status 的目标、operations 和 history 为准，不把其他视频或网页摘要当成本次原始材料。授权跨日请按状态提示确认。确认新问题后在当前对话交付独立分析。',
  links: '支持 B 站单视频、含明确 BV 号的稍后再看和列表链接、b23.tv / bili2233.cn 短分享链接及已放行的 YouTube 来源。无须为了原对话的任务另发标准链接。',
  asr: '目标默认 Cloud；明确要求本地 ASR 不自动转 Cloud。实时发布及准入状态以本工具返回的 capabilities 为准；源、权限、字幕、L0、预算等仍决定实际任务路由。不要根据旧上下文断言只支持本地。',
  media: 'audioOnly 只说明当前资产是音轨。获准的新任务可按需补取独立画轨或局部视频，未核验前不能判断画面。本地文件同样可能需要字幕或转写。',
  strategy: 'Storyboard 默认 auto，按画面可读性和图数选 compact、standard 或 full；native 保留原档，skim 和 brief 适合快速扫看。Zoom 可用 cellId，或指定原轴 from/to。',
  tiers: '分镜格尺寸按切点密度和 strategy 排布。单次最多 16 格和 4 张，Zoom 默认最多 4 格和 1 张。画质取决于已获准本机快照。',
  cuts: 'from/to 或 from/segment 选原轴窗口，最长 120 秒。scanGap 与 cutFloor 调整切点；integral 控制镜头内补帧。dryRun 返回分镜规划。',
  text: 'video_locate 在当前任务已闭合的 L0 中做文本匹配，max 默认 5，上限 20。结果的 from/to 可直接传给 Zoom。',
  subtitles: 'video_subtitles 分页读取当前任务 L0。分镜 detail=low/med/high 每格最多 60/120/400 字符。硬字幕 OCR 与转写另走任务流程。',
  cost: 'Probe、Locate、字幕、状态与预取只读当前证据。分镜和 Zoom 可能按原授权获取视频并生成图像，dryRun 不发起下载。',
  index: '当前工具提供本机快照的分镜与 Zoom，独立站点雪碧图索引未开放。',
  danmaku: '当前工具不读取弹幕。',
});

function boundedText(value, limit) {
  const text = Array.from(value);
  return text.length <= limit ? value : text.slice(0, limit - 1).join('') + '…';
}

function range(args, duration) {
  const from = args.from ?? 0;
  const to = args.to ?? duration;
  if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0 || to <= from || to > duration + 0.001) {
    throw Error('选择媒体原轴内的 from/to');
  }
  return { from, to: Math.min(to, duration) };
}

// Adapted from the fixed 0.8.5 Locate matcher. Search only speech in the
// frozen task L0. Preserve exact seconds for a subsequent Zoom call.
const normalize = value => value.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]+/gu, '');
function matchingText(value, query) {
  if (!value || !query) return 0;
  if (value.includes(query)) return 1;
  let best = 0;
  const lengths = new Uint16Array(query.length + 1);
  for (let i = 0; i < value.length; i++) {
    for (let j = query.length; j > 0; j--) {
      lengths[j] = value[i] === query[j - 1] ? lengths[j - 1] + 1 : 0;
      if (lengths[j] > best) best = lengths[j];
    }
  }
  return best / query.length;
}

function locate(manifest, args) {
  if (typeof args.query !== 'string' || !args.query.trim() || args.query.length > 300) throw Error('query 需要 1–300 字符');
  if (args.max !== undefined && !Number.isSafeInteger(args.max)) throw Error('max 需要整数');
  const max = Math.max(1, Math.min(20, args.max || 5));
  const { from, to } = range(args, manifest.media.samples / sampleRate);
  const query = args.query.trim();
  const needle = normalize(query);
  if (!needle) throw Error('query 需要实际文字或数字');
  const segments = manifest.entries.filter(row => row.status === 'speech' && row.from < to * sampleRate && row.to > from * sampleRate);
  const matches = segments.map(row => ({ row, score: matchingText(normalize(row.text), needle) }))
    .filter(match => match.score >= 0.34)
    .sort((a, b) => b.score - a.score || a.row.text.length - b.row.text.length || a.row.from - b.row.from)
    .slice(0, max);
  const quoted = JSON.stringify(query);
  if (!matches.length) return `no line matched ${quoted} among ${segments.length} transcript segments.\nL0 revision: ${manifest.revision}`;
  const time = seconds => {
    const centiseconds = Math.round(seconds * 100);
    const minutes = String(Math.floor(centiseconds / 6000)).padStart(2, '0');
    return minutes + ':' + ((centiseconds % 6000) / 100).toFixed(2).padStart(5, '0');
  };
  return [
    `matches for ${quoted} (${matches.length} of ${segments.length} segments):`,
    ...matches.map(({ row, score }) => {
      const from = row.from / sampleRate, to = row.to / sampleRate;
      const windowOnly = row.timestampPrecision === 'window' || row.alignment === 'uniform_estimate';
      const anomalyNote = isRepetitionAnomalyRow(row) ? '（疑似ASR重复幻觉窗口，请勿视为正常口播）' : '';
      return `  ${time(from)}-${time(to)}  (${score.toFixed(2)})  ${JSON.stringify(boundedText(row.text,500))}  from=${from} to=${to}`+
        (windowOnly?'（整片音频窗口或估算时间，具体句子的时间未核实）':'') + anomalyNote;
    }),
    '可将该行的 from/to 传给 video_zoom。',
    'L0 revision: ' + manifest.revision,
  ].join('\n');
}

async function readArtifact(phase) {
  if (phase?.status !== 'ready' || !isAbsolute(phase.artifact?.path ?? '') ||
      !/^[a-f0-9]{64}$/u.test(phase.artifact.sha256 ?? '')) throw Error('当前任务尚未生成该证据');
  const bytes = await readFile(phase.artifact.path);
  if (phase.artifact.sha256 !== sha256(bytes)) throw Error('任务证据已变化');
  return bytes.toString('utf8');
}

async function readL0(task, session) {
  const m = JSON.parse(await readArtifact(task.phases.l0));
  const { revision, ...record } = m;
  if (m.schema !== 'dsh-l0/1' || m.sampleRate !== sampleRate || !Array.isArray(m.entries) ||
      sha256(JSON.stringify(record)) !== revision || m.owner?.taskId !== task.id ||
      m.owner?.sessionId !== session || m.owner?.linkIndex !== task.linkIndex ||
      m.owner?.assetId !== (task.logicalAssetId ?? task.assetId)) throw Error('任务 L0 的归属或修订无效');
  return m;
}

function indexPath(task) {
  const path = task.phases.media?.artifact?.path;
  if (task.phases.media?.status !== 'ready' || !isAbsolute(path ?? '')) throw Error('当前任务无媒体凭据');
  return join(dirname(path), 'last-storyboard.json');
}

async function publishIndex(task, sessionId, source, data) {
  const path = indexPath(task);
  const temp = path + '.' + randomUUID() + '.tmp';
  const record = { schema: 'dsh-video-storyboard-cells/1', taskId: task.id, sessionId, sourceSha256: source.sha256 ?? task.phases.media.artifact.sha256,
    cells: data.cells.map(({ cellId, from, to, t }) => ({ cellId, from, to, t })) };
  try {
    await writeFile(temp, JSON.stringify(record) + '\n', { flag: 'wx', flush: true });
    await rename(temp, path);
    return sha256(JSON.stringify(record));
  } finally { await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
}

async function zoomWindow(args, task, session, source) {
  if (args.cellId === undefined) {
    if (!Number.isFinite(args.from) || !Number.isFinite(args.to)) throw Error('传同任务分镜的 cellId，或同时传 from/to');
    return { from: args.from, to: args.to };
  }
  if (!Number.isSafeInteger(args.cellId) || args.cellId < 1) throw Error('cellId 需要正整数');
  const record = await readFile(indexPath(task), 'utf8').then(JSON.parse).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  const match = record?.schema === 'dsh-video-storyboard-cells/1' && record.taskId === task.id &&
    record.sessionId === session && record.sourceSha256 === (source.sha256 ?? task.phases.media.artifact.sha256) &&
    ((!source.visualBinding && args.sheetRevision === undefined) || args.sheetRevision === sha256(JSON.stringify(record))) &&
    record.cells?.find(row => row.cellId === args.cellId);
  if (!match || !Number.isFinite(match.from) || !Number.isFinite(match.to) || match.to <= match.from) {
    throw Error('该格不在这项任务的最近一次分镜中。请先生成分镜，或直接传 from/to。');
  }
  return { from: match.from, to: match.to };
}

function visualWindow(args, manifest) {
  const ranges = manifest?.source.analysisRanges;
  if (!Array.isArray(ranges) || !ranges.length ||
      (ranges.length === 1 && ranges[0].from === 0 && ranges[0].to === manifest.media.samples)) return args;
  const approved = ranges.map(({from,to}) => ({ from: from / sampleRate, to: to / sampleRate }));
  const from = args.from ?? approved[0].from;
  const selected = approved.find(part => part.from <= from && from < part.to);
  const to = args.to ?? Math.min(selected?.to ?? from, from + (args.segment ?? 30));
  if (!selected || !Number.isFinite(from) || !Number.isFinite(to) || to <= from || to > selected.to) {
    throw Error('视觉窗口超出本任务已授权的原轴区间');
  }
  return { ...args, from, to };
}

export function installVideoTools(ctx, { owned, allow, readSource, visualFor, bins, listStatus, listCapabilities, boundary, signal, onUse, turnOf }) {
  const offs = [];
  const attempts = new WeakMap();
  function turnState(exec) {
    if(!turnOf||!exec.agent)return;
    const turn=turnOf(exec.agent), current=attempts.get(exec.agent);
    if(current?.turn===turn)return current;
    const fresh={turn,failures:new Map()};
    attempts.set(exec.agent,fresh);
    return fresh;
  }
  const feedback = (code,message,nextAction) => ({text:JSON.stringify({code,message,nextAction})});
  function register(name, description, parameters, execute) {
    offs.push(ctx.tools.register(defineToolCompat({ name, description, parameters, output: textOutput, execute, timeoutMs: 180000 })));
  }
  function taskTool(name, description, fields, execute) {
    register(name, description, fields, async (args, exec) => {
      const state=turnState(exec), inputKey=String(args.input??'').trim();
      const failureKey=JSON.stringify([name,inputKey]);
      const previous=state?.failures.get(failureKey);
      if(previous){
        exec.concludeTurn?.();
        return feedback(previous.code,previous.message,'stop');
      }
      const phase = requiredPhase[name];
      let task;
      try {task=await owned(exec.agent,args.input,phase);}
      catch(error){
        const actions={'task-ambiguous':'check-status-once','task-not-found':'check-status-once',
          'awaiting-native-admission':'wait','owner-not-authorized':'stop'};
        if(!(Object.hasOwn(actions,error.code)))throw error;
        state?.failures.set(failureKey,{code:error.code,message:error.message});
        return feedback(error.code,error.message,actions[error.code]);
      }
      const authorize = () => allow(exec.agent, task);
      await authorize();
      const taskSignal = signal && exec.signal ? AbortSignal.any([signal, exec.signal]) : signal ?? exec.signal;
      taskSignal?.throwIfAborted();
      if (name !== 'video_prefetch' && (task.phases.media.status !== 'ready' ||
          (phase && task.phases[phase].status !== 'ready'))) {
        const progress = taskProgress(task);
        const waiting = phase && task.phases.media.status === 'ready' && task.phases[phase].status !== 'ready';
        if (waiting) {
          const failed = task.phases[phase].status === 'failed';
          progress.requiredPhase = phase;
          progress.phaseStatus = task.phases[phase].status;
          progress.nextAction = failed ? 'stop-this-task-tool' : 'wait-for-task';
          progress.message = failed ? '已取得媒体，但所需处理阶段已失败。' : '已取得媒体，所需处理阶段尚未完成。';
        }
        const code=task.phases.media.status==='failed'||task.phases[phase]?.status==='failed'?'task-phase-unavailable':'task-phase-not-ready';
        state?.failures.set(failureKey,{code,message:progress.message??'此任务当前没有可用证据。'});
        return {text:JSON.stringify({taskId:task.id,...progress})};
      }
      let result;
      try {result=await execute({args,exec,task,authorize,signal:taskSignal});}
      catch(error){
        if(error.code!=='visual-unavailable'||!state)throw error;
        state.failures.set(failureKey,{code:error.code,message:error.message});
        return feedback(error.code,error.message,'stop');
      }
      await authorize();
      taskSignal?.throwIfAborted();
      if (['video_report', 'video_locate', 'video_subtitles', 'video_storyboard', 'video_zoom'].includes(name)) onUse(exec.agent);
      return result;
    });
  }
  register('video_help', '查看公开视频工作流和功能限制。', { topic: str }, async ({ topic }, exec) => {
    const key = topic?.trim().toLowerCase();
    if (key && !Object.hasOwn(help, key)) return { text: '可用主题：' + Object.keys(help).join('、') };
    if (key === 'asr') return { text: help.asr + (listCapabilities ? '\n' + JSON.stringify(await listCapabilities(exec?.agent)) : '') };
    if (key) return { text: help[key] };
    return { text: [help.order,help.links,help.media,help.cuts,help.text,help.asr,...(listCapabilities?[JSON.stringify(await listCapabilities(exec?.agent))]:[])].join('\n') };
  });
  register('video_status', '查看视频任务状态或查找本人授权的公开历史视频。读取不会再次下载。', {
    input: { ...str, description: '可选，用户指定的视频链接、BV 号或完整任务 ID。' },
    taskId: { ...str, description: '可选：用户已明确指定的 64 位任务 ID；不传则查看本会话全部任务状态。' },
  }, async (args, exec) => {
    const state=turnState(exec);
    if(state?.failures.size){
      if(state.checkedStatus){
        exec.concludeTurn?.();
        return feedback('status-already-checked','本回合已经核对过任务状态。请根据原结果选择明确任务或向用户确认。','stop');
      }
      state.checkedStatus=true;
    }
    const requestedTaskId=typeof args?.taskId==='string'&&args.taskId.trim()?args.taskId.trim():undefined;
    return {text:JSON.stringify(await listStatus(exec.agent,requestedTaskId?{taskId:requestedTaskId}:args?.input?{input:args.input}:undefined))};
  });

  taskTool('video_prefetch', '回读当前任务的准备阶段和交付状态。', { input }, async ({ task }) => ({
    text: JSON.stringify({ taskId: task.id, ...taskProgress(task), phases: Object.fromEntries(Object.entries(task.phases).map(([key, phase]) => [key, phase.status])),
      delivery: task.delivery.state }),
  }));
  taskTool('video_probe', '只读已登记任务的媒体与原轴属性。缺少任务 ID 时先查询一次 video_status。', { input }, async ({ task, exec, signal }) => {
    const source = await readSource(task);
    if (source.kind === 'encoded-track') {
      const manifest = task.phases.l0?.status === 'ready' ? await readL0(task, exec.agent.id) : undefined;
      return { text: JSON.stringify({ audioOnly:true,assetKind:'audio-track',sourceVisualTrack:'unknown',
        visualAvailability:source.visualBinding?'paired-visual-candidate':'no-verified-visual-asset',origin:0,bytes:source.bytes,
        duration: manifest ? manifest.media.samples / sampleRate : source.durationSeconds, durationEstimated: !manifest }) };
    }
    const streams = await probeLocalStreams(source, bins.ffprobe, signal);
    if (!streams.video) {
      if (!streams.audio) throw Error('当前任务媒体没有可用的音频或视频流。');
      return { text: JSON.stringify({ audioOnly:true,assetKind:'local-media',visualAvailability:'verified-input-has-no-video-track',
        origin:0,bytes:source.bytes,duration:streams.duration??null,
        audioCodec: streams.audio.codec_name ?? null, hasAudio: true, hasSubtitle: streams.hasSubtitle }) };
    }
    const info = await probeVideo(source.path, { ffprobePath: bins.ffprobe, timeoutMs: 15000 });
    const { duration, width, height, fps, rotation, videoCodec, audioCodec, hasAudio, hasSubtitle } = info;
    return { text: JSON.stringify({ origin: 0, duration, width, height, fps, rotation, videoCodec, audioCodec, hasAudio, hasSubtitle }) };
  });
  taskTool('video_report', '读取本任务已生成的报告。已交付版本唯一时可直接用原链接。若仍有多个版本，仅查一次 video_status，然后选明确任务或询问用户。', { input }, async ({ task }) =>
    ({ text: (await readArtifact(task.phases.result)).slice(0, 48000) }));
  taskTool('video_locate', '在本任务的已闭合 L0 中查找关键词并返回原轴秒数。', { input, ...windowFields,
    query: { ...str, required: true }, max: { ...integer, description: '默认 5，限制在 1–20。' } },
  async ({ args, exec, task }) => ({ text: locate(await readL0(task, exec.agent.id), args) }));
  taskTool('video_subtitles', '分页读取本任务的字幕或转写。', { input, ...windowFields, query: str, offset: integer },
    async ({ args, exec, task }) => {
      const m = await readL0(task, exec.agent.id);
      const offset = args.offset ?? 0;
      if (!Number.isSafeInteger(offset) || offset < 0) throw Error('offset 需要非负整数');
      const { from, to } = range(args, m.media.samples / sampleRate);
      const query = typeof args.query === 'string' ? args.query.slice(0, 300).toLowerCase() : '';
      const rows = m.entries.filter(row => (!query || row.text.toLowerCase().includes(query)) &&
        row.to > from * sampleRate && row.from < to * sampleRate);
      const entries = rows.slice(offset,offset+60).map(({id,from,to,status,text,timestampPrecision,alignment,qualityFlags})=>{
        const precision = timestampPrecision ?? (alignment === 'uniform_estimate' ? 'window' : undefined);
        const flags = qualityFlags?.length ? qualityFlags : (isRepetitionAnomalyRow({ status, text, from, to, alignment }) ? ['asr_repetition_anomaly'] : undefined);
        return {id,from:from/sampleRate,to:to/sampleRate,status,text,...(precision&&{timestampPrecision:precision}),...(flags&&{qualityFlags:flags})};
      });
      return { text: JSON.stringify({ revision: m.revision, total: rows.length, entries,
        nextOffset: offset + entries.length < rows.length ? offset + entries.length : null }) };
    });

  for (const zoom of [false, true]) {
    const name = zoom ? 'video_zoom' : 'video_storyboard';
    const fields = zoom ? { ...visualFields, sheetRevision: { ...str, description:'公网任务按格回看时，传入该次分镜返回的 sheetRevision。' }, cellId: { ...integer, description: '本任务最近一次分镜中显示的格号。' } } :
      { ...visualFields, segment: { ...integer, description: '只传 from 时的窗口长度（秒）。' }, dryRun: boolean };
    taskTool(name, zoom ? '重看同任务分镜格或已授权原轴窗口。' : '按原轴生成有格号的分镜，或预览规划。', fields,
      async ({ args, exec, task, authorize, signal }) => {
        const source = await readSource(task);
        const publicAudio = source.kind === 'encoded-track' || source.kind === 'public-stream';
        if (publicAudio && (!visualFor || !source.visualBinding)) {
          throw Object.assign(Error('当前只有音轨，未取得获准的视觉资产。原视频是否有画面尚未核实。'),{code:'visual-unavailable'});
        }
        if (!publicAudio && !(await probeLocalStreams(source,bins.ffprobe,signal)).video) {
          throw Object.assign(Error('已核验的本机媒体没有视频轨。'),{code:'visual-unavailable'});
        }
        const sessionId = exec.agent.id;
        const detail = args.detail ?? 'med';
        if (!Object.hasOwn(detailChars, detail) || !['auto', 'off'].includes(args.transcript ?? 'auto')) {
          throw Error('detail 或 transcript 选项无效');
        }
        const window = zoom ? await zoomWindow(args, task, sessionId, source) : {};
        const manifest = task.phases.l0?.status === 'ready' ? await readL0(task, sessionId) : undefined;
        await authorize();
        let selected = visualWindow({ ...args, ...window }, manifest);
        if (publicAudio) {
          if (!manifest) throw Object.assign(Error('等待原轴范围核实。'),{code:'visual-unavailable'});
          const from = selected.from ?? 0;
          const to = selected.to ?? Math.min(manifest.media.samples/sampleRate,from+(selected.segment ?? 30));
          selected = { ...selected, from, to };
        }
        let asset = source;
        if (visualFor) {
          try { asset = await visualFor(task,source,selected,authorize,signal,args.dryRun===true); }
          catch {
            signal?.throwIfAborted();
            await authorize();
            throw Object.assign(Error('未取得此窗口的获准视觉资产。'),{code:'visual-unavailable'});
          }
        }
        const data = await renderSelection(asset, { ...selected, zoom }, bins, signal);
        if (asset.localFramesOnly) {
          await authorize();
          return { images: [], text: JSON.stringify({taskId:task.id,window:data.window,
            localFramesOnly:true,message:'仅在本机处理，未向模型发送画面。'}) };
        }
        let cells = data.cells;
        let revision;
        if (!args.dryRun && args.transcript !== 'off' && manifest) {
          revision = manifest.revision;
          const ranges = manifest.source.analysisRanges;
          const rows = manifest.entries.filter(row => row.status === 'speech' &&
            (!ranges || ranges.some(range => row.from >= range.from && row.to <= range.to)));
          cells = cells.map(cell => {
            const text = rows.filter(row => row.from < cell.to * sampleRate && row.to > cell.from * sampleRate)
              .map(row => row.text).join(' ');
            return text ? { ...cell, text: boundedText(text, detailChars[detail]) } : cell;
          });
        }
        const images = [];
        for (const bytes of data.sheets) {
          signal?.throwIfAborted();
          await authorize();
          const ref = await ctx.attachments.saveImage({ data: bytes, mediaType: 'image/png',
            name: `video-${task.id.slice(0, 12)}-${images.length + 1}.png` });
          boundary.recordImage(sessionId, task.id, ref);
          images.push(ref);
        }
        let sheetRevision;
        if (!zoom && !args.dryRun) {
          await authorize();
          sheetRevision = await publishIndex(task, sessionId, source, data);
        }
        return { images, text: JSON.stringify({ taskId: task.id, window: data.window, algorithm: data.algorithm,
          strategy: data.strategy, cuts: data.cuts, sheetCount: data.sheetCount, detail, revision, sheetRevision, cells,
          ...(zoom && args.cellId !== undefined && { zoomOf: args.cellId }), ...(args.dryRun && { dryRun: true }) }) };
      });
  }
  return () => { for (const off of offs.reverse()) off?.(); };
}
