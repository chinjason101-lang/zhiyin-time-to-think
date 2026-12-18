import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { checkPinnedAgentsAnywhere, createAgentsAnywhereIngress, isAgentsAnywhereRequestShape } from '../plugin/host/aa-ingress.mjs';
import { sha256 } from '../plugin/host/util.mjs';

const archive = process.env.DSH_TEST_AA_ASAR_PATH;
const nativeModules = process.env.DSH_TEST_NATIVE_MODULES;
const cordisPath = nativeModules ? join(nativeModules, 'cordis', 'lib', 'index.js') : '';
const original = Symbol.for('cordis.original');
const packageName = '@agents-anywhere/dsh-bridge-next';
const entryName = 'agents-anywhere-bridge-next';
const bound = 'aa_5a70eadacd95f26b_sess_' + randomUUID();
const wireId = (session, client) => 'aa.' + sha256(session).slice(0, 16) + '.' + Buffer.from(client).toString('base64url');
const prompt = (sessionId = bound) => ({ sessionId, requestId: wireId(sessionId, 'synthetic-phone-client'),
  mode: 'queue', content: [{ type: 'text', text: 'isolated synthetic input' }] });

test('AA request syntax binds the canonical session hash but conveys no owner authority', async () => {
  const req = prompt();
  assert.equal(isAgentsAnywhereRequestShape(req), true);
  assert.equal(isAgentsAnywhereRequestShape(prompt('session-' + randomUUID())), true);
  assert.equal(isAgentsAnywhereRequestShape({ ...req, requestId: declaim(req.requestId) }), false);
  assert.equal(isAgentsAnywhereRequestShape({ ...req, requestId: req.requestId + '==' }), false);
  assert.equal(isAgentsAnywhereRequestShape({ ...req, requestId: req.requestId.split('.').slice(0, 2).join('.') + '.A' }), false);
  assert.equal(isAgentsAnywhereRequestShape({ ...req, sessionId: 'session-' + randomUUID() }), false);
  assert.equal(isAgentsAnywhereRequestShape({ ...req, mode: 'steer' }), false);
  assert.equal(isAgentsAnywhereRequestShape({ ...req, content: [] }), false);
  const disabled = await createAgentsAnywhereIngress({}, {});
  assert.equal(disabled.active, false);
  assert.equal(disabled.isOwnerPrompt({}, req), false);
});

function declaim(value) {
  const pieces = value.split('.');
  pieces[1] = '0'.repeat(16);
  return pieces.join('.');
}

async function packedBridgeCode(asarPath) {
  const f = await open(asarPath, 'r');
  try {
    const prefix = Buffer.alloc(16);
    await f.read(prefix, 0, 16, 0);
    const index = Buffer.alloc(prefix.readUInt32LE(12));
    await f.read(index, 0, index.length, 16);
    let node = JSON.parse(index);
    for (const component of ('node_modules/' + packageName + '/lib/index.js').split('/')) node = node.files[component];
    const bytes = Buffer.alloc(node.size);
    await f.read(bytes, 0, bytes.length, 8 + prefix.readUInt32LE(4) + Number(node.offset));
    return bytes.toString('utf8');
  } finally { await f.close(); }
}

test('fixed AA direct controller route is distinguishable from a missing principal or a copied AA request', {
  skip: !(archive && existsSync(cordisPath)) && 'set DSH_TEST_AA_ASAR_PATH to the approved Desktop archive for package-only verification',
}, async () => {
  assert.equal(await checkPinnedAgentsAnywhere(archive), true);
  const { Context, Service } = await import(pathToFileURL(cordisPath));
  const source = await packedBridgeCode(archive);
  const code = /(function apply\(ctx, config\) \{[\s\S]*?\n\})\nexport/.exec(source)?.[1];
  const type = /var DshRuntimeService = (class extends Service \{[\s\S]*?\n\});\n\/\/ src\/host\/index.ts/.exec(source)?.[1];
  assert.ok(code && type);
  // Evaluate the declarations against placeholders. Never run the bridge
  // plugin, its constructor, its Connector or any of its service methods.
  const apply = runInNewContext('(' + code + ')');
  const Runtime = runInNewContext('(' + type + ')', { Service: class {}, Config: {} });
  const ctx = new Context();
  ctx.accessor('invocation', { get: () => undefined });
  const owner = ctx.plugin(function isolatedPinnedAaPackage() {});
  await owner.await();
  const sender = owner.ctx.plugin(function isolatedAaNativeSender() {});
  await sender.await();
  const wrongSender = owner.ctx.plugin(function isolatedOnboarding() {});
  await wrongSender.await();
  try {
    const entry = {
      id: 'include:' + entryName, options: { id: entryName, name: packageName },
      moduleNamespace: { name: entryName, apply }, fiber: owner,
    };
    ctx.provide('loader', { entries: () => [entry], locate(fiber) {
      let current = fiber;
      while (current) {
        if (current === owner.ctx.fiber) return entry.id;
        const next = current.parent?.fiber;
        if (current === next) break;
        current = next;
      }
    } });
    const runtime = Object.create(Runtime.prototype);
    Object.defineProperty(runtime, original, { value: runtime });
    runtime.disposed = false;
    runtime.native = { ctx: sender.ctx };
    sender.ctx.provide('agentsAnywhereRuntime', runtime);
    const marks = [];
    const classifier = await createAgentsAnywhereIngress(ctx, { asarPath: archive, observe: (stage, ok) => marks.push([stage, ok]) });
    assert.equal(classifier.active, true);
    let oldOwner = false;
    class Controller extends Service {
      constructor(ctx) { super(ctx, 'sessionController'); }
      async prompt(req) {
        const retained = this.ctx.invocation?.peer?.principal?.kind === 'owner';
        return { accepted: true, retained, captured: classifier.isOwnerPrompt(this.ctx, req) };
      }
    }
    new Controller(ctx);
    const controller = ctx.get('sessionController');
    const before = controller.prompt;
    Object.defineProperty(controller, 'prompt', { configurable: true, async value(req) {
      oldOwner = this.ctx.invocation?.peer?.principal?.kind === 'owner';
      return before.call(this, req);
    } });
    assert.deepEqual(await sender.ctx.get('sessionController').prompt(prompt()),
      { accepted: true, retained: false, captured: true });
    assert.equal(oldOwner, false);
    assert.deepEqual(marks, [['native-shape', true], ['pinned-scope', true], ['native-sender', true]]);
    assert.deepEqual(await ctx.get('sessionController').prompt(prompt()),
      { accepted: true, retained: false, captured: false });
    assert.equal(classifier.isOwnerPrompt(wrongSender.ctx, prompt()), false);
    assert.equal(classifier.isOwnerPrompt(sender.ctx.extend({ invocation: { peer: { principal: { kind: 'owner' } } } }), prompt()), false);
    entry.moduleNamespace.apply = function sameNameImpostor() {};
    assert.equal(classifier.isOwnerPrompt(sender.ctx, prompt()), false);
    entry.moduleNamespace.apply = apply;
    runtime.disposed = true;
    assert.equal(classifier.isOwnerPrompt(sender.ctx, prompt()), false);
  } finally {
    await wrongSender.dispose();
    await sender.dispose();
    await owner.dispose();
  }
});

