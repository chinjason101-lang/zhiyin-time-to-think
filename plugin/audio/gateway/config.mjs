// Copyright (c) 2026 chinjason101-lang
// SPDX-License-Identifier: SUL-1.0

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { findInPath } from '../../host/runtime-config.mjs';

function existing(p) {
  return typeof p === 'string' && p.trim() && existsSync(p.trim()) ? p.trim() : undefined;
}

export const defaults = Object.freeze(JSON.parse(readFileSync(new URL('./config.json', import.meta.url), 'utf8')));
export const nodePath = existing(process.env.ZHIYIN_NODE_PATH) ?? findInPath('node.exe') ?? (/node\.exe$/i.test(process.execPath) ? process.execPath : undefined);
export const powershellPath = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
export const ffmpegPath = existing(process.env.ZHIYIN_FFMPEG_PATH) ?? findInPath('ffmpeg.exe');
export const ffprobePath = existing(process.env.ZHIYIN_FFPROBE_PATH) ??
  (ffmpegPath ? existing(join(dirname(ffmpegPath), 'ffprobe.exe')) : undefined) ??
  findInPath('ffprobe.exe');
export const ggufPath = existing(process.env.ZHIYIN_GGUF_PATH);
export const pythonPath = existing(process.env.ZHIYIN_PYTHON_PATH) ?? findInPath(['python.exe', 'python3.exe']);

export function windowsEnvironment() {
  const names = /^(systemroot|windir|comspec|path|pathext|systemdrive|programfiles(?:\(x86\))?|userprofile|appdata|localappdata|username|userdomain|temp|tmp|zhiyin_[a-z0-9_]+)$/i;
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => names.test(key)));
}
