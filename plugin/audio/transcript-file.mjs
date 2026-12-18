// Copyright 2026 SAOS-3624 (original work, Apache-2.0)
// Derived and modified by chinjason101-lang (Zhiyin · Time to Think) from dsh-video-storyboard 0.8.5 (src/storyboard/transcript-file.js).
// SPDX-License-Identifier: Apache-2.0

export function parseTimecode(raw) {
  const s = String(raw).trim().replace(',', '.');
  const parts = s.split(':');
  if (parts.length === 3) {
    const [h, m, sec] = parts;
    return Number(h) * 3600 + Number(m) * 60 + Number(sec);
  }
  if (parts.length === 2) {
    const [m, sec] = parts;
    return Number(m) * 60 + Number(sec);
  }
  const n = Number(parts[0]);
  return Number.isFinite(n) ? n : NaN;
}
