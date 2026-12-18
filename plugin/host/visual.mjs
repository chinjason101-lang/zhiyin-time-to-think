import { lstat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { probeVideo } from '../upstream/probe.js';
import { scanShots, suppressClose } from '../upstream/scan.js';
import { capToOneSheet, resolveCuts } from '../upstream/cuts.js';
import { openFrameTap, predictCuts, liquidDecision } from '../upstream/shadow.js';
import {
  AUTO_CANDIDATES, BIN_COST, STRATEGIES, applyMarkBoost, applyStrategy, fitCanvas,
  framesFromBounds, integralMarks, levelAt, levelCurve, needsTimeFloor, pickAutoStrategy,
  resolveStrategy, splitStaticShots,
} from '../upstream/tiers.js';
import { solve, toRects } from '../upstream/pack.js';
import { extractFrameWithFallback } from '../upstream/frames.js';
import { composePacked, encodePngBuffer } from '../upstream/sheet.js';
import { mediaIdentity } from './util.mjs';

const visualModel = fileURLToPath(new URL('../upstream/lnn-model.json', import.meta.url));
const maxWindow = 120;
const maxFrames = 16;
const maxSheets = 4;

export async function verifyVisualSource(source, signal) {
  signal?.throwIfAborted();
  if (source?.kind === 'encoded-track') throw Error('当前任务只取得音轨，未取得有权限的视觉轨。');
  const path = source?.path;
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('://') ||
      (process.platform === 'win32' && (!/^[A-Za-z]:[\\/]/u.test(path) || path.slice(2).includes(':'))) ||
      !/^[a-f0-9]{64}$/u.test(source.sha256 ?? '')) throw Error('无可信本机视频快照');
  const info = await lstat(path);
  if (!info.isFile() || (source.bytes !== undefined && info.size !== source.bytes) ||
      await mediaIdentity(path) !== source.sha256) throw Error('任务的视频快照已变化');
  signal?.throwIfAborted();
}

function interval(options, duration) {
  const start = options.from ?? 0;
  const segment = options.segment ?? 30;
  if (!Number.isFinite(start) || start < 0 || start >= duration ||
      !Number.isFinite(segment) || segment <= 0 || segment > maxWindow) {
    throw Error('选择有效的原轴窗口，每次最长 120 秒');
  }
  const requested = options.to ?? Math.min(duration, start + segment);
  if (!Number.isFinite(requested) || requested <= start || requested > duration + 0.001 || requested - start > maxWindow) {
    throw Error('选择有效的原轴窗口，每次最长 120 秒');
  }
  return [start, Math.min(duration, requested)];
}

function limit(value, fallback, maximum, label) {
  if (value === undefined) return fallback;
  if (value === 0) return maximum;
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw Error(label);
  return value;
}

function geometry(cells, curve, from, canvas, requested, zoom) {
  const tiers = zoom ? cells.map(() => Math.ceil(Math.sqrt(cells.length))) :
    applyMarkBoost(cells.map(cell => levelAt(curve, cell.t - from)), cells);
  const choices = requested === 'auto' ? AUTO_CANDIDATES : [requested];
  const candidates = choices.map(name => {
    const layout = solve(applyStrategy(tiers, name), { binCost: BIN_COST[name] });
    const rects = toRects(layout.cells, canvas);
    return {
      name, layout, bins: layout.bins, frames: cells.length,
      minW: Math.min(...rects.map(rect => rect.pw)), minH: Math.min(...rects.map(rect => rect.ph)),
    };
  });
  const active = requested === 'auto' ? pickAutoStrategy(candidates) : requested;
  return candidates.find(row => row.name === active);
}

export async function renderSelection(source, options, bins, signal) {
  await verifyVisualSource(source, signal);
  const zoom = options.zoom === true;
  const wanted = resolveStrategy(options.strategy ?? (zoom ? 'full' : 'auto'));
  if (wanted !== 'auto' && !Object.hasOwn(STRATEGIES, wanted)) throw Error('未识别的分镜策略');
  const pick = options.pick ?? 'mid';
  const burn = options.burn ?? 'index';
  if (!['mid', 'sharp', 'thumb'].includes(pick) || !['index', 'none'].includes(burn)) throw Error('未识别的取帧或编号方式');
  const frameCap = limit(options.maxFrames, zoom ? 4 : 8, maxFrames, 'maxFrames 取 0–16');
  const sheetCap = limit(options.maxSheets, zoom ? 1 : maxSheets, maxSheets, 'maxSheets 取 0–4');
  const cutStrategy = wanted === 'auto' ? undefined : wanted;
  const scanGap = options.scanGap ?? STRATEGIES[cutStrategy]?.defaultScanGap ?? 0;
  const integral = options.integral ?? true;
  const equivSeconds = options.integralSeconds ?? 6;
  if (!Number.isFinite(scanGap) || scanGap < 0 || scanGap > 120 || typeof integral !== 'boolean' ||
      !Number.isFinite(equivSeconds) || equivSeconds < 1 || equivSeconds > 30 ||
      (options.cutFloor !== undefined && (!Number.isSafeInteger(options.cutFloor) || options.cutFloor < 0 || options.cutFloor > 255))) {
    throw Error('切点间隔、敏感度或积分参数无效');
  }

  const info = await probeVideo(source.path, { ffprobePath: bins.ffprobe, timeoutMs: 15000 });
  const offset = source.offset ?? 0;
  const local = offset ? { ...options, from: options.from-offset, to: options.to-offset } : options;
  const [start, end] = interval(local, info.duration);
  const duration = end - start;
  const tap = await openFrameTap({ modelPath: visualModel, fps: info.fps });
  const scan = await scanShots({
    input: source.path, fps: info.fps, start, end, ffmpegPath: bins.ffmpeg, signal,
    onFrame: options.cutFloor === undefined ? tap.onFrame : undefined, minGap: scanGap,
    scoreMode: 'mc', cutFloor: options.cutFloor,
  });
  let cuts = resolveCuts({
    scan, scanMode: 'mc', fps: info.fps, winStart: start, winDur: duration, strategy: cutStrategy, capGap: scanGap,
    prints: scan.prints, means: scan.means,
  }).cuts;
  let algorithm = 'hsv';
  const matrix = tap.result();
  if (tap.md && matrix?.n >= 2) {
    try {
      const prediction = await predictCuts({
        input: source.path, fps: info.fps, start, end, ffmpegPath: bins.ffmpeg, signal, md: tap.md, tapped: matrix,
      });
      if (liquidDecision({ cutsHsv: cuts.length, cutsLiquid: prediction.predCuts.length }).accept) {
        const absolute = prediction.pred.map(({ t, score }) => ({ t: t + start, score }));
        cuts = capToOneSheet(suppressClose(absolute, scanGap), { strategy: cutStrategy, capGap: scanGap }).cuts;
        algorithm = 'lnn';
      }
    } catch { signal?.throwIfAborted(); }
  }
  const absoluteCuts = cuts.map(({ t }) => t).filter(t => t > start && t < end);
  const marks = integral && !STRATEGIES[cutStrategy]?.noIntegral ?
    integralMarks({ duration, start, series: scan.stats, cuts: absoluteCuts, fps: info.fps, equivSeconds }) : [];
  const curve = levelCurve({ duration, fps: info.fps, cuts: absoluteCuts.map(t => t - start) });
  const canvas = fitCanvas(info.aspect, { maxSide: zoom ? 1500 : 960, budget: zoom ? 1200000 : 800000 });
  let maximum = frameCap;
  let cells, plan;
  do {
    cells = framesFromBounds({ duration, start, cuts: absoluteCuts, marks, maxFrames: maximum });
    if (zoom && cells.length < Math.min(4, maximum)) {
      const cap = Math.min(4, maximum, Math.max(1, Math.floor(duration * info.fps)));
      if (cap > cells.length) cells = splitStaticShots(cells, { maxSec: duration / cap, cap });
    } else if (!zoom && !STRATEGIES[cutStrategy]?.noIntegral && needsTimeFloor({ segs: cells, duration })) {
      cells = splitStaticShots(cells, { cap: maximum });
    }
    plan = geometry(cells, curve, start, canvas, wanted, zoom);
    if (plan.bins > sheetCap) maximum = Math.max(1, Math.floor(cells.length * sheetCap / plan.bins));
  } while (plan.bins > sheetCap);

  const rects = toRects(plan.layout.cells, canvas);
  const index = rects.map(rect => ({
    ...cells[rect.index - 1], cellId: rect.index, sheet: rect.bin + 1, width: rect.pw, height: rect.ph,
  }));
  const sheets = [];
  if (options.dryRun !== true) {
    for (let bin = 0; bin < plan.bins; bin++) {
      const group = rects.filter(rect => rect.bin === bin);
      const frames = [];
      for (const rect of group) {
        signal?.throwIfAborted();
        const cell = cells[rect.index - 1];
        const frame = await extractFrameWithFallback({
          input: source.path, at: cell.t, dur: cell.to - cell.from,
          cellW: rect.pw, cellH: rect.ph, ffmpegPath: bins.ffmpeg, pick,
        });
        frames.push({ ...frame, w: rect.pw });
      }
      const sheet = composePacked({ frames, rects: group, width: canvas.width, height: canvas.height, burn });
      sheets.push(await encodePngBuffer(sheet.buffer, sheet.width, sheet.height, { ffmpegPath: bins.ffmpeg }));
    }
  }
  signal?.throwIfAborted();
  const original = value => Math.round((value+offset)*1e9)/1e9;
  const cellsOnAxis = offset ? index.map(cell => ({ ...cell, from:original(cell.from),
    to:original(cell.to), t:original(cell.t) })) : index;
  return { sheets, cells: cellsOnAxis, algorithm, strategy: plan.name,
    window: { from: offset ? original(start) : start, to: offset ? original(end) : end },
    cuts: offset ? absoluteCuts.map(original) : absoluteCuts, sheetCount: plan.bins };
}
