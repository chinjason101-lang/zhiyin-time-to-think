import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import { request as httpRequest, validateHeaderValue } from 'node:http';
import { checkServerIdentity } from 'node:tls';
import { StringDecoder } from 'node:string_decoder';
import { projectRejection } from './rejection.mjs';
import { cloudTimeouts } from './timeouts.mjs';
import { cloudMaxResponseBytes, cloudMaxWindowSamples, cloudRejectionBytes } from './limits.mjs';

export const model = 'qwen-audio-3.1-asr-flash';
export const region = 'cn-beijing';
export const endpoint = '/api/v1/services/aigc/multimodal-generation/generation';
export const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const requestId = /^[A-Za-z0-9_-]{1,160}$/;
const completeRejections = new Set([400, 401, 403, 404, 413, 415, 422, 429]);
const receiptTypes = new Set(['application/json', 'text/event-stream', 'text/html', 'text/plain']);
const count = n => Number.isSafeInteger(n) && n >= 0;

export const isCompleteRejectionStatus = status => completeRejections.has(status);

export function officialHost(workspace) {
  if (typeof workspace !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(workspace)) {
    throw Error('Invalid Beijing workspace label');
  }
  return `${workspace}.${region}.maas.aliyuncs.com`;
}

export function authorizationHeader(credential) {
  if (typeof credential !== 'string' || credential.length < 16 || credential.length > 256 ||
      /[^A-Za-z0-9_.-]/.test(credential)) {
    throw Error('Dedicated DashScope credential format is invalid');
  }
  const value = `Bearer ${credential}`;
  validateHeaderValue('Authorization', value);
  return value;
}

export async function readLocalCredential(input) {
  let value = '';
  input.setEncoding('utf8');
  for await (const part of input) {
    value += part;
    if (value.length > 1024) throw Error('Invalid local credential input');
  }
  const lines = value.split(/\r?\n/);
  if (lines.length !== 3 || lines[2] !== '') throw Error('Invalid local credential input');
  const [workspace, credential] = lines;
  officialHost(workspace);
  authorizationHeader(credential);
  return { workspace, credential };
}

export function canonicalSamples(wav, maximum = cloudMaxWindowSamples) {
  const samples = (wav.length - 44) / 2;
  if (!Number.isSafeInteger(samples) || samples <= 0 || samples > maximum || samples > cloudMaxWindowSamples ||
      wav.subarray(0, 4).toString() !== 'RIFF' || wav.readUInt32LE(4) !== wav.length - 8 ||
      wav.subarray(8, 16).toString() !== 'WAVEfmt ' || wav.readUInt32LE(16) !== 16 ||
      wav.readUInt16LE(20) !== 1 || wav.readUInt16LE(22) !== 1 || wav.readUInt32LE(24) !== 16000 ||
      wav.readUInt32LE(28) !== 32000 || wav.readUInt16LE(32) !== 2 || wav.readUInt16LE(34) !== 16 ||
      wav.subarray(36, 40).toString() !== 'data' || wav.readUInt32LE(40) !== samples * 2) {
    throw Error('Expected one canonical PCM16 WAV slice');
  }
  return samples;
}

export function envelope(wav) {
  canonicalSamples(wav);
  return Buffer.from(JSON.stringify({ model,
    input: { messages: [{ role: 'user', content: [{ type: 'input_audio',
      input_audio: { data: `data:audio/wav;base64,${wav.toString('base64')}` } }] }] },
    parameters: { format: 'wav', sample_rate: '16000' },
  }));
}

class ResponseIssue extends Error {
  constructor(code) { super('DashScope response evidence incomplete'); this.code = code; }
}

export class UnsettledResponse extends Error {
  constructor(diagnostics, replay) {
    super('DashScope response does not establish settlement');
    this.diagnostics = diagnostics;
    this.replay = replay;
  }
}

export class IncompleteTransport extends Error {
  constructor(phase, code, receipt) {
    super('DashScope transport does not establish settlement');
    this.phase = phase;
    this.code = typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? code : undefined;
    this.receipt = receipt;
  }
}

const preConnectErrorCodes = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'EACCES']);
export function isConfirmedPreConnectFailure(error) {
  return error instanceof IncompleteTransport &&
    error.phase === 'before-response-headers' &&
    error.receipt?.connected === false &&
    error.receipt?.responseBytesObserved === undefined &&
    preConnectErrorCodes.has(error.code);
}

function jsonPayload(text) {
  try { return JSON.parse(text); } catch { throw new ResponseIssue('invalid-json-frame'); }
}

function* payloads(bytes, type) {
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new ResponseIssue('invalid-utf8'); }
  if (type === 'application/json') { yield jsonPayload(text); return; }
  if (type !== 'text/event-stream') throw new ResponseIssue('unsupported-response-type');
  const frames = text.replace(/\r\n?/g, '\n').split('\n\n');
  const tail = frames.pop();
  let stopped = false;
  for (const frame of frames) {
    const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n');
    if (!data) continue;
    if (stopped) throw new ResponseIssue('event-after-sse-done');
    if (data === '[DONE]') stopped = true;
    else yield jsonPayload(data);
  }
  if (tail?.trim()) throw new ResponseIssue('unterminated-sse-event');
}

const usageKeys = ['duration', 'input_tokens', 'output_tokens', 'total_tokens'];
function usageOf(usage) {
  if (!usage || !usageKeys.every(key => count(usage[key])) || usage.input_tokens + usage.output_tokens !== usage.total_tokens ||
      !count(usage.input_tokens * 800 + usage.output_tokens * 2700)) return;
  return Object.fromEntries(usageKeys.map(key => [key, usage[key]]));
}

function usageShape(usage) {
  return Object.fromEntries(usageKeys.map(key => {
    const value = usage?.[key];
    return [key, Number.isFinite(value) ? { type: 'number', value } :
      { type: value === null ? 'null' : value === undefined ? 'missing' : typeof value }];
  }));
}

const comparable = text => text.normalize('NFC').replace(/\s+/gu, '');
const punctuationKey = text => comparable(text).replace(/(?<!\p{N})[,.，。]|[,.，。](?!\p{N})|[!?！？;；、]/gu, '');
export const sameTranscript = (left, right) => comparable(left) === comparable(right) || punctuationKey(left) === punctuationKey(right);
const validText = text => typeof text === 'string' && text.isWellFormed();
const validInterval = (begin, end, minimum, maximum) => count(begin) && count(end) && begin * 16 >= minimum && end > begin && end * 16 <= maximum;

function wordAlignments(row, note) {
  if (!Array.isArray(row.words) || !row.words.length) {
    note('missing-words', row.sentence_id);
    return { wordPrecision: 'sentence', words: [] };
  }
  const words = [];
  let at = row.begin_time * 16;
  for (const [wordIndex, word] of row.words.entries()) {
    const { begin_time: beginMs, end_time: endMs, fixed, text, punctuation } = word ?? {};
    let reason;
    if (fixed !== true) reason = 'unfixed-word';
    else if (!validInterval(beginMs, endMs, at, row.end_time * 16)) reason = 'invalid-word-interval';
    else if (!validText(text) || !text.trim() || punctuation !== undefined && !validText(punctuation)) reason = 'invalid-word-text-fields';
    if (reason) {
      note(reason, row.sentence_id, { wordIndex, beginMs, endMs, fixed });
      continue;
    }
    words.push({ beginMs, endMs, text, punctuation: punctuation ?? '' });
    at = endMs * 16;
  }
  const covers = sameTranscript(words.map(word => word.text + word.punctuation).join(''), row.text);
  if (words.length === row.words.length && !covers) note('word-sentence-text-mismatch', row.sentence_id);
  return { wordPrecision: words.length === row.words.length && covers ? 'word' : 'sentence', words };
}

// This projection is retained only for the exact approved public test asset. Provider metadata,
// authentication, request audio and interim transcript history are omitted.
function replaySentence(row) {
  const { sentence_id, begin_time, end_time, channel_id, sentence_end, text, words } = row;
  return { sentence_id, begin_time: Number.isSafeInteger(begin_time) ? begin_time : null,
    end_time: Number.isSafeInteger(end_time) ? end_time : null,
    channel_id: count(channel_id) ? channel_id : null, sentence_end, text: validText(text) ? text : undefined,
    words: Array.isArray(words) ? words.map(word => ({
      begin_time: Number.isSafeInteger(word?.begin_time) ? word.begin_time : null,
      end_time: Number.isSafeInteger(word?.end_time) ? word.end_time : null,
      fixed: typeof word?.fixed === 'boolean' ? word.fixed : null,
      text: validText(word?.text) ? word.text : undefined,
      punctuation: word?.punctuation === undefined || validText(word.punctuation) ? word?.punctuation : null,
    })) : undefined };
}

function cumulativeWordSegments(raw, text, samples) {
  const terminal = raw.at(-1);
  if (raw.length < 2 || terminal.text !== text || !validText(text) ||
      !validInterval(terminal.begin_time, terminal.end_time, 0, samples)) return;
  const { words, wordPrecision } = wordAlignments(terminal, () => {});
  if (wordPrecision !== 'word') return;
  const segments = [];
  let prefix = '', wordCount = 0, endMs = terminal.begin_time;
  for (const row of raw) {
    if (row.channel_id !== 0 || row.sentence_end !== true || row.begin_time !== terminal.begin_time ||
        row.end_time <= endMs || !validText(row.text) || !row.text.startsWith(prefix) || row.text.length <= prefix.length ||
        !Array.isArray(row.words) || row.words.length <= wordCount || row.words.length > words.length) return;
    const tail = row.text.slice(prefix.length);
    const segmentWords = words.slice(wordCount, row.words.length);
    const beginMs = segmentWords[0].beginMs;
    if (beginMs < endMs || segmentWords.at(-1).endMs !== row.end_time ||
        !sameTranscript(segmentWords.map(word => word.text + word.punctuation).join(''), tail)) return;
    segments.push({ sentenceId: row.sentence_id, beginMs, endMs: row.end_time, text: tail, words: segmentWords,
      wordPrecision, alignmentSource: 'terminal-fixed-word-boundaries' });
    ({ text: prefix, end_time: endMs } = row);
    wordCount = row.words.length;
  }
  return segments;
}

function tokenShape(word) {
  assert.ok(word && typeof word === 'object', 'Invalid provider token');
  return [word.text, word.punctuation ?? '', word.fixed, word.begin_time, word.end_time];
}

// A fixed, timed ASCII space without punctuation is a formatting token, not
// a word. Its exact interval can validate a snapshot seam but never becomes a word.
export function recoverCumulativeFormatting(replay, samples) {
  const { text, finalSentences: raw, pendingIds } = replay;
  assert.ok(replay.cumulativeValid && !replay.invalidSentence && Array.isArray(pendingIds) && !pendingIds.length);
  assert.ok(typeof text === 'string' && text.isWellFormed() && text.trim());
  assert.ok(Number.isSafeInteger(samples) && samples > 0 && Array.isArray(raw) && raw.length >= 2);
  const terminal = raw.at(-1);
  assert.equal(terminal.text, text);
  assert.ok(Array.isArray(terminal.words) && terminal.words.length);
  const tokens = terminal.words.map(word => {
    assert.ok(word && typeof word === 'object', 'Invalid provider token');
    const { text, punctuation, fixed, begin_time: beginMs, end_time: endMs } = word;
    assert.ok(fixed === true && typeof text === 'string' && text.isWellFormed() &&
      (punctuation === undefined || (typeof punctuation === 'string' && punctuation.isWellFormed())));
    const formatting = /^ +$/u.test(text) && !punctuation;
    assert.ok(formatting || text.trim(), 'Unsupported or empty provider token');
    return { text, punctuation: punctuation ?? '', beginMs, endMs, formatting };
  });
  assert.ok(tokens.some(token => token.formatting), 'No timed spacing evidence to recover');
  assert.ok(sameTranscript(tokens.map(token => token.text + token.punctuation).join(''), text));

  let prefix = '', count = 0, end = terminal.begin_time, formattingTokens = 0;
  assert.ok(Number.isSafeInteger(end) && end >= 0);
  const sentences = raw.map((row, index) => {
    assert.equal(row.sentence_id, index + 1);
    assert.ok(row.channel_id === 0 && row.sentence_end === true && row.begin_time === terminal.begin_time &&
      Number.isSafeInteger(row.end_time) && row.end_time > end && row.end_time * 16 <= samples &&
      typeof row.text === 'string' && row.text.isWellFormed() &&
      row.text.startsWith(prefix) && row.text.length > prefix.length &&
      Array.isArray(row.words) && row.words.length > count && row.words.length <= tokens.length,
    'Unverified cumulative sentence snapshot');
    for (const [i, word] of row.words.entries()) {
      const terminalShape = tokenShape(terminal.words[i]);
      assert.ok(tokenShape(word).every((value, key) => value === terminalShape[key]),
        'Provider changed a prior fixed token');
    }
    const continuation = row.text.slice(prefix.length);
    const group = tokens.slice(count, row.words.length);
    let cursor = end;
    for (const token of group) {
      assert.ok(Number.isSafeInteger(token.beginMs) && Number.isSafeInteger(token.endMs) &&
        cursor <= token.beginMs && token.beginMs < token.endMs && token.endMs <= row.end_time,
      'Provider token outside the proven sentence interval');
      cursor = token.endMs;
    }
    const words = group.filter(token => !token.formatting).map(({ formatting: _, ...word }) => word);
    assert.ok(words.length && group.at(-1).endMs === row.end_time && words.at(-1).endMs === row.end_time &&
      sameTranscript(words.map(word => word.text + word.punctuation).join(''), continuation),
    'Provider words do not cover the next verified transcript interval');
    formattingTokens += group.length - words.length;
    prefix = row.text;
    count = row.words.length;
    end = row.end_time;
    return {
      sentenceId: row.sentence_id, beginMs: words[0].beginMs, endMs: row.end_time,
      text: continuation.trim(), words, wordPrecision: 'word',
      alignmentSource: 'terminal-fixed-words-with-formatting-excluded',
    };
  });
  assert.equal(count, tokens.length);
  assert.equal(prefix, text);
  return { sentences, formattingTokens };
}

function transcriptCollector(samples, probeSentences) {
  const finished = new Map();
  const pending = new Set();
  const reasons = new Map();
  function note(reason, sentenceId, fields = {}) {
    const first = reasons.get(reason);
    if (first) first.count++;
    else reasons.set(reason, { reason, count: 1, sentenceId,
      ...Object.fromEntries(Object.entries(fields).filter(([, value]) => Number.isSafeInteger(value) || typeof value === 'boolean')) });
  }
  let id, text, terminalUsage, terminalUsagePresent = false, firstInvalidUsage, terminalUsageShape;
  // Our estimate uses input/output tokens. Duration is a timing observation, not a
  // spending counter. Never infer a charge from peaks or stitch frames.
  let lastComplete, firstConflict, durationPeak = 0;
  const peaks = { input_tokens:0, output_tokens:0, total_tokens:0 };
  const usageTrace = [];
  let invalidUsageFrames = 0, cumulativeValid = false, invalidSentence = false, updatedFinals = 0, frameCount = 0;
  const makeReplay = () => ({ text, cumulativeValid, finalSentences: [...finished.values()],
    pendingIds: [...pending], invalidSentence, updatedFinals });
  function consume(event) {
    frameCount++;
    if (event?.code) throw new ResponseIssue('provider-error-event');
    if (typeof event?.request_id !== 'string' || !requestId.test(event.request_id) || id && id !== event.request_id) {
      throw new ResponseIssue('missing-or-changing-request-id');
    }
    id = event.request_id;
    if (event.output?.text !== undefined) {
      cumulativeValid = validText(event.output.text);
      if (cumulativeValid) text = event.output.text;
    }
    const sentence = event.output?.sentence;
    if (sentence !== undefined && sentence !== null) {
      const n = sentence?.sentence_id;
      if (!count(n) || n < 1 || sentence.channel_id !== 0 || typeof sentence.sentence_end !== 'boolean') {
        invalidSentence = true;
        note('invalid-sentence-identity', count(n) ? n : undefined, { channelId: sentence?.channel_id });
      } else if (sentence.sentence_end) {
        if (finished.has(n)) updatedFinals++;
        finished.set(n, replaySentence(sentence));
        pending.delete(n);
      } else {
        pending.add(n);
      }
    }
    // A sentence-ending event may carry a partial usage object. Read the whole
    // transcript and require a complete, consistent usage object at the end.
    terminalUsagePresent = event.usage !== undefined;
    terminalUsage = usageOf(event.usage);
    terminalUsageShape = terminalUsagePresent && !terminalUsage ? usageShape(event.usage) : undefined;
    if (terminalUsageShape) {
      invalidUsageFrames++;
      firstInvalidUsage ??= { frame: frameCount, fields: terminalUsageShape };
    }
    if (!terminalUsagePresent) return;
    const u = event.usage;
    const given = usageKeys.filter(key => u?.[key] !== undefined);
    const valid = u && typeof u === 'object' && !Array.isArray(u) &&
      given.every(key => count(u[key])) &&
      count((u.input_tokens ?? 0) * 800 + (u.output_tokens ?? 0) * 2700) &&
      (u.total_tokens === undefined ||
        (u.input_tokens === undefined || u.output_tokens === undefined
          ? u.total_tokens >= (u.input_tokens ?? u.output_tokens ?? 0)
          : u.input_tokens + u.output_tokens === u.total_tokens));
    if (!valid) firstConflict ??= frameCount;
    else {
      for (const key of Object.keys(peaks)) if (u[key] !== undefined) peaks[key] = Math.max(peaks[key], u[key]);
      if (u.duration !== undefined) durationPeak = Math.max(durationPeak, u.duration);
    }
    if (usageTrace.length < 256) usageTrace.push({ frame:frameCount,
      ...(valid ? Object.fromEntries(given.map(key => [key,u[key]])) : { invalid:true }) });
    if (terminalUsage) lastComplete = terminalUsage;
  }
  function finish(parseError) {
    try {
      if (parseError) throw parseError;
      if (!id) throw new ResponseIssue('no-request-id');
      if (!terminalUsagePresent) throw new ResponseIssue('no-final-usage');
      if (!terminalUsage) throw new ResponseIssue('invalid-terminal-usage');
      if (firstConflict) throw new ResponseIssue('inconsistent-intermediate-usage');
      if ((samples > 0 && !terminalUsage.input_tokens) || (text?.trim() && !terminalUsage.output_tokens))
        throw new ResponseIssue('contradictory-terminal-usage');
      // A small correction to a coherent final vector is useful for budgeting.
      if (Object.keys(peaks).some(key => peaks[key]-terminalUsage[key] > Math.max(4, peaks[key]*0.02)))
        throw new ResponseIssue('nonmonotone-token-usage');
    } catch (error) {
      if (!(error instanceof ResponseIssue)) throw error;
      throw new UnsettledResponse({ code: error.code, frameCount, requestId: id, lastComplete,
        terminalUsage:parseError ? undefined : terminalUsage, peaks, durationPeak, firstConflict,
        usageTrace, traceLimitReached:usageTrace.length === 256, invalidUsageFrames,
        firstInvalidUsage, terminalUsageShape,
        finalSentences: finished.size, pendingSentences: pending.size }, makeReplay());
    }
    const usage = terminalUsage;
    const corrected = Object.keys(peaks).some(key=>usage[key]<peaks[key]);
    const replay = makeReplay();
    const assessment = assessTranscript(replay, samples, { probeSentences });
    const specialReasons = [...reasons.values()];
    assessment.validation.reasons.unshift(...specialReasons);
    return { requestId: id, usage, estimateNanoCny: usage.input_tokens * 800 + usage.output_tokens * 2700,
      ...assessment, ...((corrected || invalidUsageFrames || durationPeak > usage.duration) && {
        usageDiagnostics: { ...(corrected && { peaks, basis:"final-usage-estimate" }), invalidUsageFrames, firstInvalidUsage, frameCount, durationPeak } }), replay };
  }
  return { consume, finish };
}

export function transcriptReceipt(bytes, type, samples, { probeSentences = 0 } = {}) {
  const collector = transcriptCollector(samples, probeSentences);
  let parseError;
  try { for (const event of payloads(bytes, type)) collector.consume(event); }
  catch (error) { parseError = error; }
  return collector.finish(parseError);
}

export function assessTranscript(replay, samples, { probeSentences = 0 } = {}) {
  const { text, cumulativeValid, finalSentences, pendingIds, invalidSentence, updatedFinals } = replay;
  const raw = [...finalSentences].sort((a, b) => a.sentence_id - b.sentence_id);
  const cumulative = cumulativeValid && !invalidSentence && !pendingIds.length && cumulativeWordSegments(raw, text, samples);
  if (cumulative && cumulative.length >= probeSentences) {
    return { state: 'completed', textCoverage: 'complete', precision: 'word', sentences: cumulative,
      validation: { responseShape: 'cumulative-final-snapshots', finalSentences: raw.length, alignedSentences: cumulative.length,
        pendingSentences: 0, updatedFinals, wordAlignedSentences: cumulative.length, reasons: [] } };
  }
  if (cumulativeValid && !invalidSentence && !pendingIds.length && raw.length >= Math.max(2, probeSentences) &&
      Array.isArray(raw.at(-1)?.words) && raw.at(-1).words.some(word => /^ +$/u.test(word?.text ?? '') && !word.punctuation)) {
    let recovered;
    try { recovered = recoverCumulativeFormatting(replay, samples); }
    catch (error) { if (error.code !== 'ERR_ASSERTION') throw error; }
    if (recovered) {
      const { sentences, formattingTokens } = recovered;
      return { state: 'completed', textCoverage: 'complete', precision: 'word', sentences,
        validation: { responseShape: 'cumulative-final-snapshots', finalSentences: raw.length, alignedSentences: sentences.length,
          pendingSentences: 0, updatedFinals, wordAlignedSentences: sentences.length,
          formattingTokensExcluded: formattingTokens, reasons: [] } };
    }
  }
  const reasons = new Map();
  function note(reason, sentenceId, fields = {}) {
    const first = reasons.get(reason);
    if (first) first.count++;
    else reasons.set(reason, { reason, count: 1, sentenceId,
      ...Object.fromEntries(Object.entries(fields).filter(([, value]) => Number.isSafeInteger(value) || typeof value === 'boolean')) });
  }
  const textValid = raw.every(row => validText(row.text) && row.text.trim());
  const joined = raw.map(row => row.text).join('');
  const matches = cumulativeValid && (raw.length ? sameTranscript(joined, text) : text.trim() === '');
  const textCoverage = !cumulativeValid || !textValid || invalidSentence || pendingIds.length ? 'unverified' :
    matches ? 'complete' : 'incomplete';
  if (!cumulativeValid) note('missing-or-invalid-cumulative-text');
  if (pendingIds.length) note('unfinished-sentences');
  if (textCoverage === 'incomplete') note('cumulative-text-mismatch');
  let cursor = 0;
  const sentences = [];
  for (const [index, row] of raw.entries()) {
    const { sentence_id: sentenceId, begin_time: beginMs, end_time: endMs } = row;
    if (sentenceId !== index + 1) note('noncontiguous-sentence-ids', sentenceId);
    if (!validText(row.text) || !row.text.trim()) { note('missing-sentence-text', sentenceId); continue; }
    if (!validInterval(beginMs, endMs, cursor, samples)) {
      note('invalid-sentence-interval', sentenceId, { beginMs, endMs, previousEndSample: cursor, sliceSamples: samples });
      continue;
    }
    sentences.push({ sentenceId, beginMs, endMs, text: row.text, ...wordAlignments(row, note) });
    cursor = endMs * 16;
  }
  if (raw.length < probeSentences) note('too-few-final-sentences');
  const complete = textCoverage === 'complete' && sentences.length === raw.length && sentences.length >= probeSentences;
  if (!complete && probeSentences === 0 && cumulativeValid && validText(text) && text.trim() &&
      !invalidSentence && !pendingIds.length) {
    // Some 3.1 SSE streams close cumulative snapshots with provisional words
    // and a stale intermediate end time. Only the terminal evidence can
    // establish the final timing of the complete transcript in that case.
    const last = raw.at(-1);
    const cumulativeText = raw.length > 1 && last.text === text && raw.every((row,i) =>
      row.sentence_id === i+1 && row.channel_id === 0 && row.sentence_end === true && validText(row.text) &&
      row.text.trim() && (!i || row.text.length > raw[i-1].text.length && row.text.startsWith(raw[i-1].text)));
    if (textCoverage === 'complete' || cumulativeText || raw.length === 0) {
      let final = {sentenceId:1,text,wordPrecision:'window',words:[],alignmentSource:'verified-request-window'};
      if (cumulativeText && validInterval(last.begin_time,last.end_time,0,samples)) {
        const timing = wordAlignments(last,note);
        final = {sentenceId:1,beginMs:last.begin_time,endMs:last.end_time,text,...timing,
          alignmentSource:'terminal-cumulative-snapshot'};
      }
      note(final.wordPrecision === 'window' ? 'verified-window-text' : 'verified-terminal-snapshot');
      return {state:'completed',textCoverage:'complete',precision:final.wordPrecision,sentences:[final],
        validation:{responseShape:cumulativeText?'cumulative-terminal-snapshot':'window-text',
          finalSentences:raw.length,alignedSentences:final.wordPrecision==='window'?0:1,pendingSentences:0,
          updatedFinals,wordAlignedSentences:final.wordPrecision==='word'?1:0,reasons:[...reasons.values()]}};
    }
  }
  const precision = complete ? sentences.some(row => row.wordPrecision === 'sentence') ? 'sentence' : sentences.length ? 'word' : 'empty' : 'unavailable';
  return { state: complete ? 'completed' : 'incomplete-timestamps', textCoverage, precision, sentences,
    validation: { finalSentences: raw.length, alignedSentences: sentences.length, pendingSentences: pendingIds.length,
      updatedFinals, wordAlignedSentences: sentences.filter(row => row.wordPrecision === 'word').length, reasons: [...reasons.values()] } };
}

export function sseProgress(onProgress) {
  const decoder=new StringDecoder('utf8');
  let tail='',id,characters=0,sentence=0;
  return part=>{
    tail+=decoder.write(part);
    const frames=tail.split(/\r?\n\r?\n/u);
    tail=frames.pop();
    for(const frame of frames){
      const data=frame.split(/\r?\n/u).filter(line=>line.startsWith('data:')).map(line=>line.slice(5)).join('\n').trim();
      if(!data||data==='[DONE]')continue;
      let event;
      try{event=JSON.parse(data);}catch{continue;}
      if(event?.code||typeof event?.request_id!=='string'||!requestId.test(event.request_id)||id&&id!==event.request_id)continue;
      id=event.request_id;
      const size=typeof event.output?.text==='string'?event.output.text.length:0;
      const current=event.output?.sentence;
      const final=current?.sentence_end===true&&count(current.sentence_id)?current.sentence_id:0;
      if(size<=characters&&final<=sentence)continue;
      characters=Math.max(characters,size);sentence=Math.max(sentence,final);
      onProgress();
    }
  };
}

// Store only the current SSE event and verified transcript state. The rolling
// byte digest remains independent of normalized line endings and JSON fields.
function streamedTranscript(samples, onProgress) {
  const collector = transcriptCollector(samples, 0);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const frameLimit = 4 * 1024 * 1024;
  let tail = '', trailingCr = false, data = [], dataLength = 0, activity = false, stopped = false, parseError;
  let characters = 0, sentence = 0;
  function line(text) {
    if (text) {
      activity = true;
      if (text.startsWith('data:')) {
        const value = text.slice(5).replace(/^ /, '');
        dataLength += value.length + 1;
        if (dataLength > frameLimit) throw new ResponseIssue('sse-frame-limit');
        data.push(value);
      }
      return;
    }
    activity = false;
    const payload = data.join('\n');
    data = [];
    dataLength = 0;
    if (!payload) return;
    if (stopped) throw new ResponseIssue('event-after-sse-done');
    if (payload === '[DONE]') { stopped = true; return; }
    const event = jsonPayload(payload);
    collector.consume(event);
    const size = typeof event.output?.text === 'string' ? event.output.text.length : 0;
    const current = event.output?.sentence;
    const final = current?.sentence_end === true && count(current.sentence_id) ? current.sentence_id : 0;
    if (size > characters || final > sentence) {
      characters = Math.max(characters, size);
      sentence = Math.max(sentence, final);
      onProgress();
    }
  }
  function read(part, stream) {
    if (parseError) return;
    try {
      let value;
      try { value = decoder.decode(part, { stream }); }
      catch { throw new ResponseIssue('invalid-utf8'); }
      if (trailingCr) value = '\r' + value;
      trailingCr = stream && value.endsWith('\r');
      if (trailingCr) value = value.slice(0, -1);
      const lines = value.replace(/\r\n?/g, '\n').split('\n');
      if (lines.length === 1) tail += lines[0];
      else {
        line(tail + lines[0]);
        for (let i = 1; i < lines.length - 1; i++) line(lines[i]);
        tail = lines.at(-1);
      }
      if (tail.length > frameLimit) throw new ResponseIssue('sse-frame-limit');
    } catch (error) { parseError = error; }
  }
  return {
    push: part => read(part, true),
    finish() {
      read(undefined, false);
      return collector.finish(parseError ?? (activity || tail.trim() ? new ResponseIssue('unterminated-sse-event') : undefined));
    },
  };
}

export function transport({ workspace, credential, rehearsalPort }) {
  const live = rehearsalPort === undefined;
  const hostname = live ? officialHost(workspace) : '127.0.0.1';
  if (!live && (credential !== undefined || !Number.isInteger(rehearsalPort) || rehearsalPort < 1 || rehearsalPort > 65535)) {
    throw Error('Invalid ASR rehearsal destination');
  }
  const authorization = live ? authorizationHeader(credential) : undefined;
  return (body, sse, signal, { samples } = {}) => new Promise((resolve, reject) => {
    const send = live ? httpsRequest : httpRequest;
    const headers = { 'content-type': 'application/json', 'content-length': body.length,
      'accept-encoding': 'identity', 'X-DashScope-SSE': sse ? 'enable' : 'disable' };
    if (live) headers.authorization = authorization;
    const preliminary = { destination: live ? 'official-https' : 'loopback', requestBytes: body.length, requestSha256: hash(body) };
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    const deadline = AbortSignal.timeout(cloudTimeouts.requestMs);
    const combined = AbortSignal.any([signal, deadline]);
    let phase = 'before-response-headers';
    let socketConnected = false;
    const failure = error => new IncompleteTransport(combined.aborted ?
      (combined.reason === deadline.reason ? 'request-total-timeout' : 'caller-cancelled') : phase,
    error.code, { ...preliminary, connected: socketConnected, elapsedMs: elapsed() });
    const req = send({ hostname, port: live ? 443 : rehearsalPort, path: endpoint, method: 'POST', agent: false,
      ...(live ? { servername: hostname, minVersion: 'TLSv1.2', rejectUnauthorized: true, checkServerIdentity } : {}),
      headers, signal: combined }, async response => {
      socketConnected = true;
      clearTimeout(headerTimer);
      phase = 'response-headers';
      preliminary.responseHeadersMs = elapsed();
      let progressTimer;
      try {
        if (live && !response.socket.authorized || ![undefined, 'identity'].includes(response.headers['content-encoding'])) throw Error();
        const tls = live ? { verified: true, protocol: response.socket.getProtocol(),
          certificateSha256: hash(response.socket.getPeerCertificate().raw) } : undefined;
        const type = response.headers['content-type']?.split(';')[0]?.trim().toLowerCase();
        Object.assign(preliminary, { tls, status: response.statusCode,
          type: !type || receiptTypes.has(type) ? type : 'other' });
        phase = 'response-body';
        const parts = [];
        const bodyHash = createHash('sha256');
        const rejectionStatus = isCompleteRejectionStatus(preliminary.status);
        const successSse = preliminary.status === 200 && preliminary.type === 'text/event-stream' && count(samples) && samples > 0;
        const responseLimit = preliminary.status === 200 ? cloudMaxResponseBytes : 2 * 1024 * 1024;
        let size = 0;
        let lastBytes=0;
        const touch=()=>{
          clearTimeout(progressTimer);
          progressTimer=setTimeout(()=>{phase='response-progress-timeout';response.destroy();},cloudTimeouts.progressIdleMs);
          progressTimer.unref();
        };
        const collector = successSse && streamedTranscript(samples, touch);
        const progress=collector?collector.push:preliminary.type==='text/event-stream'&&!rejectionStatus?sseProgress(touch):part=>{
          lastBytes+=part.length;
          if(lastBytes>=4096){lastBytes=0;touch();}
        };
        touch();
        for await (const part of response) {
          if (!size && part.length) preliminary.firstBodyByteMs = elapsed();
          size += part.length;
          preliminary.responseBytesObserved = size;
          if (size > responseLimit) { phase = 'response-body-limit'; throw Error(); }
          bodyHash.update(part);
          if (!collector && (!rejectionStatus || size <= cloudRejectionBytes)) parts.push(part);
          progress(part);
        }
        if (!response.complete) throw Error();
        const { responseBytesObserved, ...receipt } = preliminary;
        const details = { ...receipt, elapsedMs: elapsed(), responseBytes: size, responseSha256: bodyHash.digest('hex') };
        if (rejectionStatus) {
          const rejection = size > cloudRejectionBytes ? { diagnostic: { kind: 'detail-size-limit' }, ambiguousUsage: false } :
            projectRejection(Buffer.concat(parts), { type: details.type, workspace, credential,
              requestBody: body, headerIds: response.headersDistinct['x-request-id'] });
          resolve({ receipt: details, rejection });
        } else if (collector) {
          // Finalize after the caller records complete transport evidence.
          resolve({ receipt: details, finalTranscript: collector.finish });
        } else resolve({ bytes: Buffer.concat(parts), receipt: details });
      } catch (error) {
        response.destroy();
        reject(failure(error));
      } finally { clearTimeout(progressTimer); }
    });
    req.once('socket', socket => {
      if (socket.connecting === false) socketConnected = true;
      socket.once('connect', () => { socketConnected = true; });
      socket.once('secureConnect', () => { socketConnected = true; });
    });
    const headerTimer = setTimeout(() => { phase = 'response-header-timeout'; req.destroy(); }, cloudTimeouts.responseHeadersMs);
    headerTimer.unref();
    req.on('error', error => {
      clearTimeout(headerTimer);
      reject(failure(error));
    });
    req.setTimeout(cloudTimeouts.socketIdleMs, () => { phase = 'socket-idle-timeout'; req.destroy(); });
    req.end(body);
  });
}
