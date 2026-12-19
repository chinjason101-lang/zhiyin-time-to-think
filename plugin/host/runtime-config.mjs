// Copyright (c) 2026 chinjason101-lang
// SPDX-License-Identifier: SUL-1.0

import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

const expectedGgufSize = 4731743648;
const nativeRuntimeFiles = Object.freeze(['opt0c_native.exe', 'libomp.dll', 'libc++.dll', 'libunwind.dll']);
const defaultEnabledSites = Object.freeze(['local', 'bilibili', 'youtube']);

function existingFile(candidate) {
  if (typeof candidate !== 'string' || !candidate.trim()) return undefined;
  const full = resolve(candidate.trim());
  if (!isAbsolute(full)) return undefined;
  try {
    return statSync(full).isFile() ? full : undefined;
  } catch {
    return undefined;
  }
}

function existingDir(candidate) {
  if (typeof candidate !== 'string' || !candidate.trim()) return undefined;
  const full = resolve(candidate.trim());
  if (!isAbsolute(full)) return undefined;
  try {
    return statSync(full).isDirectory() ? full : undefined;
  } catch {
    return undefined;
  }
}

export function findInPath(names, extraDirs = []) {
  const list = Array.isArray(names) ? names : [names];
  const pathDirs = (process.env.PATH ?? process.env.Path ?? '')
    .split(process.platform === 'win32' ? ';' : ':')
    .map(entry => entry.trim().replace(/^"|"$/g, ''))
    .filter(Boolean);
  for (const dir of [...pathDirs, ...extraDirs.filter(Boolean)]) {
    for (const name of list) {
      const hit = existingFile(join(dir, name));
      if (hit) return hit;
    }
  }
  return undefined;
}

export function readUserConfig(dataRoot) {
  if (typeof dataRoot !== 'string' || !isAbsolute(dataRoot)) return {};
  const file = join(dataRoot, 'config.json');
  if (!existsSync(file)) return {};
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 2 || stat.size > 65536) return {};
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function windowsCommonDirs(kind) {
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const localAppData = process.env.LOCALAPPDATA || '';
  const appData = process.env.APPDATA || '';
  const userProfile = process.env.USERPROFILE || '';
  const wingetPkgRoot = localAppData ? join(localAppData, 'Microsoft', 'WinGet', 'Packages') : '';
  const shallowWingetBins = prefixRegex => {
    if (!wingetPkgRoot || !existingDir(wingetPkgRoot)) return [];
    const hits = [];
    try {
      for (const pkg of readdirSync(wingetPkgRoot, { withFileTypes: true })) {
        if (!pkg.isDirectory() || !prefixRegex.test(pkg.name)) continue;
        const pkgDir = join(wingetPkgRoot, pkg.name);
        hits.push(pkgDir);
        try {
          for (const sub of readdirSync(pkgDir, { withFileTypes: true })) {
            if (!sub.isDirectory()) continue;
            const subDir = join(pkgDir, sub.name);
            hits.push(subDir, join(subDir, 'bin'));
          }
        } catch {}
      }
    } catch {}
    return hits;
  };
  const pythonScriptsDirs = () => {
    const dirs = [];
    for (const root of [localAppData && join(localAppData, 'Programs', 'Python'), appData && join(appData, 'Python')]) {
      if (!root || !existingDir(root)) continue;
      try {
        for (const entry of readdirSync(root, { withFileTypes: true })) {
          if (entry.isDirectory() && /^Python3/i.test(entry.name)) dirs.push(join(root, entry.name, 'Scripts'));
        }
      } catch {}
    }
    return dirs;
  };
  if (kind === 'pwsh') {
    return [
      join(programFiles, 'PowerShell', '7'),
      join(programFiles, 'PowerShell', '7-preview'),
      join(programFilesX86, 'PowerShell', '7'),
      localAppData && join(localAppData, 'Microsoft', 'WindowsApps'),
    ];
  }
  if (kind === 'ffmpeg') {
    return [
      localAppData && join(localAppData, 'Microsoft', 'WinGet', 'Links'),
      ...shallowWingetBins(/^(?:Gyan|BtbN)\.FFmpeg/i),
      userProfile && join(userProfile, 'scoop', 'shims'),
      userProfile && join(userProfile, '.local', 'bin'),
      'C:\\ProgramData\\chocolatey\\bin',
      join(programFiles, 'FFmpeg', 'bin'),
      'C:\\ffmpeg\\bin',
    ];
  }
  if (kind === 'yt-dlp') {
    return [
      localAppData && join(localAppData, 'Microsoft', 'WinGet', 'Links'),
      ...shallowWingetBins(/^yt-dlp\.yt-dlp/i),
      userProfile && join(userProfile, 'scoop', 'shims'),
      userProfile && join(userProfile, '.local', 'bin'),
      ...pythonScriptsDirs(),
      'C:\\ProgramData\\chocolatey\\bin',
    ];
  }
  if (kind === 'python') {
    return [
      localAppData && join(localAppData, 'Programs', 'Python', 'Python312'),
      join(programFiles, 'Python312'),
      'C:\\Python312',
    ];
  }
  return [];
}

function dshPortableRuntimeDirs(dataRoot, pattern) {
  if (typeof dataRoot !== 'string' || !isAbsolute(dataRoot)) return [];
  const dshHome = dirname(dataRoot);
  const runtimeDir = join(dshHome, 'local-plugins', 'runtime');
  if (!existingDir(runtimeDir)) return [];
  const dirs = [runtimeDir];
  try {
    const subs = readdirSync(runtimeDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && pattern.test(entry.name))
      .map(entry => join(runtimeDir, entry.name))
      .sort()
      .reverse();
    for (const sub of subs) {
      dirs.push(sub, join(sub, 'bin'));
    }
  } catch {}
  return dirs;
}

function dshPortablePwshDirs(dataRoot) {
  return dshPortableRuntimeDirs(dataRoot, /^powershell/i);
}

export function discoverPwsh(explicit, dataRoot) {
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
  const fromEnv = existingFile(process.env.ZHIYIN_PWSH_PATH);
  if (fromEnv) return fromEnv;
  return findInPath('pwsh.exe', [...windowsCommonDirs('pwsh'), ...dshPortablePwshDirs(dataRoot)]);
}

export function resolveRuntimeConfig({ dataRoot, pluginRoot, config = {} } = {}) {
  const user = readUserConfig(dataRoot);
  const bins = user.bins && typeof user.bins === 'object' ? user.bins : {};
  const localAsrCfg = user.localAsr && typeof user.localAsr === 'object' ? user.localAsr : {};
  const networkCfg = user.network && typeof user.network === 'object' ? user.network : {};

  const ffmpeg = existingFile(config.ffmpegPath) ?? existingFile(process.env.ZHIYIN_FFMPEG_PATH) ??
    existingFile(bins.ffmpeg) ?? findInPath('ffmpeg.exe', [...windowsCommonDirs('ffmpeg'), ...dshPortableRuntimeDirs(dataRoot, /^ffmpeg/i)]);
  const ffprobe = existingFile(config.ffprobePath) ?? existingFile(process.env.ZHIYIN_FFPROBE_PATH) ??
    existingFile(bins.ffprobe) ?? (ffmpeg && existingFile(join(dirname(ffmpeg), 'ffprobe.exe'))) ??
    findInPath('ffprobe.exe', [...windowsCommonDirs('ffmpeg'), ...dshPortableRuntimeDirs(dataRoot, /^ffmpeg/i)]);
  const ytDlp = existingFile(config.ytDlpPath) ?? existingFile(process.env.ZHIYIN_YT_DLP_PATH) ??
    existingFile(bins.ytDlp) ?? findInPath('yt-dlp.exe', [...windowsCommonDirs('yt-dlp'), ...dshPortableRuntimeDirs(dataRoot, /^yt-dlp/i)]);
  const pwsh = config.pwshPath !== undefined ? config.pwshPath :
    (existingFile(process.env.ZHIYIN_PWSH_PATH) ?? existingFile(bins.pwsh) ??
      findInPath('pwsh.exe', [...windowsCommonDirs('pwsh'), ...dshPortablePwshDirs(dataRoot)]));
  const node = existingFile(config.nodePath) ?? existingFile(process.env.ZHIYIN_NODE_PATH) ??
    existingFile(bins.node) ?? findInPath('node.exe', [join(process.env.ProgramFiles || 'C:\\Program Files','nodejs'), ...dshPortableRuntimeDirs(dataRoot,/^node/i)]) ?? (existingFile(process.execPath) && /node\.exe$/i.test(process.execPath) ? process.execPath : undefined);
  const powershell = existingFile(config.powershellPath) ??
    existingFile(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')) ??
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';

  const localAsrRoot = existingDir(config.localAsrRoot) ?? existingDir(process.env.ZHIYIN_LOCAL_ASR_ROOT) ??
    existingDir(localAsrCfg.root) ?? (dataRoot ? join(dataRoot, 'local-asr') : undefined);
  const python = existingFile(config.pythonPath) ?? existingFile(process.env.ZHIYIN_PYTHON_PATH) ??
    existingFile(localAsrCfg.python) ?? existingFile(bins.python) ??
    (localAsrRoot && existingFile(join(localAsrRoot, 'venv', 'Scripts', 'python.exe'))) ??
    findInPath(['python.exe', 'python3.exe'], windowsCommonDirs('python'));
  const venvSitePackages = existingDir(localAsrCfg.venvSitePackages) ??
    existingDir(process.env.ZHIYIN_LOCAL_ASR_VENV) ??
    (localAsrRoot && existingDir(join(localAsrRoot, 'venv', 'Lib', 'site-packages')));
  const fireredSourceDir = existingDir(localAsrCfg.fireredSourceDir) ??
    existingDir(process.env.ZHIYIN_FIRERED_SOURCE_DIR) ??
    (localAsrRoot && existingDir(join(localAsrRoot, 'source', 'FireRedASR2S')));
  const fireredAedDir = existingDir(localAsrCfg.fireredAedDir) ??
    existingDir(process.env.ZHIYIN_FIRERED_AED_DIR) ??
    (localAsrRoot && existingDir(join(localAsrRoot, 'models', 'FireRedASR2-AED')));
  const fireredVadDir = existingDir(localAsrCfg.fireredVadDir) ??
    existingDir(process.env.ZHIYIN_FIRERED_VAD_DIR) ??
    (localAsrRoot && existingDir(join(localAsrRoot, 'models', 'FireRedVAD', 'VAD')));
  const gguf = existingFile(config.ggufPath) ?? existingFile(process.env.ZHIYIN_GGUF_PATH) ??
    existingFile(localAsrCfg.gguf) ??
    (localAsrRoot && existingFile(join(localAsrRoot, 'models', 'firered-aed-fp32.gguf')));
  const nativeDir = [
    existingDir(config.nativeDir),
    existingDir(process.env.ZHIYIN_NATIVE_DIR),
    existingDir(localAsrCfg.nativeDir),
    localAsrRoot && existingDir(join(localAsrRoot, 'native')),
    pluginRoot && existingDir(join(pluginRoot, 'audio', 'gateway', 'native')),
  ].find(dir => dir && nativeRuntimeFiles.every(file => existingFile(join(dir, file))));

  // Network transport mode: direct by default; optional local loopback CONNECT proxy when explicitly configured.
  const rawProxyPort = config.proxyPort ??
    (process.env.ZHIYIN_PROXY_PORT ? Number(process.env.ZHIYIN_PROXY_PORT) : undefined) ??
    (networkCfg.mode === 'proxy' ? networkCfg.proxyPort : undefined);
  const proxyPort = Number.isInteger(rawProxyPort) && rawProxyPort >= 1 && rawProxyPort <= 65535 ? rawProxyPort : undefined;
  const networkMode = config.networkMode ?? process.env.ZHIYIN_NETWORK_MODE ?? networkCfg.mode ?? (proxyPort ? 'proxy' : 'direct');

  const enabledSites = Array.isArray(config.enabledSites) ? config.enabledSites
    : Array.isArray(user.enabledSites) ? user.enabledSites
    : defaultEnabledSites;

  const localAsr = probeLocalAsr({
    enabled: localAsrCfg.enabled !== false,
    python, venvSitePackages, fireredSourceDir, fireredAedDir, fireredVadDir, gguf, nativeDir,
  });

  return Object.freeze({
    bins: Object.freeze({ ffmpeg, ffprobe, ytDlp, pwsh, node, powershell, python }),
    network: Object.freeze({ mode: networkMode === 'direct' ? 'direct' : networkMode === 'proxy' && proxyPort ? 'proxy' : 'invalid', proxyPort }),
    localAsr,
    localAsrRoot,
    enabledSites: Object.freeze([...enabledSites]),
    userConfigPath: dataRoot ? join(dataRoot, 'config.json') : undefined,
  });
}

export function probeLocalAsr({
  enabled = true, python, venvSitePackages, fireredSourceDir, fireredAedDir, fireredVadDir, gguf, nativeDir,
} = {}) {
  if (!enabled) {
    return Object.freeze({ ready: false, mode: 'disabled', missing: Object.freeze(['disabled-by-config']),
      paths: Object.freeze({ python, venvSitePackages, fireredSourceDir, fireredAedDir, fireredVadDir, gguf, nativeDir }) });
  }
  const missing = [];
  if (!existingFile(python)) missing.push('python');
  if (!existingDir(venvSitePackages)) missing.push('python-venv');
  if (!existingDir(fireredSourceDir) || !existingFile(join(fireredSourceDir, 'fireredasr2s', 'fireredasr2', 'asr.py'))) missing.push('fireredasr2s-source');
  if (!existingDir(fireredAedDir) || !existingFile(join(fireredAedDir, 'dict.txt')) || !existingFile(join(fireredAedDir, 'cmvn.ark')) ||
      !existingFile(join(fireredAedDir, 'train_bpe1000.model'))) missing.push('firered-tokenizer');
  if (!existingDir(fireredVadDir) || !existingFile(join(fireredVadDir, 'model.pth.tar')) || !existingFile(join(fireredVadDir, 'cmvn.ark'))) missing.push('firered-vad');
  const hasNative = Boolean(nativeDir && nativeRuntimeFiles.every(file => existingFile(join(nativeDir, file))));
  let hasGguf = false;
  if (existingFile(gguf)) {
    try { hasGguf = statSync(gguf).size === expectedGgufSize; } catch { hasGguf = false; }
  }
  if (!hasNative) missing.push('native-runtime-binaries');
  if (!hasGguf) missing.push('firered-aed-fp32.gguf');

  const ready = missing.length === 0;
  return Object.freeze({
    ready,
    mode: ready ? 'crisp-native' : 'unavailable',
    missing: Object.freeze(missing),
    paths: Object.freeze({ python, venvSitePackages, fireredSourceDir, fireredAedDir, fireredVadDir, gguf, nativeDir }),
  });
}
