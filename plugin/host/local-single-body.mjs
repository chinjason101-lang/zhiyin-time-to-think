import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { link, lstat, mkdir, open, readFile, realpath, statfs, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { analysisRanges } from '../audio/r2/scope.mjs';
import { openManifest, sha256 } from '../audio/l0.mjs';
import { videoPieceOwner } from '../audio/task-owner.mjs';
import { sourceIdentity } from '../audio/r3/audio.mjs';
import { writeJson } from '../audio/r3/pipeline.mjs';
import { digestFile } from '../audio/source.mjs';
import { MediaAccessDenied } from '../audio/r3/transport.mjs';
import { verifyIndependentAudio } from '../sources/public-source.mjs';
import { maxTrackBytes } from '../sources/whole-track.mjs';
import { VideoSourceError } from '../sources/index.mjs';
import { publicAudioStreamReceipt, verifyPublicAudioResult } from './media-stream.mjs';

const fail = code => new VideoSourceError(code);
const samePath = (a, b) => resolve(a).toLowerCase() === resolve(b).toLowerCase();
const mediaName = 'verified-track.media';
const partName = 'owned-track.part';
const lost = ['media-unexpected-http-200', 'media-unexpected-http-416'];
const readerChunkBytes = 64 * 1024;
const activeDirectories = new Set();

export function localSingleBodyBinding(owner, receipt, authorizationVersion) {
  if (typeof authorizationVersion !== 'string' || !/^[^\u0000-\u001f]{1,256}$/u.test(authorizationVersion)) {
    throw fail('media-local-stream-claim-invalid');
  }
  return sha256(JSON.stringify([videoPieceOwner(owner), authorizationVersion, sourceIdentity(receipt.identity),
    receipt.schema, receipt.processingVersion, receipt.sampleRate, receipt.origin,
    receipt.bytes, receipt.samples, receipt.etag, receipt.encodedSha256, receipt.pcm16Sha256]));
}

function verifyLocalResult(receipt, result) {
  verifyPublicAudioResult({ mode: 'stream', receipt }, result);
  let at = 0;
  for (const row of result.manifest.entries ?? []) {
    if (row.from !== at || row.to <= at || ['missing', 'failed'].includes(row.status)) break;
    at = row.to;
  }
  if (result.manifest.coverage !== 'complete' || at !== receipt.samples) throw fail('media-stream-evidence-mismatch');
}

async function inspect(path) {
  return lstat(path).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
}

async function removePart(path) {
  const info = await inspect(path);
  if (!info) return;
  if (!info.isFile() || info.isSymbolicLink()) throw fail('media-local-stream-private-path-invalid');
  await unlink(path);
}

function processIsAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) throw fail('media-local-stream-claim-invalid');
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}

export async function runLocalSingleBody(options) {
  const directory = resolve(options.directory).toLowerCase();
  if (activeDirectories.has(directory)) throw fail('media-local-stream-interrupted');
  activeDirectories.add(directory);
  try { return await runOwnedLocalSingleBody(options); }
  finally { activeDirectories.delete(directory); }
}

// A verified file can outlive decoding. The persistent media claim never
// grants a second network body, including after a Host restart.
async function runOwnedLocalSingleBody({ directory, receipt, owner, authorizationVersion, signal, authorize, ffprobe, openSource,
  createRuntime, recognize, onEvent = () => {} }) {
  await authorize();
  if (!/^[a-f0-9]{64}$/u.test(owner.taskId) || !receipt || receipt.bytes > maxTrackBytes) {
    throw fail('media-local-stream-private-path-invalid');
  }
  const privateRoot = join(directory, 'local-single-body');
  await mkdir(privateRoot, { recursive: true, mode: 0o700 });
  if (!(await lstat(privateRoot)).isDirectory() || !samePath(privateRoot, await realpath(privateRoot))) {
    throw fail('media-local-stream-private-path-invalid');
  }
  const dataRoot = join(privateRoot, 'audio');
  const closedPath = join(dataRoot, 'tasks', sha256(owner.taskId), 'closed-l0.json');
  const path = join(privateRoot, mediaName);
  const part = join(privateRoot, partName);
  const claimPath = join(privateRoot, 'attempt.json');
  const binding = localSingleBodyBinding(owner, receipt, authorizationVersion);
  const check = async () => { signal.throwIfAborted(); await authorize(); signal.throwIfAborted(); };
  const verifyRetainedFile = async () => {
    const file = await inspect(path);
    if (!file?.isFile() || file.isSymbolicLink() || file.size !== receipt.bytes ||
      (await digestFile(path, signal)).sha256 !== receipt.encodedSha256) throw fail('media-stream-evidence-mismatch');
  };
  const recognizeTrack = async transfer => {
    const runtime = await createRuntime(dataRoot);
    try {
      return await recognize(runtime, {
        identity: receipt.identity, samples: receipt.samples,
        transport: { bytes: receipt.bytes, etag: receipt.etag }, singleBody: transfer,
      }, async result => {
        if (!transfer.verified()) throw fail('media-stream-evidence-mismatch');
        verifyLocalResult(receipt, result);
        await check();
      }, transfer.failureSignal);
    } finally { await runtime?.dispose(); }
  };

  const known = await inspect(claimPath);
  if (known) {
    if (!known.isFile() || known.isSymbolicLink() || known.size > 512) throw fail('media-local-stream-claim-invalid');
    const claim = JSON.parse(await readFile(claimPath, 'utf8'));
    if (claim.binding !== binding || claim.schema !== 'dsh-local-single-body/1') throw fail('media-local-stream-claim-invalid');
    if (await inspect(closedPath)) {
      await verifyRetainedFile();
      const manifest = JSON.parse(await readFile(closedPath, 'utf8'));
      // openManifest checks both revision and task owner.
      const bound = await openManifest(closedPath, owner);
      if (bound.revision !== manifest.revision) throw fail('media-stream-evidence-mismatch');
      verifyLocalResult(receipt, { manifest });
      if (!processIsAlive(claim.pid)) await removePart(part);
      await check();
      return { path: closedPath, manifest, route: 'verified-l0' };
    }
    const activeOwner = processIsAlive(claim.pid);
    if (!activeOwner) await removePart(part);
    if (activeOwner && claim.pid !== process.pid || !(await inspect(path))) throw fail('media-local-stream-interrupted');
    await verifyRetainedFile();
    await check();
    const media = { path, verified: { bytes: receipt.bytes, sha256: receipt.encodedSha256 }, source: receipt.identity };
    onEvent({ event: 'local-single-body-reused-asset', bytes: receipt.bytes });
    return recognizeTrack({ verified: () => true, feed: decoderSignal => createReadStream(path, { signal: decoderSignal }),
      complete: async () => media });
  }

  await writeJson(claimPath, { schema: 'dsh-local-single-body/1', binding, pid: process.pid });
  const item = await openSource();
  let transfer;
  try {
    const current = publicAudioStreamReceipt(item, { route: 'Local', extent: receipt });
    if (!current || current.bytes !== receipt.bytes || current.etag !== receipt.etag) {
      throw fail('media-range-identity-mismatch');
    }
    await check();
    let probe;
    try { probe = await item.openTrack({ range: 'bytes=0-0', signal }); }
    catch (error) { if (lost.includes(error.code)) return { completeRequired: true }; throw error; }
    try {
      let size = 0;
      for await (const chunk of probe.stream) size += chunk.length;
      if (size !== 1 || probe.status !== 206 || probe.total !== receipt.bytes || (probe.etag && probe.etag !== receipt.etag)) {
        throw fail('media-range-identity-mismatch');
      }
      if (!probe.etag) return { completeRequired: true };
    } finally { probe.close(); }
    await check();
    transfer = createSingleBodyTransfer({ item, receipt, path, part, signal, ffprobe, authorize: check, onEvent });
    return await recognizeTrack(transfer);
  } finally {
    try { await transfer?.close(); }
    finally { item.close(); }
  }
}

export function createSingleBodyTransfer({ item, receipt, path, part, signal, ffprobe, authorize, onEvent }) {
  if (!Number.isSafeInteger(receipt.bytes) || receipt.bytes < 1 || receipt.bytes > maxTrackBytes) {
    throw fail('media-local-stream-private-path-invalid');
  }
  let response, writerJob, readerHandle, readPending, asset, failure, closing;
  let ownedPart = false, feeding = false;
  let waterMark = 0, pulled = 0, peakLag = 0;
  let progress = Promise.withResolvers();
  const stopped = new AbortController();
  const failed = new AbortController();
  const writerSignal = AbortSignal.any([signal, stopped.signal]);
  const range = `bytes=0-${receipt.bytes - 1}`;
  const notify = () => { progress.resolve(); progress = Promise.withResolvers(); };
  const checkWriter = async () => { writerSignal.throwIfAborted(); await authorize(); writerSignal.throwIfAborted(); };

  async function writeBody() {
    let output;
    try {
      await checkWriter();
      const disk = await statfs(dirname(part), { bigint: true });
      if (disk.bsize * disk.bavail < BigInt(receipt.bytes)) throw fail('media-local-stream-space-unavailable');
      output = await open(part, 'wx', 0o600);
      ownedPart = true;
      await checkWriter();
      response = await item.openTrack({ range, ifRange: receipt.etag, signal: writerSignal });
      if (response.status !== 206 || response.total !== receipt.bytes || response.length !== receipt.bytes ||
          response.etag !== receipt.etag) throw fail('media-range-identity-mismatch');
      const hash = createHash('sha256');
      onEvent({ event: 'local-single-body-start' });
      for await (const bytes of response.stream) {
        await checkWriter();
        const chunk = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        if (waterMark + chunk.length > receipt.bytes) throw fail('media-stream-evidence-mismatch');
        await output.writeFile(chunk);
        hash.update(chunk);
        waterMark += chunk.length;
        peakLag = Math.max(peakLag, waterMark - pulled);
        notify();
      }
      await checkWriter();
      if (waterMark !== receipt.bytes || hash.digest('hex') !== receipt.encodedSha256) throw fail('media-stream-evidence-mismatch');
      onEvent({ event: 'local-single-body-write-eof', bytes: waterMark, pulled, peakLag });
      await output.sync();
      await output.close();
      output = undefined;
      await verifyIndependentAudio(ffprobe, part, writerSignal);
      await checkWriter();
      await link(part, path);
      asset = { bytes: waterMark, sha256: receipt.encodedSha256 };
      onEvent({ event: 'local-single-body-verified', bytes: waterMark });
      return { path, verified: asset, source: receipt.identity };
    } catch (error) {
      failure = new MediaAccessDenied('Local media transfer could not be verified', { cause: error });
      failed.abort(failure);
      throw failure;
    } finally {
      try { response?.close(); }
      finally { try { await output?.close(); } finally { notify(); } }
    }
  }

  function startWriter() {
    if (!writerJob) {
      writerJob = writeBody();
      writerJob.catch(() => {});
    }
    return writerJob;
  }

  async function waitProgress(readerSignal) {
    const aborted = Promise.withResolvers();
    const interrupt = () => aborted.reject(readerSignal.reason);
    readerSignal.addEventListener('abort', interrupt, { once: true });
    try { readerSignal.throwIfAborted(); await Promise.race([progress.promise, aborted.promise]); }
    finally { readerSignal.removeEventListener('abort', interrupt); }
  }

  async function closeReader() {
    const opened = readerHandle;
    readerHandle = undefined;
    await readPending?.catch(() => {});
    await (await opened?.catch(() => {}))?.close();
  }

  return {
    verified: () => Boolean(asset),
    failureSignal: failed.signal,
    async *feed(decoderSignal) {
      if (feeding) throw fail('media-local-stream-interrupted');
      feeding = true;
      const readerSignal = AbortSignal.any([decoderSignal, writerSignal, failed.signal]);
      try {
        startWriter();
        while (true) {
          readerSignal.throwIfAborted();
          if (pulled === waterMark) {
            if (failure) throw failure;
            if (asset) return;
            await waitProgress(readerSignal);
            continue;
          }
          // Give FFmpeg only bytes already written to the disk file. The
          // producer holds no queue for the slower decoder or Gateway.
          const count = Math.min(readerChunkBytes, waterMark - pulled);
          const read = await (readerHandle ??= open(part, 'r'));
          readerSignal.throwIfAborted();
          const block = Buffer.allocUnsafe(count);
          readPending = read.read(block, 0, count, pulled);
          const { bytesRead } = await readPending;
          readPending = undefined;
          readerSignal.throwIfAborted();
          if (!bytesRead) throw fail('media-stream-evidence-mismatch');
          pulled += bytesRead;
          yield block.subarray(0, bytesRead);
        }
      } finally {
        try { await closeReader(); }
        finally { feeding = false; }
      }
    },
    complete: startWriter,
    close() {
      return closing ??= (async () => {
        stopped.abort(new Error('Local transfer closed'));
        try { await writerJob?.catch(() => {}); }
        finally {
          try { await closeReader(); }
          finally { if (ownedPart) await removePart(part); }
        }
      })();
    },
  };
}

export function eligibleLocalSingleBody(item, options) {
  const receipt = publicAudioStreamReceipt(item, options);
  if (!receipt || typeof item.openTrack !== 'function' || receipt.bytes > maxTrackBytes) return;
  const ranges = analysisRanges(receipt.samples, options.requested);
  if (ranges.length !== 1 || ranges[0].from !== 0 || ranges[0].to !== receipt.samples) return;
  return receipt;
}
