// Copyright (c) 2026 chinjason101-lang
// SPDX-License-Identifier: SUL-1.0

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { gzipSync } from 'node:zlib';
import { artifact, sha256 } from '../plugin/host/util.mjs';
import { createSiteTransport, resolveDnsWithFallback } from '../plugin/sources/network.mjs';
import {
  createPublicSourceAdapter,
  explainMetadataTransport,
  selectBiliTrack,
  selectTrack,
  selectVisualTrack,
  transientMetadataConnection,
} from '../plugin/sources/public-source.mjs';
import { readVideoInput, requestVideos, stripOwnerVideoLinks } from '../plugin/sources/video-request.mjs';
import { createVisualAssets } from '../plugin/sources/visual-asset.mjs';

const bvid = 'BV1Ab2Cd3Ef4';
const cid = '100200300';
const source = Object.freeze({
  site: 'bilibili',
  id: bvid,
  part: '1',
  url: `https://www.bilibili.com/video/${bvid}/?p=1`,
});

const audioPath = `/upgcxcode/00/30/${cid}/${cid}-1-30280.m4s`;
const videoPath = `/upgcxcode/00/30/${cid}/${cid}-1-30016.m4s`;
const daAudioPath = `/upgcxcode/00/30/${cid}/${cid}_da1-1-30280.m4s`;
const daVideoPath = `/upgcxcode/00/30/${cid}/${cid}_da1-1-30016.m4s`;

const makeAudioFormat = (url, overrides = {}) => ({
  format_id: '30280',
  ext: 'm4a',
  protocol: 'https',
  acodec: 'mp4a.40.2',
  vcodec: 'none',
  filesize: 1024000,
  http_headers: {
    'User-Agent': 'SyntheticAgent/1.0',
    Referer: source.url,
  },
  url,
  ...overrides,
});

const makeVideoFormat = (url, overrides = {}) => ({
  format_id: '30016',
  ext: 'mp4',
  protocol: 'https',
  acodec: 'none',
  vcodec: 'avc1.64001e',
  width: 320,
  height: 180,
  filesize: 2048000,
  http_headers: {
    'User-Agent': 'SyntheticAgent/1.0',
    Referer: source.url,
  },
  url,
  ...overrides,
});

const makeMetadata = (formats, overrides = {}) => ({
  id: `${bvid}_p1`,
  extractor: 'bilibili',
  duration: 120,
  availability: 'public',
  formats,
  ...overrides,
});

function mockHttpResponse({ statusCode = 200, headers = {}, body = Buffer.alloc(0), complete = true }) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const stream = Readable.from(payload.length ? [payload] : []);
  stream.statusCode = statusCode;
  stream.headers = headers;
  stream.complete = complete;
  return stream;
}

function makePlayurlPayload({
  durationMs = 120000,
  code = 0,
  audioRows = [],
  videoRows = [],
} = {}) {
  return {
    code,
    data: {
      timelength: durationMs,
      dash: {
        audio: audioRows,
        video: videoRows,
      },
    },
  };
}

test('Bilibili proxy DoH uses dedicated resolver pair, fails over on transient transport errors, and fails closed on security rejections', async () => {
  const signal = new AbortController().signal;
  const biliCalls = [];
  const selected = [];
  const reset = Object.assign(new Error('synthetic reset'), { code: 'ECONNRESET' });

  const resolved = await resolveDnsWithFallback({
    host: 'api.bilibili.com',
    site: 'bilibili',
    signal,
    resolveOnce: async (endpoint, host) => {
      biliCalls.push([endpoint, host]);
      if (biliCalls.length === 1) throw reset;
      return '93.184.216.34';
    },
    selected: (endpoint, fallback) => selected.push([endpoint, fallback]),
  });
  assert.equal(resolved, '93.184.216.34');
  assert.deepEqual(biliCalls, [
    ['dns.alidns.com', 'api.bilibili.com'],
    ['doh.pub', 'api.bilibili.com'],
  ]);
  assert.deepEqual(selected, [['doh.pub', true]]);

  // Default / YouTube profile remains on Cloudflare DoH endpoints.
  const ytCalls = [];
  await resolveDnsWithFallback({
    host: 'www.youtube.com',
    site: 'youtube',
    signal,
    resolveOnce: async endpoint => {
      ytCalls.push(endpoint);
      if (ytCalls.length === 1) throw reset;
      return '93.184.216.34';
    },
  });
  assert.deepEqual(ytCalls, ['cloudflare-dns.com', 'one.one.one.one']);

  // Security rejections never trigger resolver failover.
  for (const code of [
    'network-private-address',
    'network-dns-no-public-answer',
    'network-dns-response-invalid',
    'network-tls-unverified',
    'ERR_TLS_CERT_ALTNAME_INVALID',
  ]) {
    let attempts = 0;
    await assert.rejects(
      resolveDnsWithFallback({
        host: 'api.bilibili.com',
        site: 'bilibili',
        signal,
        resolveOnce: async () => {
          attempts++;
          throw Object.assign(new Error(code), { code });
        },
      }),
      { code },
    );
    assert.equal(attempts, 1, `Should not fail over on ${code}`);
  }
});

test('site transport keeps direct mode portable without hardcoded proxies, enforces proxy config, and enforces Bilibili 23-request metadata budget', async t => {
  // Proxy mode without a user-configured port must fail closed (no hardcoded default port).
  assert.throws(
    () => createSiteTransport({ mode: 'proxy', site: 'bilibili', allowedHosts: /^api\.bilibili\.com$/u }),
    { code: 'site-transport-not-configured' },
  );
  assert.throws(
    () => createPublicSourceAdapter({
      ytDlp: join(tmpdir(), 'yt-dlp.exe'),
      ffmpegLocation: tmpdir(),
      cwd: tmpdir(),
      networkMode: 'proxy',
    }),
    { code: 'site-transport-not-configured' },
  );

  // Direct mode works without proxyPort, audits system-direct, and blocks non-public / fake-IP DNS answers.
  const auditEvents = [];
  const directFakeIp = createSiteTransport({
    mode: 'direct',
    site: 'bilibili',
    allowedHosts: /^api\.bilibili\.com$/u,
    audit: e => auditEvents.push(e),
    lookup: async () => [{ address: '198.18.0.10', family: 4 }],
  });
  t.after(() => directFakeIp.close());
  await assert.rejects(
    directFakeIp.request(new URL('https://api.bilibili.com/x/player/playurl')),
    { code: 'network-private-address' },
  );
  await assert.rejects(
    directFakeIp.request(new URL('https://evil.example.com/test')),
    { code: 'network-host-out-of-scope' },
  );

  // Metadata proxy caps Bilibili CONNECT requests at 23 (reserving 1 for completeBiliDash) vs 24 for other sites.
  const connectViaProxy = (proxyUrl, targetHost) => new Promise((resolve, reject) => {
    const parsed = new URL(proxyUrl);
    const auth = 'Basic ' + Buffer.from(`${parsed.username}:${parsed.password}`).toString('base64');
    const req = httpRequest({
      hostname: parsed.hostname,
      port: Number(parsed.port),
      method: 'CONNECT',
      path: `${targetHost}:443`,
      headers: { Host: `${targetHost}:443`, 'Proxy-Authorization': auth },
    });
    req.once('error', reject);
    req.once('connect', (res, socket) => {
      socket.destroy();
      resolve(res.statusCode);
    });
    req.end();
  });

  // Use a closed local port to verify proxy-unreachable classification without touching external hosts.
  const probeServer = createServer();
  probeServer.listen(0, '127.0.0.1');
  await once(probeServer, 'listening');
  const closedPort = probeServer.address().port;
  await new Promise(resolve => probeServer.close(resolve));

  const biliAudit = [];
  const biliTransport = createSiteTransport({
    mode: 'proxy',
    port: closedPort,
    site: 'bilibili',
    allowedHosts: /^(?:www|api)\.bilibili\.com$/u,
    audit: e => biliAudit.push(e),
  });
  t.after(() => biliTransport.close());
  const biliProxy = await biliTransport.metadataProxy(/^(?:www|api)\.bilibili\.com$/u);
  t.after(() => biliProxy.close());

  // First 23 requests reach the proxy upstream check (502 because local proxy is closed), 24th is denied (403).
  for (let i = 0; i < 23; i++) {
    const status = await connectViaProxy(biliProxy.url, 'api.bilibili.com');
    assert.equal(status, 502, `Request ${i + 1} should pass cap and fail on closed proxy`);
  }
  assert.equal(await connectViaProxy(biliProxy.url, 'api.bilibili.com'), 403);
  assert.ok(biliAudit.some(e => e.stage === 'metadata-dns-failed' && e.code === 'network-proxy-unreachable'));
  assert.ok(biliAudit.some(e => e.stage === 'metadata-connect-denied'));

  // Non-Bilibili site allows 24 requests before denying the 25th.
  const ytTransport = createSiteTransport({
    mode: 'direct',
    site: 'youtube',
    allowedHosts: /^www\.youtube\.com$/u,
    lookup: async () => [{ address: '127.0.0.1', family: 4 }],
  });
  t.after(() => ytTransport.close());
  const ytProxy = await ytTransport.metadataProxy(/^www\.youtube\.com$/u);
  t.after(() => ytProxy.close());
  for (let i = 0; i < 24; i++) {
    assert.equal(await connectViaProxy(ytProxy.url, 'www.youtube.com'), 502);
  }
  assert.equal(await connectViaProxy(ytProxy.url, 'www.youtube.com'), 403);
});

test('metadata transport classification and transient retry separate transient faults from security and site refusals', () => {
  // Unreachable local proxy during DoH is classified as proxy-unavailable, not DNS-unavailable.
  const proxyDownTrace = {
    connected: 0,
    denied: 0,
    failure: { stage: 'metadata-dns-failed', code: 'network-proxy-unreachable' },
  };
  const proxyCode = explainMetadataTransport('site-metadata-unavailable', proxyDownTrace);
  assert.equal(proxyCode, 'site-metadata-proxy-unavailable');
  assert.equal(transientMetadataConnection(proxyCode, proxyDownTrace), true);

  // Direct-mode temporary DNS failure and DNS timeout are retryable when zero connections reached the site.
  for (const dnsCode of ['network-dns-temporary', 'network-dns-timeout', 'network-connection-reset', 'network-connect-timeout']) {
    const trace = { connected: 0, denied: 0, failure: { stage: 'metadata-dns-failed', code: dnsCode } };
    const explained = explainMetadataTransport('site-metadata-unavailable', trace);
    assert.equal(explained, 'site-metadata-dns-unavailable');
    assert.equal(transientMetadataConnection(explained, trace), true, `Expected ${dnsCode} to be retryable`);
  }

  // Proxy 502/503/504 are retryable, while 403/407 are not.
  for (const status of [502, 503, 504]) {
    const trace = { connected: 0, denied: 0, failure: { stage: 'metadata-upstream-failed', code: 'network-proxy-connect-refused', proxyStatus: status } };
    assert.equal(transientMetadataConnection('site-metadata-proxy-unavailable', trace), true);
  }
  for (const status of [403, 407]) {
    const trace = { connected: 0, denied: 0, failure: { stage: 'metadata-upstream-failed', code: 'network-proxy-connect-refused', proxyStatus: status } };
    assert.equal(transientMetadataConnection('site-metadata-proxy-unavailable', trace), false);
  }

  // Policy/TLS/private-IP failures or traces that already connected or were denied must NEVER retry.
  const privateTrace = { connected: 0, denied: 0, failure: { stage: 'metadata-dns-failed', code: 'network-private-address' } };
  assert.equal(explainMetadataTransport('site-metadata-unavailable', privateTrace), 'site-metadata-dns-policy-denied');
  assert.equal(transientMetadataConnection('site-metadata-dns-policy-denied', privateTrace), false);

  const tlsTrace = { connected: 0, denied: 0, failure: { stage: 'metadata-dns-failed', code: 'network-tls-unverified' } };
  assert.equal(explainMetadataTransport('site-metadata-unavailable', tlsTrace), 'site-metadata-tls-unverified');
  assert.equal(transientMetadataConnection('site-metadata-tls-unverified', tlsTrace), false);

  const connectedTrace = { connected: 1, denied: 0, failure: { stage: 'metadata-upstream-failed', code: 'network-connection-reset' } };
  assert.equal(explainMetadataTransport('site-http-412', connectedTrace), 'site-http-412');
  assert.equal(transientMetadataConnection('site-metadata-proxy-unavailable', connectedTrace), false);

  const deniedTrace = { connected: 0, denied: 1, failure: { stage: 'metadata-dns-failed', code: 'network-connection-reset' } };
  assert.equal(explainMetadataTransport('site-metadata-unavailable', deniedTrace), 'site-metadata-connect-denied');
  assert.equal(transientMetadataConnection('site-metadata-connect-denied', deniedTrace), false);
});

test('selectTrack prefers non-redirecting allowed Bilibili mirrors and skips playurl when audio is already valid', async () => {
  const hwUrl = `https://upos-sz-mirrorhw.bilivideo.com${audioPath}`;
  const cosUrl = `https://upos-sz-mirrorcos.bilivideo.com${audioPath}`;
  const aliUrl = `https://upos-sz-mirrorali.bilivideo.com${audioPath}`;
  const edgeVideoUrl = `https://xy1.mcdn.bilivideo.cn:4483/v1/resource${videoPath}`;
  const otherEdgeAudio = `https://node1.edge.mountaintoys.cn:8082/upgcxcode/00/30/${cid}/${cid}-1-30216.m4s`;

  const metadata = makeMetadata([
    makeAudioFormat(hwUrl),
    makeAudioFormat(cosUrl),
    makeAudioFormat(aliUrl),
    makeAudioFormat(otherEdgeAudio, { format_id: '30216' }),
    makeVideoFormat(edgeVideoUrl),
  ]);

  let apiCalls = 0;
  const net = {
    async request() {
      apiCalls++;
      throw new Error('must not call playurl when audio track is already valid');
    },
  };

  const selected = await selectBiliTrack(metadata, source, net, new AbortController().signal);
  assert.equal(apiCalls, 0);
  assert.equal(selected.url.hostname, 'upos-sz-mirrorcos.bilivideo.com');
  assert.equal(selected.alternate?.url.hostname, 'upos-sz-mirrorali.bilivideo.com');

  // When both audio and requested visual track are already on valid non-redirecting mirrors, still zero API calls.
  const visualMeta = makeMetadata([
    makeAudioFormat(cosUrl),
    makeVideoFormat(`https://upos-sz-mirrorcos.bilivideo.com${videoPath}`),
    makeVideoFormat(edgeVideoUrl, { format_id: '30064', width: 640, height: 360 }),
  ]);
  const visualSelected = await selectBiliTrack(visualMeta, source, net, new AbortController().signal, () => {}, {
    visualMaxSide: 360,
    boundAudio: '30280',
    boundVideo: '30016',
  });
  assert.equal(apiCalls, 0);
  assert.equal(visualSelected.url.hostname, 'upos-sz-mirrorcos.bilivideo.com');
});

test('selectBiliTrack recovers non-443 edge audio via gzipped playurl, picks non-redirecting mirror and backup alternate', async () => {
  const edgeAudio = `https://xy1.mcdn.bilivideo.cn:4483/v1/resource${audioPath}`;
  const hwAudio = `https://upos-sz-mirrorhw.bilivideo.com${audioPath}`;
  const cosAudio = `https://upos-sz-mirrorcos.bilivideo.com${audioPath}`;
  const aliAudio = `https://upos-sz-mirrorali.bilivideo.com${audioPath}`;
  const evilAudio = `https://evil.example.com${audioPath}`;

  const metadata = makeMetadata([makeAudioFormat(edgeAudio)]);
  const audits = [];
  const seenRequests = [];

  const playPayload = makePlayurlPayload({
    durationMs: 120000,
    audioRows: [{
      id: 30280,
      codecs: 'mp4a.40.2',
      mimeType: 'audio/mp4',
      baseUrl: edgeAudio,
      backupUrl: [evilAudio, hwAudio, cosAudio, aliAudio],
    }],
  });

  const net = {
    async request(url, options) {
      seenRequests.push({ url: url.href, headers: options.headers });
      return mockHttpResponse({
        statusCode: 200,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'content-encoding': 'gzip',
        },
        body: gzipSync(Buffer.from(JSON.stringify(playPayload))),
      });
    },
  };

  const selected = await selectBiliTrack(metadata, source, net, new AbortController().signal, e => audits.push(e));
  assert.equal(seenRequests.length, 1);
  assert.equal(
    seenRequests[0].url,
    `https://api.bilibili.com/x/player/playurl?bvid=${bvid}&cid=${cid}&fnval=4048&qn=80`,
  );
  assert.equal(seenRequests[0].headers.Referer, source.url);
  assert.equal(seenRequests[0].headers['Accept-Encoding'], 'gzip');
  assert.equal(selected.url.href, cosAudio);
  assert.equal(selected.alternate?.url.href, aliAudio);
  assert.deepEqual(audits, [{ stage: 'bili-dash', matched: 1 }]);
});

test('selectBiliTrack upgrades redirecting mirror and retains validated audio only on transport faults', async () => {
  const hwUrl = `https://upos-sz-mirrorhwo1.bilivideo.com${audioPath}`;
  const cosUrl = `https://upos-sz-mirrorcos.bilivideo.com${audioPath}`;

  // Case 1: Successful upgrade from redirecting mirror to non-redirecting allowed mirror.
  const upgraded = await selectBiliTrack(
    makeMetadata([makeAudioFormat(hwUrl)]),
    source,
    {
      async request() {
        return mockHttpResponse({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(makePlayurlPayload({
            audioRows: [{
              id: 30280,
              codecs: 'mp4a.40.2',
              mimeType: 'audio/mp4',
              baseUrl: hwUrl,
              backupUrl: [cosUrl],
            }],
          })),
        });
      },
    },
    new AbortController().signal,
  );
  assert.equal(upgraded.url.href, cosUrl);
  assert.equal(upgraded.format.format_id, '30280');

  // Case 2: Transport fault retains already-validated audio and audits retainedAudio: true.
  for (const faultCode of ['ECONNRESET', 'ETIMEDOUT', 'network-connect-timeout', 'network-header-timeout', 'network-dns-temporary']) {
    const audits = [];
    const retained = await selectBiliTrack(
      makeMetadata([makeAudioFormat(hwUrl)]),
      source,
      {
        async request() {
          throw Object.assign(new Error('transient'), { code: faultCode });
        },
      },
      new AbortController().signal,
      e => audits.push(e),
    );
    assert.equal(retained.url.href, hwUrl, `Should retain audio on ${faultCode}`);
    assert.ok(audits.some(e => e.stage === 'bili-dash' && e.retainedAudio === true && e.transportCode === faultCode));
  }

  // Case 3: Non-transport failures (HTTP refusal, API error, identity mismatch, TLS failure, bad MIME, oversized) fail closed.
  const fatalCases = [
    ['HTTP 412 refusal', async () => mockHttpResponse({ statusCode: 412, headers: { 'content-type': 'application/json' } }), 'site-http-412'],
    ['HTTP 403 refusal', async () => mockHttpResponse({ statusCode: 403, headers: { 'content-type': 'application/json' } }), 'site-http-403'],
    ['API code != 0', async () => mockHttpResponse({
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(makePlayurlPayload({ code: -404 })),
    }), 'site-metadata-api-error'],
    ['timelength mismatch', async () => mockHttpResponse({
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(makePlayurlPayload({ durationMs: 999000 })),
    }), 'site-video-identity-mismatch'],
    ['HTML content-type', async () => mockHttpResponse({
      statusCode: 200,
      headers: { 'content-type': 'text/html' },
      body: '<html>blocked</html>',
    }), 'site-metadata-invalid'],
    ['unsupported content-encoding', async () => mockHttpResponse({
      statusCode: 200,
      headers: { 'content-type': 'application/json', 'content-encoding': 'br' },
      body: '{}',
    }), 'site-metadata-invalid'],
    ['truncated body', async () => mockHttpResponse({
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: '{}',
      complete: false,
    }), 'site-metadata-invalid'],
    ['oversized response', async () => mockHttpResponse({
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.alloc(600 * 1024, 0x20),
    }), 'site-metadata-size-limit'],
    ['TLS verification error', async () => {
      throw Object.assign(new Error('bad cert'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
    }, 'site-metadata-tls-unverified'],
  ];

  for (const [label, handler, expectedCode] of fatalCases) {
    const diagnostics = [];
    await assert.rejects(
      selectBiliTrack(
        makeMetadata([makeAudioFormat(hwUrl)]),
        source,
        { request: handler },
        new AbortController().signal,
        () => {},
        { onDiagnostic: d => diagnostics.push(d) },
      ),
      { code: expectedCode },
      `Expected ${label} to fail closed with ${expectedCode}`,
    );
    assert.equal(diagnostics.length, 1);
    assert.equal(diagnostics[0].code, expectedCode);
  }
});

test('selectBiliTrack enforces strict edge host allowlist, path identity, DRM denial, and visual binding with _da CIDs', async () => {
  // Disallowed non-443 host must NEVER trigger playurl.
  let calls = 0;
  await assert.rejects(
    selectBiliTrack(
      makeMetadata([makeAudioFormat(`https://evil.example.com:8082${audioPath}`)]),
      source,
      { async request() { calls++; return mockHttpResponse({}); } },
      new AbortController().signal,
    ),
    { code: 'site-no-supported-http-track' },
  );
  assert.equal(calls, 0);

  // Edge audio + edge video with _da CID format resolves both in one playurl call and binds cleanly.
  const edgeDaAudio = `https://node1.edge.mountaintoys.cn:8082/v1/resource${daAudioPath}`;
  const edgeDaVideo = `https://node1.edge.mountaintoys.cn:8082/v1/resource${daVideoPath}`;
  const cosDaAudio = `https://upos-sz-mirrorcos.bilivideo.com${daAudioPath}`;
  const cosDaVideo = `https://upos-sz-mirrorcos.bilivideo.com${daVideoPath}`;
  const meta = makeMetadata([
    makeAudioFormat(edgeDaAudio),
    makeVideoFormat(edgeDaVideo),
  ]);

  let playCalls = 0;
  const audio = await selectBiliTrack(
    meta,
    source,
    {
      async request() {
        playCalls++;
        return mockHttpResponse({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(makePlayurlPayload({
            audioRows: [
              // DRM row must be ignored even if matching path.
              { id: 30280, codecs: 'mp4a.40.2', mimeType: 'audio/mp4', has_drm: true, baseUrl: cosDaAudio },
              { id: 30280, codecs: 'mp4a.40.2', mimeType: 'audio/mp4', baseUrl: edgeDaAudio, backupUrl: [cosDaAudio] },
            ],
            videoRows: [
              { id: 30016, codecs: 'avc1.64001e', mimeType: 'video/mp4', width: 320, height: 180, baseUrl: edgeDaVideo, backupUrl: [cosDaVideo] },
            ],
          })),
        });
      },
    },
    new AbortController().signal,
    () => {},
    { visualMaxSide: 360, boundAudio: '30280', boundVideo: '30016' },
  );
  assert.equal(playCalls, 1);
  assert.equal(audio.url.href, cosDaAudio);

  const visual = selectVisualTrack(meta, source, audio, 360, 400000, '30016');
  assert.ok(visual);
  assert.equal(visual.url.href, cosDaVideo);
  assert.equal(visual.binding.audio, '30280');
  assert.equal(visual.binding.video, '30016');

  // Mismatched boundVideo returns undefined.
  assert.equal(selectVisualTrack(meta, source, audio, 360, 400000, '30064'), undefined);

  // boundAudio mismatch in selectTrack throws site-no-supported-http-track.
  assert.throws(() => selectTrack(meta, source, '30216'), { code: 'site-no-supported-http-track' });
});

test('createVisualAssets passes visualMaxSide, boundAudio, and boundVideo to sites.open and enforces identity match', async t => {
  const root = await mkdtemp(join(tmpdir(), 'zhiyin-bili-visual-'));
  const taskId = sha256('bili-visual-binding-fixture');
  const dir = join(root, taskId);
  await mkdir(dir, { recursive: true });
  const db = new DatabaseSync(':memory:');
  t.after(async () => {
    db.close();
    await rm(root, { recursive: true, force: true });
  });

  const meta = makeMetadata([
    makeAudioFormat(`https://upos-sz-mirrorcos.bilivideo.com${daAudioPath}`),
    makeVideoFormat(`https://upos-sz-mirrorcos.bilivideo.com${daVideoPath}`),
  ]);
  const audio = selectTrack(meta, source);
  const visual = selectVisualTrack(meta, source, audio, 360, 400000);
  const identity = { platform: 'bilibili', objectId: bvid, part: '1', track: '30280' };
  const sourceRecord = { identity, kind: 'encoded-track', visualBinding: visual.binding };
  const task = {
    id: taskId,
    url: source.url,
    phases: {
      media: {
        status: 'ready',
        artifact: await artifact(join(dir, 'source.json'), JSON.stringify(sourceRecord)),
      },
    },
  };

  const openCalls = [];
  const acquire = createVisualAssets({
    sites: {
      async open(url, options) {
        openCalls.push({ url, options });
        return {
          metadata: { identity },
          visualTrack: () => undefined,
          close() {},
        };
      },
    },
    bins: { ffmpeg: '', ffprobe: '' },
    db,
    policy: {
      allowImages: true,
      sites: ['bilibili'],
      maxSide: 360,
      allowWhole: false,
      maxWholeBytes: 400000,
      maxBytes: 1600000,
      allowPreroll: true,
    },
  });

  await assert.rejects(
    acquire({
      task,
      source: sourceRecord,
      directory: dir,
      window: { from: 0, to: 5 },
      check: async () => {},
      signal: new AbortController().signal,
    }),
    { code: 'visual-unavailable' },
  );
  assert.equal(openCalls.length, 1);
  assert.equal(openCalls[0].url, source.url);
  assert.equal(openCalls[0].options.allowSiteLogin, false);
  assert.equal(openCalls[0].options.visualMaxSide, 360);
  assert.equal(openCalls[0].options.boundAudio, '30280');
  assert.equal(openCalls[0].options.boundVideo, '30016');
});

test('video-request keeps query values opaque while recognizing single-link commands, re-run, cancel, and explicitCloud', () => {
  const blocks = text => [{ type: 'text', text }];
  const baseUrl = `https://www.bilibili.com/video/${bvid}/`;

  // Query value containing /video/BV... must stay opaque and NOT split trailing Chinese text into owner instructions.
  const opaqueCancel = `${baseUrl}?ref=https://example.invalid/video/${bvid}不要分析`;
  const opaqueLocal = `${baseUrl}?ref=https://example.invalid/video/${bvid}本地ASR`;
  assert.equal(stripOwnerVideoLinks(opaqueCancel).trim(), '');
  assert.equal(stripOwnerVideoLinks(opaqueLocal).trim(), '');
  assert.equal(requestVideos(blocks(opaqueCancel))?.links[0], `https://www.bilibili.com/video/${bvid}/?p=1`);
  assert.equal(requestVideos(blocks(opaqueLocal))?.explicitLocal, false);

  // Clean path boundary and exact query boundary still separate trailing Chinese text into owner instructions.
  assert.equal(readVideoInput(`${baseUrl}请分析`).url, `https://www.bilibili.com/video/${bvid}/?p=1`);
  assert.equal(readVideoInput(`${baseUrl}?p=2请分析`).url, `https://www.bilibili.com/video/${bvid}/?p=2`);
  assert.equal(requestVideos(blocks(`${baseUrl}不要分析`)), undefined);
  assert.equal(requestVideos(blocks(`${baseUrl}?p=2本地ASR`))?.explicitLocal, true);

  // Single-link commands and their negated cancellations.
  for (const cmd of ['请处理这个视频', '继续处理', '优先处理这个链接', '续办']) {
    const plan = requestVideos(blocks(`${cmd} ${baseUrl}`));
    assert.deepEqual(plan?.links, [`https://www.bilibili.com/video/${bvid}/?p=1`], cmd);
  }
  for (const cancel of ['不要继续处理', '请勿续办', '别优先处理这个视频']) {
    assert.equal(requestVideos(blocks(`${cancel} ${baseUrl}`)), undefined, cancel);
  }

  // Re-run and explicitCloud flags.
  const rerun = requestVideos(blocks(`重新处理 ${baseUrl}`));
  assert.equal(rerun?.forceRetranscribe, true);
  const redo = requestVideos(blocks(`重做这个视频 ${baseUrl}`));
  assert.equal(redo?.forceRetranscribe, true);
  const cloud = requestVideos(blocks(`请用云端 ASR 总结 ${baseUrl}`));
  assert.equal(cloud?.explicitCloud, true);
  assert.equal(cloud?.preferred, 'Cloud');
});
