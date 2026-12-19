// Copyright (c) 2026 chinjason101-lang
// SPDX-License-Identifier: SUL-1.0

// Scoped HTTPS and metadata CONNECT transport supporting both direct public internet
// connections and optional loopback HTTP CONNECT proxy mode, with strict IPv4/IPv6
// SSRF protection, DNS pinning, and mandatory TLS 1.2+ certificate verification.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import { Agent, request as httpsRequest } from 'node:https';
import { BlockList, connect as netConnect, isIPv4, isIPv6 } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { VideoSourceError } from './video-request.mjs';

// Non-public IPv4 ranges (RFC 1918, RFC 6598, loopback, link-local, benchmark/Clash fake-IP, multicast, etc.).
const nonPublicV4 = new BlockList();
for (const [address, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
]) nonPublicV4.addSubnet(address, bits, 'ipv4');

// Non-public IPv6 ranges (unspecified, loopback, IPv4-mapped, NAT64, discard, Teredo/IETF, doc, 6to4, ULA, link-local, site-local, multicast).
const nonPublicV6 = new BlockList();
for (const [address, bits] of [
  ['::', 128], ['::1', 128], ['::ffff:0:0', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48],
  ['100::', 64], ['2001::', 23], ['2001:db8::', 32], ['2002::', 16],
  ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
]) nonPublicV6.addSubnet(address, bits, 'ipv6');

const resolvers = Object.freeze(['cloudflare-dns.com', 'one.one.one.one']);
// Choose a fixed DoH resolver pair once per site in proxy mode; direct mode uses system DNS.
const biliResolvers = Object.freeze(['dns.alidns.com', 'doh.pub']);
const endpointsFor = site => site === 'bilibili' ? biliResolvers : resolvers;
const local = '127.0.0.1';
const compact = name => typeof name === 'string' ? name.toLowerCase().replace(/\.$/u, '') : '';

export function isPublicIPv4(value) {
  return typeof value === 'string' && isIPv4(value) && !nonPublicV4.check(value, 'ipv4');
}

export function isPublicIPv6(value) {
  if (typeof value !== 'string' || value.includes('%')) return false;
  return isIPv6(value) && !nonPublicV6.check(value, 'ipv6');
}

export function isPublicAddress(value) {
  return isPublicIPv4(value) || isPublicIPv6(value);
}

const fail = code => new VideoSourceError(code);
const externalFailure = Object.freeze({
  ECONNREFUSED: 'network-proxy-unreachable',
  ECONNRESET: 'network-connection-reset',
  EPIPE: 'network-connection-reset',
  ETIMEDOUT: 'network-connect-timeout',
  ABORT_ERR: 'network-connect-timeout',
  ENOTFOUND: 'network-dns-no-public-answer',
  EAI_AGAIN: 'network-dns-no-public-answer',
  CERT_HAS_EXPIRED: 'network-tls-unverified',
  ERR_TLS_CERT_ALTNAME_INVALID: 'network-tls-unverified',
  SELF_SIGNED_CERT_IN_CHAIN: 'network-tls-unverified',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'network-tls-unverified',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'network-tls-unverified',
});
function connectionIssue(error, fallback) {
  const code = error instanceof VideoSourceError ? error.code :
    Object.hasOwn(externalFailure, error?.code) ? externalFailure[error.code] : fallback;
  const proxyStatus = error?.localProxyStatus;
  return { code, ...(Number.isInteger(proxyStatus) && proxyStatus >= 100 && proxyStatus <= 599 && { proxyStatus }) };
}

function connectProxy(port, target, signal) {
  if (!resolvers.includes(target) && !biliResolvers.includes(target) && !isPublicAddress(target)) {
    throw fail('network-private-address');
  }
  return new Promise((resolve, reject) => {
    const authority = (isIPv6(target) ? `[${target}]` : target) + ':443';
    const req = httpRequest({
      hostname: local, port, method: 'CONNECT', agent: false, path: authority,
      headers: { Host: authority }, signal,
    });
    req.once('error', reject);
    req.once('connect', (response, socket, head) => {
      if (response.statusCode !== 200 || head.length || socket.remoteAddress !== local || socket.remotePort !== port) {
        socket.destroy();
        const error = fail('network-proxy-connect-refused');
        error.localProxyStatus = response.statusCode;
        reject(error);
        return;
      }
      socket.on('error', () => {});
      resolve(socket);
    });
    req.end();
  });
}

function connectDirect(target, signal) {
  if (!isPublicAddress(target)) throw fail('network-private-address');
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const family = isIPv6(target) ? 6 : 4;
    const socket = netConnect({ host: target, port: 443, family, autoSelectFamily: false });
    const onAbort = () => {
      socket.destroy(signal.reason ?? fail('network-connect-timeout'));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    socket.setTimeout(25000, () => socket.destroy(fail('network-connect-timeout')));
    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
      socket.setTimeout(0);
    };
    socket.once('error', error => {
      cleanup();
      reject(error);
    });
    socket.once('connect', () => {
      cleanup();
      // Re-verify actual connected peer address and port after TCP handshake.
      const peer = socket.remoteAddress;
      if (!peer || !isPublicAddress(peer) || socket.remotePort !== 443) {
        socket.destroy();
        reject(fail('network-private-address'));
        return;
      }
      socket.on('error', () => {});
      resolve(socket);
    });
  });
}

async function openHttps(connectSocket, target, url, signal, { method = 'GET', headers = {} } = {}) {
  const tunnel = await connectSocket(target, signal);
  const secure = tlsConnect({ socket: tunnel, servername: url.hostname, rejectUnauthorized: true, minVersion: 'TLSv1.2' });
  secure.on('error', () => {});
  const agent = new Agent({ keepAlive: false });
  agent.createConnection = () => secure;
  const close = () => agent.destroy();
  try {
    const response = await new Promise((resolve, reject) => {
      let received;
      const events = [];
      const note = (event, error) => {
        if (events.length < 12) events.push(error ? { event, code: connectionIssue(error, 'network-body-transport-unavailable').code } : { event });
      };
      const req = httpsRequest(url, { method, headers, agent, signal }, response => {
        received = response;
        response.mediaTransportEvents = events;
        note('headers');
        response.once('aborted', () => note('response-aborted'));
        response.once('error', error => note('response-error', error));
        response.once('end', () => note('response-end'));
        secure.once('end', () => note('tls-end'));
        secure.once('error', error => note('tls-error', error));
        tunnel.once('error', error => note('socket-error', error));
        resolve(response);
      });
      req.setTimeout(120000, () => {
        if (received) { received.mediaFault = 'network-body-idle-timeout'; note('request-idle'); }
        req.destroy(fail('network-body-idle-timeout'));
      });
      req.once('error', error => { if (received) note('request-error', error); reject(error); });
      req.end();
    });
    if (secure.authorized !== true) throw fail('network-tls-unverified');
    response.once('close', close);
    return response;
  } catch (error) {
    close();
    secure.destroy();
    throw error;
  }
}

async function resolvePublicAOnce(port, host, resolver, signal) {
  const ali = resolver === 'dns.alidns.com';
  const url = new URL(ali ? '/resolve' : '/dns-query', 'https://' + resolver);
  url.search = new URLSearchParams({ name: host, type: 'A' });
  const response = await openHttps((t, s) => connectProxy(port, t, s), resolver, url, signal, { headers: { Accept: 'application/dns-json' } });
  try {
    const mime = response.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
    const expectedMime = biliResolvers.includes(resolver) ? ['application/json', 'application/dns-json'] : ['application/dns-json'];
    if (response.statusCode !== 200 || !expectedMime.includes(mime)) {
      throw fail('network-dns-response-invalid');
    }
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response) {
      bytes += chunk.length;
      if (bytes > 32768) throw fail('network-dns-response-invalid');
      chunks.push(chunk);
    }
    if (!response.complete) throw fail('network-dns-response-invalid');
    let payload;
    try { payload = JSON.parse(Buffer.concat(chunks, bytes)); }
    catch { throw fail('network-dns-response-invalid'); }
    // AliDNS echoes one Question object; standard DoH JSON endpoints return a one-element array.
    const q = payload?.Question;
    const question = ali ? q : Array.isArray(q) && q.length === 1 ? q[0] : undefined;
    if (payload?.Status !== 0 || payload.TC !== false || !question || Array.isArray(question) ||
        compact(question.name) !== host || question.type !== 1 || !Array.isArray(payload.Answer)) {
      throw fail('network-dns-no-public-answer');
    }
    const visited = new Set();
    let name = host;
    while (!visited.has(name) && visited.size < 8) {
      visited.add(name);
      const records = payload.Answer.filter(row => compact(row?.name) === name);
      const addresses = records.filter(row => row.type === 1).map(row => row.data);
      if (addresses.length) {
        if (!addresses.every(isPublicIPv4)) throw fail('network-private-address');
        return addresses[0];
      }
      const aliases = records.filter(row => row.type === 5 && compact(row.data));
      if (aliases.length !== 1) break;
      name = compact(aliases[0].data);
    }
    throw fail('network-dns-no-public-answer');
  } finally { response.destroy(); }
}

export async function resolvePublicDirect(host, signal, lookupFn = dnsLookup) {
  signal?.throwIfAborted();
  // Reject IP literal hosts in direct lookup; callers must supply allowlisted hostnames.
  if (isIPv4(host) || isIPv6(host)) {
    if (!isPublicAddress(host)) throw fail('network-private-address');
    return host;
  }
  let records;
  try {
    records = await lookupFn(host, { all: true, verbatim: true });
  } catch (error) {
    signal?.throwIfAborted();
    if (error?.code === 'EAI_AGAIN') throw fail('network-dns-temporary');
    throw fail('network-dns-no-public-answer');
  }
  signal?.throwIfAborted();
  const addresses = Array.isArray(records) ? records.map(r => r?.address).filter(Boolean) : [];
  if (!addresses.length) throw fail('network-dns-no-public-answer');
  // Every returned answer (IPv4 and IPv6) must be strictly public; any mixed private/loopback record fails closed.
  if (!addresses.every(isPublicAddress)) throw fail('network-private-address');
  return addresses.find(isPublicIPv4) ?? addresses[0];
}

// Two fixed TLS-verified endpoints per site profile. Fail over only on transport
// failure, never on rejected DNS data, private addresses, or a TLS trust error.
const transientDnsErrors = new Set(['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND', 'ABORT_ERR']);
export async function resolveDnsWithFallback({ host, signal, site, preferred, resolveOnce, selected = () => {} }) {
  signal.throwIfAborted();
  const endpoints = endpointsFor(site);
  const first = endpoints.includes(preferred) ? preferred : endpoints[0];
  const second = endpoints.find(name => name !== first);
  const firstDeadline = AbortSignal.timeout(8000);
  try {
    const address = await resolveOnce(first, host, AbortSignal.any([signal, firstDeadline]));
    selected(first, false);
    return address;
  } catch (error) {
    signal.throwIfAborted();
    if (connectionIssue(error, 'network-dns-transport-unavailable').code === 'network-tls-unverified') throw error;
    if (!firstDeadline.aborted && !transientDnsErrors.has(error?.code)) throw error;
    // An explicit security rejection must never be bypassed even at the timeout boundary.
    if (error instanceof VideoSourceError && !transientDnsErrors.has(error.code)) throw error;
    const address = await resolveOnce(second, host, signal);
    selected(second, true);
    return address;
  }
}

export function createSiteTransport({
  mode, port, site, allowedHosts, signal, audit = () => {}, lookup = dnsLookup,
}) {
  const effectiveMode = mode ?? (Number.isInteger(port) ? 'proxy' : 'direct');
  if (effectiveMode === 'proxy' && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw fail('site-transport-not-configured');
  }
  const connectUpstream = effectiveMode === 'proxy'
    ? (target, s) => connectProxy(port, target, s)
    : (target, s) => connectDirect(target, s);

  const lifecycle = new AbortController();
  const scope = signal ? AbortSignal.any([signal, lifecycle.signal]) : lifecycle.signal;
  const pin = new Map();
  let preferredResolver = endpointsFor(site)[0];

  function ip(host) {
    if (!allowedHosts.test(host)) throw fail('network-host-out-of-scope');
    if (!pin.has(host)) {
      if (pin.size >= 20) throw fail('network-host-limit');
      const dnsDeadline = AbortSignal.timeout(25000);
      const deadlineScope = AbortSignal.any([scope, dnsDeadline]);
      const resolving = (effectiveMode === 'proxy'
        ? resolveDnsWithFallback({
          host, site, signal: deadlineScope, preferred: preferredResolver,
          resolveOnce: (resolver, name, deadline) => resolvePublicAOnce(port, name, resolver, deadline),
          selected: (resolver, fallback) => { preferredResolver = resolver; audit({ stage: 'dns-resolved', host, resolver, fallback }); },
        })
        : resolvePublicDirect(host, deadlineScope, lookup).then(address => {
          audit({ stage: 'dns-resolved', host, resolver: 'system-direct', fallback: false });
          return address;
        })
      ).catch(error => {
        scope.throwIfAborted();
        if (dnsDeadline.aborted) throw fail('network-dns-timeout');
        if (error?.code === 'EAI_AGAIN') throw fail('network-dns-temporary');
        throw error;
      });
      pin.set(host, resolving);
      resolving.catch(() => { if (pin.get(host) === resolving) pin.delete(host); });
    }
    return pin.get(host);
  }

  async function request(url, options = {}) {
    const requestSignal = options.signal ? AbortSignal.any([scope, options.signal]) : scope;
    requestSignal.throwIfAborted();
    if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash) {
      throw fail('network-url-out-of-scope');
    }
    const gate = new AbortController();
    const timer = setTimeout(() => gate.abort(fail('network-header-timeout')), 65000);
    timer.unref();
    try {
      const response = await openHttps(connectUpstream, await ip(url.hostname), url, AbortSignal.any([requestSignal, gate.signal]), options);
      audit({ stage: 'https', host: url.hostname, status: response.statusCode });
      return response;
    } catch (error) {
      requestSignal.throwIfAborted();
      gate.signal.throwIfAborted();
      throw error;
    } finally { clearTimeout(timer); }
  }

  async function metadataProxy(hosts, { maxInboundBytes = 16 * 1024 * 1024, stage = 'metadata' } = {}) {
    scope.throwIfAborted();
    const password = randomBytes(24).toString('base64url');
    const expected = Buffer.from('Basic ' + Buffer.from('dsh:' + password).toString('base64'));
    const sockets = new Set();
    let requests = 0;
    let bytes = 0;
    const server = createServer((_, res) => res.writeHead(405).end(), { maxHeaderSize: 8192, requestTimeout: 5000 });
    function keep(socket) {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.once('close', () => sockets.delete(socket));
      return socket;
    }
    server.on('connection', keep);
    server.on('connect', (req, socket, head) => {
      const host = /^([a-z0-9.-]+):443$/u.exec(req.url)?.[1];
      const auth = Buffer.from(req.headers['proxy-authorization'] ?? '');
      const authenticated = auth.length === expected.length && timingSafeEqual(auth, expected);
      if (!host || !hosts.test(host) || !authenticated || head.length || ++requests > (site === 'bilibili' ? 23 : 24)) {
        audit({ stage: stage + '-connect-denied' });
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        return;
      }
      socket.setTimeout(60000, () => socket.destroy());
      void (async () => {
        let target, upstream;
        try { target = await ip(host); }
        catch (error) {
          audit({ stage: stage + '-dns-failed', ...connectionIssue(error, 'network-dns-transport-unavailable') });
          throw error;
        }
        try {
          upstream = keep(await connectUpstream(target, AbortSignal.any([scope, AbortSignal.timeout(25000)])));
        } catch (error) {
          audit({ stage: stage + '-upstream-failed', ...connectionIssue(error, 'network-proxy-upstream-unavailable') });
          throw error;
        }
        if (socket.destroyed || scope.aborted) { upstream.destroy(); return; }
        upstream.once('close', () => socket.destroy());
        socket.once('close', () => upstream.destroy());
        audit({ stage: stage + '-connect', host });
        upstream.on('data', chunk => {
          bytes += chunk.length;
          if (bytes > maxInboundBytes) for (const peer of sockets) peer.destroy();
        });
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        socket.pipe(upstream).pipe(socket);
      })().catch(() => socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n'));
    });
    server.listen(0, local);
    await once(server, 'listening');
    let closing;
    const close = () => {
      if (closing) return closing;
      scope.removeEventListener('abort', close);
      for (const socket of sockets) socket.destroy();
      closing = new Promise(resolve => server.close(resolve));
      return closing;
    };
    scope.addEventListener('abort', close, { once: true });
    if (scope.aborted) {
      await close();
      scope.throwIfAborted();
    }
    return { url: 'http://dsh:' + password + '@' + local + ':' + server.address().port, close };
  }
  return { request, metadataProxy, close: () => lifecycle.abort() };
}
