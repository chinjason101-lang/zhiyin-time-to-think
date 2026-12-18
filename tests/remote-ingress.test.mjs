import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { attachRemoteIngress, checkPinnedRemoteCarrier, remotePromptAlreadyCaptured } from '../plugin/host/remote-ingress.mjs';

const original = Symbol.for('cordis.original');
const remoteName = 'ds-harness-remote';
const audited = process.env.DSH_TEST_NATIVE_MODULES || '';
const entrypoint = name => audited ? join(audited, name, 'lib', 'index.js') : '';
const modules = ['cordis', 'dsh-api-gateway', 'dsh-client-connection', 'dsh-typert-protocol'];
const hostDeps = process.env.DSH_TEST_HOST_NODE_MODULES || '';
const fixedPackage = process.env.DSH_TEST_REMOTE_PACKAGE_JSON;
const nativeRequest = requestId => ({
  sessionId: 'session-' + randomUUID(), requestId, content: [{ type: 'text', text: 'Synthetic owner input' }],
});
const aa = 'aa.0123456789aBcDeF.' + 'Ab_9-z'.repeat(9);

test('native prepared-call hook scopes proof to a live authenticated Remote Peer and detaches without new routes', async () => {
  class Peer {
    constructor(fiber, kind = 'owner', interactions = 'answer') {
      this.principal = { kind };
      this.interactions = interactions;
      this.signal = new AbortController().signal;
      this.ctx = { fiber };
      this.scope = { ctx: this.ctx, rawDispose: fiber.dispose };
    }
  }
  const fiber = (parent, state = 2) => ({ parent: parent ? { fiber: parent } : undefined, state, uid: 1, dispose() {} });
  const active = fiber();
  const other = fiber();
  const scope = () => fiber(active);
  const activeEntry = { id: 'include:ds-harness-remote', options: { id: remoteName, name: remoteName },
    moduleNamespace: { name: remoteName }, fiber: active };
  const loader = { entries: () => [activeEntry], locate(value) {
    while (value) {
      if (value === active) return activeEntry.id;
      value = value.parent?.fiber;
    }
  } };
  let calls = 0;
  const gateway = Object.create({
    prepareInvocation() {}, invokeRpc() {},
    async invokePrepared(prepared) {
      calls++;
      assert.equal(remotePromptAlreadyCaptured(prepared.args[0]), prepared.expectedCapture);
      await prepared.invocation.close();
      return { accepted: true };
    },
  });
  const ctx = { get: key => ({
    loader, connection: { browserPeer: new Peer(fiber(other)) }, typertGateway: { [original]: gateway },
  })[key] };
  let admissions = 0, closes = 0;
  const messages = [];
  const hook = attachRemoteIngress(ctx, { pinnedCarrier: true, observe: (stage, approved) => messages.push([stage, approved]),
    async runPrompt(request, invoke, meta) {
      admissions++;
      assert.equal(request.requestId, aa);
      assert.equal(meta.origin, 'native-remote-owner');
      if (admissions === 2) throw Error('Existing ingress rejected this request');
      return invoke();
    },
  });
  assert.equal(hook.active, true);
  function request(peer, requestId, expectedCapture, endpoint = 'session/prompt') {
    return { endpoint, args: [nativeRequest(requestId)], expectedCapture,
      descriptor: { service: 'sessionController', namespace: 'session', method: 'prompt' },
      invocation: { request: { namespace: 'session', method: 'prompt' }, signal: new AbortController().signal, peer,
        async close() { closes++; } },
    };
  }
  try {
    await gateway.invokePrepared(request(new Peer(scope()), aa, true));
    assert.deepEqual(messages, [
      ['prepared', true], ['native-shape', true], ['owner', true], ['native-peer', true],
      ['scope-located', true], ['scope-matched', true], ['capture-entered', true],
    ]);
    await gateway.invokePrepared(request(new Peer(fiber(other)), aa, false));
    await gateway.invokePrepared(request(new Peer(scope(), 'guest'), aa, false));
    await gateway.invokePrepared(request(new Peer(scope(), 'owner', 'none'), aa, false));
    const fake = { ...new Peer(scope()) };
    await gateway.invokePrepared(request(fake, aa, false));
    await gateway.invokePrepared(request(new Peer(scope()), randomUUID(), false));
    await gateway.invokePrepared(request(new Peer(scope()), aa, false, 'session/cancel'));
    const rejected = request(new Peer(scope()), aa, false);
    await assert.rejects(gateway.invokePrepared(rejected), /Existing ingress rejected/);
    assert.equal(admissions, 2);
    assert.equal(calls, 7);
    assert.equal(closes, 8);
    for (const [stage, approved] of messages) {
      assert.equal(typeof approved, 'boolean');
      assert.match(stage, /^(?:prepared|native-shape|owner|native-peer|scope-located|scope-matched|capture-entered)$/u);
    }
  } finally { hook.close(); }
  assert.equal(Object.hasOwn(gateway, 'invokePrepared'), false);
  await gateway.invokePrepared(request(new Peer(scope()), aa, false));
  assert.equal(admissions, 2);
});

test('pinned installed Remote bundle is verified without importing the package or reading configuration', {
  skip: !fixedPackage && 'set DSH_TEST_REMOTE_PACKAGE_JSON to authorize checking the fixed installed package metadata and its public bundle',
}, async () => {
  assert.equal(await checkPinnedRemoteCarrier(fixedPackage), true);
  assert.equal(await checkPinnedRemoteCarrier(join(dirname(fixedPackage), 'other.json')), false);
});

test('the pinned Cordis and Native Gateway capture a Remote-owned Peer even through an already-bound dispatchRpc', {
  skip: (!audited || !modules.every(name => existsSync(entrypoint(name)))) && 'set DSH_TEST_NATIVE_MODULES to run host SDK integration check',
}, async () => {
  // The extracted review tree omits the schemastery ESM and root dependencies.
  // Use its bundled CJS companion and already-provisioned local packages.
  // No socket or web server is started by this test.
  const schemastery = join(audited, 'schemastery', 'lib', 'index.cjs');
  const resolution = registerHooks({ resolve(specifier, context, next) {
    if (specifier === '@deepseek-ai/schemastery' && !existsSync(join(audited, 'schemastery', 'lib', 'index.mjs')) &&
        context.parentURL?.startsWith(pathToFileURL(audited).href)) {
      return { url: pathToFileURL(schemastery).href, shortCircuit: true };
    }
    if (hostDeps && context.parentURL?.startsWith(pathToFileURL(audited).href)) {
      const local = { ws: 'ws/wrapper.mjs', zod: 'zod/index.js' }[specifier];
      if (local) return { url: pathToFileURL(join(hostDeps, local)).href, shortCircuit: true };
    }
    return next(specifier, context);
  } });
  let cordis, gatewayModule, peerModule, protocol;
  try { [cordis, gatewayModule, peerModule, protocol] = await Promise.all(modules.map(name => import(pathToFileURL(entrypoint(name))))); }
  finally { resolution.deregister(); }
  const context = new cordis.Context();
  const remote = context.plugin(function isolatedRemotePlugin() {});
  await remote.await();
  const ownerPeer = new peerModule.Peer(remote.ctx, { principal: { kind: 'owner' } });
  const browserPeer = new peerModule.Peer(context, { principal: { kind: 'owner' } });
  const entry = { id: 'include:ds-harness-remote', options: { id: remoteName, name: remoteName },
    moduleNamespace: { name: remoteName }, fiber: remote };
  const provide = (name, value) => context.provide(name, value);
  provide('connection', { browserPeer, rpc: { intercept: () => () => {} } });
  provide('loader', { entries: () => [entry], locate(fiber) {
    while (fiber) {
      if (fiber === remote.ctx.fiber) return entry.id;
      const next = fiber.parent?.fiber;
      if (next === fiber) return;
      fiber = next;
    }
  } });
  provide('remoteAccess', { decide: () => ({ kind: 'deny', reason: 'synthetic-non-owner' }) });
  provide('typert', { local: { get(endpoint) {
    if (endpoint === 'session/prompt') return {
      service: 'sessionController', namespace: 'session', method: 'prompt', invocation: { kind: 'direct' },
      parameters: [{ source: 'json', name: 'request', wire: 'request', codec: { mode: 'src-json' } }],
      result: { mode: 'src-json' },
    };
  } } });
  const gateway = new gatewayModule.TypertGatewayService(context, {});
  class ProbeController extends protocol.TypertRemoteService {
    constructor(ctx) { super(ctx, 'sessionController', { namespace: 'session' }); }
    async prompt(request) {
      return { accepted: true, captured: remotePromptAlreadyCaptured(request), owner: this.ctx.invocation?.peer?.principal.kind === 'owner' };
    }
  }
  new ProbeController(context);
  const earlyBound = gateway.dispatchRpc.bind(gateway);
  let captures = 0;
  const stages = [];
  const hook = attachRemoteIngress(context, { pinnedCarrier: true,
    observe: (stage, ok) => stages.push([stage, ok]),
    async runPrompt(_request, invoke) { captures++; return invoke(); },
  });
  try {
    assert.equal(hook.active, true);
    const send = peer => earlyBound('session/prompt', { args: { request: nativeRequest(aa) } }, new AbortController().signal, peer);
    const accepted = await send(ownerPeer);
    assert.deepEqual(accepted, { ok: true, value: { accepted: true, captured: true, owner: true } }, JSON.stringify(stages));
    const other = await send(browserPeer);
    assert.deepEqual(other, { ok: true, value: { accepted: true, captured: false, owner: true } });
    assert.equal(captures, 1);
    assert.ok(stages.some(([stage, ok]) => stage === 'scope-matched' && ok));
    assert.ok(stages.some(([stage, ok]) => stage === 'scope-located' && !ok));
  } finally {
    hook.close();
    await ownerPeer.dispose();
    await browserPeer.dispose();
    await remote.dispose();
  }
});


