// Copyright (c) 2026 chinjason101-lang
// SPDX-License-Identifier: SUL-1.0

const minCharsForAnomaly = 24;

function stripIgnorable(text) {
  return Array.from(String(text ?? '').replace(/[\s\p{P}\p{S}]+/gu, ''));
}

function longestUnitRun(chars, maxUnit = 4) {
  let best = { unitLength: 0, repeatCount: 0, coveredChars: 0, unit: '' };
  const n = chars.length;
  for (let unitLen = 1; unitLen <= maxUnit && unitLen * 2 <= n; unitLen++) {
    for (let i = 0; i + unitLen * 2 <= n; ) {
      let repeats = 1;
      while (i + (repeats + 1) * unitLen <= n) {
        let same = true;
        for (let k = 0; k < unitLen; k++) {
          if (chars[i + k] !== chars[i + repeats * unitLen + k]) { same = false; break; }
        }
        if (!same) break;
        repeats++;
      }
      const covered = repeats * unitLen;
      if (covered > best.coveredChars || (covered === best.coveredChars && repeats > best.repeatCount)) {
        best = { unitLength: unitLen, repeatCount: repeats, coveredChars: covered, unit: chars.slice(i, i + unitLen).join('') };
      }
      i += repeats > 1 ? covered : 1;
    }
  }
  return best;
}

/**
 * Conservative, model-agnostic detector for ASR autoregressive repetition loops
 * (e.g. FireRedASR2-AED emitting 400+ identical tokens on non-speech/laughter).
 *
 * Intentionally avoids false positives on natural human repetition such as
 * "哈哈哈", "好好好", "对对对", or short emphatic phrases (< 24 content chars).
 */
export function detectRepetitionAnomaly(text, { durationSeconds, alignment } = {}) {
  const chars = stripIgnorable(text);
  const total = chars.length;
  if (total < minCharsForAnomaly) return { anomalous: false, contentChars: total };

  const run = longestUnitRun(chars, 4);
  const coverage = run.coveredChars / total;
  const uniqueChars = new Set(chars).size;
  const uniqueRatio = uniqueChars / total;
  const charsPerSecond = Number.isFinite(durationSeconds) && durationSeconds > 0 ? total / durationSeconds : undefined;

  if (run.repeatCount >= 16 && coverage >= 0.8) {
    return {
      anomalous: true,
      reason: 'extreme-ngram-repetition',
      contentChars: total,
      uniqueChars,
      unitLength: run.unitLength,
      repeatCount: run.repeatCount,
      coverage: Number(coverage.toFixed(4)),
      ...(charsPerSecond !== undefined && { charsPerSecond: Number(charsPerSecond.toFixed(2)) }),
      ...(alignment && { alignment }),
    };
  }

  if (total >= 48 && ((uniqueChars <= 3 && coverage >= 0.7) ||
      (charsPerSecond !== undefined && charsPerSecond > 15 && uniqueRatio < 0.12 && coverage >= 0.6))) {
    return {
      anomalous: true,
      reason: 'low-entropy-repetition-loop',
      contentChars: total,
      uniqueChars,
      unitLength: run.unitLength,
      repeatCount: run.repeatCount,
      coverage: Number(coverage.toFixed(4)),
      ...(charsPerSecond !== undefined && { charsPerSecond: Number(charsPerSecond.toFixed(2)) }),
      ...(alignment && { alignment }),
    };
  }

  return {
    anomalous: false,
    contentChars: total,
    uniqueChars,
    coverage: Number(coverage.toFixed(4)),
    ...(charsPerSecond !== undefined && { charsPerSecond: Number(charsPerSecond.toFixed(2)) }),
  };
}

export function isRepetitionAnomalyRow(row) {
  if (!row || row.status !== 'speech' || typeof row.text !== 'string') return false;
  if (Array.isArray(row.qualityFlags) && row.qualityFlags.includes('asr_repetition_anomaly')) return true;
  const durationSeconds = Number.isSafeInteger(row.from) && Number.isSafeInteger(row.to) && row.to > row.from
    ? (row.to - row.from) / 16000 : undefined;
  return detectRepetitionAnomaly(row.text, { durationSeconds, alignment: row.alignment }).anomalous;
}

export function formatRepetitionAnomalyPlaceholder(row) {
  const chars = Array.from(String(row?.text ?? '')).length;
  return `[疑似ASR重复幻觉：原窗口产出 ${chars} 字高度重复字符，已自动折叠保留原轴区间，请勿视为有效口播内容]`;
}
