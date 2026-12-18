import { cloudRejectionBytes } from './limits.mjs';

export const noWordsState = 'no_recognizable_words';
const noWordsDescription = '供应商未返回可识别词语';
const diagnosticLimit = cloudRejectionBytes;
const frameLimit = 64;

const labels = new Map([
  ['InvalidParameter', '参数校验未通过'],
  ['InternalError.Algo.InvalidParameter', '算法输入校验未通过'],
  ['DataInspectionFailed', '供应商内容检查未通过'],
  ['InvalidApiKey', '鉴权失败'],
  ['AccessDenied', '访问权限不足'],
  ['ModelNotFound', '模型不可用'],
  ['Throttling.RateQuota', '调用频率受限'],
  ['Arrearage', '供应商报告账户欠费或余额不足'],
]);
const safeMessages = new Map([
  ['Invalid sample rate', '采样率参数被拒绝'],
  ['Invalid audio format', '音频格式被拒绝'],
  ['ASR_RESPONSE_HAVE_NO_WORDS', noWordsDescription],
  ['Model not exist.', '指定模型不可用'],
  ['Input or output data may contain inappropriate content.', '供应商内容检查未通过'],
]);
const requestIdFormat = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?![\s\S])/i;
const codeFormat = /^[a-z][a-z0-9]{1,23}(?:[._][a-z][a-z0-9]{0,23})*(?![\s\S])/i;
const secretPrefix = /^(?:sk[._-]|ak[._-]|ltai)/i;
const codeStyle = /[a-z][A-Z]|[._]|^[A-Z][a-z]{2,23}(?![\s\S])/;
const relevantKeys = new Set(['code', 'message', 'request_id', 'requestId', 'error', 'usage']);
const usageKeys = ['duration', 'input_tokens', 'output_tokens', 'total_tokens'];
const object = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));

function duplicateEvidenceKeys(json) {
  const parents = [], duplicates = new Set();
  let preceding;
  for (const [token] of json.matchAll(/"(?:[^"\\]|\\.)*"|[{}:]/gs)) {
    if (token === '{') parents.push(new Set());
    if (token === '}') parents.pop();
    if (token === ':') {
      const key = JSON.parse(preceding);
      if (relevantKeys.has(key)) {
        const keys = parents.at(-1);
        if (keys.has(key)) duplicates.add(key);
        keys.add(key);
      }
    }
    preceding = token;
  }
  return duplicates;
}

function reflectedFields(workspace, credential, requestBody) {
  const values = [workspace, credential, ...(credential ? [Buffer.from(credential).toString('base64'),
    Buffer.from(credential).toString('base64url')] : [])].filter(Boolean).map(value => value.toLowerCase());
  return value => {
    const lower = value.toLowerCase();
    return values.some(secret => secret === lower || (secret.length >= 8 && lower.includes(secret)) ||
      (lower.length >= 8 && secret.includes(lower))) ||
      (value.length >= 12 && requestBody?.includes(value));
  };
}

// Error descriptions are selected from local text. The diagnostic never carries a provider message verbatim.
export function projectRejection(bytes, { type, workspace, credential, requestBody, headerIds } = {}) {
  let ambiguousUsage = false;
  const coarse = kind => ({ diagnostic: { kind }, ambiguousUsage });
  if (bytes.length > diagnosticLimit) return coarse('detail-size-limit');
  if (type !== 'application/json' && type !== 'text/event-stream') return coarse('unsupported-type');
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { return coarse('invalid-utf8'); }

  const reflected = reflectedFields(workspace, credential, requestBody);
  const codes = new Set(), ids = new Map(), notes = new Set(), discarded = new Set();
  let conflicting = false, hasSuccessOutput = false, noWords = false;
  const addId = value => {
    if (typeof value !== 'string' || !requestIdFormat.test(value) || reflected(value)) {
      discarded.add('request-id-shape-or-reflection');
      return;
    }
    const canonical = value.toLowerCase();
    if (!ids.has(canonical)) ids.set(canonical, value);
  };
  function consume(json) {
    let row;
    try { row = JSON.parse(json); } catch { return false; }
    if (!object(row)) return false;
    const duplicates = duplicateEvidenceKeys(json);
    conflicting ||= duplicates.size > 0;
    ambiguousUsage ||= duplicates.has('usage') || duplicates.has('error');
    for (const part of object(row.error) ? [row, row.error] : [row]) {
      hasSuccessOutput ||= part.output != null;
      noWords ||= part.code === 'CLIENT_ERROR' && part.message === 'ASR_RESPONSE_HAVE_NO_WORDS';
      if (part.usage != null && (!object(part.usage) || !usageKeys.every(key => part.usage[key] === 0) ||
          Object.keys(part.usage).length !== usageKeys.length)) {
        ambiguousUsage = true;
      }
      if (Object.hasOwn(part, 'code')) {
        const value = part.code;
        if (typeof value === 'string' && value.length <= 64 && codeFormat.test(value) &&
            (labels.has(value) || codeStyle.test(value)) && !secretPrefix.test(value) && !reflected(value)) codes.add(value);
        else discarded.add('code-shape-or-reflection');
      }
      if (Object.hasOwn(part, 'request_id')) addId(part.request_id);
      if (Object.hasOwn(part, 'requestId')) addId(part.requestId);
      if (Object.hasOwn(part, 'message')) {
        if (safeMessages.has(part.message)) notes.add(safeMessages.get(part.message));
        else discarded.add('unrecognized-provider-message');
      }
    }
    return true;
  }

  if (type === 'application/json') {
    if (!consume(text)) return coarse('invalid-structure');
  } else {
    const frames = text.replace(/\r\n?/g, '\n').split('\n\n');
    const tail = frames.pop();
    let stopped = false;
    for (const frame of frames.slice(0, frameLimit)) {
      const data = frame.split('\n').filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).replace(/^ /, '')).join('\n');
      if (!data) continue;
      if (stopped) return coarse('event-after-sse-done');
      if (data === '[DONE]') stopped = true;
      else if (!consume(data)) return coarse('invalid-structure');
    }
    if (frames.length > frameLimit) return coarse('frame-limit');
    if (tail.trim()) return coarse('unclosed-frame');
  }
  // The native endpoint documents request_id in the body. A header can corroborate it, not establish it.
  if (ids.size && headerIds) {
    if (headerIds.length !== 1) return coarse('conflicting-evidence');
    addId(headerIds[0]);
  }
  if (conflicting || ids.size > 1 || codes.size > 1 || notes.size > 1) return coarse('conflicting-evidence');
  const [code] = codes, [providerRequestId] = ids.values(), [note] = notes;
  const description = note ?? labels.get(code);
  const condition = noWords && !ambiguousUsage && !hasSuccessOutput && code === 'CLIENT_ERROR' &&
    note === noWordsDescription && providerRequestId && discarded.size === 0 ? noWordsState : undefined;
  return { diagnostic: { kind: code ? 'classified' : 'unclassified', ...(code && { code }),
    ...(providerRequestId && { providerRequestId }), ...(description && { description }),
    ...(discarded.size && { discardedFields: [...discarded].sort() }) }, ambiguousUsage, ...(condition && { condition }) };
}

export function hasNoWordsDiagnostic(diagnostic) {
  return diagnostic?.kind === 'classified' && diagnostic.code === 'CLIENT_ERROR' &&
    diagnostic.description === noWordsDescription && requestIdFormat.test(diagnostic.providerRequestId ?? '') &&
    diagnostic.discardedFields === undefined;
}
