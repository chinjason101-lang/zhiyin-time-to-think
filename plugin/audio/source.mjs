import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { readFile, lstat, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, normalize, parse } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { audioDemuxers } from './audio-replay.mjs';
import { maxSamples } from './r2/scope.mjs';
import { sourceIdentity } from './r3/audio.mjs';

const exec = promisify(execFile);
const maxBytes = 12 * 1024 ** 3;
const formatArguments = ['-protocol_whitelist', 'file,pipe', '-format_whitelist', audioDemuxers];

export async function digestFile(path, signal) {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(path, { signal })) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw Error('Media exceeds the supported size');
    hash.update(chunk);
  }
  return { bytes, sha256: hash.digest('hex') };
}

function safePath(path) {
  if (!path || !isAbsolute(path) || (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(path))) {
    throw Error('A trusted absolute local media path is required');
  }
  const remainder = normalize(path).slice(parse(path).root.length);
  if (process.platform === 'win32' && /[:*?<>"|]/.test(remainder)) throw Error('Unsupported Windows media path');
  return path;
}

async function probe(path, ffprobe, signal) {
  const { stdout } = await exec(ffprobe, ['-v', 'error', ...formatArguments, '-select_streams', 'a:0',
    '-show_entries', 'stream=index,codec_name,sample_rate,start_time:format=format_name,start_time', '-of', 'json', path],
  { signal, timeout: 30000, windowsHide: true, maxBuffer: 65536 });
  const info = JSON.parse(stdout);
  assert.ok(info.streams?.length === 1 && info.streams[0].codec_name, 'Media contains no supported audio track');
  return info;
}

async function pcmExtent(ffmpeg, path, signal) {
  const stop = new AbortController();
  const child = spawn(ffmpeg, ['-v', 'error', '-nostdin', '-xerror', '-threads', '1', '-copyts', ...formatArguments, '-i', path,
    '-map', '0:a:0', '-vn', '-sn', '-dn', '-af', 'aresample=16000:async=1:first_pts=0',
    '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1'], {
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, signal: AbortSignal.any([signal, stop.signal, AbortSignal.timeout(600000)]),
  });
  let error;
  child.on('error', reason => { error = reason; });
  child.stderr.resume();
  const result = new Promise(resolve => child.once('close', resolve));
  let bytes = 0;
  try {
    for await (const block of child.stdout) {
      bytes += block.length;
      if (bytes > maxSamples * 2) throw Error('Audio exceeds the supported sample extent');
    }
    if ((await result) !== 0 || error || !bytes || bytes % 2) throw Error('Unable to verify the decoded audio extent', { cause: error });
    signal.throwIfAborted();
    return bytes / 2;
  } finally {
    if (child.exitCode === null && child.signalCode === null) stop.abort();
    await result;
  }
}

export async function prepareSource(source, { home, ffmpeg, ffprobe, signal, authorize, assetId }) {
  await authorize();
  const path = safePath(source?.path);
  const stat = await lstat(path);
  assert.ok(stat.isFile() && stat.size > 0 && stat.size <= maxBytes, 'Source is not a supported regular media file');
  const header = await digestFile(path, signal);
  if (source.sha256 !== undefined) assert.equal(header.sha256, source.sha256, 'Source differs from its authorized snapshot digest');
  const folder = join(home, 'tracks');
  await mkdir(folder, { recursive: true });
  const encoded = source.kind === 'encoded-track';
  const cachedPath = join(folder, header.sha256 + (encoded ? '.encoded' : '.mka'));
  const recipe = cachedPath + '.json';
  let prepared = await readFile(recipe, 'utf8').then(JSON.parse, error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!prepared) {
    const stage = join(folder, randomUUID());
    await mkdir(stage);
    try {
      const retained = join(stage, 'authorized-source');
      await pipeline(createReadStream(path, { signal }), createWriteStream(retained, { flags: 'wx', flush: true }), { signal });
      assert.deepEqual(await digestFile(retained, signal), header, 'Media changed during trusted acquisition');
      await authorize();
      const info = await probe(retained, ffprobe, signal);
      const track = encoded ? retained : join(stage, 'audio.mka');
      if (!encoded) {
        await exec(ffmpeg, ['-nostdin', '-v', 'error', '-xerror', '-n', '-copyts', '-start_at_zero', ...formatArguments,
          '-i', retained, '-map', '0:a:0', '-vn', '-sn', '-dn', '-map_metadata', '-1', '-map_chapters', '-1',
          '-c:a', 'copy', '-avoid_negative_ts', 'disabled', '-fflags', '+bitexact', '-f', 'matroska', track],
        { signal, timeout: 600000, windowsHide: true, maxBuffer: 65536 });
      }
      const verified = await digestFile(track, signal);
      const samples = await pcmExtent(ffmpeg, track, signal);
      prepared = { verified, samples, sourceSha256: header.sha256, sourceBytes: header.bytes,
        container: encoded ? info.format.format_name : 'matroska', primaryTrack: String(info.streams[0].index) };
      const recipeTmp = join(stage, 'recipe.json');
      await writeFile(recipeTmp, JSON.stringify(prepared) + '\n', { flag: 'wx', flush: true });
      await rename(track, cachedPath);
      await rename(recipeTmp, recipe);
    } finally { await rm(stage, { recursive: true, force: true }); }
  }
  assert.equal(prepared.sourceSha256, header.sha256);
  assert.deepEqual(await digestFile(cachedPath, signal), prepared.verified, 'Stable audio track bytes changed');
  const identity = { ...(source.identity ?? {
    platform: 'local', objectId: assetId, edition: header.sha256, part: '1', track: prepared.primaryTrack,
  }), container: prepared.container, continuous: false };
  sourceIdentity(identity);
  return {
    identity, samples: prepared.samples, cached: { path: cachedPath, verified: prepared.verified },
    origin: { kind: encoded ? 'encoded-track' : 'video-container', sha256: header.sha256, bytes: header.bytes },
  };
}
