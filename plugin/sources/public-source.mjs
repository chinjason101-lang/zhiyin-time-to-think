import { gunzipSync } from 'node:zlib';
import { pickVideoFormat } from '../upstream/pick-video-format.js';
import { biliShareHosts } from './video-request.mjs';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { link, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createSiteTransport } from './network.mjs';
import { readVideoLink, VideoSourceError } from './video-request.mjs';
import { boundedFault, materializeWholeTrack, maxTrackBytes } from './whole-track.mjs';

const fail = code => new VideoSourceError(code);
const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const refusalStatuses = new Set([401, 403, 412, 418, 429, 451, 567]);
const siteRules = {
  youtube: { extractor: 'youtube', metadata: /^(?:www|youtubei)\.youtube\.com$/u,
    cdn: /^(?:[a-z0-9-]+\.)+googlevideo\.com$/u },
  bilibili: { extractor: 'bilibili', metadata: /^(?:www|api)\.bilibili\.com$/u,
    cdn: /^(?:(?:[a-z0-9-]+\.)+bilivideo\.(?:com|cn)|upos-hz-mirrorakam\.akamaized\.net)$/u, share: biliShareHosts },
  douyin: { extractor: 'douyin', metadata: /^www\.douyin\.com$/u,
    cdn: /^(?:(?:[a-z0-9-]+\.)+(?:douyinvod|dycdn-tos|bytecdn)\.com|www\.douyin\.com)$/u, share: ['v.douyin.com'] },
};
const run=promisify(execFile);
const maxDuration = 4 * 60 * 60;
const completeBlockSize = 1024 * 1024;
const validRange = /^bytes=(\d{1,10})-(\d{1,10})$/u;
const extractorEnvironment = () => Object.fromEntries(['SystemRoot', 'windir', 'TEMP', 'TMP']
  .filter(key => process.env[key]).map(key => [key, process.env[key]]));

export function classifyExtractor(text) {
  const status = Number(/HTTP(?: Error)? (\d{3})\b/iu.exec(text)?.[1]);
  if (refusalStatuses.has(status)) return 'site-http-' + status;
  if (/captcha|not a bot|verify.{0,30}(?:human|account)|risk control|challenge page|anti-bot|风控|验证码/iu.test(text)) {
    return 'site-access-challenge';
  }
  if (/DRM|geo.restrict|not (?:available|accessible) in (?:your|this) (?:region|country)|premium|purchase|members.only|paywall/iu.test(text)) {
    return 'site-playback-restricted';
  }
  if (/sign in|log\s*in|login|authentication (?:required|needed)|请登录/iu.test(text)) return 'site-login-required';
  if (/timed out|timeout/iu.test(text)) return 'site-metadata-timeout';
  if (/certificate verify failed|certificate_verify_failed|certificate has expired/iu.test(text)) return 'site-metadata-tls-unverified';
  if (/tunnel connection failed|proxyerror|proxy error|unable to connect to proxy/iu.test(text)) return 'site-metadata-proxy-unavailable';
  if (/unable to extract initial state|failed to parse json|unexpected end of json|invalid json response/iu.test(text)) return 'site-metadata-invalid';
  if (/bilibili (?:said|returned)|\bapi (?:error|business error)\b/iu.test(text)) return 'site-metadata-api-error';
  if (/video (?:is |has been )?(?:unavailable|deleted|private|not found)|稿件不存在/iu.test(text)) return 'site-video-unavailable';
  if (/no (?:video|audio) formats/iu.test(text)) return 'site-no-formats';
  if (/no such option|invalid option/iu.test(text)) return 'site-extractor-option-rejected';
  if (status) return 'site-http-' + status;
  return 'site-metadata-unavailable';
}

export function explainMetadataTransport(code, trace) {
  // Preserve actual site responses and restrictions when there is evidence the
  // extractor reached the site. A local CONNECT failure has its own category.
  const ambiguous = ['site-metadata-unavailable', 'site-metadata-proxy-unavailable', 'site-metadata-timeout',
    'site-metadata-cancelled-or-timeout'].includes(code);
  if (!ambiguous && (trace.connected || !/^site-http-(?:403|50[0234])$/u.test(code))) return code;
  if (trace.denied) return 'site-metadata-connect-denied';
  if (trace.failure?.code === 'network-private-address') return 'site-metadata-dns-policy-denied';
  if (trace.failure?.code === 'network-tls-unverified') return 'site-metadata-tls-unverified';
  if (trace.failure?.code === 'network-proxy-unreachable') return 'site-metadata-proxy-unavailable';
  if (trace.failure?.stage === 'metadata-dns-failed') return 'site-metadata-dns-unavailable';
  if (trace.failure?.stage === 'metadata-upstream-failed') return 'site-metadata-proxy-unavailable';
  return code;
}
export function transientMetadataConnection(code, trace) {
  return trace.connected===0 && !trace.denied &&
    ['site-metadata-dns-unavailable','site-metadata-proxy-unavailable'].includes(code) &&
    (['network-connection-reset','network-connect-timeout','network-proxy-unreachable',
      'network-dns-temporary','network-dns-timeout'].includes(trace.failure?.code) ||
      trace.failure?.code==='network-proxy-connect-refused'&&[502,503,504].includes(trace.failure.proxyStatus));
}

async function downloadDouyinOrigin(ytDlp, { cwd, signal, cookieFile, proxy, source, selected, writeBody }) {
  signal.throwIfAborted();
  const { format, url } = selected;
  const args = [
    '--ignore-config', '--no-plugin-dirs', '--no-cache-dir', '--no-cookies-from-browser', '--cookies', cookieFile,
    '--no-remote-components', '--no-js-runtimes', '--proxy', proxy, '--socket-timeout', '12',
    '--retries', '0', '--fragment-retries', '0', '--file-access-retries', '0', '--no-continue',
    '--no-check-formats', '--no-playlist', '--abort-on-error', '--no-progress', '--quiet',
    '--max-filesize', String(maxTrackBytes), '--format', format.format_id, '--output', '-', '--load-info-json', '-',
  ];
  const child = spawn(ytDlp, args, { cwd, env: extractorEnvironment(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const done = new Promise(resolve => child.once('close', resolve));
  const cancel = () => child.kill();
  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) cancel();
  const diagnostics = [];
  let stderrBytes = 0;
  let spawnError = false;
  child.once('error', () => { spawnError = true; });
  child.stderr.on('data', buffer => {
    stderrBytes += buffer.length;
    if (stderrBytes <= 128 * 1024) diagnostics.push(buffer);
    else cancel();
  });
  child.stdin.on('error', () => {});
  // Supply only the selected vetted origin URL. In particular, omit webpage_url
  // (which would enable re-extraction) and the extractor's serialized cookie jar.
  child.stdin.end(JSON.stringify({
    id: source.id, title: source.id, url: url.href, format_id: format.format_id,
    ext: format.ext, protocol: 'https', acodec: format.acodec, vcodec: format.vcodec,
    http_headers: sourceHeaders(format, source),
  }));
  let writeError;
  try {
    try { await writeBody(child.stdout, signal); }
    catch (error) {
      writeError = error;
      cancel();
    }
    const code = await done;
    signal.throwIfAborted();
    if (spawnError) throw fail('media-extractor-unavailable');
    if (stderrBytes > 128 * 1024) throw fail('media-diagnostic-size-limit');
    const diagnostic = classifyExtractor(Buffer.concat(diagnostics).toString('utf8'));
    const status = /^site-http-(\d{3})$/u.exec(diagnostic)?.[1];
    if (status && (code !== 0 || refusalStatuses.has(Number(status)))) throw fail('media-http-' + status);
    if (['site-access-challenge', 'site-playback-restricted', 'site-login-required'].includes(diagnostic)) {
      throw fail(diagnostic);
    }
    if (writeError) throw writeError instanceof VideoSourceError ? writeError : fail('media-body-incomplete');
    if (code !== 0) throw fail('media-network-incomplete');
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

function runMetadata(ytDlp, args, { cwd, signal, douyin, onSpawn, onExit }) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawn(ytDlp, args, { cwd, env: extractorEnvironment(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    if (onSpawn) child.once('spawn', onSpawn);
    const output = [];
    const diagnostics = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let failure;
    const cancel = () => child.kill();
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    child.once('error', () => { failure = 'site-extractor-unavailable'; });
    child.stdout.on('data', buffer => {
      stdoutBytes += buffer.length;
      if (stdoutBytes <= 4 * 1024 * 1024) output.push(buffer);
      else { failure = 'site-metadata-size-limit'; cancel(); }
    });
    child.stderr.on('data', buffer => {
      stderrBytes += buffer.length;
      if (stderrBytes <= 128 * 1024) diagnostics.push(buffer);
      else { failure = 'site-metadata-size-limit'; cancel(); }
    });
    child.once('close', code => {
      signal.removeEventListener('abort', cancel);
      if (signal.aborted) { reject(fail('site-metadata-cancelled-or-timeout')); return; }
      const diagnostic = Buffer.concat(diagnostics).toString('utf8');
      let diagnosticCode = classifyExtractor(diagnostic);
      const playerRuntimeMissing = /No supported JavaScript runtime could be found|JavaScript challenge (?:solving )?failed|JS challenge solver script/iu.test(diagnostic);
      onExit(code, playerRuntimeMissing ? 'youtube-player-runtime-missing' : undefined);
      if (douyin && diagnosticCode === 'site-metadata-unavailable' && /fresh cookies .* needed/iu.test(diagnostic)) {
        diagnosticCode = 'site-extractor-cookie-required';
      }
      if (douyin && (['site-access-challenge', 'site-playback-restricted', 'site-login-required',
        'site-extractor-cookie-required'].includes(diagnosticCode) ||
          refusalStatuses.has(Number(/^site-http-(\d{3})$/u.exec(diagnosticCode)?.[1])))) {
        reject(fail(diagnosticCode));
        return;
      }
      if (failure || code !== 0) { reject(fail(failure ?? diagnosticCode)); return; }
      try { resolve(JSON.parse(Buffer.concat(output).toString('utf8'))); }
      catch { reject(fail('site-metadata-invalid')); }
    });
  });
}

function mediaUrl(raw, source) {
  const url = URL.parse(raw ?? '');
  if (url?.protocol !== 'https:' || url.username || url.password || url.port || url.hash ||
      !siteRules[source.site].cdn.test(url.hostname)) return undefined;
  if (source.site === 'youtube' && (url.pathname !== '/videoplayback' || !url.searchParams.has('id') ||
      url.searchParams.getAll('id').length !== 1 || url.searchParams.getAll('itag').length !== 1)) return undefined;
  if (source.site === 'douyin' && url.hostname === 'www.douyin.com' && url.pathname !== '/aweme/v1/play/') return undefined;
  return url;
}

// yt-dlp exposes only the primary DASH URL. Some anonymous responses place it
// on a non-443 edge. Never connect there or rewrite a signed URL; ask the
// existing metadata host once for the same representation's HTTPS URLs.
const dashLimit = 512 * 1024;
// These mirrors frequently 302-redirect to out-of-scope hosts. Prefer a listed
// same-track alternative before the first request. Redirect checks remain final.
const redirectingMirror = host => /^upos-sz-mirrorhw(?:o1)?\.bilivideo\.com$/u.test(host);
function edgeTrack(format) {
  const url = URL.parse(format.url ?? '');
  if (format.protocol !== 'https' || format.has_drm || format.is_drm || format.fragments?.length ||
      url?.protocol !== 'https:' || url.username || url.password || url.hash ||
      !(redirectingMirror(url.hostname) && !url.port ||
        ['8082', '4483'].includes(url.port) &&
        /^[a-z0-9-]+\.(?:mcdn\.bilivideo\.cn|edge\.mountaintoys\.cn)$/u.test(url.hostname))) return;
  const match = /^(?:\/v1\/resource)?(\/upgcxcode\/\d{2}\/\d{2}\/(\d{1,20})\/\2(?:_da\d{1,3}(?:x\d{1,3})?)?-\d{1,6}-(\d{1,8})\.m4s)$/u.exec(url.pathname);
  if (!match || match[3] !== format.format_id) return;
  // Only non-443 edge URLs may carry the removable delivery prefix.
  // A usable mirror already participates in exact-path media bindings.
  return { path: url.port ? match[1] : url.pathname, cid: match[2], format };
}

// Only positive evidence of a transport fault permits retaining an already
// validated audio track. A denial, invalid body, or trust failure is terminal.
const dashTransport = new Set(['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN',
  'ENETUNREACH', 'EHOSTUNREACH', 'ERR_STREAM_PREMATURE_CLOSE', 'network-connect-timeout',
  'network-header-timeout', 'network-body-idle-timeout', 'network-dns-timeout', 'network-dns-temporary']);
async function completeBiliDash(data, source, net, signal, audit, edges = (data.formats ?? []).filter(Boolean).map(edgeTrack).filter(Boolean)) {
  const alternates = new Map();
  if (!edges.length || new Set(edges.map(row => row.cid)).size !== 1) return alternates;
  const url = new URL('https://api.bilibili.com/x/player/playurl');
  url.search = new URLSearchParams({ bvid: source.id, cid: edges[0].cid, fnval: '4048', qn: '80' });
  const deadline = AbortSignal.timeout(15000);
  let response;
  try {
    const headers = { ...sourceHeaders(edges[0].format, source), Referer: source.url, 'Accept-Encoding': 'gzip' };
    response = await net.request(url, { headers, signal: signal ? AbortSignal.any([signal, deadline]) : deadline });
    if (response.statusCode !== 200) throw fail(refusalStatuses.has(response.statusCode)
      ? 'site-http-' + response.statusCode : 'site-metadata-api-error');
    if (!/^application\/json(?:;|$)/iu.test(response.headers['content-type'] ?? '')) throw fail('site-metadata-invalid');
    const chunks = [];
    let size = 0;
    for await (const chunk of response) {
      if ((size += chunk.length) > dashLimit) throw fail('site-metadata-size-limit');
      chunks.push(chunk);
    }
    if (!response.complete) throw fail('site-metadata-invalid');
    const bytes = Buffer.concat(chunks, size);
    const encoding = response.headers['content-encoding'] ?? 'identity';
    if (!['identity', 'gzip'].includes(encoding)) throw fail('site-metadata-invalid');
    const play = JSON.parse(encoding === 'gzip' ? gunzipSync(bytes, { maxOutputLength: dashLimit }) : bytes);
    if (play?.code !== 0) throw fail('site-metadata-api-error');
    if (play.data?.timelength !== Math.round(data.duration * 1000)) throw fail('site-video-identity-mismatch');
    let matched = 0;
    for (const { path, format } of edges) {
      const audio = format.vcodec === 'none';
      const rows = play.data.dash?.[audio ? 'audio' : 'video'];
      if (!Array.isArray(rows)) continue;
      for (const row of rows) {
        if (!row || row.codecs !== (audio ? format.acodec : format.vcodec) ||
            row.mimeType !== (audio ? 'audio/mp4' : 'video/mp4') || row.has_drm || row.is_drm ||
            (audio ? String(row.id) !== format.format_id : row.width !== format.width || row.height !== format.height)) continue;
        const urls = [row.baseUrl, ...(Array.isArray(row.backupUrl) ? row.backupUrl : [])];
        const allowed = urls.filter(raw => typeof raw === 'string' && mediaUrl(raw, source)?.pathname === path);
        const nonRedirecting = allowed.filter(raw => !redirectingMirror(new URL(raw).hostname));
        const match = nonRedirecting[0] ?? (mediaUrl(format.url, source) ? undefined : allowed[0]);
        if (match) {
          format.url = match;
          matched++;
          if (audio) {
            const chosenHost = new URL(match).hostname;
            const backup = nonRedirecting.find(raw => new URL(raw).hostname !== chosenHost);
            if (backup) alternates.set(format, new URL(backup));
          }
          break;
        }
      }
    }
    audit({ stage: 'bili-dash', matched });
    return alternates;
  } catch (error) {
    signal?.throwIfAborted();
    if (dashTransport.has(error?.code) || (deadline.aborted && (error === deadline.reason || error?.code === 'ABORT_ERR'))) {
      const code = deadline.aborted ? 'network-header-timeout' : error.code;
      throw Object.assign(fail(/timeout|ETIMEDOUT/u.test(code) ? 'site-metadata-timeout' : 'site-metadata-unavailable'),
        { dashTransportFailure: code });
    }
    if (error instanceof VideoSourceError) throw error;
    if (/^(?:ERR_TLS_|CERT_|SELF_SIGNED_|DEPTH_ZERO_|UNABLE_TO_VERIFY_|UNABLE_TO_GET_)/u.test(error?.code ?? ''))
      throw fail('site-metadata-tls-unverified');
    if (error?.code === 'ERR_BUFFER_TOO_LARGE') throw fail('site-metadata-size-limit');
    throw fail(response ? 'site-metadata-invalid' : 'site-metadata-api-error');
  } finally { response?.destroy(); }
}

function sameTrack(initial, candidate, site) {
  if (site === 'youtube') return ['id','itag','xtags','lmt'].every(key=>candidate.searchParams.getAll(key).length<=1&&
    initial.searchParams.get(key)===candidate.searchParams.get(key));
  if (site === 'douyin' && initial.searchParams.has('video_id')) {
    return candidate.searchParams.getAll('video_id').length === 1 &&
      initial.searchParams.get('video_id') === candidate.searchParams.get('video_id');
  }
  return initial.pathname === candidate.pathname;
}

// yt-dlp suffixes duplicate formats (often audio languages) independently of
// the numeric YouTube wire itag. Keep the full ID as the rendition identity.
const youtubeItag=formatId=>/^(\d{1,5})(?:-drc)?(?:-\d{1,3})?$/u.exec(formatId??'')?.[1];
const originalAudio=row=>/\boriginal\b/iu.test(row.format.format_note??'');
const defaultAudio=row=>/\(default\)/iu.test(row.format.format_note??'');

function validateExtraction(data, source) {
  if (data?._type === 'playlist' || data?._type === 'multi_video' || data?.entries || data?.is_live || data?.live_status === 'is_upcoming') {
    throw fail('site-single-finished-video-required');
  }
  // The pinned Bilibili extractor appends _pN whenever a page is supplied,
  // including a canonical ?p=1 on single-part videos.
  const id = source.site === 'bilibili' ? source.id + '_p' + source.part : source.id;
  if (data?.id !== id || data.extractor?.toLowerCase() !== siteRules[source.site].extractor) {
    throw fail('site-video-identity-mismatch');
  }
  if (!Number.isFinite(data.duration) || data.duration <= 0 || data.duration > maxDuration) {
    throw fail('site-video-duration-out-of-scope');
  }
  if (data.has_drm === true || ['premium_only', 'subscriber_only'].includes(data.availability)) {
    throw fail('site-playback-restricted');
  }
}

function usableAudio(format) {
  return format?.acodec && format.acodec !== 'none' && !format.has_drm && !format.is_drm && !format.fragments?.length &&
    format.protocol === 'https' && /^[a-z0-9._-]{1,64}$/iu.test(format.format_id ?? '') &&
    /^(?:webm|m4a|mp4|mp3|ogg|opus)$/u.test(format.ext ?? '') &&
    !(format.filesize > maxTrackBytes || format.filesize_approx > maxTrackBytes);
}

export function selectTrack(data, source, boundAudio) {
  validateExtraction(data, source);
  const formats = data.formats?.length ? data.formats : [data];
  const candidates = formats.flatMap(format => {
    if (!usableAudio(format) || (boundAudio !== undefined && format.format_id !== boundAudio)) return [];
    // The pinned extractor labels the platform soundtrack as a music track.
    // It is unsuitable for speech recognition of the video itself.
    if (source.site === 'douyin' && (/(?:UNPLAYABLE|Music track)/iu.test(format.format_note ?? '') ||
        (format.vcodec === 'none' && /(?:^|-)music(?:-|$)/iu.test(format.format_id)))) return [];
    const url = mediaUrl(format.url, source);
    if (!url || (source.site === 'youtube'&&(!youtubeItag(format.format_id)||url.searchParams.get('itag')!==youtubeItag(format.format_id)||
      ['xtags','lmt'].some(key=>url.searchParams.getAll(key).length>1)))) return [];
    return [{ format, url, audioOnly: format.vcodec === 'none' }];
  });
  // Use the normal AAC track on YouTube when present. It matches existing AAC
  // archives and avoids treating different encoded tracks as the same source.
  let audio=candidates.filter(row=>row.audioOnly);
  if (source.site === 'bilibili') {
    const preferred = audio.filter(row => !redirectingMirror(row.url.hostname));
    if (preferred.length) audio = preferred;
  }
  if(source.site==='youtube'){
    const ranked=audio.filter(originalAudio);
    const defaults=audio.filter(defaultAudio);
    audio=ranked.length?ranked:defaults.length?defaults:audio;
  }
  const track=(source.site==='youtube'?audio.find(row=>youtubeItag(row.format.format_id)==='140'):undefined)??audio[0]??candidates[0];
  if (!track) throw fail('site-no-supported-http-track');
  const sameListed = row => row.audioOnly &&
    row.url.hostname !== track.url.hostname && sameTrack(track.url, row.url, source.site) &&
    ['format_id', 'ext', 'acodec'].every(key => row.format[key] === track.format[key]) &&
    (!row.format.filesize || !track.format.filesize || row.format.filesize === track.format.filesize);
  const listed = source.site === 'bilibili' && track.audioOnly &&
    (candidates.find(row => sameListed(row) && !redirectingMirror(row.url.hostname)) ?? candidates.find(sameListed));
  if(listed)return {...track,alternate:listed};
  return track;
}

const biliCid = url => /\/(\d+)(?:_da\d{1,3}(?:x\d{1,3})?)?-\d+-\d+\.m4s$/u.exec(url.pathname)?.[1];
function usableVideo(f, maxSide, boundVideo) {
  return f?.acodec === 'none' && f.vcodec && f.vcodec !== 'none' && !f.has_drm && !f.is_drm &&
    f.protocol === 'https' && f.ext === 'mp4' && !f.fragments?.length &&
    [f.width, f.height].every(n => Number.isSafeInteger(n) && n > 0 && n <= 8192) &&
    Math.min(f.width, f.height) <= maxSide && /^[a-z0-9._-]{1,64}$/iu.test(f.format_id ?? '') &&
    (boundVideo === undefined || f.format_id === boundVideo);
}

// Pair only representations from this same extraction. URLs stay inside the adapter.
export function selectVisualTrack(data, source, audio, maxSide, maxWholeBytes, boundVideo) {
  if (!audio.audioOnly || !Number.isSafeInteger(maxSide) || maxSide < 1 ||
      !['bilibili','youtube'].includes(source.site) || data.has_drm ||
      (data.availability && data.availability !== 'public')) return;
  const bili = source.site === 'bilibili';
  const stamp = url => url.searchParams.get('lmt');
  if (bili ? !biliCid(audio.url) : (!stamp(audio.url) || data.availability !== 'public')) return;
  const eligible = (data.formats ?? []).filter(f => {
    if (!usableVideo(f, maxSide, boundVideo)) return false;
    const url = mediaUrl(f.url, source);
    if (!url) return false;
    if (bili) return biliCid(url) === biliCid(audio.url);
    if (!Number.isSafeInteger(f.filesize) || f.filesize <= 0 || f.filesize > maxWholeBytes) return false;
    return stamp(url) && url.searchParams.get('id') === audio.url.searchParams.get('id') &&
      url.searchParams.get('itag') === youtubeItag(f.format_id) &&
      ['lmt','xtags'].every(key => url.searchParams.getAll(key).length <= 1);
  });
  const preferred = bili ? eligible.filter(row => !redirectingMirror(new URL(row.url).hostname)) : eligible;
  const format = pickVideoFormat(preferred.length ? preferred : eligible, maxSide);
  if (!format) return;
  const url = new URL(format.url);
  const version = bili ? [biliCid(url),audio.url.pathname,url.pathname] :
    [stamp(audio.url),stamp(url),url.searchParams.get('xtags')];
  const binding = { site: source.site, object: source.id, part: source.part, edition: data.release_timestamp ?? data.timestamp ?? null,
    duration: data.duration, audio: audio.format.format_id, video: format.format_id,
    width: format.width, height: format.height, bytes: format.filesize ?? null,
    pair: createHash('sha256').update(JSON.stringify(version)).digest('hex') };
  return { binding, format, url };
}

// Preserve the already selected representation. A blocked edge for an
// unrelated track is never a reason to query the playback API.
export async function selectBiliTrack(data, source, net, signal, audit = () => {}, { boundAudio, boundVideo, visualMaxSide, onDiagnostic } = {}) {
  let selected;
  try { selected = selectTrack(data, source, boundAudio); }
  catch (error) { if (error.code !== 'site-no-supported-http-track') throw error; }
  const visual = Number.isSafeInteger(visualMaxSide) && visualMaxSide > 0;
  const wantsVideo = visual && (!selected || selected.audioOnly);
  const video = selected && wantsVideo &&
    selectVisualTrack(data, source, selected, visualMaxSide, undefined, boundVideo);
  const cid = selected && biliCid(selected.url);
  const formats = Array.isArray(data?.formats) ? data.formats : [];
  // Inspect only chosen representations, or eligible candidates for a missing
  // track. edgeTrack accepts the two redirect-prone mirrors and non-443 edges.
  const edges = formats.filter(f =>
    (selected ? selected.audioOnly && f === selected.format :
      usableAudio(f) && f.vcodec === 'none' && (boundAudio === undefined || f.format_id === boundAudio)) ||
    (wantsVideo && (video ? f === video.format : usableVideo(f, visualMaxSide, boundVideo)))
  ).map(edgeTrack).filter(edge => edge && (!selected || edge.cid === cid));
  if (!selected && !edges.some(edge => edge.format.vcodec === 'none')) throw fail('site-no-supported-http-track');
  if (!edges.length) return selected;
  let alternates;
  try { alternates = await completeBiliDash(data, source, net, signal, audit, edges); }
  catch (error) {
    signal?.throwIfAborted();
    const detail = { stage: 'bili-dash', site: source.site, mode: 'anonymous', code: error.code,
      ...(error.dashTransportFailure && { transportCode: error.dashTransportFailure }),
      ...(/^site-http-[45]\d{2}$/u.test(error.code) && { httpStatus: Number(error.code.slice(-3)) }) };
    if (!selected || !error.dashTransportFailure) { onDiagnostic?.(detail); throw error; }
    audit({ ...detail, retainedAudio: true });
  }
  if (!selected) {
    const track = selectTrack(data, source, boundAudio);
    if (!track.alternate && alternates?.has(track.format)) {
      const altUrl = alternates.get(track.format);
      if (altUrl.hostname !== track.url.hostname && sameTrack(track.url, altUrl, source.site)) {
        return { ...track, alternate: { format: track.format, url: altUrl, audioOnly: true } };
      }
    }
    return track;
  }
  // selectTrack captured a separate URL object. Update that exact selection
  // without reranking other formats or changing the original track identity.
  const url = mediaUrl(selected.format.url, source);
  if (!url || !sameTrack(selected.url, url, source.site)) throw fail('site-video-identity-mismatch');
  const existingAlt = selected.alternate && selected.alternate.url.hostname !== url.hostname
    ? selected.alternate : undefined;
  const dashAltUrl = !existingAlt ? alternates?.get(selected.format) : undefined;
  const alternate = existingAlt ?? (dashAltUrl && dashAltUrl.hostname !== url.hostname &&
    sameTrack(url, dashAltUrl, source.site)
    ? { format: selected.format, url: dashAltUrl, audioOnly: true } : undefined);
  return alternate ? { ...selected, url, alternate } : { format: selected.format, url, audioOnly: selected.audioOnly };
}

function formatSummary(data, source) {
  const formats = Array.isArray(data.formats) ? data.formats : [];
  const audio = formats.filter(row => typeof row?.acodec === 'string' && row.acodec !== 'none');
  const direct = audio.filter(row => row.protocol === 'https' && !row.fragments?.length);
  const recognized = direct.filter(row => mediaUrl(row.url, source));
  const destinationClasses = {};
  for(const row of direct){
    const url=URL.parse(row.url??'');
    const validDestination=!!url&&url.protocol==='https:'&&siteRules[source.site].cdn.test(url.hostname);
    const reason=!url?'missing-url':!validDestination?'out-of-scope':url.pathname!=='/videoplayback'?'unexpected-path':
      !url.searchParams.has('id')?'missing-media-id':!url.searchParams.has('itag')?'missing-itag':
      url.searchParams.get('itag')!==youtubeItag(row.format_id)?'format-id-mismatch':'recognized';
    destinationClasses[reason]=(destinationClasses[reason]??0)+1;
  }
  return { formats: formats.length, playableAudio: audio.length,
    directAudio: direct.length, recognizedDestination:recognized.length,
    segmentedAudio: audio.filter(row => ['m3u8','m3u8_native','http_dash_segments'].includes(row.protocol)).length,
    storyboards: formats.filter(row => row?.protocol === 'mhtml').length,
    ...(source.site==='youtube'&&{destinationClasses}) };
}

function sourceHeaders(format, source) {
  const headers = { 'Accept-Encoding': 'identity' };
  const metadata = format.http_headers ?? {};
  if (typeof metadata['User-Agent'] === 'string' && /^[ -~]{1,512}$/u.test(metadata['User-Agent'])) {
    headers['User-Agent'] = metadata['User-Agent'];
  }
  const referer = URL.parse(metadata.Referer ?? '');
  if (referer?.protocol === 'https:' && !referer.username && !referer.password && !referer.port &&
      siteRules[source.site].metadata.test(referer.hostname)) {
    headers.Referer = source.url;
  }
  return headers;
}

async function readTrackResponse(net, initial, source, headers, signal, onRequest) {
  let url = initial;
  const seen = new Set();
  for (let hop = 0; hop <= 4; hop++) {
    if (seen.has(url.href)) throw fail('media-redirect-loop');
    seen.add(url.href);
    onRequest?.(hop);
    const response = await net.request(url, { headers, signal });
    if (!redirectStatuses.has(response.statusCode)) return response;
    const location = URL.parse(response.headers.location ?? '', url);
    response.destroy();
    const next = mediaUrl(location?.href, source);
    if (!next || !sameTrack(initial, next, source.site)) throw fail('media-redirect-out-of-scope');
    url = next;
  }
  throw fail('media-redirect-limit');
}

function responseExtent(response, range, ifRange) {
  const { statusCode, headers } = response;
  const retryAfter=String(headers['retry-after']??'').trim();
  const retryAfterSec=/^\d{1,5}$/.test(retryAfter)?Number(retryAfter):retryAfter.length<=64&&retryAfter?
    Math.ceil((Date.parse(retryAfter)-Date.now())/1000):undefined;
  if (refusalStatuses.has(statusCode) || [400, 410].includes(statusCode)) throw Object.assign(fail('media-http-' + statusCode),
    {httpStatus:statusCode,...(Number.isSafeInteger(retryAfterSec)&&retryAfterSec>=0&&retryAfterSec<=86400&&{retryAfterSec})});
  if (range && statusCode === 200) {
    const full = responseExtent(response);
    throw Object.assign(fail('media-unexpected-http-200'), { fullExtent: full });
  }
  if (statusCode !== (range ? 206 : 200)) throw Object.assign(fail('media-unexpected-http-' + statusCode),{httpStatus:statusCode});
  if (!range && headers['content-range'] !== undefined) throw fail('media-range-identity-mismatch');
  if (headers['content-encoding'] && headers['content-encoding'] !== 'identity') throw fail('media-content-encoding');
  if (!/^(?:audio\/|video\/|application\/(?:octet-stream|mp4)(?:;|$))/iu.test(headers['content-type'] ?? '')) {
    throw fail('media-unexpected-content-type');
  }
  const length = Number(headers['content-length']);
  if (!Number.isSafeInteger(length) || length < 1 || length > maxTrackBytes) throw fail('media-extent-out-of-scope');
  const etag = /^"[^"\r\n]+"$/u.test(headers.etag ?? '') ? headers.etag : undefined;
  const lastModified = typeof headers['last-modified'] === 'string' && headers['last-modified'].trim()
    ? headers['last-modified'].trim() : undefined;
  let total = length;
  let contentRange;
  if (range) {
    const [, from, to] = validRange.exec(range);
    const extent = /^bytes (\d+)-(\d+)\/(\d+)$/u.exec(headers['content-range'] ?? '');
    total = Number(extent?.[3]);
    if (!Number.isSafeInteger(total) || total > maxTrackBytes || total <= Number(from) || Number(extent?.[1]) !== Number(from) ||
        Number(extent?.[2]) !== Math.min(Number(to), total - 1) || length !== Number(extent?.[2]) - Number(from) + 1 ||
        (ifRange && etag !== ifRange)) throw fail('media-range-identity-mismatch');
    contentRange = headers['content-range'];
  }
  return { length, total, etag, lastModified, contentRange, contentType: headers['content-type'], status: statusCode };
}

export function checkedTrackResponse(response, range, ifRange, { signal, until } = {}) {
  let details;
  try { details=responseExtent(response,range,ifRange); }
  catch(error){response.destroy();throw error;}
  let blocks=0, firstBlockBytes, lastBlockBytes, bodyFault;
  const stream=async function*(){
    let bytes=0;
    try{
      for await(const block of response){
        blocks++;
        firstBlockBytes??=block.length;
        lastBlockBytes=block.length;
        bytes+=block.length;
        if(bytes>details.length)throw fail('media-body-exceeds-extent');
        yield block;
      }
      if(bytes!==details.length||!response.complete)throw Object.assign(fail('media-body-incomplete'),{
        ...(!response.complete&&bytes<details.length&&{mediaFault:'media-early-eof'})});
    }catch(error){
      until?.throwIfAborted();
      signal?.throwIfAborted();
      if(error instanceof VideoSourceError){bodyFault=error.mediaFault??error.code;throw error;}
      const fault=response.mediaFault??boundedFault(error);
      bodyFault=fault;
      throw Object.assign(fail('media-network-incomplete'),{...(fault&&{mediaFault:fault})});
    }finally{response.destroy();}
  };
  return {...details,stream:stream(),close:()=>response.destroy(),
    bodyTrace:()=>({blocks,firstBlockBytes,lastBlockBytes,httpComplete:response.complete===true,bodyFault,
      transportEvents:response.mediaTransportEvents?.slice(0,12)})};
}

async function probeRange(openTrack, signal) {
  let probe;
  try { probe = await openTrack({ range: 'bytes=0-0', signal }); }
  catch (error) {
    if (['media-unexpected-http-200', 'media-unexpected-http-416'].includes(error.code)) return;
    throw error;
  }
  try {
    for await (const _block of probe.stream) { /* Confirm the advertised Range has a complete body. */ }
    return { etag: probe.etag, lastModified: probe.lastModified, total: probe.total };
  } finally { probe.close(); }
}

// Ordinary CDN acquisition negotiates Range before downloading. An explicit
// HTTP denial terminates the task. Without a strong ETag, only one verified
// complete response can supply the track, except for immutable signed YouTube
// videoplayback URLs pinned by lmt+clen (where googlevideo omits ETag and
// severely throttles single multi-dozen-MB Range requests) with Last-Modified
// consistency enforced across chunks.
export async function* completeTrack(openTrack, { signal, blockSize = completeBlockSize, immutableRangeBytes, onTransfer = () => {}, onExtent = () => {} } = {}) {
  const verified = await probeRange(openTrack, signal);
  if (!verified) {
    onTransfer({ stage:'probe-full' });
    const body = await openTrack({ signal });
    try { yield* body.stream; onExtent(body); }
    finally { body.close(); }
    return;
  }

  const immutableChunked = !verified.etag && Number.isSafeInteger(immutableRangeBytes) && immutableRangeBytes === verified.total;
  const step = (verified.etag || immutableChunked) ? blockSize : verified.total;
  for (let offset = 0; offset < verified.total; offset += step) {
    signal?.throwIfAborted();
    const end = Math.min(offset + step, verified.total) - 1;
    let body;
    try { body = await openTrack({ range: 'bytes=' + offset + '-' + end, ifRange: verified.etag, signal }); }
    catch (error) {
      if (error.code !== 'media-unexpected-http-200') throw error;
      onTransfer({ stage:'range-body-200', offset, end, ifRange:!!verified.etag });
      if (error.fullExtent?.total !== verified.total ||
          (verified.etag && error.fullExtent.etag && error.fullExtent.etag !== verified.etag) ||
          (immutableChunked && (verified.lastModified ?? null) !== (error.fullExtent?.lastModified ?? null))) {
        throw fail('media-range-identity-mismatch');
      }
      throw Object.assign(error, { restart:verified });
    }
    try {
      if (body.total !== verified.total || body.length !== end - offset + 1 ||
          (immutableChunked && (verified.lastModified ?? null) !== (body.lastModified ?? null))) {
        throw fail('media-range-identity-mismatch');
      }
      yield* body.stream;
    } finally { body.close(); }
  }
  onExtent(verified);
}

export async function stageTrack(target, produce, signal, verify) {
  const temp = target + '.' + randomUUID() + '.part';
  const hash = createHash('sha256');
  let bytes = 0, closed;
  try {
    await produce(async (body, writeSignal = signal) => {
      const output = createWriteStream(temp, { flags:'wx', flush:true });
      closed = new Promise(resolve => output.once('close', resolve));
      await pipeline(body, async function* (chunks) {
        for await (const block of chunks) {
          bytes += block.length;
          if (bytes > maxTrackBytes) throw fail('media-extent-out-of-scope');
          hash.update(block);
          yield block;
        }
      }, output, { signal:writeSignal });
      return bytes;
    });
    signal?.throwIfAborted();
    if (!bytes) throw fail('media-body-incomplete');
    if(verify){await closed;await verify(temp);signal?.throwIfAborted();}
    await link(temp, target);
    return { path:target, bytes, sha256:hash.digest('hex') };
  } finally {
    await closed;
    await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

export async function materializeCompleteTrack(openTrack, target, { signal, blockSize, immutableRangeBytes, onTransfer = () => {} } = {}) {
  let verified;
  try {
    let extent;
    const result=await stageTrack(target,write=>write(completeTrack(openTrack,{signal,blockSize,immutableRangeBytes,onTransfer,onExtent:value=>{extent=value;}})),signal);
    return {...result,...(extent?.etag&&extent.total===result.bytes&&{representation:{etag:extent.etag,bytes:extent.total}})};
  } catch (error) {
    if (error instanceof VideoSourceError && error.code === 'media-unexpected-http-200' && error.restart) verified=error.restart;
    else throw error;
  }
  signal?.throwIfAborted();
  onTransfer({ stage:'full-fallback' });
  signal?.throwIfAborted();
  const full = await openTrack({ signal });
  try {
    const immutableChunked = !verified.etag && Number.isSafeInteger(immutableRangeBytes) && immutableRangeBytes === verified.total;
    if (full.total !== verified.total || (verified.etag && full.etag !== verified.etag) ||
        (immutableChunked && (verified.lastModified ?? null) !== (full.lastModified ?? null))) {
      throw fail('media-range-identity-mismatch');
    }
    const result = await stageTrack(target, async write => {
      if (await write(full.stream) !== verified.total) throw fail('media-body-incomplete');
    }, signal);
    onTransfer({ stage:'full-fallback-verified', bytes:result.bytes });
    return {...result,...(full.etag&&{representation:{etag:full.etag,bytes:full.total}})};
  } finally { full.close(); }
}

export async function verifyIndependentAudio(ffprobe,file,signal){
  let data;
  try{
    const {stdout}=await run(ffprobe,[
      '-v','error','-protocol_whitelist','file,pipe','-format_whitelist','mov,matroska,webm,mp3,ogg,aac,flac',
      '-show_entries','stream=codec_type','-of','json',file],{timeout:30000,maxBuffer:32768,windowsHide:true,signal});
    data=JSON.parse(stdout);
  }catch{signal?.throwIfAborted();throw fail('media-container-unverified');}
  if(!Array.isArray(data.streams)||!data.streams.some(s=>s.codec_type==='audio')||data.streams.some(s=>s.codec_type==='video'))
    throw fail('media-container-unverified');
}

export function createPublicSourceAdapter({
  ytDlp, ffmpegLocation, cwd, networkMode, proxyPort, withCookieFile, siteCookieStatus, audit = () => {},
}) {
  const effectiveMode = networkMode ?? (Number.isInteger(proxyPort) ? 'proxy' : 'direct');
  if (![ytDlp, ffmpegLocation, cwd].every(value => typeof value === 'string' && isAbsolute(value))) {
    throw fail('site-transport-not-configured');
  }
  if (effectiveMode === 'proxy' && (!Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65535)) {
    throw fail('site-transport-not-configured');
  }

  const scopeFor = (site, signal, deadline, allowedHosts, scopeAudit = audit) => {
    const timer = AbortSignal.timeout(deadline);
    const requestScope = signal ? AbortSignal.any([timer, signal]) : timer;
    return createSiteTransport({ mode: effectiveMode, port: proxyPort, site, allowedHosts, signal: requestScope, audit: scopeAudit });
  };

  async function resolveShare(raw, { signal, privacy } = {}) {
    if (privacy === 'local_only') throw fail('video-egress-forbidden');
    const source = readVideoLink(raw);
    if (source.site === 'local') throw fail('site-unsupported-public-source');
    if (!source.share) return source.url;
    const shareHosts = siteRules[source.site].share;
    const net = scopeFor(source.site, signal, 30000, { test: host => shareHosts.includes(host) });
    let next = source;
    const seen = new Set();
    try {
      for (let hop = 0; hop < 3; hop++) {
        if (seen.has(next.url)) throw fail('share-redirect-loop');
        seen.add(next.url);
        const response = await net.request(new URL(next.url), { signal });
        const status = response.statusCode;
        const location = URL.parse(response.headers.location ?? '', next.url);
        response.destroy();
        if (refusalStatuses.has(status)) throw fail('share-http-' + status);
        if (!redirectStatuses.has(status) || !location) throw fail('share-redirect-missing');
        try { next = readVideoLink(location.href); }
        catch { throw fail('share-redirect-out-of-scope'); }
        if (next.site !== source.site) throw fail('share-redirect-out-of-scope');
        if (!next.share) return next.url;
      }
      throw fail('share-redirect-limit');
    } catch (error) {
      signal?.throwIfAborted();
      throw error instanceof VideoSourceError ? error : fail('share-network-unavailable');
    } finally { net.close(); }
  }

  async function open(raw, { signal, allowSiteLogin = false, privacy, onAccess, onDiagnostic, onTransfer,
    visualMaxSide, boundAudio, boundVideo } = {}) {
    if (privacy === 'local_only') throw fail('video-egress-forbidden');
    const source = readVideoLink(raw);
    if (source.site === 'local') throw fail('site-unsupported-public-source');
    if (source.share) throw fail('unresolved-video-share');
    const rules = siteRules[source.site];
    const douyin = source.site === 'douyin';
    async function withLogin(callback) {
      if (!withCookieFile) throw fail('site-login-unavailable');
      try {
        return await withCookieFile(source.site, path => {
          if (typeof path !== 'string' || !isAbsolute(path)) throw fail('site-login-unavailable');
          return callback(path);
        });
      } catch (error) {
        signal?.throwIfAborted();
        throw error instanceof VideoSourceError ? error : fail('site-login-unavailable');
      }
    }
    let trace;
    const net = scopeFor(source.site,signal,(source.site==='bilibili'?240:45)*60*1000,{test:host=>rules.metadata.test(host)||rules.cdn.test(host)},event=>{
      audit(event);
      if (trace) {
        if (event.stage === 'dns-resolved') {
          trace.resolver = event.resolver;
          trace.dnsFallback ||= event.fallback;
        }
        if (event.stage === 'metadata-connect') trace.connected++;
        if (event.stage === 'metadata-connect-denied') trace.denied++;
        if (['metadata-dns-failed','metadata-upstream-failed'].includes(event.stage)) trace.failure = event;
      }
      if (douyin && /^(?:metadata|media)-connect(?:-denied)?$/u.test(event.stage)) onAccess?.({ stage: event.stage });
    });
    try {
      let usedLogin = false;
      if (douyin && allowSiteLogin === true) {
        const state = await siteCookieStatus?.(source.site);
        if (state === 'expired') throw fail('site-login-expired');
        if (state !== 'configured-unverified' && state !== 'unconfigured') throw fail('site-login-unavailable');
        usedLogin = state === 'configured-unverified';
      }
      const proxy = await net.metadataProxy(rules.metadata, source.site === 'bilibili'
        ? { maxInboundBytes: 16 * 1024 * 1024 - dashLimit } : {});
      let data;
      try {
        const readAttempt = async (cookieFile, attemptNumber) => {
          const metadataTimeout = AbortSignal.timeout(90000);
          const extractionSignal = signal ? AbortSignal.any([metadataTimeout, signal]) : metadataTimeout;
          const started = performance.now();
          const attempt = trace = {connected:0, denied:0};
          const mode = cookieFile ? 'cookie' : 'anonymous';
          let exitCode = null, extractorHint, spawned = false, code = 'site-metadata-ready';
          try {
            return await runMetadata(ytDlp, [
              '--ignore-config', '--no-plugin-dirs', '--no-cache-dir', '--no-cookies-from-browser',
              ...(cookieFile ? ['--cookies', cookieFile] : ['--no-cookies']),
              '--no-remote-components', '--no-js-runtimes', '--proxy', proxy.url, '--ffmpeg-location', ffmpegLocation,
              '--socket-timeout', '30', '--retries', '0', '--extractor-retries', '0', '--no-playlist', '--skip-download',
              ...(douyin ? ['--no-check-formats'] : []),
              '--use-extractors', rules.extractor, '--dump-single-json', '--', source.url,
            ], {cwd, signal:extractionSignal, douyin, onSpawn:() => {
              spawned = true;
              if (douyin) onAccess?.({stage:'metadata-attempt', mode});
            }, onExit:(result,hint) => { exitCode = result; extractorHint = hint; }});
          } catch (error) {
            code = explainMetadataTransport(error instanceof VideoSourceError ? error.code : 'site-metadata-unavailable', attempt);
            const classified=code===error?.code?error:fail(code);
            if(transientMetadataConnection(code,attempt))classified.retryableConnection=true;
            throw classified;
          } finally {
            trace = undefined;
            onDiagnostic?.({stage:'metadata',site:source.site,mode,code,spawned,exitCode,attemptNumber,
              elapsedMs:Math.round(performance.now() - started), connected:attempt.connected, denied:attempt.denied,
              ...(attempt.resolver && {resolver:attempt.resolver,dnsFallback:attempt.dnsFallback}),
              ...(source.site==='youtube'&&extractorHint&&{extractorHint}),
              ...(attempt.failure && {transportStage:attempt.failure.stage, transportCode:attempt.failure.code,
                ...(attempt.failure.proxyStatus !== undefined && {proxyStatus:attempt.failure.proxyStatus})}),
              ...(/^site-http-[45]\d{2}$/u.test(code) && {httpStatus:Number(code.slice(-3))})});
          }
        };
        const read = async cookieFile => {
          for(let n=1;;n++){
            try{return await readAttempt(cookieFile,n);}
            catch(error){
              signal?.throwIfAborted();
              if(!error.retryableConnection||n>=3)throw error;
              await delay(500*2**(n-1)+Math.floor(Math.random()*300),undefined,{signal});
            }
          }
        };
        try { data = await (usedLogin ? withLogin(read) : read()); }
        catch (error) {
          if (douyin) {
            if (usedLogin && error.code === 'site-login-required') throw fail('site-login-refresh-required');
            if (!usedLogin && error.code === 'site-extractor-cookie-required') throw fail('site-login-required');
            throw error;
          }
          if (error.code !== 'site-login-required' || allowSiteLogin !== true || !withCookieFile) throw error;
          data = await withLogin(read);
          usedLogin = true;
        }
      } finally { await proxy.close(); }

      let selected;
      try {
        if (source.site === 'bilibili' && !usedLogin && data && (data.availability == null || data.availability === 'public') &&
            Array.isArray(data.formats) && data.formats.length <= 128) {
          selected = await selectBiliTrack(data, source, net, signal, audit, { visualMaxSide, boundAudio, boundVideo, onDiagnostic });
        } else selected = selectTrack(data, source, source.site === 'bilibili' ? boundAudio : undefined);
      }
      catch (error) {
        if(error.code==='site-no-supported-http-track')onDiagnostic?.({stage:'track-selection',site:source.site,code:error.code,
          ...(Number.isFinite(data.duration)&&{durationSeconds:data.duration}),publiclyListed:data.availability==='public'&&!usedLogin,
          ...formatSummary(data,source)});
        throw error;
      }
      const { format, audioOnly, url, alternate } = selected;
      const cookieOrigin = douyin && usedLogin && rules.metadata.test(url.hostname);
      const identity = Object.freeze({ platform: source.site, objectId: source.id,
        edition: String(data.release_timestamp ?? data.timestamp ?? 'published'),
        part: source.part, track: format.format_id, container: format.ext,
        continuous: !cookieOrigin && audioOnly && ['webm', 'm4a', 'mp3', 'ogg', 'opus'].includes(format.ext) });
      const accountState = usedLogin ? 'authenticated' : 'anonymous';
      const accessRestricted=usedLogin||['private','unlisted','needs_auth','subscriber_only','premium_only'].includes(data.availability);
      const audioLanguage=/^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,3}$/iu.test(format.language??'')?format.language:undefined;
      const byteHint=Number.isSafeInteger(format.filesize)?format.filesize:format.filesize_approx;
      const metadata = Object.freeze({ url: source.url, identity, durationSeconds: data.duration,
        ...(Number.isSafeInteger(byteHint)&&byteHint>0&&byteHint<=maxTrackBytes&&{trackBytesHint:byteHint}),
        audioOnly, audioCodec: format.acodec, audioLanguage, usedLogin, accountState, accessRestricted,
        publiclyListed:data.availability==='public'&&!usedLogin });
      async function openRendition({range,ifRange,signal:until,onRequest}={}, rendition=selected) {
        if (cookieOrigin) throw fail('media-complete-transfer-required');
        const bounds = range === undefined ? undefined : validRange.exec(range);
        if ((range !== undefined && (!bounds || Number(bounds[1]) > Number(bounds[2]) || Number(bounds[2]) >= maxTrackBytes)) ||
            (ifRange !== undefined && (!bounds || !/^"[^"\r\n]{1,512}"$/u.test(ifRange)))) {
          throw fail('media-range-invalid');
        }
        let response;
        try {
          response = await readTrackResponse(net, rendition.url, source, { ...sourceHeaders(rendition.format,source), ...(bounds && { Range: range }),
            ...(ifRange && { 'If-Range': ifRange }) }, until,onRequest);
          return checkedTrackResponse(response,range,ifRange,{signal,until});
        } catch (error) {
          response?.destroy();
          until?.throwIfAborted();
          signal?.throwIfAborted();
          if(error instanceof VideoSourceError)throw error;
          const fault=boundedFault(error);
          throw Object.assign(fail('media-network-unavailable'),{...(fault&&{mediaFault:fault})});
        }
      }
      const openTrack=options=>openRendition(options);
      function visualTrack(maxSide, maxWholeBytes) {
        if (accessRestricted || usedLogin) return;
        const selectedVideo = selectVisualTrack(data,source,selected,maxSide,maxWholeBytes,source.site === 'bilibili' ? boundVideo : undefined);
        if (!selectedVideo) return;
        return { binding: selectedVideo.binding, open: opts => openRendition(opts,selectedVideo) };
      }
      async function materializeTrack(target, { signal: until, wholeTrack } = {}) {
        if (typeof target !== 'string' || !isAbsolute(target)) throw fail('media-task-path-invalid');
        const canUseWhole=wholeTrack&&source.site==='bilibili'&&audioOnly&&!cookieOrigin;
        const verify=file=>verifyIndependentAudio(join(ffmpegLocation,process.platform==='win32'?'ffprobe.exe':'ffprobe'),file,until);
        let acquiredExtent;
        const asset = canUseWhole
          ? await materializeWholeTrack(openTrack,produce=>stageTrack(target,produce,until,verify),{...wholeTrack,signal:until,
            onExtent:value=>{acquiredExtent=value;},
            ...(alternate&&!usedLogin&&{alternate:options=>openRendition(options,alternate)})})
          : cookieOrigin
          ? await stageTrack(target,async write=>{
            const deadline = AbortSignal.timeout(15 * 60 * 1000);
            const transferSignal = AbortSignal.any([deadline, ...[signal, until].filter(Boolean)]);
            const mediaProxy = await net.metadataProxy({ test: host => rules.cdn.test(host) }, {
              maxInboundBytes: maxTrackBytes + 16 * 1024 * 1024, stage: 'media',
            });
            try {
              await withLogin(cookieFile => downloadDouyinOrigin(ytDlp, {
                cwd, signal: transferSignal, cookieFile, proxy: mediaProxy.url, source, selected,
                writeBody:async (body, writeSignal)=>{
                  const bytes=await write(body,writeSignal);
                  if (Number.isSafeInteger(format.filesize) && format.filesize > 0 && bytes !== format.filesize)
                    throw fail('media-body-incomplete');
                },
              }));
            } finally { await mediaProxy.close(); }
          },until)
          : await (async () => {
            const youtubeClen = source.site === 'youtube' &&
              url.searchParams.getAll('lmt').length === 1 && url.searchParams.get('lmt') &&
              url.searchParams.getAll('clen').length === 1 && /^\d+$/u.test(url.searchParams.get('clen') ?? '')
              ? Number(url.searchParams.get('clen')) : undefined;
            const youtubeChunkOpts = Number.isSafeInteger(youtubeClen) && youtubeClen > 0
              ? { blockSize: 2 * 1024 * 1024, immutableRangeBytes: youtubeClen } : {};
            return materializeCompleteTrack(openTrack, target, { signal: until, onTransfer, ...youtubeChunkOpts });
          })();
        return { ...asset, ...(acquiredExtent&&{representation:acquiredExtent}),kind: audioOnly ? 'encoded-track' : 'media-container',
          identity, usedLogin, accountState, accessRestricted, publiclyListed:metadata.publiclyListed };
      }
      async function probeTransport({ signal: until } = {}) {
        if (!identity.continuous) return;
        const probe = await probeRange(openTrack, until);
        if (!probe?.etag) return;
        const { etag, total: bytes } = probe;
        const address = 'https://dsh.invalid/track/' + randomUUID();
        return Object.freeze({
          url: address, etag, bytes,
          async request(requested, options = {}) {
            if (requested !== address) throw fail('media-range-address-mismatch');
            const fields = new Headers(options.headers);
            const range = fields.get('Range');
            const ifRange = fields.get('If-Range');
            if (!validRange.test(range ?? '') || ifRange !== etag) throw fail('media-range-invalid');
            const body = await openTrack({ range, ifRange, signal: options.signal });
            return new Response(Readable.toWeb(Readable.from(body.stream)), { status: body.status, headers: {
              'Content-Type': body.contentType, 'Content-Range': body.contentRange, 'Content-Length': String(body.length), ETag: body.etag,
            } });
          },
        });
      }
      return Object.freeze({ metadata, openTrack, visualTrack, materializeTrack, probeTransport, close: net.close });
    } catch (error) {
      net.close();
      signal?.throwIfAborted();
      throw error instanceof VideoSourceError ? error : fail('site-source-unavailable');
    }
  }
  return Object.freeze({ resolveShare, open });
}
