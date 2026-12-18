import { createHash, randomUUID } from 'node:crypto';
import { link, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const sha256 = data => createHash('sha256').update(data).digest('hex');
import { importCloudSlice } from './cloud/cloud-l0.mjs';
import { videoPieceOwner } from './task-owner.mjs';
import { noWordsState } from './cloud/rejection.mjs';
import { detectRepetitionAnomaly } from './repetition-guard.mjs';
const statuses = new Set(['speech', 'silence', 'empty', 'vad_skipped', 'failed', 'missing', 'uncued', noWordsState]);
const hashPattern = /^[a-f0-9]{64}$/;
const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const kinds = new Set(['asr', 'author-subtitle', 'automatic-subtitle']);
const fail = message => { throw new Error(message); };
const identity = videoPieceOwner;
function sameOwner(a, b) {
  try { return JSON.stringify(identity(a)) === JSON.stringify(identity(b)); }
  catch { return false; }
}
const readJson = async file => JSON.parse(await readFile(file, 'utf8'));
const interval = (a, b, end) => Number.isSafeInteger(a) && Number.isSafeInteger(b) && a >= 0 && b > a && b <= end;

export function buildManifest({ owner, media, source, spans, chapters = [] }) {
  identity(owner);
  if (!hashPattern.test(media?.sha256) || !media.platform || !media.id || !media.version ||
      !Number.isSafeInteger(media.samples) || media.samples <= 0 ||
      !kinds.has(source?.kind) || !source.version || !hashPattern.test(source.sha256)) fail('Invalid L0 identity or source');
  const ordered = spans.map((row, index) => {
    if (!interval(row.from, row.to, media.samples) || !statuses.has(row.status) ||
        typeof row.text !== 'string' || !row.text.isWellFormed() ||
        (row.status === 'speech') !== Boolean(row.text) || !row.ref) fail('Invalid L0 span');
    return { id: index + 1, ...row, textSha256: sha256(row.text) };
  }).sort((a,b) => a.from - b.from || a.to - b.to || a.id - b.id);
  const index = [];
  let at = 0;
  let hasMissing = false;
  for (const row of ordered) {
    if (source.kind === 'asr' && row.from < at) fail('Overlapping ASR coverage');
    if (row.from > at) {
      const status = source.kind === 'asr' ? 'missing' : 'uncued';
      hasMissing ||= status === 'missing';
      index.push({ from: at, to: row.from, status, text: '', ref: source.kind, textSha256: sha256('') });
    }
    index.push(row);
    at = Math.max(at, row.to);
    hasMissing ||= row.status === 'failed' || row.status === 'missing';
  }
  if (at < media.samples) {
    const status = source.kind === 'asr' ? 'missing' : 'uncued';
    hasMissing ||= status === 'missing';
    index.push({ from: at, to: media.samples, status, text: '', ref: source.kind, textSha256: sha256('') });
  }
  const entries = index.map((row, i) => ({ ...row, id: i + 1 }));
  for (const chapter of chapters) {
    if (!['author','ai'].includes(chapter.kind) || !interval(chapter.from, chapter.to, media.samples) ||
        typeof chapter.title !== 'string') fail('Invalid chapter');
  }
  const record = { schema: 'dsh-l0/1', sampleRate: 16000, owner: identity(owner), media, source, entries, chapters,
    coverage: hasMissing ? 'incomplete' : source.kind === 'asr' ? 'complete' : 'track-complete-speech-unverified' };
  return { ...record, revision: sha256(JSON.stringify(record)) };
}

export async function saveManifest(path, manifest) {
  const temporary = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', flush: true });
    await link(temporary,path);
  } finally {
    await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

export async function openManifest(path, actor) {
  const { revision, ...record } = await readJson(path);
  if (record.schema !== 'dsh-l0/1' || sha256(JSON.stringify(record)) !== revision) fail('L0 integrity mismatch');
  return bindManifest({ ...record, revision }, actor);
}

export function bindManifest(manifest, actor) {
  if (!sameOwner(manifest.owner, actor)) fail('L0 access denied');
  const { revision, coverage, media, source, entries } = manifest;
  return Object.freeze({
    revision, coverage,
    page({ from = 0, to = media.samples, cursor, budget = 2800, overlap = false, id } = {}) {
      const byId = id === undefined ? undefined : entries.find(row=>row.id===id);
      if (id !== undefined && !byId) fail('Unknown L0 record ID');
      if (byId) ({from,to}=byId);
      if (!interval(from, to, media.samples) || !Number.isSafeInteger(budget) || budget < 640 || budget > 1000000 ||
          typeof overlap !== 'boolean') fail('Invalid page request');
      const key = sha256(JSON.stringify(byId?[revision, from, to, budget, overlap,id]:[revision, from, to, budget, overlap]));
      const rows = byId ? [byId] : entries.filter(row => row.from < to && row.to > from);
      let i = 0, offset = 0;
      if (cursor !== undefined && cursor !== null) {
        if (typeof cursor !== 'string' || !new RegExp('^' + key + ':[0-9]{1,9}:[0-9]{1,9}$').test(cursor)) fail('Stale or invalid page cursor');
        [,i,offset] = cursor.split(':').map(Number);
        if (i >= rows.length || (offset && offset >= [...rows[i].text].length)) fail('Invalid page position');
      }
      const output = { revision, source: source.kind, coverage, range: [from, to], records: [], next: null };
      // Count serialized UTF-8, including escaped control characters and room for the next cursor.
      let remaining = budget - Buffer.byteLength(JSON.stringify(output)) - 100;
      if (overlap && (i > 0 || offset)) {
        const prior = offset ? rows[i] : rows[i - 1];
        const chars = [...prior.text];
        const end = offset || chars.length;
        const context = { id: prior.id, context: true, text: chars.slice(Math.max(0,end-24),end).join('') };
        remaining -= Buffer.byteLength(JSON.stringify(context)) + 1;
        output.records.push(context);
      }
      while (i < rows.length) {
        const row = rows[i];
        const chars = [...row.text];
        const fragment = { id: row.id, from: row.from, to: row.to, status: row.status,
          ...(row.timestampPrecision&&{timestampPrecision:row.timestampPrecision}),
          ...(row.qualityFlags?.length&&{qualityFlags:row.qualityFlags}), offset, end: offset, text: '' };
        const overhead = Buffer.byteLength(JSON.stringify(fragment)) + 12;
        if (remaining < overhead + (chars.length ? Buffer.byteLength(JSON.stringify(chars[offset])) - 2 : 0)) break;
        remaining -= overhead;
        while (fragment.end < chars.length) {
          const ch = chars[fragment.end];
          const bytes = Buffer.byteLength(JSON.stringify(ch)) - 2;
          if (bytes > remaining) break;
          fragment.text += ch;
          fragment.end++;
          remaining -= bytes;
        }
        output.records.push(fragment);
        offset = fragment.end;
        if (offset < chars.length) break;
        i++;
        offset = 0;
      }
      if (!output.records.some(row => !row.context) && i < rows.length) fail('Page budget cannot make progress');
      if (i < rows.length) output.next = [key, i, offset].join(':');
      if (Buffer.byteLength(JSON.stringify(output)) > budget) fail('Page exceeds budget');
      return output;
    },
  });
}

export function subtitleManifest({ owner, media, kind, version, original, cues, chapters }) {
  if (!['author-subtitle','automatic-subtitle'].includes(kind)) fail('Invalid subtitle source');
  if (!Array.isArray(cues) || !cues.length) fail('Subtitle track contains no cues');
  return buildManifest({ owner, media, chapters, source: { kind, version, sha256: sha256(original) },
    spans: cues.map(({ from, to, text }, i) => ({
      from: Math.round(from * 16000), to: Math.round(to * 16000), text, status: 'speech', ref: `cue:${i+1}`,
    })) });
}

export async function importAsr({ root, slices, owner, media, chapters, cloudBinding }) {
  const spans = [], originals = [];
  for (const { l0Id, startSample, endSample, recoveredDaily } of slices) {
    if (!uuidPattern.test(l0Id) || !interval(startSample, endSample, media.samples)) fail('Invalid ASR slice descriptor');
    const dir = join(root, l0Id);
    const request = await readJson(join(dir, 'request.json')).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!request) {
      originals.push({ l0Id, missing:true });
      spans.push({ from:startSample,to:endSample,status:'missing',text:'',ref:l0Id });
      continue;
    }
    if (!sameOwner(request.owner, owner) || request.startSample !== startSample || request.jobId !== l0Id) fail('ASR identity mismatch');
    const audio = await readFile(join(dir, 'upload.wav')).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!audio) {
      originals.push({ l0Id, missingUpload:true });
      spans.push({ from:startSample,to:endSample,status:'failed',text:'',ref:l0Id });
      continue;
    }
    const upload = sha256(audio);
    if (upload !== request.audioSha256) fail('ASR audio hash mismatch');
    const optional = async name => readFile(join(dir,name)).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    const [planData, windowsData, modelData, resultData] = await Promise.all(['plan.json','windows.jsonl','model.json','result.json'].map(optional));
    originals.push({ l0Id, upload, plan: planData && sha256(planData), windows: windowsData && sha256(windowsData),
      model: modelData && sha256(modelData), result: resultData && sha256(resultData) });
    if (recoveredDaily || modelData && resultData && JSON.parse(modelData).backend === 'DashScope') {
      if (recoveredDaily && !cloudBinding) fail('Settled Cloud recovery requires the original task binding');
      const cloud = await importCloudSlice({ dir, l0Id, startSample, endSample, audio, upload, modelData, resultData,
        cloudBinding, ...(recoveredDaily&&{recoveryBinding:cloudBinding}) });
      originals[originals.length - 1] = cloud.originals;
      spans.push(...cloud.spans);
      continue;
    }
    if (!planData || !modelData || !resultData) {
      spans.push({ from: startSample, to: endSample, status: 'failed', text: '', ref: l0Id });
      continue;
    }
    const plan = JSON.parse(planData), result = JSON.parse(resultData);
    if (plan.startSample !== startSample || plan.endSample !== endSample || plan.sampleRate !== 16000) fail('ASR plan range mismatch');
    const windows = new Map((windowsData?.toString('utf8').trim() || '').split('\n').filter(Boolean).map(line => {
      const row = JSON.parse(line);
      return [`${row.startSample}:${row.endSample}`, row];
    }));
    const local = [...plan.windows.map(([from,to]) => {
      const row = windows.get(`${from}:${to}`);
      const text = row?.text ?? '';
      const status = !row || row.status !== 'recognized' ? 'failed' : text === '<sil>' ? 'silence' : text ? 'speech' : 'empty';
      const alignment = row?.timestampSource ?? 'unknown';
      const timestampPrecision = alignment === 'uniform_estimate' ? 'window' : undefined;
      const qualityFlags = status === 'speech' &&
        detectRepetitionAnomaly(text, { durationSeconds: (to - from) / 16000, alignment }).anomalous
        ? ['asr_repetition_anomaly'] : undefined;
      return { from, to, status, text: status === 'speech' ? text : '', ref: `${l0Id}:${row?.id ?? 'missing'}`,
        alignment, ...(timestampPrecision && { timestampPrecision }), ...(qualityFlags && { qualityFlags }) };
    }), ...plan.skipped.map(row => ({ from: row.startSample, to: row.endSample, status: 'vad_skipped',
      text: '', ref: l0Id, reason: row.reason }))].sort((a,b) => a.from-b.from);
    let cursor = startSample;
    for (const row of local) {
      if (row.from !== cursor || row.to > endSample) fail('ASR partition mismatch');
      cursor = row.to;
    }
    if (cursor !== endSample) fail('ASR partition does not reach the declared tail');
    if (result.status !== 'completed' && !local.some(row => row.status === 'failed')) {
      spans.push({ from: startSample, to: endSample, status: 'failed', text: '', ref: l0Id });
    } else spans.push(...local);
  }
  return buildManifest({ owner, media, chapters, spans, source: { kind: 'asr', version: 'stage2-l0/1',
    sha256: sha256(JSON.stringify(originals)), originals } });
}
