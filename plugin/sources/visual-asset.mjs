import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { readFile, unlink, stat, readdir } from 'node:fs/promises';
import { join, basename } from 'node:path';
import { artifact, mediaIdentity, same, sha256 } from '../host/util.mjs';

const exec = promisify(execFile);
const prefixBytes = 65536;
const unavailable = () => Object.assign(Error('未取得可验证的同源画面。'), { code: 'visual-unavailable' });
function requireEvidence(condition) {
  if (!condition) throw unavailable();
}

// Narrow support for a flat MP4 segment index. Never estimate an offset from bitrate.
export function segmentWindow(prefix, total, window) {
  let initEnd = 0;
  for (let start = 0; start+8 <= prefix.length;) {
    const size = prefix.readUInt32BE(start);
    const type = prefix.toString('ascii',start+4,start+8);
    requireEvidence(size >= 8 && start+size <= prefix.length);
    if (type === 'moov') initEnd = start+size;
    if (type !== 'sidx') { start += size; continue; }
    const version = prefix[start+8];
    const width = version === 1 ? 8 : 4;
    const head = start+20;
    const entries = head+2*width+4;
    requireEvidence(initEnd && version <= 1 && entries <= start+size);
    const scale = prefix.readUInt32BE(start+16);
    const integer = at => width === 8 ? Number(prefix.readBigUInt64BE(at)) : prefix.readUInt32BE(at);
    let time = integer(head);
    let offset = start+size+integer(head+width);
    const count = prefix.readUInt16BE(entries-2);
    requireEvidence(scale && count && entries+12*count === start+size);
    let selected;
    for (let i=entries; i<start+size; i+=12) {
      const bytes = prefix.readUInt32BE(i);
      const ticks = prefix.readUInt32BE(i+4);
      requireEvidence(bytes > 0 && bytes < 0x80000000 && ticks > 0 &&
        Number.isSafeInteger(time+ticks) && Number.isSafeInteger(offset+bytes) && offset+bytes <= total);
      const from = time/scale, to = (time+ticks)/scale;
      if (from < window.to && to > window.from) {
        if (!selected) {
          requireEvidence(from <= window.from && prefix.readUInt32BE(i+8) >>> 31 === 1);
          selected = { first: offset, from, initEnd };
        }
        selected.last = offset+bytes-1;
        selected.to = to;
      }
      offset += bytes;
      time += ticks;
    }
    requireEvidence(selected && selected.to >= window.to);
    return selected;
  }
  throw unavailable();
}

async function inspect(path, ffprobe, signal, binding) {
  const { stdout } = await exec(ffprobe, ['-v','error','-protocol_whitelist','file,pipe','-format_whitelist','mov',
    '-show_entries','stream=codec_type,width,height,start_time,duration,time_base:stream_disposition=attached_pic',
    '-of','json',path], { windowsHide:true, signal, timeout:15000, maxBuffer:65536 });
  const streams = JSON.parse(stdout).streams;
  const video = streams[0];
  requireEvidence(streams.length === 1 && video.codec_type === 'video' && !video.disposition?.attached_pic &&
    video.width === binding.width && video.height === binding.height && Number.isFinite(Number(video.start_time)));
  return video;
}

async function fetchAsset({ track, window, bins, policy, signal, check, directory, whole, charge }) {
  const { binding } = track;
  async function get(range, ifRange) {
    await check();
    const response = await track.open({ range, ifRange, signal });
    try {
      charge(response.length);
      const chunks = [];
      for await (const chunk of response.stream) {
        signal.throwIfAborted();
        chunks.push(chunk);
      }
      await check();
      return { data: Buffer.concat(chunks), total:response.total, etag:response.etag };
    } finally { response.close(); }
  }
  let bytes, span, etag;
  if (whole) {
    const result = await get();
    requireEvidence(result.data.length === binding.bytes);
    bytes = result.data;
    etag = result.etag;
  } else {
    requireEvidence(binding.site === 'bilibili' && policy.allowPreroll === true);
    const prefix = await get('bytes=0-'+(prefixBytes-1));
    requireEvidence(prefix.etag && (!binding.bytes || binding.bytes === prefix.total));
    span = segmentWindow(prefix.data, prefix.total, window);
    requireEvidence(span.last-span.first+1 <= policy.maxBytes-prefix.data.length);
    const body = await get('bytes='+span.first+'-'+span.last, prefix.etag);
    requireEvidence(body.etag === prefix.etag && body.total === prefix.total);
    bytes = Buffer.concat([prefix.data.subarray(0,span.initEnd),body.data]);
    etag = prefix.etag;
  }
  const raw = join(directory,'visual-'+randomUUID()+'.mp4');
  const target = join(directory,'visual-'+randomUUID()+'.mp4');
  let keep = false;
  try {
    await artifact(raw,bytes);
    const before = await inspect(raw,bins.ffprobe,signal,binding);
    const offset = Number(before.start_time);
    if (span) {
      requireEvidence(Math.abs(offset-span.from) < 0.001);
      await exec(bins.ffmpeg,['-nostdin','-v','error','-xerror','-n','-protocol_whitelist','file,pipe',
        '-format_whitelist','mov','-i',raw,'-map','0:v:0','-an','-c:v','copy','-movflags','+faststart',target],
        { windowsHide:true, signal, timeout:30000, maxBuffer:65536 });
    } else requireEvidence(offset === 0);
    const path = span ? target : raw;
    const stream = span ? await inspect(path,bins.ffprobe,signal,binding) : before;
    const duration = Number(stream.duration);
    requireEvidence(Number(stream.start_time) === 0 && Number.isFinite(duration) &&
      (span ? Math.abs(duration-(span.to-span.from)) < 0.001 : Math.abs(duration-binding.duration) < 1) &&
      window.from >= offset && window.to <= offset+duration+0.000001);
    await check();
    const result = { name:basename(path), offset, duration, timeBase:before.time_base, etag,
      bytes:(await stat(path)).size, sha256:await mediaIdentity(path) };
    keep = true;
    return result;
  } finally {
    if (span || !keep) await unlink(raw).catch(()=>{});
    if (!keep && span) await unlink(target).catch(()=>{});
  }
}

export function createVisualAssets({ sites, bins, policy, db }) {
  const inflight = new Map();
  db.exec('CREATE TABLE IF NOT EXISTS visual_bytes(task TEXT PRIMARY KEY, reserved INTEGER NOT NULL)');
  const reserve = db.prepare('INSERT INTO visual_bytes VALUES (?,?) ON CONFLICT(task) DO UPDATE SET reserved=reserved+excluded.reserved WHERE reserved+excluded.reserved<=?');
  return async function acquire({ task, source, directory, window, check, signal, dryRun = false }) {
    await check();
    const binding = source.visualBinding;
    requireEvidence(binding && policy.allowImages === true && Array.isArray(policy.sites) && policy.sites.includes(binding.site) &&
      Math.min(binding.width,binding.height) <= policy.maxSide &&
      Number.isSafeInteger(policy.maxBytes) && policy.maxBytes > 0 && Number.isSafeInteger(policy.maxWholeBytes) &&
      basename(directory) === task.id && source.identity?.objectId === binding.object &&
      source.identity.part === binding.part && source.identity.track === binding.audio &&
      Number.isFinite(window.from) && Number.isFinite(window.to) && window.from >= 0 &&
      window.to > window.from && window.to-window.from <= 120);
    const whole = policy.allowWhole === true && Number.isSafeInteger(binding.bytes) &&
      binding.bytes > 0 && binding.bytes <= Math.min(policy.maxWholeBytes,policy.maxBytes);
    requireEvidence(whole || (binding.site==='bilibili' && policy.allowPreroll===true));
    const scope = sha256(JSON.stringify([task.id,task.phases.media.artifact.sha256,binding,whole]));
    const key = sha256(JSON.stringify([scope,whole?'whole':[window.from,window.to]]));
    const file = join(directory,'visual-'+key+'.json');
    async function resolve() {
      // A zoom of an already materialized cell should not open another transport.
      for (const name of await readdir(directory)) {
        if (!/^visual-[a-f0-9]{64}\.json$/.test(name)) continue;
        const { record, digest } = JSON.parse(await readFile(join(directory,name),'utf8'));
        if (record.scope !== scope || record.asset.offset > window.from ||
            record.asset.offset+record.asset.duration+0.000001 < window.to) continue;
        requireEvidence(name === 'visual-'+record.key+'.json' && sha256(JSON.stringify(record)) === digest &&
          /^visual-[a-f0-9-]{36}\.mp4$/.test(record.asset.name));
        return record.asset;
      }
      requireEvidence(!dryRun);
      await check();
      const requestSignal = AbortSignal.any([signal,AbortSignal.timeout(90000)]);
      const item = await sites.open(task.url,{ signal:requestSignal, allowSiteLogin:false, visualMaxSide:policy.maxSide,
        boundAudio:binding.audio, boundVideo:binding.video });
      try {
        const track = item.visualTrack(policy.maxSide,Math.min(policy.maxBytes,policy.maxWholeBytes));
        requireEvidence(track && same(track.binding,binding) && same(item.metadata.identity,source.identity));
        const charge = n => {
          requireEvidence(Number.isSafeInteger(n) && n > 0 && n <= policy.maxBytes);
          requireEvidence(reserve.run(task.id,n,policy.maxBytes).changes === 1);
        };
        const asset = await fetchAsset({track,window,bins,policy,signal:requestSignal,check,directory,whole,charge});
        try {
          await check();
          const record = { key, scope, asset };
          await artifact(file,JSON.stringify({record,digest:sha256(JSON.stringify(record))}));
        } catch (error) {
          await unlink(join(directory,asset.name)).catch(()=>{});
          throw error;
        }
        return asset;
      } finally { item.close(); }
    }
    if (!inflight.has(key)) inflight.set(key,resolve().finally(()=>inflight.delete(key)));
    const asset = await inflight.get(key);
    await check();
    requireEvidence(window.from >= asset.offset && window.to <= asset.offset+asset.duration+0.000001);
    return { ...asset, path:join(directory,asset.name) };
  };
}
