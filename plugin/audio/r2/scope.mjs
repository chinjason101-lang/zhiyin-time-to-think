import { bindManifest } from '../l0.mjs';

export const sampleRate = 16000;
export const maxSamples = 3 * 3600 * sampleRate;

// Accept the existing {from,to} chapter/range shape on the media sample axis.
export function analysisRanges(mediaSamples, requested = [{ from: 0, to: mediaSamples }]) {
  if (!Number.isSafeInteger(mediaSamples) || mediaSamples < 1 || !Array.isArray(requested) || !requested.length) {
    throw new Error('Invalid media or selected ranges');
  }
  const ranges = [];
  for (const { from, to } of [...requested].sort((a, b) => a.from - b.from)) {
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to <= from || to > mediaSamples) {
      throw new Error('Invalid selected range');
    }
    const tail = ranges.at(-1);
    if (tail && from <= tail.to) tail.to = Math.max(tail.to, to);
    else ranges.push({ from, to });
  }
  const samples = ranges.reduce((total, { from, to }) => total + to - from, 0);
  if (samples > maxSamples) throw new Error('Selected media exceeds three hours');
  return ranges;
}

// Use existing L0 evidence and cursor behavior. ASR missing outside the selection
// is neither processed nor sent. Missing/failed inside any selected interval blocks delivery.
export function selectedEvidence(manifest, actor, requested, {allowIncomplete=false}={}) {
  const reader = bindManifest(manifest, actor);
  const ranges = analysisRanges(manifest.media.samples, requested);
  let incomplete=false;
  for (const { from, to } of ranges) {
    let cursor = from;
    for (const row of manifest.entries) {
      if (row.to <= from || row.from >= to) continue;
      if (row.from > cursor || row.status === 'missing' || row.status === 'failed') incomplete=true;
      cursor = Math.max(cursor, row.to);
    }
    if (cursor < to) incomplete=true;
  }
  if(incomplete&&!allowIncomplete)throw new Error('Selected evidence incomplete');
  return { ranges, coverage: incomplete?'incomplete-selected':manifest.source.kind === 'asr' ? 'complete-selected' : reader.coverage,
    page(index, options = {}) {
      if (!ranges[index]) throw new Error('Unknown selected range');
      const { cursor, budget, overlap } = options;
      return { ...reader.page({ ...ranges[index], cursor, budget, overlap }), selection: ranges[index] };
    } };
}
