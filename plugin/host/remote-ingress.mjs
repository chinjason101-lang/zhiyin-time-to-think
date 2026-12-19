import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { isNativeVideoRequestId } from '../native-request-id.mjs';
import { sha256 } from './util.mjs';
import { isNativeSessionId } from './session-identity.mjs';

const remoteName = 'ds-harness-remote';
const remoteVersion = '0.6.8';
const remoteEntrypointSha256 = 'c7163cd539f955c429b46fbe28e691ab723c843f45e564c40a87a10ad4bf1814';
const original = Symbol.for('cordis.original');
const nativeEndpoint = 'session/prompt';
const activeRequests = new WeakSet();

// This version of the native protocol has exactly one Host owner. Unknown
// account-scoped principal variants must never collapse into that realm.
export const hostOwner = principal => principal?.kind==='owner' &&
  Object.keys(principal).length===1 && Object.hasOwn(principal,'kind');

export function remotePromptAlreadyCaptured(request) {
  return !!request && typeof request === 'object' && activeRequests.has(request);
}

function service(ctx, name) {
  try { return ctx.get(name, false); }
  catch { return undefined; }
}

export async function checkPinnedRemoteCarrier(packageJsonPath) {
  try {
    const path = packageJsonPath ?? createRequire(import.meta.url).resolve(remoteName + '/package.json');
    if (!isAbsolute(path) || basename(path) !== 'package.json' || basename(dirname(path)) !== remoteName) return false;
    const pkg = JSON.parse(await readFile(path, 'utf8'));
    if (pkg.name !== remoteName || pkg.version !== remoteVersion || pkg.main !== './dist/index.js') return false;
    return sha256(await readFile(join(dirname(path), 'dist', 'index.js'))) === remoteEntrypointSha256;
  } catch { return false; }
}

function remoteScope(loader, peer, peerPrototype, observe) {
  const owner = hostOwner(peer?.principal);
  observe('owner', owner);
  if (!owner) return false;
  const nativePeer = peer.interactions === 'answer' && !!peer.signal && !peer.signal.aborted &&
    Object.getPrototypeOf(peer) === peerPrototype;
  observe('native-peer', nativePeer);
  if (!nativePeer) return false;
  const fiber = peer.ctx?.fiber;
  if (!fiber || fiber.uid == null || peer.scope?.ctx !== peer.ctx || peer.scope?.rawDispose !== fiber.dispose) {
    observe('scope-located', false);
    return false;
  }
  try {
    const id = loader.locate(fiber);
    const entries = [...loader.entries()].filter(entry => !entry.disabled && entry.options?.name === remoteName &&
      entry.options.id === remoteName && entry.moduleNamespace?.name === remoteName &&
      entry.fiber?.uid != null && entry.fiber.state === 2);
    observe('scope-located', typeof id === 'string' && entries.length === 1);
    if (entries.length !== 1) return false;
    const [entry] = entries;
    const ownerFiber = entry.fiber.ctx?.fiber ?? entry.fiber;
    if (ownerFiber === fiber || entry.id !== id) {
      observe('scope-matched', false);
      return false;
    }
    // A Peer owns a fresh dsh-scope child fiber. Check actual ancestry too:
    // an entry id on an unrelated or disposed service isn't an owner Peer.
    let current = fiber;
    const visited = new Set();
    while (current && current !== ownerFiber && !visited.has(current)) {
      if (current.uid == null || current.state === 5) break;
      visited.add(current);
      current = current.parent?.fiber;
    }
    const matches = current === ownerFiber;
    observe('scope-matched', matches);
    return matches;
  } catch {
    observe('scope-located', false);
    return false;
  }
}

function nativePromptShape(prepared, request) {
  const invocation = prepared.invocation;
  return prepared.descriptor?.namespace === 'session' && prepared.descriptor.method === 'prompt' &&
    prepared.descriptor.service === 'sessionController' && prepared.descriptor.mode === undefined &&
    invocation?.request?.namespace === 'session' && invocation.request.method === 'prompt' && !invocation.signal?.aborted &&
    isNativeSessionId(request.sessionId) &&
    Array.isArray(request.content) && !!request.content.length;
}

function checkedRemotePrompt(loader, prepared, peerPrototype, observe) {
  if (prepared?.endpoint !== nativeEndpoint) return;
  const request = prepared.args?.[0];
  // The ID limits this hook to the mobile call shape. Only the authenticated
  // native Peer below can supply authority; a matching string cannot do so.
  if (!request || !isNativeVideoRequestId(request.requestId) || !request.requestId.startsWith('aa.')) return;
  observe('prepared', true);
  const invocation = prepared.invocation;
  const shape = nativePromptShape(prepared, request);
  observe('native-shape', shape);
  if (!shape || !remoteScope(loader, invocation.peer, peerPrototype, observe)) return;
  return request;
}

function nativeConnectionOrigin(connection, prepared, request, peerPrototype) {
  if (prepared?.endpoint !== nativeEndpoint || !isNativeVideoRequestId(request?.requestId) ||
      request.requestId.startsWith('aa.') || !['queue', 'steer'].includes(request.mode) ||
      !nativePromptShape(prepared, request) || !prepared.invocation.signal) return;
  const peer = prepared.invocation.peer;
  if (!hostOwner(peer?.principal) || !peer.signal || peer.signal.aborted ||
      Object.getPrototypeOf(peer) !== peerPrototype) return;
  if (peer === connection.browserPeer) return 'native-browser-owner';
  // HostConnectionService registers only authenticated API Peers in this map.
  if (connection.peers instanceof Map && connection.peers.get(peer.id)?.peer === peer) return 'native-api-owner';
}

// This gateway stage has resolved the endpoint and authenticated its Peer.
// It also serves the Remote carrier's early-bound dispatchRpc.
export function attachRemoteIngress(ctx, { runPrompt, pinnedCarrier, observe = () => {} } = {}) {
  const diagnostic = (stage, ok) => {
    try { observe(stage, ok === true); } catch { /* Diagnostics do not participate in authorization. */ }
  };
  const unmounted = reason => ({ active: false, remoteActive: false, reason, remoteReason: reason, close() {} });
  if (typeof runPrompt !== 'function') return unmounted('native-gateway-hook-unavailable');
  const gateway = service(ctx, 'typertGateway')?.[original];
  const connectionView = service(ctx, 'connection');
  const connection = connectionView?.[original] ?? connectionView;
  const browserPeer = connection?.browserPeer;
  const peerPrototype = browserPeer && Object.getPrototypeOf(browserPeer);
  if (!peerPrototype || !gateway || typeof gateway.invokePrepared !== 'function' ||
      typeof gateway.prepareInvocation !== 'function' || typeof gateway.invokeRpc !== 'function' ||
      Object.hasOwn(gateway, 'invokePrepared')) return unmounted('native-gateway-hook-unavailable');
  const remoteLoader = () => {
    if (pinnedCarrier !== true) return;
    const loader = service(ctx, 'loader');
    if (typeof loader?.locate === 'function' && typeof loader?.entries === 'function') return loader;
  };
  const native = gateway.invokePrepared;
  let closing = false;
  async function invokePrepared(prepared, ...rest) {
    const request = prepared?.args?.[0];
    if (closing || remotePromptAlreadyCaptured(request)) return native.call(this, prepared, ...rest);
    const nativeOrigin = nativeConnectionOrigin(connection, prepared, request, peerPrototype);
    const loader = !nativeOrigin && typeof request?.requestId === 'string' &&
      request.requestId.startsWith('aa.') && remoteLoader();
    const remoteRequest = loader &&
      checkedRemotePrompt(loader, prepared, peerPrototype, diagnostic);
    const origin = nativeOrigin ?? (remoteRequest ? 'native-remote-owner' : undefined);
    if (!origin) return native.call(this, prepared, ...rest);
    let invoked = false;
    const callNative = async () => {
      if (invoked) throw Error('Native prompt was already invoked');
      invoked = true;
      activeRequests.add(request);
      try { return await native.call(this, prepared, ...rest); }
      finally { activeRequests.delete(request); }
    };
    try {
      diagnostic(nativeOrigin ? `${nativeOrigin}-capture-entered` : 'capture-entered', true);
      return await runPrompt(request, callNative, { signal: prepared.invocation.signal, origin });
    } finally {
      if (!invoked) await prepared.invocation.close();
    }
  }
  Object.defineProperty(gateway, 'invokePrepared', { value: invokePrepared, configurable: true, writable: true });
  return {
    active: true,
    get remoteActive() { return !!remoteLoader(); },
    get remoteReason() {
      if (pinnedCarrier !== true) return 'remote-carrier-not-verified';
      if (!remoteLoader()) return 'native-loader-unavailable';
    },
    close() {
      closing = true;
      if (Object.getOwnPropertyDescriptor(gateway, 'invokePrepared')?.value === invokePrepared) delete gateway.invokePrepared;
    },
  };
}
